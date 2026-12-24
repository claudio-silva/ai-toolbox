import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve, type ServerType } from '@hono/node-server';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { assertListenHost, isLoopback } from './config.ts';
import { RequestError, StopError } from './errors.ts';
import type { Caller } from './runs.ts';
import type { Service } from './service.ts';
import { firstIssue } from './steps.ts';
import { MAX_SENT_BYTES } from './uploads.ts';

export type Env = { Variables: { client: string; caller: Caller } };

/** Which of the agents that share a key is asking. Each one only knows about its own sessions and executions. */
export const AGENT_HEADER = 'x-virtual-web-user-agent';

const digest = (text: string) => createHash('sha256').update(text).digest();

/** Finds the client of a key. Every key is compared, always in the same time. */
function clientOf(service: Service): (key: string) => string | null {
  const known = Object.keys(service.config.clients).map((client) => ({ client, hash: digest(service.secrets[client]!.key) }));
  return (key) => {
    const received = digest(key);
    let found: string | null = null;
    for (const { client, hash } of known) if (timingSafeEqual(received, hash)) found = client;
    return found;
  };
}

/** Where the service is really listening. */
export type Listening = Pick<AddressInfo, 'address' | 'port'>;

const authority = (address: string, port: number) => new URL(`http://${address.includes(':') ? `[${address}]` : address}:${port}`).host;

/**
 * Only programs talk to this service: a request from a web page has an `Origin`, or a `Host` that is not ours. It has
 * to be the address and the port where the service is listening; `localhost` is another name for the loopback ones.
 */
function isOwnHost(header: string | undefined, { address, port }: Listening, names: readonly string[]): boolean {
  if (!header || !/^[\w.:[\]-]+$/.test(header) || !URL.canParse(`http://${header}`)) return false;
  const { host } = new URL(`http://${header}`);
  return names.some((name) => host === name.toLowerCase() || host === `${name.toLowerCase()}:${port}`) || host === authority(address, port) || (isLoopback(address) && host === authority('localhost', port));
}

const manualSchema = z.strictObject({ reason: z.enum(['login', 'challenge', 'maintenance', 'other']).default('other') });
const resumeSchema = z.strictObject({
  epoch: z.int(),
  /** Accounts whose challenge or login the user has solved. */
  accounts: z.array(z.string()).default([]),
});

const upTo = (maxSize: number) => bodyLimit({ maxSize, onError: (c) => c.json({ error: 'request too large' }, 413) });

/** `extend` adds routes, which are behind the same checks as all others and know the client. */
export type Extend = (app: Hono<Env>) => void;

/** Answers a question that only the owner of the key can answer, for a program that will not send the key to anybody else. */
export type Prove = (nonce: string, port: number) => string;

