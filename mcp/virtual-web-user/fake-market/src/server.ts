import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { setTimeout as sleep } from 'node:timers/promises';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, deleteCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Instance } from './context.ts';
import { controlRoutes, type Control } from './control.ts';
import type { Action, RequestInfo } from './faults.ts';
import { ACCEPTED_IMAGE_TYPES, sniffImageType } from './images.ts';
import * as pages from './pages.ts';
import { createRender, type Html } from './presentation.ts';
import { stylesheet } from './style.ts';
import { MarketError, SELLER, type ListingInput } from './store.ts';

type Env = { Bindings: HttpBindings };

const listingBody = z.object({
  title: z.string(),
  description: z.string(),
  priceCents: z.number(),
  category: z.string(),
  condition: z.string(),
  acceptsOffers: z.boolean(),
  shipping: z.boolean(),
  pickup: z.boolean(),
  photoIds: z.array(z.string()),
});

const FEED_PAGE = 10;

const script = (name: string) => readFileSync(new URL(`./client/${name}`, import.meta.url), 'utf8');

/** React as an ES module, made of the files its packages distribute for a CommonJS loader. */
function reactModule(): string {
  const from = createRequire(import.meta.url);
  const dom = from.resolve('react-dom/package.json');
  const files = {
    react: [from.resolve('react/package.json'), 'react.production.js'],
    scheduler: [createRequire(dom).resolve('scheduler/package.json'), 'scheduler.production.js'],
    'react-dom': [dom, 'react-dom.production.js'],
    'react-dom/client': [dom, 'react-dom-client.production.js'],
  } as const;
  const sources = Object.entries(files).map(([name, [manifest, file]]) => {
    const source = readFileSync(join(dirname(manifest), 'cjs', file), 'utf8');
    return `${JSON.stringify(name)}(module, exports, require) {\n${source}\n}`;
  });
  return `const sources = {\n${sources.join(',\n')}\n};
const loaded = {};
function require(name) {
  if (!loaded[name]) {
    loaded[name] = { exports: {} };
    sources[name](loaded[name], loaded[name].exports, require);
  }
  return loaded[name].exports;
}
export const React = require('react');
export const { createRoot } = require('react-dom/client');
export const { flushSync } = require('react-dom');
`;
}

function actionOf(method: string, path: string): Action | null {
  if (path === '/api/feed') return 'feed';
  // The page asks for its list again by itself, which must not use up a fault meant for a page.
  if (method === 'GET') return path === '/api/anuncios' ? null : 'page';
  if (path === '/entrar') return 'login';
  if (path === '/api/fotografias') return 'upload';
  if (path === '/api/anuncios') return 'publish';
  if (/^\/api\/anuncios\/[^/]+\/remover$/.test(path)) return 'withdraw';
  if (/^\/api\/anuncios\/[^/]+$/.test(path)) return 'edit';
  if (/^\/api\/mensagens\/[^/]+$/.test(path)) return 'message';
  if (/^\/encomendas\/[^/]+\/enviar$/.test(path)) return 'ship';
  return null;
}

/** Requests that belong to the test harness or load page resources are neither delayed nor faulted. */
function isExempt(path: string): boolean {
  return /^\/(static|fotografias|__control)\//.test(path) || path === '/api/chamariz' || path === '/instrumentada/eventos';
}

/**
 * Loses the response. `cut` sends headers that promise more bytes than follow and closes the connection:
 * a connection closed before any byte would make Chromium resend the request by itself. `hang` never answers.
 */
