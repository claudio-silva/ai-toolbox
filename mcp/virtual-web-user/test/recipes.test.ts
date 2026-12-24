import { expect, it, vi } from 'vitest';
import { withBrowser } from './support/harness.ts';
import { CLIENT } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();

it('a recipe has the same classes, modes and limits as its steps, and no operations', async () => {
  const s = await t.start();
  const put = (name: string, mode: string, steps: unknown[], params = {}) => s.service.recipes.put(CLIENT, name, { version: 1, site: 'trocai', mode, params, steps });
  put('logout', 'write', [{ open: 'home' }, { click: 'button:Terminar sessão' }]);
  put('hidden', 'write', [{ open: 'new-listing' }, { click: 'button:Publicar' }]);
  put('reading', 'read', [{ open: 'home' }]);
  put('search', 'write', [{ open: 'home' }, { fill: { 'Pesquisar artigos': { param: 'words' } } }, { click: 'button:Pesquisar' }, { look: { as: 'found' } }], { words: { type: 'text' } });
  expect(() => put('effect', 'write', [{ click: 'button:Publicar', effect: 'publish' }])).toThrow(/effect/);
  expect(() => put('operation', 'write', [{ operation: 'publish' }])).toThrow();

  const session = await s.open();
  for (const name of ['logout', 'hidden']) expect(await s.recipe(name, {}, { session })).toMatchObject({ stoppedAt: { step: '2', reason: expect.stringMatching(/^(forbidden|unclassified)$/), acted: false } });
  await expect(s.recipe('reading', {}, { session })).rejects.toThrow(/another site or mode/);
  await s.service.runs.closeSession(CLIENT, session);
  expect(await s.recipe('search', { words: 'x' })).toMatchObject({ stoppedAt: { reason: 'limit_reached' } });
  s.rest();
  expect(await s.recipe('search', { words: 'x' }, { epoch: s.epoch - 1 })).toMatchObject({ stoppedAt: { reason: 'stale_epoch' } });
  // A value with the syntax of a target is typed as it is.
  const words = 'css:button{{listing}}* @e1';
  expect(await s.recipe('search', { words })).toMatchObject({ status: 'done', data: { found: expect.stringContaining('main') } });
  expect(new URL(await t.inPage('location.href')).searchParams.get('q')).toBe(words);
});
