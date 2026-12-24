import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { crash } from './support/crash.ts';
import { withBrowser, type Subject } from './support/harness.ts';
import { valuesOf } from './support/listing.ts';
import { ACCOUNT, CLIENT } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();

it.each(['withdraw', 'edit'] as const)('the process dies after a click that may already have been the write (%s)', async (operation) => {
  const canon = await t.listing('Canon');
  const approved = operation === 'edit' ? { values: valuesOf(canon, { title: 'Canon, com tampa' }), photoCount: canon.photoIds.length } : { values: {} };
  const { s, repeat } = await crash(t, 'touched', { approved: { operation, object: canon.id, ...approved } });
  // No action announced the write, and it still spends the limits.
  expect(s.log('action').filter(({ write }) => write)).toEqual([]);
  expect(s.log('presumed_write')).toMatchObject([{ recovered: true, write: { kind: operation, object: canon.id, authorization: 'auth-1' } }]);
  expect(s.service.status(CLIENT).accounts[ACCOUNT]).toMatchObject({ writes: { edit: 3 } });
  expect(await repeat()).toMatchObject({ status: 'stopped', effect: 'unknown', stoppedAt: { reason: 'unknown_outcome', acted: true } });
});

it('the process dies as the user arrives, and still waits for the user when it returns', async () => {
  const { s } = await crash(t, 'user-arrives', { restart: '2026-12-23T11:02:00Z' });
  expect(s.service.status(CLIENT).manual).toBe('user_active');
  expect(s.log().slice(-4)).toMatchObject([
    { kind: 'action_result', outcome: 'unknown', recovered: true },
    { kind: 'session_end', reason: 'crash', recovered: true },
    { kind: 'manual_start', reason: 'user_active' },
    { kind: 'service_start', chrome: { version: null } },
  ]);
  t.wire.clear();
  const { id } = await t.listing('Canon');
  const urgent = s.operate('withdraw', id, {}, { sale: 'sale-1' });
  await s.until(() => s.service.status(CLIENT).queue.length === 1);
  await delay(100);
  expect(t.wire.sent).toEqual([]);
  s.clock.advance(6 * 60_000);
  expect(await urgent).toMatchObject({ status: 'done', effect: 'done' });
  expect(s.log('manual_end')).toMatchObject([{ reason: 'user_away' }]);
});

/** What a process that dies at this instant leaves on disk. */
function copyOf(s: Subject): string {
  const copy = mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
  cpSync(s.dataDir, copy, { recursive: true });
  return copy;
}
const home = [{ open: 'home' }];

it('a session kept alive without actions is not taken as over before it could be', async () => {
  const s = await t.start();
  const session = await s.open();
  await s.run(home, { session });
  for (let minute = 0; minute < 10; minute += 1) {
    s.clock.advance(60_000);
    expect(await s.service.runs.describeSession(CLIENT, session)).toMatchObject({ status: 'active' });
  }
  const died = s.clock.now();
  const dataDir = copyOf(s);
  await t.stop(s);

  const again = await t.start({ dataDir, start: new Date(died + 60_000).toISOString() });
  expect(Date.parse(again.log('session_end')[0]!.at)).toBeGreaterThanOrEqual(died);
  again.clock.advance(13 * 60_000);
  expect(await again.run(home)).toMatchObject({ stoppedAt: { step: null, reason: 'limit_reached' } });
  again.clock.advance(8 * 60_000);
  expect(await again.run(home)).toMatchObject({ status: 'done' });
});

it('after a long time without the service, the session ends when it would have had to', async () => {
  const s = await t.start();
  const session = await s.open();
  await s.run(home, { session });
  const dataDir = copyOf(s);
  await t.stop(s);
  const again = await t.start({ dataDir, start: '2026-12-23T15:00:00Z' });
  const [from, to] = [again.log('session_start')[0]!, again.log('session_end')[0]!].map(({ at }) => Date.parse(at));
  expect(to! - from!).toBe(25 * 60_000 - 2000);
});

/** A message whose authorization can be used once. */
const send = async (s: Subject) => {
  const { id, approval } = await t.receive(s);
  expect(await s.operate('message', id, { text: 'Uma só vez' }, {}, approval)).toMatchObject({ effect: 'done' });
};
const remove = (dataDir: string) => {
  for (const end of ['', '-wal', '-shm']) rmSync(join(dataDir, `state.sqlite${end}`), { force: true });
};

describe('the database and the action log have to agree', () => {
  it('without the database, the service does not start', async () => {
    const s = await t.start();
    await send(s);
    await t.stop(s);
    remove(s.dataDir);
    await expect(t.start({ dataDir: s.dataDir, options: { clock: s.clock } })).rejects.toThrow(/database/);
    // And it goes on refusing, because the first attempt left nothing that looks like an answer.
    await expect(t.start({ dataDir: s.dataDir, options: { clock: s.clock } })).rejects.toThrow(/database/);
  });

  it('nor with an older copy of it', async () => {
    const s = await t.start();
    await s.run(home);
    const old = copyOf(s);
    s.rest();
    await send(s);
    await t.stop(s);
    remove(s.dataDir);
    for (const name of readdirSync(old).filter((file) => file.startsWith('state.sqlite'))) cpSync(join(old, name), join(s.dataDir, name));
    rmSync(old, { recursive: true });
    await expect(t.start({ dataDir: s.dataDir, options: { clock: s.clock } })).rejects.toThrow(/database/);
  });
});
