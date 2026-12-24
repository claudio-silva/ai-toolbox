import { describe, expect, it, vi } from 'vitest';
import { withBrowser } from './support/harness.ts';
import { FORMS } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const DRAG = { drag: { from: 'button:Mover fotografia 3', to: 'button:Mover fotografia 1' } };
/** The form of a new listing, with three photos. */
async function withPhotos() {
  const s = await t.start({ site: FORMS });
  const session = await s.open();
  expect(await s.run([{ open: 'new-listing' }], { session })).toMatchObject({ status: 'done' });
  await t.choosePhotos(3);
  return { s, session };
}
const isDown = (params: Record<string, unknown>) => params.type === 'mouseMoved' && params.buttons === 1;

describe('drag', () => {
  it('changes the order of the photos', async () => {
    const { s, session } = await withPhotos();
    expect(await s.run([{ ...DRAG, expect: { visible: 'text:Ordem: 3, 1, 2' } }], { session })).toMatchObject({ status: 'done' });
    expect(s.log('action').at(-1)).toMatchObject({ type: 'drag', page: false });
    expect(t.wire.inputs().filter(({ params }) => isDown(params)).length).toBeGreaterThan(5);
  });

  it('is only allowed in writing', async () => {
    const s = await t.start();
    expect(await s.run([{ open: 'new-listing' }, { drag: { from: 'heading:Vender um artigo', to: 'button:Publicar' } }], { mode: 'read' })).toMatchObject({ stoppedAt: { step: '2', acted: false } });
    expect(t.wire.inputs('mousePressed')).toEqual([]);
  });

  it('interrupted by a withdrawal, releases where it began and changes nothing', async () => {
    const { s, session } = await withPhotos();
    let urgent: Promise<unknown> | null = null;
    let dragged = 0;
    t.wire.onSend = ({ params }) => {
      if (!isDown(params)) return;
      dragged += 1;
      if (dragged === 4) urgent = s.operate('withdraw', 'a1001', {}, { sale: 'sale-1' });
    };
    const result = await s.run([DRAG], { session });
    expect(result).toMatchObject({ status: 'stopped', done: 0, stoppedAt: { step: '1', reason: 'preempted', acted: true } });
    const pointer = t.wire.inputs().map(({ params }) => params);
    expect(await urgent).toMatchObject({ status: 'done' });
    const down = pointer.findIndex(({ type }) => type === 'mousePressed');
    const up = pointer.findIndex(({ type }, index) => type === 'mouseReleased' && index > down);
    expect(up).toBeGreaterThan(down);
    expect([pointer[up]!.x, pointer[up]!.y]).toEqual([pointer[down]!.x, pointer[down]!.y]);
    expect(await t.market.counts()).toMatchObject({ publish: 0, withdraw: 1 });
  });
});

