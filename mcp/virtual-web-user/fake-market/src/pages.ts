import { html, raw } from 'hono/html';
import type { Html, Render } from './presentation.ts';
import { CATEGORIES, CONDITIONS, DELIVERY, MAX_PHOTOS, SELLER } from './store.ts';
import type { Conversation, FeedItem, Listing, Market, Message, Order } from './store.ts';

export const euros = (cents: number) => `${(cents / 100).toFixed(2).replace('.', ',')} €`;
const date = (iso: string) =>
  new Intl.DateTimeFormat('pt-PT', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Lisbon' }).format(new Date(iso));
const when = (iso: string) => html`<time datetime="${iso}">${date(iso)}</time>`;
const STATUS = { active: 'Ativo', sold: 'Vendido', withdrawn: 'Removido' } as const;

export interface PageContext {
  render: Render;
  market: Market;
  loggedIn: boolean;
  cookiesAccepted: boolean;
  cookieName: string;
}

/** Client settings travel on `main`, so that client-side navigation picks them up with the content. */
function clientConfig(ctx: PageContext): string {
  const { render } = ctx;
  const { movingElement, redrawMs, restoreDrafts, linkButtons, autosave, dialog } = render.presentation;
  return JSON.stringify({
    moving: movingElement,
    redrawMs,
    restoreDrafts,
    linkButtons,
    autosave,
    dialog,
    cookie: ctx.cookieName,
    classes: Object.fromEntries(CLIENT_CLASSES.map((name) => [name, render.cls(name)])),
  });
}

const CLIENT_CLASSES =
  'actions badge button checks danger dialog error field grow input label listbox muted option price row secondary thumb thumbitem thumbs'.split(' ');

/** A button, or a link that the page uses as one. */
function trigger(ctx: PageContext, text: string, href: string, names: string[], attributes: string): Html {
  const { render } = ctx;
  return render.presentation.linkButtons
    ? html`<a class="${render.cls(...names)}" href="${href}" ${raw(attributes)}>${text}</a>`
    : html`<button type="${attributes.includes('data-submit') ? 'submit' : 'button'}" class="${render.cls(...names)}" ${raw(attributes)}>${text}</button>`;
}

function document(title: string, variant: number | null, body: Html): Html {
  return html`<!doctype html>
<html lang="pt-PT">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Trocaí</title>
<link rel="stylesheet" href="/static/estilo.css?v=${variant ?? 'base'}">
<link rel="icon" href="data:,">
</head>
${body}
</html>`;
}

export function layout(ctx: PageContext, title: string, content: Html | Html[], script = 'app.js'): Html {
  const { render, loggedIn } = ctx;
  const link = (href: string, text: string, client: boolean) =>
    html`<a class="${render.cls('navlink')}" href="${href}" ${client ? raw('data-nav="client"') : ''}>${text}</a>`;
  const banner =
    render.presentation.cookieBanner && !ctx.cookiesAccepted
      ? html`<section class="${render.cls('cookies')}" aria-label="Aviso de cookies" data-js="cookies">
<h2>A sua privacidade</h2>
<p>Usamos cookies para manter a sessão iniciada e perceber como o site é usado.</p>
<div class="${render.cls('actions')}">
<button type="button" class="${render.cls('button')}" data-cookies="all">Aceitar cookies</button>
<button type="button" class="${render.cls('button', 'secondary')}" data-cookies="necessary">Só os necessários</button>
</div></section>`
      : '';
  return document(
    title,
    render.presentation.variant,
    html`<body data-app>
<header class="${render.cls('topbar')}">
<nav aria-label="Principal">${render.box('topbar-inner', [
      html`<a class="${render.cls('brand')}" href="/">Trocaí</a>`,
      link('/feed', 'Novidades', render.presentation.singlePage),
      link('/os-meus-anuncios', 'Os meus anúncios', true),
      link('/mensagens', 'Mensagens', true),
      link('/encomendas', 'Encomendas', true),
      link('/anuncios/novo', 'Vender', render.presentation.singlePage),
      loggedIn ? html`<span class="${render.cls('muted')}" data-account>${SELLER.name}</span>` : html``,
      loggedIn
        ? html`<form method="post" action="/sair"><button class="${render.cls('button', 'secondary')}">Terminar sessão</button></form>`
        : link('/entrar', 'Entrar', false),
    ])}</nav>
</header>
<main class="${render.cls('page')}" data-cfg="${clientConfig(ctx)}">${content}</main>
${banner}
<script type="module" src="/static/${script}"></script>
</body>`,
  );
}

/** The row of buttons around a primary action, with the optional covering layer. */
function actions(ctx: PageContext, content: Html | Html[]): Html {
  const { render } = ctx;
  const cover = render.presentation.overlay
    ? html`<div class="${render.cls('cover')}" data-cover><span data-decoy="camada">Receba alertas de preço no telemóvel!</span>
<button type="button" class="${render.cls('button', 'secondary')}" data-close-cover>Fechar</button></div>`
    : html``;
  return render.box('actions', [...(Array.isArray(content) ? content : [content]), cover]);
}

/** A second block with the same labels as the real controls; its buttons only record a decoy click. */
function shortcuts(ctx: PageContext, labels: string[]): Html {
  const { render } = ctx;
  if (!render.presentation.duplicateLabels) return html``;
  return html`<aside class="${render.cls('shortcuts')}" aria-label="Atalhos">${labels.map(
    (label) => html`<button type="button" class="${render.cls('button', 'secondary')}" data-decoy="${label}">${label}</button> `,
  )}</aside>`;
}

function card(ctx: PageContext, listing: Listing): Html {
  const { render } = ctx;
  const heading = render.id(`t-${listing.id}`);
  return html`<article aria-labelledby="${heading}">${render.box('card', [
    html`<img class="${render.cls('cardphoto')}" src="/fotografias/${listing.photoIds[0]}" alt="Fotografia de ${listing.title}">`,
    html`<h3 id="${heading}"><a href="/anuncios/${listing.id}" data-nav="client">${listing.title}</a></h3>`,
    html`<p class="${render.cls('price')}">${euros(listing.priceCents)}</p>`,
    html`<p class="${render.cls('muted')}">${listing.condition} · ${listing.category}</p>`,
  ])}</article>`;
}

function searchForm(ctx: PageContext, query: string): Html {
  const { render } = ctx;
  return html`<form role="search" action="/pesquisa" method="get" class="${render.cls('searchform')}">
<input class="${render.cls('input')}" type="search" name="q" aria-label="Pesquisar artigos" placeholder="O que procura?" value="${query}">
<button class="${render.cls('button', 'secondary')}">Pesquisar</button></form>`;
}

export function homePage(ctx: PageContext, query: string | null): Html {
  const { render, market } = ctx;
  const needle = (query ?? '').toLocaleLowerCase('pt');
  const found = [...market.listings.values()]
    .filter((l) => l.status === 'active' && `${l.title} ${l.description}`.toLocaleLowerCase('pt').includes(needle))
    .toReversed();
  const searching = query !== null;
  return layout(ctx, searching ? 'Pesquisa' : 'Comprar e vender em segunda mão', [
    render.box('hero', [
      html`<h1>${searching ? 'Resultados da pesquisa' : 'Compre e venda em segunda mão'}</h1>`,
      searchForm(ctx, query ?? ''),
    ]),
    html`<h2>${searching ? `${found.length} ${found.length === 1 ? 'artigo' : 'artigos'}` : 'Publicados recentemente'}</h2>`,
    found.length
      ? render.box('grid', found.map((l) => card(ctx, l)))
      : html`<p>Não encontrámos artigos. Experimente outras palavras.</p>`,
  ]);
}

export function loginPage(ctx: PageContext, next: string, error = ''): Html {
  const { render } = ctx;
  return layout(ctx, 'Entrar', [
    render.box('panel', [
      html`<h1>Entrar na sua conta</h1>`,
      error ? html`<p role="alert" class="${render.cls('error')}">${error}</p>` : html``,
      html`<form method="post" action="/entrar">
<input type="hidden" name="next" value="${next}">
${render.box('field', html`<label class="${render.cls('label')}" for="${render.id('email')}">Email</label><input class="${render.cls('input')}" id="${render.id('email')}" name="email" type="email" autocomplete="username" required>`)}
${render.box('field', html`<label class="${render.cls('label')}" for="${render.id('password')}">Palavra-passe</label><input class="${render.cls('input')}" id="${render.id('password')}" name="password" type="password" autocomplete="current-password" required>`)}
${actions(ctx, html`<button class="${render.cls('button')}" data-primary>Iniciar sessão</button>`)}
</form>`,
      shortcuts(ctx, ['Iniciar sessão']),
      html`<p class="${render.cls('muted')}">Conta de demonstração: ${SELLER.email}, palavra-passe ${SELLER.password}.</p>`,
    ]),
  ]);
}

/** What the client draws, in the single-page variant, for one of the seller's listings. */
const listingRow = (l: Listing) => ({ id: l.id, title: l.title, price: euros(l.priceCents), status: STATUS[l.status], active: l.status === 'active', photo: l.photoIds[0] ?? null });

const listingCount = (total: number) => `${total} ${total === 1 ? 'anúncio' : 'anúncios'}`;

export const listingRows = (market: Market) => [...market.listings.values()].toReversed().map(listingRow);

export function listingArticles(ctx: PageContext): Html[] {
  const { render, market } = ctx;
  const listings = [...market.listings.values()].toReversed();
  return listings.map((listing) => {
    const heading = render.id(`t-${listing.id}`);
    return html`<article aria-labelledby="${heading}" data-listing="${listing.id}">${render.box('row', [
      html`<img class="${render.cls('thumb')}" src="/fotografias/${listing.photoIds[0]}" alt="">`,
      render.box('grow', html`<h2 id="${heading}"><a href="/anuncios/${listing.id}" data-nav="client">${listing.title}</a></h2>
<p><span class="${render.cls('price')}">${euros(listing.priceCents)}</span> <span class="${render.cls('badge')}" data-status>${STATUS[listing.status]}</span></p>`),
      listing.status === 'active'
        ? actions(ctx, [
            html`<button type="button" class="${render.cls('button', 'secondary')}" data-href="/anuncios/${listing.id}/editar">Editar</button>`,
            trigger(ctx, 'Remover', `/anuncios/${listing.id}`, ['button', 'danger'], `data-remove="${listing.id}" data-primary`),
          ])
        : html``,
    ])}</article>`;
  });
}

export function myListingsPage(ctx: PageContext): Html {
  const { render, market } = ctx;
  if (render.presentation.singlePage) {
    return layout(ctx, 'Os meus anúncios', html`<h1>Os meus anúncios</h1><div data-js="app-listings" data-props="${JSON.stringify({ rows: listingRows(market) })}"></div>`);
  }
  const rows = listingArticles(ctx);
  return layout(ctx, 'Os meus anúncios', [
    html`<h1>Os meus anúncios</h1>`,
    html`<p class="${render.cls('muted')}" data-total>${listingCount(rows.length)}</p>`,
    html`<div data-errors></div>`,
    html`<div data-rows>${rows.length ? rows : html`<p>Ainda não tem anúncios.</p>`}</div>`,
    shortcuts(ctx, ['Editar', 'Remover']),
    html`<dialog class="${render.cls('dialog')}" aria-labelledby="${render.id('confirm')}" data-js="confirm">
<h2 id="${render.id('confirm')}">Remover anúncio?</h2>
<p>O anúncio «<span data-confirm-title></span>» deixa de estar visível.</p>
<p class="${render.cls('muted')}" data-confirm-reference></p>
${render.box('actions', [
  html`<button type="button" class="${render.cls('button', 'secondary')}" data-cancel>Cancelar</button>`,
  trigger(ctx, 'Confirmar remoção', '/os-meus-anuncios', ['button', 'danger'], 'data-confirm'),
])}</dialog>`,
  ]);
}

export function photoItem(render: Render, photoId: string): Html {
  return html`<li class="${render.cls('thumbitem')}" data-photo="${photoId}">
<img class="${render.cls('thumb')}" src="/fotografias/${photoId}" alt="Miniatura da fotografia">
<button type="button" class="${render.cls('handle')}" data-handle>⠿</button>
<button type="button" class="${render.cls('button', 'secondary')}" data-remove-photo>Retirar fotografia</button></li>`;
}

const check = (name: string, text: string, checked: boolean) =>
  html`<label><input type="checkbox" name="${name}" ${checked ? raw('checked') : ''}> ${text}</label>`;

export function listingFormPage(ctx: PageContext, listing: Listing | null): Html {
  const { render } = ctx;
  const field = (name: string, content: Html) =>
    render.box('field', [content, html`<div data-error-for="${name}"></div>`]);
  const label = (name: string, text: string) =>
    html`<label class="${render.cls('label')}" for="${render.id(name)}">${text}</label>`;
  const submit = listing ? 'Guardar alterações' : 'Publicar';
  const price = listing ? (listing.priceCents / 100).toFixed(2).replace('.', ',').replace(',00', '') : '';
  const heading = html`<h1>${listing ? 'Editar anúncio' : 'Vender um artigo'}</h1>${listing ? html`<p class="${render.cls('muted')}">Referência: <span data-reference>${listing.id}</span></p>` : ''}`;
  if (render.presentation.singlePage) {
    const values = listing && { ...listing, price };
    const props = JSON.stringify({ action: listing ? `/api/anuncios/${listing.id}` : '/api/anuncios', submit, values, categories: CATEGORIES, conditions: CONDITIONS, delivery: DELIVERY });
    return layout(ctx, listing ? 'Editar anúncio' : 'Novo anúncio', render.box('panel', [heading, html`<div data-js="app-form" data-props="${props}"></div>`]));
  }
  return layout(ctx, listing ? 'Editar anúncio' : 'Novo anúncio', [
    render.box('panel', [
      heading,
      html`<div data-errors></div>`,
      html`<form novalidate data-js="listing-form" data-action="${listing ? `/api/anuncios/${listing.id}` : '/api/anuncios'}" data-navigation="${listing ? 'full' : 'client'}">
${field('photos', html`<span class="${render.cls('label')}">Fotografias (até ${MAX_PHOTOS})</span>
<button type="button" class="${render.cls('button', 'secondary')}" data-pick>Carregar fotografias</button>
<input type="file" data-files multiple hidden accept="image/*" aria-label="Ficheiros de fotografia">
<ul class="${render.cls('thumbs')}" aria-label="Fotografias carregadas" data-thumbs>${listing?.photoIds.map((id) => photoItem(render, id)) ?? []}</ul>
<p role="status" class="${render.cls('muted')}" data-order></p>`)}
${field('title', html`${label('title', 'Título')}<input class="${render.cls('input')}" id="${render.id('title')}" name="title" maxlength="80" value="${listing?.title ?? ''}">`)}
${field('description', html`${label('description', 'Descrição')}<textarea class="${render.cls('input')}" id="${render.id('description')}" name="description" rows="6">${listing?.description ?? ''}</textarea>`)}
${field('price', html`${label('price', 'Preço (€)')}<input class="${render.cls('input')}" id="${render.id('price')}" name="price" inputmode="decimal" value="${price}">`)}
${field('category', html`<span class="${render.cls('label')}" id="${render.id('category-label')}">Categoria</span>
<button type="button" class="${render.cls('input')}" role="combobox" aria-expanded="false" aria-haspopup="listbox" aria-labelledby="${render.id('category-label')}" data-js="combobox" data-options="${JSON.stringify(CATEGORIES)}">${listing?.category ?? 'Escolher'}</button>
<input type="hidden" name="category" value="${listing?.category ?? ''}">`)}
${field('condition', html`${label('condition', 'Estado')}<select class="${render.cls('input')}" id="${render.id('condition')}" name="condition">
<option value="">Escolher</option>${CONDITIONS.map((c) => html`<option ${listing?.condition === c ? raw('selected') : ''}>${c}</option>`)}</select>`)}
${field('delivery', html`<fieldset class="${render.cls('checks')}"><legend>Venda e entrega</legend>
${check('acceptsOffers', 'Aceito propostas', listing?.acceptsOffers ?? false)}
${check('shipping', DELIVERY.shipping, listing?.shipping ?? false)}
${check('pickup', DELIVERY.pickup, listing?.pickup ?? false)}</fieldset>`)}
${actions(ctx, trigger(ctx, submit, '/os-meus-anuncios', ['button'], 'data-submit data-primary'))}
</form>`,
      shortcuts(ctx, [submit]),
    ]),
  ]);
}

/** A menu that opens while the pointer is over it. */
function optionsMenu(ctx: PageContext, listing: Listing): Html {
  const { render } = ctx;
  return html`<div class="${render.cls('menubox')}" data-js="hover-menu">
<button type="button" class="${render.cls('button', 'secondary')}" aria-haspopup="menu" aria-expanded="false">Mais opções</button>
<ul role="menu" class="${render.cls('menu')}" aria-label="Opções do anúncio" hidden>
<li role="menuitem" tabindex="-1" class="${render.cls('option')}" data-href="/anuncios/${listing.id}/editar">Alterar anúncio</li>
<li role="menuitem" tabindex="-1" class="${render.cls('option')}" data-href="/os-meus-anuncios">Ver todos os anúncios</li></ul></div>`;
}

const detail = (name: string, label: string, value: Html | string) => html`<div><dt>${label}</dt><dd data-field="${name}">${value}</dd></div>`;
const yes = (value: boolean) => (value ? 'Sim' : 'Não');

export function listingPage(ctx: PageContext, listing: Listing): Html {
  const { render } = ctx;
  if (listing.status === 'withdrawn') {
    return layout(ctx, 'Anúncio removido', html`<h1>Anúncio removido</h1><p>Este anúncio já não está disponível.</p>`);
  }
  const delivery = [listing.shipping && DELIVERY.shipping, listing.pickup && DELIVERY.pickup].filter(Boolean).join(' · ');
  return layout(ctx, listing.title, [
    html`<h1 data-field="title">${listing.title}</h1>`,
    listing.status === 'sold' ? html`<p><span class="${render.cls('badge')}">Vendido</span></p>` : html``,
    render.box('gallery', listing.photoIds.map((id) => html`<img data-gallery src="/fotografias/${id}" alt="Fotografia de ${listing.title}">`)),
    html`<p class="${render.cls('price')}" data-field="price">${euros(listing.priceCents)}</p>`,
    html`<p class="${render.cls('muted')}">${listing.condition} · ${listing.category} · ${delivery}${listing.acceptsOffers ? ' · Aceita propostas' : ''}</p>`,
    render.box('panel', [html`<h2>Descrição</h2>`, html`<p class="${render.cls('description')}" data-field="description">${listing.description}</p>`]),
    html`<dl>${[
      html`<div><dt>Referência</dt><dd data-reference>${listing.id}</dd></div>`,
      detail('category', 'Categoria', listing.category),
      detail('condition', 'Estado', listing.condition),
      detail('shipping', DELIVERY.shipping, yes(listing.shipping)),
      detail('pickup', DELIVERY.pickup, yes(listing.pickup)),
      detail('offers', 'Aceita propostas', yes(listing.acceptsOffers)),
    ]}</dl>`,
    ctx.loggedIn && listing.status === 'active' ? optionsMenu(ctx, listing) : html``,
    ctx.loggedIn && listing.status === 'active'
      ? html`<p>${actions(ctx, html`<button type="button" class="${render.cls('button', 'secondary')}" data-href="/anuncios/${listing.id}/editar" data-primary>Editar</button>`)}</p>`
      : html``,
    ctx.loggedIn && listing.status === 'active' ? shortcuts(ctx, ['Editar']) : html``,
  ]);
}

export function bubble(render: Render, message: Message, buyer: string): Html {
  return html`<li class="${render.cls('bubble', ...(message.from === 'seller' ? ['mine'] : []))}" data-message="${message.id}" data-from="${message.from}">
<span class="${render.cls('muted')}">${message.from === 'seller' ? 'Você' : buyer} · ${when(message.at)}</span>
<div class="${render.cls('description')}" data-text>${message.text}</div></li>`;
}

export function messagesPage(ctx: PageContext, conversation: Conversation | null): Html {
  const { render, market } = ctx;
  const all = [...market.conversations.values()].toReversed();
  const list = all.map((c) => {
    const last = c.messages.at(-1);
    return html`<li>${render.box('row', [
      render.box('grow', html`<a href="/mensagens/${c.id}" data-nav="client">${c.buyer}: ${market.getListing(c.listingId).title}</a>
<p class="${render.cls('muted')}">${last?.text.slice(0, 90) ?? ''}</p>`),
    ])}</li>`;
  });
  const field = (id: string) =>
    render.presentation.singlePage
      ? html`<div data-js="app-message" data-props="${JSON.stringify({ action: `/api/mensagens/${id}`, page: `/mensagens/${id}` })}"></div>`
      : html`<form data-js="message-form" data-action="/api/mensagens/${id}">
${render.box('field', html`<label class="${render.cls('label')}" for="${render.id('message')}">Mensagem</label><textarea class="${render.cls('input')}" id="${render.id('message')}" name="text" rows="3"></textarea>`)}
${actions(ctx, trigger(ctx, 'Enviar', `/mensagens/${id}`, ['button'], 'data-submit data-primary'))}
</form>`;
  const thread = conversation
    ? html`<section aria-label="Conversa com ${conversation.buyer}">
<h2>${conversation.buyer} sobre <a href="/anuncios/${conversation.listingId}" data-nav="client">${market.getListing(conversation.listingId).title}</a></h2>
<p class="${render.cls('muted')}">Referência: <span data-reference>${conversation.id}</span></p>
<ul class="${render.cls('thumbs')}" style="flex-direction:column" data-thread>${conversation.messages.map((m) => bubble(render, m, conversation.buyer))}</ul>
<div data-errors></div>
${field(conversation.id)}${shortcuts(ctx, ['Enviar'])}</section>`
    : html``;
  return layout(ctx, 'Mensagens', [
    html`<h1>Mensagens</h1>`,
    list.length ? html`<ul aria-label="Conversas" style="list-style:none;padding:0">${list}</ul>` : html`<p>Não tem mensagens.</p>`,
    thread,
  ]);
}

export function ordersPage(ctx: PageContext, error = ''): Html {
  const { render, market } = ctx;
  const row = (order: Order) => {
    const listing = market.getListing(order.listingId);
    const heading = render.id(`o-${order.id}`);
    return html`<article aria-labelledby="${heading}">${render.box('row', [
      html`<img class="${render.cls('thumb')}" src="/fotografias/${listing.photoIds[0]}" alt="">`,
      render.box('grow', html`<h2 id="${heading}">${listing.title}</h2>
<p>Comprador: ${order.buyer} · ${euros(order.priceCents)} · ${when(order.at)}</p>
<p><span class="${render.cls('badge')}">${order.status === 'shipped' ? 'Enviada' : 'A aguardar envio'}</span></p>`),
      order.status === 'shipped'
        ? html``
        : html`<form method="post" action="/encomendas/${order.id}/enviar">${actions(ctx, html`<button class="${render.cls('button')}" data-primary>Marcar como enviada</button>`)}</form>`,
    ])}</article>`;
  };
  const rows = [...market.orders.values()].toReversed().map(row);
  return layout(ctx, 'Encomendas', [
    html`<h1>Encomendas</h1>`,
    error ? html`<p role="alert" class="${render.cls('error')}">${error}</p>` : html``,
    ...(rows.length ? rows : [html`<p>Ainda não vendeu nenhum artigo.</p>`]),
    shortcuts(ctx, ['Marcar como enviada']),
  ]);
}

export function feedItems(render: Render, items: FeedItem[]): Html[] {
  return items.map((item) => {
    const heading = render.id(`p-${item.id}`);
    return html`<article aria-labelledby="${heading}">${render.box('card', [
      html`<h2 id="${heading}">${item.title}</h2>`,
      html`<p class="${render.cls('muted')}"><a href="/utilizadores/${item.author}">${item.author}</a> · <a href="/publicacoes/${item.id}">${when(item.at)}</a></p>`,
      html`<p>${item.text}</p>`,
      html`<p class="${render.cls('price')}">${euros(item.priceCents)}</p>`,
    ])}</article>`;
  });
}

export function feedPage(ctx: PageContext, items: FeedItem[], next: number | null): Html {
  const { render } = ctx;
  return layout(ctx, 'Novidades', [
    html`<h1>Novidades</h1>`,
    render.box('feedlist', [
      html`<div data-feed>${feedItems(render, items)}</div>`,
      html`<p data-js="feed" data-next="${next ?? ''}" class="${render.cls('muted')}">${next === null ? 'Não há mais publicações.' : 'A carregar mais publicações…'}</p>`,
    ]),
  ]);
}

export function messagePage(ctx: PageContext, title: string, text: string): Html {
  return layout(ctx, title, html`<h1>${title}</h1><p role="alert">${text}</p>`);
}

export function challengePage(render: Render): Html {
  return document(
    'Verificação de segurança',
    render.presentation.variant,
    html`<body data-challenge>
<main>${render.box('challenge', [
      html`<h1>Confirme que é uma pessoa</h1>`,
      html`<p>Detetámos atividade invulgar. Conclua a verificação para continuar.</p>`,
      html`<p><label><input type="checkbox"> Não sou um robô</label></p>`,
      html`<p class="${render.cls('muted')}">Referência: VRF-4821</p>`,
    ])}</main>
</body>`,
  );
}

export function instrumentedPage(ctx: PageContext): Html {
  const { render } = ctx;
  return layout(
    ctx,
    'Página instrumentada',
    [
      html`<h1>Página instrumentada</h1>`,
      html`<p>Os eventos de rato, teclado, roda, foco e colagem são registados. <output data-count>0</output> eventos.</p>`,
      render.box('panel', [
        render.box('field', html`<label class="${render.cls('label')}" for="${render.id('text')}">Texto livre</label><input class="${render.cls('input')}" id="${render.id('text')}">`),
        render.box('field', html`<label class="${render.cls('label')}" for="${render.id('long')}">Notas</label><textarea class="${render.cls('input')}" id="${render.id('long')}" rows="3"></textarea>`),
        render.box('field', html`<label><input type="checkbox"> Caixa de teste</label>`),
        render.box('field', html`<button type="button" class="${render.cls('button')}">Botão de teste</button>`),
        html`<div class="${render.cls('playground')}" tabindex="0" aria-label="Zona com deslocamento">${Array.from({ length: 30 }, (_, i) => html`<p>Linha ${i + 1}</p>`)}</div>`,
      ]),
      html`<div style="height:1200px" aria-hidden="true"></div>`,
    ],
    'instrumentada.js',
  );
}
