import { describe, expect, it, vi } from 'vitest';
import { withBrowser, type Subject } from './support/harness.ts';
import { FORMS, siteConfig } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const pressed = () => t.wire.inputs('mousePressed').length;
const hits = () => t.inPage<string[]>('hits');

/** A session with a page already open, and its runs. */
async function at(entry: string, mode: 'read' | 'write' = 'write', overrides: Parameters<typeof t.start>[0] = { site: FORMS }) {
  const s: Subject = await t.start(overrides);
  const session = await s.open({ mode });
  const run = (steps: unknown[], extra: Record<string, unknown> = {}) => s.run(steps, { session, ...extra });
  expect(await run([{ open: entry }])).toMatchObject({ status: 'done' });
  t.wire.clear();
  return { s, run };
}

describe('one decision, made again right before pressing', () => {
  it('a second button that appears during the movement', async () => {
    const { run } = await at('home', 'read');
    await t.setPage('<button id="a">Fechar</button>', `$('a').onmouseenter = () => { $('a').onmouseenter = null; $('a').insertAdjacentHTML('afterend', '<button>Fechar</button>'); };`);
    expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ stoppedAt: { reason: 'ambiguous', candidates: [expect.anything(), expect.anything()] } });
    expect(pressed()).toBe(0);
  });

  it('a button that only decorates itself is still clicked', async () => {
    const { run } = await at('home', 'read');
    await t.setPage('<button id="a">Fechar</button>', `$('a').onmouseenter = () => { $('a').className = 'over'; $('a').dataset.state = 'hover'; };`);
    expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ status: 'done' });
    expect(await hits()).toEqual(['a']);
  });

  it('a page that never stops changing', async () => {
    const { run } = await at('home', 'read');
    await t.setPage('<button id="a">Fechar</button><p id="p"></p>', `setInterval(() => $('p').setAttribute('data-n', Math.random()), 1);`);
    expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ status: 'stopped', stoppedAt: { acted: false } });
    expect(pressed()).toBe(0);
  });
});

describe('the focus is confirmed before every key', () => {
  it('a field that gives the focus to another one', async () => {
    const { run } = await at('new-listing');
    await t.setPage('<input id="x" aria-label="Título"><input id="y" aria-label="Outro">', `$('x').oninput = () => $('y').focus();`);
    expect(await run([{ fill: { Título: 'Olá, 45 € 🙂' } }])).toMatchObject({ stoppedAt: { reason: 'moved', acted: true } });
    expect(await t.inPage(`[document.getElementById('x').value, document.getElementById('y').value]`)).toEqual(['O', '']);
  });

  it.each(['e.focus()', `document.querySelector('[name=title]').focus()`])('a native list that does not open gets no keys (%s)', async (focus) => {
    const { run } = await at('new-listing');
    expect(await run([{ fill: { 'Preço (€)': '61' } }])).toMatchObject({ status: 'done' });
    await t.inPage(`{ const e = document.querySelector('[name=condition]'); e.addEventListener('mousedown', (event) => { event.preventDefault(); ${focus}; }); }`);
    t.wire.clear();
    expect(await run([{ choose: { Estado: 'Novo' } }])).toMatchObject({ stoppedAt: { reason: 'unsupported' } });
    expect(t.wire.inputs('keyDown').length + t.wire.inputs('rawKeyDown').length).toBe(0);
  });
});

const lists = (relation: string) => `<button type="button" role="combobox" aria-label="Categoria" ${relation} aria-expanded="false" id="b">Escolher</button>
    <div role="listbox" id="owned" hidden><div role="option">Som</div></div><div role="listbox" id="alien" hidden><div id="wrong" role="option">Áudio</div></div>`;

describe('an option belongs to the list of its control', () => {
  const open = `$('b').onclick = () => { $('b').setAttribute('aria-expanded', 'true'); $('owned').hidden = $('alien').hidden = false; };`;

  it('the option of another list is not clicked', async () => {
    const { run } = await at('new-listing');
    await t.setPage(lists('aria-controls="owned"'), open);
    expect(await run([{ choose: { Categoria: 'Áudio' } }])).toMatchObject({ stoppedAt: { reason: 'not_found', suggestions: ['"Som"'] } });
    expect(await hits()).toEqual(['b']);
  });

  it('two lists that could be the one', async () => {
    const { run } = await at('new-listing');
    await t.setPage(lists(''), open);
    expect(await run([{ choose: { Categoria: 'Áudio' } }])).toMatchObject({ stoppedAt: { reason: 'unsupported' } });
    expect(await hits()).toEqual(['b']);
  });
});