describe('move and hover', () => {
  it('hover opens a menu that is not there otherwise', async () => {
    const s = await t.start();
    const result = await s.run([
      { open: 'my-listings' },
      { open: 'link:Objetiva Canon EF 50mm f/1.8' },
      { move: 'heading:Descrição' },
      { expect: { gone: 'menuitem:Ver todos os anúncios' } },
      { hover: 'button:Mais opções', for: 800, expect: { visible: 'menuitem:Ver todos os anúncios' } },
      { click: 'menuitem:Ver todos os anúncios', expect: { visible: 'heading:Os meus anúncios' } },
    ]);
    expect(result).toMatchObject({ status: 'done', done: 6 });
    expect(t.wire.inputs('mousePressed')).toHaveLength(1);
    expect(s.log('action').map(({ type }) => type)).toEqual(['open', 'open', 'move', 'hover', 'click']);
  });

  it('move goes to a fraction of the visible area, also in reading mode', async () => {
    const s = await t.start();
    expect(await s.run([{ open: 'home' }, { move: { x: 0.5, y: 0.25 } }], { mode: 'read' })).toMatchObject({ status: 'done' });
    const [width, height] = await t.inPage<[number, number]>(`[document.documentElement.clientWidth, innerHeight]`);
    const { x, y } = t.wire.inputs('mouseMoved').at(-1)!.params as { x: number; y: number };
    expect(Math.abs(x - width / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(y - height / 4)).toBeLessThanOrEqual(1);
    expect(t.wire.inputs('mousePressed')).toEqual([]);
  });
});

it('coordinates are right when the page is scrolled', async () => {
  const s = await t.start({ site: { entries: { instrumented: '/instrumentada' }, rules: [...FORMS.rules!, { role: 'button', name: 'Botão de teste', class: 'navigation' }], operations: undefined } });
  const session = await s.open();
  await s.run([{ open: 'instrumented' }, { scroll: 'end' }], { session });
  expect(await t.inPage<number>('scrollY')).toBeGreaterThan(300);
  await t.inPage(`{ window.hits = []; document.addEventListener('click', (e) => hits.push([e.target.textContent, e.isTrusted]), true); document.querySelector('main button').closest('div').style.paddingTop = '500px'; }`);
  expect(await s.run([{ click: 'button:Botão de teste' }], { session })).toMatchObject({ status: 'done' });
  expect(await t.inPage('hits')).toEqual([['Botão de teste', true]]);
  expect(await s.run([{ scroll: { to: 'textbox:Texto livre' } }, { fill: { 'Texto livre': 'Olá, mundo' } }, { check: { 'Caixa de teste': true } }], { session })).toMatchObject({ status: 'done' });
});

describe('reading motion', () => {
  const site = { readingMotion: { everyMs: [100, 300] as [number, number], amplitude: [0.05, 0.3] as [number, number] } };

  it('moves while it waits, and never presses or scrolls', async () => {
    const s = await t.start({ site });
    const result = await s.run([{ open: 'home' }, { wait: { visible: 'heading:Nunca' }, timeoutMs: 6000 }], { mode: 'read' });
    expect(result).toMatchObject({ stoppedAt: { reason: 'expect_failed' } });
    expect(s.log('motion').length).toBeGreaterThan(2);
    expect(t.wire.inputs().every(({ params }) => params.type === 'mouseMoved')).toBe(true);
    expect(await t.inPage('scrollY')).toBe(0);
    // None of them ends over a control.
    const { x, y } = t.wire.inputs('mouseMoved').at(-1)!.params;
    expect(await t.inPage(`document.elementFromPoint(${String(x)}, ${String(y)}).closest('a, button, input') === null`)).toBe(true);
  });

  it('is over before the next action', async () => {
    const s = await t.start({ site });
    expect(await s.run([{ open: 'home' }, { click: 'button:Pesquisar' }, { open: 'home' }])).toMatchObject({ status: 'done' });
    const lines = s.log();
    expect(lines.some(({ kind }) => kind === 'motion')).toBe(true);
    let actionEnd = 0;
    let motionEnd = 0;
    for (const line of lines) {
      const at = Date.parse(line.at);
      if (line.kind === 'motion') {
        expect(at).toBeGreaterThanOrEqual(actionEnd);
        motionEnd = at + line.durationMs;
      } else if (line.kind === 'action') expect(at).toBeGreaterThanOrEqual(motionEnd - 1);
      else if (line.kind === 'action_result') actionEnd = at;
    }
  });

  it('stops with the grant', async () => {
    const s = await t.start({ site });
    const running = s.run([{ open: 'home' }, { wait: { visible: 'heading:Nunca' }, timeoutMs: 600_000 }], { mode: 'read' });
    await s.until(() => s.log('motion').length > 1);
    await s.service.sessions.startManual('other');
    const sent = t.wire.sent.length;
    await running;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(t.wire.sent).toHaveLength(sent);
    expect(s.log().findLast(({ kind }) => kind === 'motion')!.seq).toBeLessThan(s.log('manual_start')[0]!.seq);
  });

  it('is off unless the site is configured for it', async () => {
    const s = await t.start();
    await s.run([{ open: 'home' }, { wait: { visible: 'heading:Nunca' }, timeoutMs: 800 }]);
    expect(s.log('motion')).toEqual([]);
  });
});