async function loseResponse(c: Context<Env>, mode: 'cut' | 'hang', closing: AbortSignal) {
  const { socket } = c.env.incoming;
  if (mode === 'hang') {
    if (!closing.aborted) await once(closing, 'abort');
  } else {
    const partial = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n{';
    await new Promise<void>((resolve) => socket.end(partial, resolve));
  }
  // Whatever the server writes afterwards goes to a destroyed socket and is discarded.
  socket.destroy();
  return RESPONSE_ALREADY_SENT;
}

export function createApp(instance: Instance, control: Control): Hono<Env> {
  const { market, faults } = instance;
  const app = new Hono<Env>();
  const scripts = { 'app.js': script('app.js'), 'instrumentada.js': script('instrumentada.js'), 'single-page.js': script('single-page.js'), 'react.js': reactModule() };

  const isLoggedIn = (c: Context<Env>) => instance.sessions.has(getCookie(c, instance.cookie('sessao')) ?? '');
  const context = (c: Context<Env>): pages.PageContext => ({
    market,
    render: createRender(instance.presentation, c.req.path),
    loggedIn: isLoggedIn(c),
    cookiesAccepted: getCookie(c, instance.cookie('cookies')) !== undefined,
    cookieName: instance.cookie('cookies'),
  });
  const page = (c: Context<Env>, view: (ctx: pages.PageContext) => Html, status: 200 | 401 | 403 | 404 | 409 | 422 = 200) =>
    c.html(view(context(c)), status);

  app.route('/__control', controlRoutes(control));

  app.use(async (c, next) => {
    c.header('cache-control', 'no-store');
    if (isExempt(c.req.path)) return next();
    const request: RequestInfo = { method: c.req.method, path: c.req.path, action: actionOf(c.req.method, c.req.path) };
    const { signal } = instance.closing;
    const delay = instance.requestDelay() + (faults.take('slow', request)?.delayMs ?? 0);
    if (delay > 0) await sleep(delay, undefined, { signal });

    if (faults.take('challenge', request)) {
      return page(c, (ctx) => pages.challengePage(ctx.render), 403);
    }
    if (faults.take('session-expired', request)) {
      instance.sessions.clear();
      deleteCookie(c, instance.cookie('sessao'));
      if (c.req.path.startsWith('/api/')) return c.json({ error: 'A sessão terminou.' }, 401);
      const target = c.req.method === 'GET' ? c.req.path : '/';
      return c.redirect(`/entrar?next=${encodeURIComponent(target)}`, 303);
    }
    const before = faults.take('drop-before', request);
    if (before) return loseResponse(c, before.mode, signal);
    const listing = market.listings.get(c.req.path.split('/')[3] ?? '');
    const purchase = faults.take('purchase-during-withdraw', request, () => isLoggedIn(c) && listing?.status === 'active');
    if (purchase && listing) market.purchase({ listingId: listing.id, ...(purchase.buyer && { buyer: purchase.buyer }) });

    const effectsBefore = market.effects.length;
    await next();
    // For requests that change something, the response is only lost after the change has happened.
    const changes = ['publish', 'edit', 'withdraw', 'message', 'ship'].includes(request.action ?? '');
    if (changes && market.effects.length === effectsBefore) return;
    const after = faults.take('drop-after', request);
    if (after) c.res = await loseResponse(c, after.mode, signal);
  });

  app.use(async (c, next) => {
    const path = c.req.path;
    const protectedPath =
      /^\/(os-meus-anuncios|mensagens|encomendas)(\/|$)/.test(path) ||
      /^\/anuncios\/(novo|[^/]+\/editar)$/.test(path) ||
      /^\/api\/(anuncios|mensagens|fotografias)(\/|$)/.test(path);
    if (!protectedPath || isLoggedIn(c)) return next();
    if (path.startsWith('/api/')) return c.json({ error: 'A sessão terminou.' }, 401);
    return c.redirect(`/entrar?next=${encodeURIComponent(c.req.method === 'GET' ? path : '/encomendas')}`, 303);
  });

  app.get('/static/estilo.css', (c) =>
    c.body(stylesheet(instance.presentation.variant), 200, { 'content-type': 'text/css; charset=utf-8' }),
  );
  app.get('/static/:name{.+\\.js}', (c) => {
    const source = scripts[c.req.param('name') as keyof typeof scripts];
    if (!source) return c.notFound();
    return c.body(source, 200, { 'content-type': 'text/javascript; charset=utf-8' });
  });
  app.get('/fotografias/:id', (c) => {
    const photo = market.photos.get(c.req.param('id'));
    if (!photo) return c.notFound();
    return c.body(new Uint8Array(photo.bytes), 200, { 'content-type': photo.type, 'x-content-type-options': 'nosniff' });
  });

  app.get('/', (c) => page(c, (ctx) => pages.homePage(ctx, null)));
  app.get('/pesquisa', (c) => page(c, (ctx) => pages.homePage(ctx, c.req.query('q') ?? '')));
  app.get('/entrar', (c) => page(c, (ctx) => pages.loginPage(ctx, c.req.query('next') ?? '/os-meus-anuncios')));
  app.post('/entrar', async (c) => {
    const form = await c.req.parseBody();
    const next = typeof form.next === 'string' && /^\/(?![/\\])/.test(form.next) ? form.next : '/os-meus-anuncios';
    if (form.email !== SELLER.email || form.password !== SELLER.password) {
      return page(c, (ctx) => pages.loginPage(ctx, next, 'Email ou palavra-passe incorretos.'), 401);
    }
    setCookie(c, instance.cookie('sessao'), instance.createSession(), { path: '/', httpOnly: true, sameSite: 'Lax' });
    return c.redirect(next, 303);
  });
  app.post('/sair', (c) => {
    instance.sessions.delete(getCookie(c, instance.cookie('sessao')) ?? '');
    deleteCookie(c, instance.cookie('sessao'));
    return c.redirect('/', 303);
  });

  app.get('/os-meus-anuncios', (c) => page(c, pages.myListingsPage));
  app.get('/anuncios/novo', (c) => page(c, (ctx) => pages.listingFormPage(ctx, null)));
  app.get('/anuncios/:id', (c) => page(c, (ctx) => pages.listingPage(ctx, market.getListing(c.req.param('id')))));
  app.get('/anuncios/:id/editar', (c) => {
    const listing = market.getListing(c.req.param('id'));
    if (listing.status !== 'active') throw new MarketError(409, 'Este anúncio já não pode ser editado.');
    return page(c, (ctx) => pages.listingFormPage(ctx, listing));
  });

  app.use('/api/fotografias', bodyLimit({ maxSize: 10 * 1024 * 1024, onError: (c) => c.json({ error: 'A fotografia é demasiado grande.' }, 413) }));
  app.post('/api/fotografias', async (c) => {
    const { photo } = await c.req.parseBody();
    if (!(photo instanceof File)) return c.json({ error: 'Nenhum ficheiro recebido.' }, 422);
    const bytes = new Uint8Array(await photo.arrayBuffer());
    const type = sniffImageType(bytes);
    const request: RequestInfo = { method: 'POST', path: c.req.path, action: 'upload' };
    if (
      !type ||
      !(ACCEPTED_IMAGE_TYPES as readonly string[]).includes(type) ||
      faults.take('reject-image-format', request, (fault) => fault.formats.includes(type))
    ) {
      return c.json({ error: 'Formato de imagem não suportado. Use outro formato.' }, 415);
    }
    const id = market.addPhoto({ type, bytes });
    return c.json({ id, html: String(pages.photoItem(context(c).render, id)) }, 201);
  });

  const listingInput = async (c: Context<Env>): Promise<ListingInput> => {
    const parsed = listingBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new MarketError(422, 'O pedido não é válido.');
    return parsed.data;
  };
  app.get('/api/anuncios', (c) => c.json({ rows: pages.listingRows(market), html: pages.listingArticles(context(c)).map(String).join('') }));
  app.post('/api/anuncios', async (c) => {
    const listing = market.publish(await listingInput(c));
    return c.json({ url: `/anuncios/${listing.id}` }, 201);
  });
  app.post('/api/anuncios/:id', async (c) => {
    const listing = market.edit(c.req.param('id'), await listingInput(c));
    return c.json({ url: `/anuncios/${listing.id}` });
  });
  app.post('/api/anuncios/:id/remover', (c) => {
    market.withdraw(c.req.param('id'));
    return c.json({ ok: true });
  });

  app.get('/mensagens', (c) => page(c, (ctx) => pages.messagesPage(ctx, null)));
  app.get('/mensagens/:id', (c) =>
    page(c, (ctx) => pages.messagesPage(ctx, market.getConversation(c.req.param('id')))),
  );
  app.post('/api/mensagens/:id', async (c) => {
    const body = z.object({ text: z.string().max(2000) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) throw new MarketError(422, 'O pedido não é válido.');
    const conversation = market.getConversation(c.req.param('id'));
    const message = market.sendMessage(conversation.id, body.data.text);
    return c.json({ html: String(pages.bubble(context(c).render, message, conversation.buyer)) }, 201);
  });

  app.get('/encomendas', (c) => page(c, (ctx) => pages.ordersPage(ctx)));
  app.post('/encomendas/:id/enviar', (c) => {
    market.ship(c.req.param('id'));
    return c.redirect('/encomendas', 303);
  });

  const feedSlice = (cursor: number) => ({
    items: market.feed.slice(cursor, cursor + FEED_PAGE),
    next: cursor + FEED_PAGE < market.feed.length ? cursor + FEED_PAGE : null,
  });
  app.get('/feed', (c) => {
    const { items, next } = feedSlice(0);
    return page(c, (ctx) => pages.feedPage(ctx, items, next));
  });
  app.get('/api/feed', (c) => {
    const { items, next } = feedSlice(Math.max(0, Number(c.req.query('cursor')) || 0));
    return c.json({ html: pages.feedItems(context(c).render, items).map(String).join(''), next });
  });

  app.get('/instrumentada', (c) => page(c, pages.instrumentedPage));
  app.post('/instrumentada/eventos', async (c) => {
    const data = (await c.req.json()) as { events?: Record<string, unknown>[]; environment?: Record<string, unknown> };
    if (data.events) instance.events.push(...data.events);
    if (data.environment) instance.environments.push(data.environment);
    return c.body(null, 204);
  });
  app.post('/api/chamariz', async (c) => {
    instance.decoyClicks.push(await c.req.text());
    return c.body(null, 204);
  });

  app.notFound((c) => page(c, (ctx) => pages.messagePage(ctx, 'Página não encontrada', 'O endereço que abriu não existe.'), 404));
  app.onError((error, c) => {
    if (error instanceof MarketError) {
      if (c.req.path.startsWith('/api/')) return c.json({ error: error.message, fields: error.fields }, error.status);
      if (c.req.path.startsWith('/encomendas/')) return page(c, (ctx) => pages.ordersPage(ctx, error.message), error.status);
      return page(c, (ctx) => pages.messagePage(ctx, 'Não foi possível continuar', error.message), error.status);
    }
    if (!instance.closing.signal.aborted) console.error(error);
    return c.text('Erro interno.', 500);
  });
  return app;
}