describe('what a click does decides its class', () => {
  it('a submit button cannot borrow the rule of another one', async () => {
    const { id } = await t.market.control<{ id: string }>('POST', '/messages', { listingId: 'a1001', buyer: 'Cliente', text: 'Olá' });
    const { run } = await at('messages', 'read');
    expect(await run([{ open: { css: `a[href="/mensagens/${id}"]` } }])).toMatchObject({ status: 'done' });
    await t.inPage(`document.querySelector('textarea').value = 'teste'; document.querySelector('form [data-primary]').setAttribute('aria-label', 'Fechar')`);
    t.wire.clear();
    expect(await run([{ look: true }, { click: 'button:Fechar' }])).toMatchObject({ stoppedAt: { step: '2', reason: 'unclassified', acted: false } });
    expect(pressed()).toBe(0);
    expect((await t.market.counts()).message).toBe(0);
  });

  it.each([
    ['a label of the button', `{ const b = document.querySelector('form [data-primary]'); b.id = 'go'; b.insertAdjacentHTML('beforebegin', '<label for="go">Continuar</label>'); }`, 'css:label[for=go]'],
    ['text inside a label', `{ const b = document.querySelector('form [data-primary]'); b.id = 'go'; b.insertAdjacentHTML('beforebegin', '<label for="go"><span id="s">Continuar</span></label>'); }`, 'css:#s'],
    ['another ARIA role', `document.querySelector('form [data-primary]').setAttribute('role', 'switch')`, 'css:form [data-primary]'],
    ['no role at all', `document.querySelector('form [data-primary]').setAttribute('aria-hidden', 'true')`, 'css:form [data-primary]'],
  ])('%s does not publish', async (_, script, target) => {
    const { run } = await at('new-listing');
    await t.inPage(script);
    t.wire.clear();
    expect(await run([{ click: target }])).toMatchObject({ stoppedAt: { reason: expect.stringMatching(/^(unclassified|forbidden)$/), acted: false } });
    expect(pressed()).toBe(0);
    expect((await t.market.counts()).publish).toBe(0);
  });

  it('a role made by the site gives no class by itself', async () => {
    const { run } = await at('new-listing', 'write', { site: { rules: [{ role: 'checkbox', name: 'Normal', class: 'navigation' }] } });
    await t.setPage('<div role="checkbox" aria-checked="false" tabindex="0" id="d">Aceito</div><button type="button" role="switch" aria-checked="false" id="s">Ativo</button><label><input type="checkbox" id="c"> Normal</label>');
    expect(await run([{ check: { Aceito: true } }])).toMatchObject({ stoppedAt: { reason: 'unclassified' } });
    expect(await run([{ check: { Ativo: true } }])).toMatchObject({ stoppedAt: { reason: 'unclassified' } });
    expect(await run([{ check: { Normal: true } }])).toMatchObject({ status: 'done' });
    expect(await hits()).toEqual(['c']);
  });

  it('a rule for a submission is only for its form', async () => {
    const { run } = await at('home', 'read');
    await t.inPage(`document.querySelector('[role=search]').action = '/sair'`);
    expect(await run([{ click: 'button:Pesquisar' }])).toMatchObject({ stoppedAt: { reason: 'unclassified', acted: false } });
    await t.inPage(`{ const f = document.querySelector('[role=search]'); f.action = '/pesquisa'; f.method = 'post'; }`);
    expect(await run([{ click: 'button:Pesquisar' }])).toMatchObject({ stoppedAt: { reason: 'unclassified', acted: false } });
    await t.inPage(`document.querySelector('[role=search]').method = 'get'`);
    expect(await run([{ click: 'button:Pesquisar' }])).toMatchObject({ status: 'done', page: { url: expect.stringContaining('/pesquisa') } });
  });

  it('an address has the strictest class of the links that showed it', async () => {
    const { s, run } = await at('home', 'read', { site: { rules: [{ role: 'link', name: 'Mensagens', class: 'forbidden' }] } });
    expect(await run([{ open: 'link:Mensagens' }])).toMatchObject({ stoppedAt: { reason: 'forbidden' } });
    expect(await run([{ open: '/mensagens' }])).toMatchObject({ stoppedAt: { reason: 'forbidden', acted: false } });
    expect(s.log('action').at(-1)).toMatchObject({ type: 'open', step: '1', entry: 'home' });
  });

  it('a link is opened by its address, and never clicked', async () => {
    const { run } = await at('home', 'read', { site: { rules: [...siteConfig().rules!, { role: 'link', name: 'Apagar tudo', class: 'forbidden' }] } });
    // The site could do something else in the click, or open another tab.
    await t.setPage('<a id="a" target="_blank" href="/feed">Abrir</a><a target="_blank" href="/pesquisa">Apagar tudo</a><a href="/anuncios/a1001/editar">Editar</a><a href="http://localhost:1/">Fora</a>', `$('a').onclick = (event) => { event.preventDefault(); document.title = 'clicada'; };`);
    expect(await run([{ click: 'link:Abrir' }])).toMatchObject({ stoppedAt: { reason: 'forbidden', acted: false } });
    expect(await run([{ open: 'link:Apagar tudo' }])).toMatchObject({ stoppedAt: { reason: 'forbidden', acted: false } });
    expect(await run([{ open: 'link:Editar' }])).toMatchObject({ stoppedAt: { reason: 'unclassified', acted: false } });
    expect(await run([{ open: 'link:Fora' }])).toMatchObject({ stoppedAt: { reason: 'forbidden', acted: false } });
    expect(await run([{ open: 'link:Abrir' }])).toMatchObject({ status: 'done', page: { url: expect.stringMatching(/\/feed$/) } });
    expect(pressed()).toBe(0);
  });

  it('going back obeys the same rules as opening', async () => {
    const { run } = await at('home', 'read');
    await t.inPage(`history.pushState({}, '', '/anuncios/a1001/editar'); history.pushState({}, '', '/feed')`);
    expect(await run([{ back: true }])).toMatchObject({ stoppedAt: { reason: 'unclassified', acted: false } });
  });

  it('an address is only known with its fragment', async () => {
    const { run } = await at('home', 'read');
    expect(await run([{ open: '/feed#nao-visto' }])).toMatchObject({ stoppedAt: { reason: 'forbidden', acted: false } });
    expect(await run([{ open: '/feed' }])).toMatchObject({ status: 'done' });
  });

  it('text identifies a button only when it is all of it', async () => {
    const { run } = await at('home', 'read', { site: { rules: [{ role: 'button', name: 'Publicar e destacar', class: 'navigation' }] } });
    await t.setPage('<button type="button"><span>Publicar</span> e destacar</button>');
    expect(await run([{ click: { role: 'button', text: 'Publicar' } }])).toMatchObject({ stoppedAt: { reason: 'not_found' } });
    expect(await run([{ click: { role: 'button', text: 'Publicar e destacar' } }])).toMatchObject({ status: 'done' });
  });
});
