import { expect, it, vi } from 'vitest';
import { withBrowser } from './support/harness.ts';
import { dieAt } from './support/crash-points.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();

// Split in two files, which run at the same time.
it.each([
  ['line-break', 0, 'unknown'],
  ['action-line', 0, 'unknown'],
  ['before-press', 0, 'unknown'],
  ['pressed', 0, 'unknown'],
  ['released', 1, 'unknown'],
] as const)('the process dies at "%s", and the effect is neither repeated nor denied', async (moment, sent, effect) => {
  expect.hasAssertions();
  await dieAt(t, moment, sent, effect);
});
