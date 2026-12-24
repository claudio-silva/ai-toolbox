import { describe, expect, it, vi } from 'vitest';
import { withBrowser } from './support/harness.ts';
import { VALUES } from './support/listing.ts';
import { FORMS } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const decoys = async () => (await t.market.control<{ decoyClicks: string[] }>('GET', '/state')).decoyClicks;
const pressed = () => t.wire.inputs('mousePressed').length;

it('a failed check prevents every step after it', async () => {
  const s = await t.start({ site: FORMS });
  const result = await s.run([
    { open: 'new-listing' },
    { fill: { 'Preço (€)': '45' }, expect: { value: { 'Preço (€)': '46' } }, timeoutMs: 300 },
    { fill: { Título: 'nunca escrito' } },
    { click: 'button:Carregar fotografias' },
  ]);
  expect(result).toMatchObject({ status: 'stopped', done: 1, stoppedAt: { step: '2', reason: 'expect_failed', acted: true } });
  expect(result.near).toContain('"Preço (€)" = "45"');
  expect(s.log('action').map(({ step }) => step)).toEqual(['1', '2.fill.Preço (€)']);
});

describe('an ambiguous target, or another one, is never clicked', () => {
  it('two buttons with the same label', async () => {
    await t.market.control('PUT', '/presentation', { duplicateLabels: true });
    const s = await t.start({ site: FORMS });
    const result = await s.run([{ open: 'new-listing' }, { click: 'button:Publicar' }]);
    expect(result).toMatchObject({ status: 'stopped', stoppedAt: { step: '2', reason: 'ambiguous', acted: false } });
    expect(result.stoppedAt!.candidates).toHaveLength(2);
    expect([pressed(), await decoys()]).toEqual([0, []]);
  });

  it('"Publicar" does not accept "Publicar e destacar"', async () => {
    const s = await t.start();
    const session = await s.open();
    await t.inEveryPage(`addEventListener('load', () => { const button = document.querySelector('form [data-primary]'); if (button) button.textContent = 'Publicar e destacar'; })`);
    const result = await s.operate('publish', 'u12', VALUES, { session });
    expect(result).toMatchObject({ status: 'stopped', effect: 'not_started', stoppedAt: { reason: 'not_found', acted: false } });
    expect(result.stoppedAt!.suggestions!.join()).toContain('Publicar e destacar');
    expect((await t.market.counts()).publish).toBe(0);
  });
});

describe('an element that moves is not replaced by another', () => {
  it('a button that another one pushes away before the click', async () => {
    await t.market.control('PUT', '/presentation', { movingElement: true });
    const s = await t.start();
    const result = await s.operate('publish', 'u12', VALUES);
    // The position is computed again once, which is enough here.
    expect(result).toMatchObject({ status: 'done', effect: 'done' });
    expect(await decoys()).toEqual([]);
    expect((await t.market.counts()).publish).toBe(1);
  });

  it('a button that never stops', async () => {
    const s = await t.start({ site: FORMS });
    const session = await s.open();
    await s.run([{ open: 'new-listing' }], { session });
    // It jumps away whenever the pointer gets close.
    await t.inPage(`{
      const button = document.querySelector('[data-pick]');
      document.addEventListener('mousemove', ({ clientX: x, clientY: y }) => {
        const box = button.getBoundingClientRect();
        const near = x > box.left - 20 && x < box.right + 20 && y > box.top - 20 && y < box.bottom + 20;
        if (near) button.style.marginLeft = button.style.marginLeft === '400px' ? '0' : '400px';
      });
    }`);
    const result = await s.run([{ click: 'button:Carregar fotografias' }], { session });
    expect(result).toMatchObject({ status: 'stopped', stoppedAt: { reason: expect.stringMatching(/^(moved|covered)$/), acted: false } });
    expect(pressed()).toBe(0);
  });

  it('a reference to a row that was removed from a list', async () => {
    const s = await t.start();
    const session = await s.open();
    const list = await s.run([{ open: 'my-listings' }, { find: { target: 'button:Editar', as: 'edit' } }], { session });
    const [first] = list.data!.edit as string[];
    const ref = /@e\d+/.exec(first!)![0];
    await t.inPage(`document.querySelector('article').remove()`);
    const result = await s.run([{ click: ref }], { session });
    expect(result).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'stale_ref', acted: false } });
    expect(pressed()).toBe(0);
  });

  it('a reference from another session', async () => {
    const s = await t.start();
    const list = await s.run([{ open: 'my-listings' }, { find: { target: 'button:Editar', as: 'edit' } }]);
    const ref = /@e\d+/.exec((list.data!.edit as string[])[0]!)![0];
    s.rest();
    const result = await s.run([{ open: 'my-listings' }, { click: ref }]);
    expect(result).toMatchObject({ status: 'stopped', done: 1, stoppedAt: { reason: 'stale_ref', acted: false } });
  });
});
