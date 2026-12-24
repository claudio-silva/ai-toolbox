import { describe, expect, it, vi } from 'vitest';
import { withBrowser, type Subject } from './support/harness.ts';
import { startMarket } from './support/market.ts';
import { FORMS, siteConfig } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
/** Clicks on Fechar if a target is visible. */
const when = (target: string) => JSON.parse(`{ "if": { "visible": "${target}" }, "then": [{ "click": "button:Fechar" }] }`) as Record<string, unknown>;
const pressed = () => t.wire.inputs('mousePressed').length;
const hits = () => t.inPage<string[]>('hits');

async function at(entry: string, overrides: Parameters<typeof t.start>[0] = { site: FORMS }) {
  const s: Subject = await t.start(overrides);
  const session = await s.open();
  const run = (steps: unknown[], extra: Record<string, unknown> = {}) => s.run(steps, { session, ...extra });
  expect(await run([{ open: entry }])).toMatchObject({ status: 'done' });
  t.wire.clear();
  return { s, run };
}
/** Waits, in the page, for the frame to be there. */
const frame = (src: string, style = 'width:600px;height:400px') =>
  t.inPage(`new Promise((resolve) => {
    const frame = Object.assign(document.createElement('iframe'), { src: ${JSON.stringify(src)}, id: 'zone', title: 'Zona', onload: () => resolve(1) });
    frame.style.cssText = ${JSON.stringify(style)};
    document.querySelector('main').append(frame);
  })`);

describe('zones of another origin', () => {
  it.each(['only this origin', 'both origins'])('are not read, and what is missing may be there (%s)', async (origins) => {
    const other = await startMarket();
    try {
      const site = { origins: origins === 'both origins' ? [t.market.url, other.url] : [t.market.url] };
      const { run } = await at('home', { site });
      await t.setPage('<button id="own">Fechar</button><section aria-label="Lista"><p>Nada</p></section>');
      await frame(`${other.url}/`);
      const missing = 'button:Pesquisar';
      expect(await run([{ click: missing }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'unsupported', acted: false } });
      expect(await run([{ click: missing, optional: true }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'unsupported' } });
      expect(await run([when(missing)])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'unsupported' } });
      for (const condition of [{ gone: missing }, { visible: missing }, { count: { target: missing, max: 0 } }, { any: [{ visible: missing }, { url: '*/x' }] }]) {
        expect(await run([{ expect: condition, timeoutMs: 0 }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'unsupported' } });
      }
      expect(pressed()).toBe(0);
      // Where that zone is not, an absence is certain.
      expect(await run([{ click: { role: 'button', name: 'Pesquisar', within: 'region:Lista' }, optional: true }, { expect: { gone: { role: 'button', within: 'region:Lista' } } }])).toMatchObject({ status: 'done' });
      expect(await run([{ expect: { any: [{ visible: missing }, { visible: 'button:Fechar' }] } }, { click: 'button:Fechar' }])).toMatchObject({ status: 'done' });
      expect(await hits()).toEqual(['own']);
    } finally {
      other.close();
    }
  });

  it('do not matter when nobody sees them, or when the configuration says so', async () => {
    const other = await startMarket();
    try {
      const { s, run } = await at('home', { site: { ignoredFrames: [other.url] } });
      await t.setPage('<p>Nada</p>');
      await frame(`${other.url}/`);
      expect(await run([{ click: 'button:Pesquisar', optional: true }])).toMatchObject({ status: 'done' });
      await t.stop(s);
      const again = await at('home');
      await t.setPage('<p>Nada</p>');
      await frame(`${other.url}/`, 'width:0;height:0;border:0');
      expect(await again.run([{ click: 'button:Pesquisar', optional: true }])).toMatchObject({ status: 'done' });
    } finally {
      other.close();
    }
  });
});

it('a CSS selector also reaches the frames of the same origin', async () => {
  const { run } = await at('home');
  await t.setPage('<p>Fora</p>');
  await frame('/');
  const result = await run([{ find: 'css:[role=search] button' }, { find: { css: 'button', within: 'css:#zone' } }]);
  expect(result.data!['1']).toEqual([expect.stringMatching(/^@e\d+ button "Pesquisar"/)]);
  expect((result.data!['2'] as string[]).join()).toContain('Pesquisar');
});

describe('what nobody can see is not a target', () => {
  it.each([
    ['the button', '<button id="b" style="opacity:0">Fechar</button>'],
    ['something around it', '<div style="opacity:0.01"><button id="b">Fechar</button></div>'],
  ])('%s is transparent', async (_, html) => {
    const { run } = await at('home');
    await t.setPage(html);
    expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'not_found', acted: false } });
    await t.inPage(`for (const element of document.querySelectorAll('main *')) element.style.opacity = '0.3'`);
    expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ status: 'done' });
    expect(await hits()).toEqual(['b']);
  });

  it('a native control under a drawing of the site is used by the drawing', async () => {
    const { run } = await at('new-listing');
    const hidden = 'opacity:0;width:24px;height:24px;margin:0';
    await t.setPage(`
      <label><input id="a" type="checkbox" style="${hidden}"><span>Entrega em mão</span></label>
      <div style="position:relative;width:200px;height:30px"><span style="position:absolute;inset:0">Usado</span>
        <select id="b" aria-label="Estado" style="opacity:0;position:absolute;inset:0;width:200px"><option>Novo</option><option>Usado</option></select></div>
      <input id="c" type="checkbox" aria-label="Isco" style="${hidden}">
      <div style="opacity:0"><label><input id="d" type="checkbox"> Outro isco</label></div>`);
    expect(await run([{ check: { 'Entrega em mão': true } }, { choose: { Estado: 'Usado' } }])).toMatchObject({ status: 'done' });
    for (const bait of ['Isco', 'Outro isco']) expect(await run([{ check: { [bait]: true } }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'not_found', acted: false } });
    expect(await t.inPage(`[$('a').checked, $('b').value, $('c').checked, $('d').checked]`)).toEqual([true, 'Usado', false, false]);
  });
});

