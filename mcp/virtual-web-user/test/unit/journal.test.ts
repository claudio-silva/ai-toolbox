import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Journal } from '../../src/journal.ts';

const disk = vi.hoisted(() => ({ full: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const writeSync = (fd: number, bytes: Buffer, from: number, length: number, at: number): number => {
    if (!disk.full) return fs.writeSync(fd, bytes, from, length, at);
    fs.writeSync(fd, bytes, from, Math.floor(length / 2), at);
    throw new Error('ENOSPC: no space left on device, write');
  };
  return { ...fs, writeSync };
});

let folder: string;
let path: string;
let now: number;
const clock = { now: () => now, monotonic: () => 0, sleep: () => Promise.resolve() };
const open = () => new Journal(path, 'local', clock);
const lines = () => readFileSync(path, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'virtual-web-user-journal-'));
  path = join(folder, 'actions.jsonl');
  now = Date.parse('2026-12-23T11:00:00Z');
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe('action log', () => {
  it('is on disk when append returns, and continues after a restart', () => {
    const first = open();
    first.epoch = 1;
    first.append('manual_start', { reason: 'login' });
    expect(lines()).toEqual([{ seq: 1, at: '2026-12-23T11:00:00.000Z', node: 'local', epoch: 1, kind: 'manual_start', reason: 'login' }]);
    first.close();
    const second = open();
    second.append('manual_end', { reason: 'resumed' });
    expect(second.history).toHaveLength(1);
    expect(lines().map(({ seq }) => seq)).toEqual([1, 2]);
    second.close();
    expect(() => second.append('manual_end', { reason: 'resumed' })).toThrow(/not writable/);
  });

  it('with the disk full, what already happened is written later and before anything else', () => {
    const journal = open();
    journal.append('manual_start', { reason: 'login' });
    disk.full = true;
    expect(() => journal.append('session_end', { session: 's', reason: 'closed' })).toThrow(/no space/);
    expect(() => journal.append('manual_end', { reason: 'resumed' })).toThrow(/no space/);
    disk.full = false;
    now += 60_000;
    journal.append('manual_end', { reason: 'resumed' });
    journal.close();
    expect(lines().map(({ seq, kind, at }) => [seq, kind, at])).toEqual([
      [1, 'manual_start', '2026-12-23T11:00:00.000Z'],
      [2, 'session_end', '2026-12-23T11:00:00.000Z'],
      [3, 'manual_end', '2026-12-23T11:01:00.000Z'],
    ]);
  });

  it('never goes back in time, even if the clock does', () => {
    const journal = open();
    journal.append('manual_start', { reason: 'other' });
    now -= 3_600_000;
    expect(journal.now()).toBe(now + 3_600_000);
    journal.append('manual_end', { reason: 'resumed' });
    journal.close();
    expect(open().now()).toBe(now + 3_600_000);
    expect(new Set(lines().map(({ at }) => at)).size).toBe(1);
  });

  it('removes a line that was cut short, and keeps a copy', () => {
    const journal = open();
    journal.append('manual_start', { reason: 'other' });
    journal.close();
    appendFileSync(path, '{"seq":2,"at":"2026-12');
    const again = open();
    expect(again.history).toHaveLength(1);
    again.append('manual_end', { reason: 'resumed' });
    again.close();
    expect(lines().map(({ kind }) => kind)).toEqual(['manual_start', 'manual_end']);
    expect(readdirSync(folder)).toEqual(['actions.jsonl', 'actions.jsonl.torn-2']);
  });

  it.each([
    ['a line that is not JSON', 'oops\n'],
    ['a missing line', '{"seq":3,"at":"2026-12-23T12:00:00.000Z","kind":"manual_end"}\n'],
  ])('refuses to start with %s', (_, damage) => {
    writeFileSync(path, `{"seq":1,"at":"2026-12-23T11:00:00.000Z","kind":"manual_start"}\n${damage}`);
    expect(open).toThrow(/damaged at line 2/);
  });
});
