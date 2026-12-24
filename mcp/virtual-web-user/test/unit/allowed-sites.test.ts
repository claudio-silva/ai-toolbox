import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { allow, allowedSites, readEntries } from '../../src/local/allowed-sites.ts';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
  vi.stubEnv('XDG_STATE_HOME', folder);
  vi.useFakeTimers({ now: new Date(2027, 0, 10, 12) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});
const plan = (more: object) => ({ purpose: 'try the shop', origins: ['https://example.com'], until: '2027-01-31', ...more });

it.each([
  { origins: ['*'] },
  { origins: ['https://*.example.com'] },
  { origins: ['http://localhost:*'] },
  // Both become `*` in the address that Chrome uses.
  { origins: ['https://%2A.example.com'] },
  { origins: ['https://a＊b.example.com'] },
  { origins: ['*://example.com'] },
  { origins: ['https://example.com/only-this'] },
  { origins: ['https://user@example.com'] },
  { origins: ['file:///etc'] },
  { origins: ['example.com'] },
  { origins: [] },
  { purpose: ' ' },
  { until: 'never' },
  { until: '2027-02-31' },
  { until: '2027-01-31T10:00' },
  { until: '2027-01-09' },
  { until: undefined },
])('an entry with %j is refused', (more) => {
  expect(() => allow('shop', plan(more))).toThrow();
  expect(readEntries()).toEqual({});
});

/** The names of the entries in force at a moment, and of those that ended. */
const inForce = (now: Date | number) => {
  vi.setSystemTime(now);
  const { sites, ended } = allowedSites();
  return [sites.map(({ name }) => name), ended.map(({ name }) => name)];
};

it('a date includes its whole day, and an instant ends at that moment', () => {
  allow('day', plan({ until: '2027-01-31' }));
  allow('instant', plan({ until: '2027-01-31T10:00:00Z' }));
  const instant = Date.parse('2027-01-31T10:00:00Z');
  expect(inForce(instant - 1)).toEqual([['day', 'instant'], []]);
  expect(inForce(instant)).toEqual([['day'], ['instant']]);
  expect(inForce(new Date(2027, 0, 31, 23, 59, 59))).toEqual([['day'], ['instant']]);
  expect(inForce(new Date(2027, 1, 1))).toEqual([[], ['day', 'instant']]);
});