it('something that only looks like an editor receives no key', async () => {
  const { run } = await at('new-listing');
  await t.setPage('<div id="b" role="textbox" contenteditable="false" tabindex="0" aria-label="Título">x</div>', `window.keys = 0; document.addEventListener('keydown', () => { keys += 1; });`);
  expect(await run([{ fill: { Título: 'ABC' } }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'unsupported', acted: false } });
  expect([pressed(), await t.inPage('keys')]).toEqual([0, 0]);
});

it('partial matches stay inside the container', async () => {
  const { run } = await at('home');
  await t.setPage('<article aria-label="ABC"><button>Fechar</button><button>Fechar já</button></article><article aria-label="DEF"><button>Fechar algo</button></article>');
  const { data } = await run([{ find: { name: 'Fechar', within: 'article:ABC' } }]);
  expect(data!['1']).toEqual([expect.stringContaining('button "Fechar", in article "ABC"'), expect.stringContaining('button "Fechar já", in article "ABC" (partial)')]);
});

describe('dragging', () => {
  const rules = [...siteConfig().rules!, { role: 'button', name: 'Pegar', class: 'navigation' as const }, { role: 'button', name: 'Largar aqui', class: 'navigation' as const }];
  const HTML = `<button id="from">Pegar</button><button id="to" style="position:fixed;left:60%;top:60%;width:100px;height:60px">Largar aqui</button>
    <button id="buy" style="position:fixed;left:20%;top:60%;width:100px;height:60px">Comprar</button>`;
  const SCRIPT = `window.dropped = []; document.addEventListener('mouseup', ({ target }) => dropped.push(target.id || target.tagName));`;

  it('to a target found by CSS', async () => {
    const { run } = await at('new-listing', { site: { rules } });
    await t.setPage(HTML, SCRIPT);
    expect(await run([{ drag: { from: 'button:Pegar', to: 'css:#to' } }])).toMatchObject({ status: 'done' });
    expect(await t.inPage('dropped')).toEqual(['to']);
  });

  it('to a point, only over something that is classified', async () => {
    const { run } = await at('new-listing', { site: { rules } });
    await t.setPage(HTML, SCRIPT);
    expect(await run([{ drag: { from: 'button:Pegar', to: { x: 0.63, y: 0.64 } } }])).toMatchObject({ status: 'done' });
    expect(await t.inPage('dropped')).toEqual(['to']);
    for (const to of [{ x: 0.23, y: 0.64 }, { x: 0.9, y: 0.9 }]) {
      expect(await run([{ drag: { from: 'button:Pegar', to } }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'unclassified', acted: false } });
    }
    expect(await t.inPage('dropped')).toEqual(['to']);
  });
});

it('the steps of an if are followed by its check, only when they run', async () => {
  const { run } = await at('home');
  await t.setPage('<button>Fechar</button>');
  const check = { expect: { visible: 'button:Nunca' }, timeoutMs: 0 };
  expect(await run([{ ...when('button:Outro'), ...check }])).toMatchObject({ status: 'done' });
  expect(await run([{ ...when('button:Fechar'), ...check }])).toMatchObject({ status: 'stopped', stoppedAt: { step: '1', reason: 'expect_failed' } });
});

it('what changes inside something that was added later is also noticed', async () => {
  const { run } = await at('home');
  await t.setPage('<section><p><button id="b">Antes</button></p></section>');
  expect(await run([{ find: 'button:Antes' }])).toMatchObject({ data: { 1: [expect.stringContaining('button "Antes"')] } });
  // Between the two, only the text of a button that was not there when the page opened.
  await t.inPage(`$('b').firstChild.data = 'Fechar'`);
  expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ status: 'done' });
  expect(await hits()).toEqual(['b']);
});

it('a target that is missing is looked for again, because the news of a change may still be on its way', async () => {
  const { run } = await at('home');
  await t.setPage('<button id="b">Antes</button>');
  await run([{ look: true }]);
  t.wire.mute = /^DOM\./;
  await t.inPage(`$('b').firstChild.data = 'Fechar'`);
  expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ status: 'done' });
  expect(await hits()).toEqual(['b']);
});

it('a target that was drawn again is looked for again, because the news of it may still be on its way', async () => {
  const { run } = await at('home');
  await t.setPage('<button id="old">Fechar</button>');
  await run([{ look: true }]);
  t.wire.mute = /^DOM\./;
  await t.inPage(`document.querySelector('main').innerHTML = '<button id="new">Fechar</button>'`);
  expect(await run([{ click: 'button:Fechar' }])).toMatchObject({ status: 'done' });
  expect(await hits()).toEqual(['new']);
});