export function createApp(service: Service, listening: Listening, extend?: Extend, prove?: Prove): Hono<Env> {
  const { config, runs, sessions } = service;
  const identify = clientOf(service);
  const app = new Hono<Env>();

  app.use(async (c, next) => {
    if (c.req.header('origin') !== undefined || !isOwnHost(c.req.header('host'), listening, config.listen.names)) return c.json({ error: 'forbidden' }, 403);
    if (prove && c.req.path === '/proof') return c.json({ proof: prove(c.req.query('nonce') ?? '', listening.port) });
    const [, key = ''] = /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '') ?? [];
    const client = identify(key);
    if (client === null) return c.json({ error: 'unknown key' }, 401);
    const agent = c.req.header(AGENT_HEADER) ?? '';
    if (!/^[\w-]{0,64}$/.test(agent)) return c.json({ error: `${AGENT_HEADER} is not valid` }, 400);
    c.set('client', client);
    c.set('caller', { agent, signal: c.req.raw.signal });
    return next();
  });
  // Before the limit of all the others, which is much smaller.
  app.put('/uploads/:name', upTo(MAX_SENT_BYTES), async (c) => {
    service.uploads.put(c.get('client'), c.req.param('name'), Buffer.from(await c.req.arrayBuffer()));
    return c.body(null, 204);
  });
  app.use(upTo(1024 * 1024));
  extend?.(app);

  app.post('/run', async (c) => c.json(await runs.run(c.get('client'), await c.req.json(), c.get('caller'))));
  app.get('/runs/:id', async (c) => c.json(await runs.result(c.get('client'), c.req.param('id'), c.get('caller'))));
  app.post('/runs/:id/cancel', async (c) => c.json(await runs.cancel(c.get('client'), c.req.param('id'), c.get('caller'))));

  app.post('/sessions', async (c) => c.json(await runs.openSession(c.get('client'), await c.req.json(), c.get('caller'))));
  app.get('/sessions/:id', async (c) => c.json(await runs.describeSession(c.get('client'), c.req.param('id'), c.get('caller'))));
  app.delete('/sessions/:id', async (c) => c.json(await runs.closeSession(c.get('client'), c.req.param('id'), c.get('caller'))));

  app.get('/status', (c) => c.json(service.status(c.get('client'), c.get('caller').agent)));

  const manual = new Hono<Env>();
  manual.use(async (c, next) => {
    if (!config.clients[c.get('client')]!.manual) return c.json({ error: 'this client cannot change the manual mode' }, 403);
    return next();
  });
  manual.post('/', async (c) => {
    const { reason } = parse(manualSchema, await optionalJson(c.req));
    await sessions.startManual(reason);
    return c.json(service.status(c.get('client'), c.get('caller').agent));
  });
  manual.delete('/', async (c) => {
    const { epoch, accounts } = parse(resumeSchema, await optionalJson(c.req));
    const own = config.clients[c.get('client')]!.accounts;
    if (!accounts.every((account) => own.includes(account))) throw new RequestError(400, 'accounts: unknown account');
    await sessions.resume(epoch, accounts);
    return c.json(service.status(c.get('client'), c.get('caller').agent));
  });
  app.route('/manual', manual);

  app.get('/recipes', (c) => c.json(service.recipes.list(c.get('client'))));
  app.get('/recipes/:name', (c) => c.json(service.recipes.get(c.get('client'), c.req.param('name'))));
  app.put('/recipes/:name', async (c) => c.json(service.recipes.put(c.get('client'), c.req.param('name'), await c.req.json())));

  app.notFound((c) => c.json({ error: 'not found' }, 404));
  app.onError((error, c) => {
    if (error instanceof StopError) return c.json({ status: 'refused', epoch: sessions.epoch, reason: error.reason, ...error.info }, 409);
    if (error instanceof RequestError) return c.json({ error: error.message }, error.status);
    if (error instanceof SyntaxError) return c.json({ error: 'the body is not valid JSON' }, 400);
    console.error(error);
    return c.json({ error: 'internal error' }, 500);
  });
  return app;
}

export interface RunningServer {
  url: string;
  close: () => Promise<void>;
}

export async function listen(service: Service, extend?: Extend, prove?: Prove): Promise<RunningServer> {
  const { host, port } = service.config.listen;
  assertListenHost(host);
  const { promise, resolve, reject } = Promise.withResolvers<AddressInfo>();
  // The port may only be known when it is already open, so a request may have to wait for it.
  const answer = promise.then((address) => createApp(service, address, extend, prove).fetch);
  answer.catch(() => {});
  const server: ServerType = serve({ fetch: async (request) => (await answer)(request), hostname: host, port }, resolve);
  server.once('error', reject);
  const address = await promise;
  return {
    url: `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        if ('closeAllConnections' in server) server.closeAllConnections();
      }),
  };
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new RequestError(400, firstIssue(parsed.error));
  return parsed.data;
}

async function optionalJson(request: { text(): Promise<string> }): Promise<unknown> {
  return JSON.parse((await request.text()) || '{}') as unknown;
}
