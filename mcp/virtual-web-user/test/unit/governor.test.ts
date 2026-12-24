import { describe, expect, it } from 'vitest';
import { policySchema } from '../../src/config.ts';
import { Governor, type Refusal } from '../../src/governor.ts';
import type { ChallengeType, JournalLine, Mode, WriteRecord } from '../../src/journal.ts';
import { seeded } from '../support/clock.ts';
import { Oracle } from '../support/oracle.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const policy = policySchema.parse({ timeZone: 'Europe/Lisbon' });
const accounts = { old: { createdAt: '2020-01-01' }, recent: { createdAt: '2026-10-22' }, unknown: {} };
type Account = keyof typeof accounts;
const oracle = new Oracle(accounts);

it('a suspension waits for the user, however long ago the first challenge was', () => {
  const DAY = 24 * HOUR;
  const start = Date.parse('2026-06-01T10:00:00Z');
  const governor = new Governor(policy, accounts, seeded(1));
  const line = (at: number, fields: Fields) => governor.observe({ seq: 1, at: new Date(at).toISOString(), node: 'n', epoch: 1, ...fields } as unknown as JournalLine);
  line(start, { kind: 'challenge', session: 's1', account: 'old', type: 'captcha' });
  line(start + DAY, { kind: 'account_resumed', account: 'old', by: 'user' });
  line(start + 5 * DAY, { kind: 'challenge', session: 's2', account: 'old', type: 'captcha' });
  const refusal = () => governor.refuseSession({ account: 'old', mode: 'read' }, start + 12 * DAY);
  expect(refusal()).toMatchObject({ criterion: 'challenge' });
  // Another account opens a session, which is when old lines are forgotten.
  line(start + 12 * DAY, { kind: 'session_start', session: 's3', account: 'unknown', mode: 'read' });
  line(start + 12 * DAY, { kind: 'session_end', session: 's3', reason: 'closed' });
  expect(refusal()).toMatchObject({ criterion: 'challenge' });
  line(start + 12 * DAY, { kind: 'account_resumed', account: 'old', by: 'user' });
  expect(refusal()).toBeNull();
});

type Fields = Record<string, unknown> & { kind: JournalLine['kind'] };

/** A random but reproducible life of the service, in which the governor and the oracle have to agree on everything. */
function live(seed: number, steps: number, seen: Map<string, number>) {
  const random = seeded(seed);
  const governor = new Governor(policy, accounts, seeded(seed + 1));
  const lines: JournalLine[] = [];
  // Before the clocks change, on 25 October.
  let now = Date.parse('2026-10-23T10:00:00Z') + Math.floor(random() * 6 * HOUR);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const append = (fields: Fields) => {
    const line = { seq: lines.length + 1, at: new Date(now).toISOString(), node: 'n', epoch: 1, ...fields } as unknown as JournalLine;
    lines.push(line);
    governor.observe(line);
  };
  const agree = (refusal: Refusal | null, allowed: boolean, what: string) => {
    seen.set(refusal?.criterion ?? 'yes', (seen.get(refusal?.criterion ?? 'yes') ?? 0) + 1);
    expect({ what, at: new Date(now).toISOString(), allowed: refusal === null, refusal }).toEqual({ what, at: new Date(now).toISOString(), allowed, refusal });
  };
  // Some lives are of a hurried client, which reaches the limits, and others of a calm one.
  const hurry = random();
  let session: { id: string; mode: Mode; account: Account } | null = null;

  for (let step = 0; step < steps; step += 1) {
    if (!session) {
      now += Math.floor(random() < 0.15 ? random() * 16 * HOUR : random() * (hurry < 0.5 ? 25 : 90) * MINUTE);
      const account = pick(['old', 'old', 'recent', 'unknown'] as const);
      const mode: Mode = pick(['read', 'write', 'write', 'write', 'withdraw'] as const);
      const sale = mode === 'withdraw' ? pick(['sale-1', 'sale-2', 'sale-3']) : undefined;
      const refusal = governor.refuseSession({ account, mode, sale }, now);
      agree(refusal, oracle.mayStart(lines, account, mode, sale, now), `session ${mode} ${account}`);
      if (refusal) {
        checkRetry(governor, { account, mode, sale }, now, refusal);
        if (random() < 0.1) append({ kind: 'account_resumed', account, by: 'user' });
        continue;
      }
      session = { id: `s${step}`, mode, account };
      append({ kind: 'session_start', session: session.id, account, mode, ...(sale && { sale, object: 'o1' }) });
      if (random() < 0.05) expect(governor.refuseSession({ account: 'old', mode: 'withdraw', sale: 'other' }, now)?.criterion).toBe('one-session');
      continue;
    }
    if (random() < 0.03) {
      append({ kind: 'session_end', session: session.id, reason: 'done' });
      session = null;
      continue;
    }
    if (random() < 0.006) append({ kind: 'challenge', session: session.id, account: session.account, type: pick<ChallengeType>(['captcha', 'block', 'login']) });

    // The rhythm: between 5 and 18 seconds after the last action, and never earlier.
    const last = lines.findLast(({ kind }) => kind === 'action' || kind === 'action_result');
    const next = governor.nextActionAt();
    if (last) {
      const pause = next - Date.parse(last.at);
      expect(pause).toBeGreaterThanOrEqual(5 * SECOND);
      expect(pause).toBeLessThanOrEqual(18 * SECOND);
    }
    if (next > now) {
      const early = governor.refuseAction({ session: session.id, page: false }, now + Math.floor(random() * (next - now)));
      expect(early).not.toBeNull();
      now = next;
    }
    now += Math.floor(random() < 0.1 ? random() * 4 * MINUTE : random() * 10 * SECOND);
    const page = random() < 0.8;
    const write = session.mode !== 'read' && random() < 0.4 ? randomWrite(pick, random, now, step) : undefined;
    const refusal = governor.refuseAction({ session: session.id, page, write }, now);
    agree(refusal, oracle.mayAct(lines, session.id, page, write, now), `action ${write ? JSON.stringify(write) : ''} ${session.mode} ${session.account}`);
    if (refusal) {
      if (!write) {
        append({ kind: 'session_end', session: session.id, reason: 'limit_reached' });
        session = null;
      }
      continue;
    }
    append({ kind: 'action', session: session.id, page, ...(write && { write }) });
    now += Math.floor(random() * 3 * SECOND);
    append({ kind: 'action_result', action: lines.length, outcome: 'done', durationMs: 1 });
  }
  return { governor, lines, now };
}

function randomWrite(pick: <T>(list: readonly T[]) => T, random: () => number, now: number, step: number): WriteRecord {
  const kind = pick(['publish', 'edit', 'price', 'message', 'message', 'message', 'withdraw']);
  const answer = random() < 0.1 ? {} : random() < 0.2 ? { initiated: true as const } : { receivedAt: new Date(now - Math.floor(random() * 10 * MINUTE)).toISOString() };
  const fields = kind === 'edit' ? { fields: ['title'], ...(random() < 0.5 && { spends: ['price'] }) } : {};
  return { kind, object: pick(['o1', 'o2', 'o3']), authorization: `a${step}`, ...(kind === 'message' && answer), ...fields };
}

/** The hint is never too early, and following it leads to an answer. */
function checkRetry(governor: Governor, request: Parameters<Governor['refuseSession']>[0], now: number, first: Refusal): void {
  let refusal: Refusal | null = first;
  let at = now;
  for (let hops = 0; refusal?.retryAt !== undefined; hops += 1) {
    expect(hops).toBeLessThan(4);
    expect(refusal.retryAt).toBeGreaterThan(at);
    if (request.mode !== 'withdraw') expect(oracle.isOpen(refusal.retryAt)).toBe(true);
    expect(governor.refuseSession(request, refusal.retryAt - 1)).not.toBeNull();
    at = refusal.retryAt;
    refusal = governor.refuseSession(request, at);
  }
}

describe('governor', () => {
  it('agrees with an independent reading of the limits in random sequences, across a clock change', () => {
    const seen = new Map<string, number>();
    let last = 0;
    for (let seed = 1; seed <= 50; seed += 1) last = Math.max(last, live(seed, 500, seen).now);
    // The sequences are only worth something if they reached every limit, many times.
    expect([...seen.keys()].toSorted()).toEqual(['activity-window', 'challenge', 'pace', 'reply-delay', 'session-limits', 'write-limits', 'yes']);
    for (const [criterion, times] of seen) expect([criterion, times > 20]).toEqual([criterion, true]);
    expect(last).toBeGreaterThan(Date.parse('2026-10-30T00:00:00Z'));
  }, 60_000);

  // One test per group of seeds: the time limit applies to each, however busy the machine is.
  it.each([200, 205, 210, 215, 220, 225])('decides the same after being rebuilt from the log (seeds from %i)', (first) => {
    for (let seed = first; seed < first + 5; seed += 1) {
      const { governor, lines, now } = live(seed, 300, new Map());
      const rebuilt = new Governor(policy, accounts, seeded(9));
      for (const line of lines) rebuilt.observe(line);
      for (const later of [MINUTE, 30 * MINUTE, 5 * HOUR, 30 * HOUR]) {
        for (const account of Object.keys(accounts)) {
          expect(rebuilt.remaining(account, now + later)).toEqual(governor.remaining(account, now + later));
          for (const mode of ['write', 'withdraw'] as const) {
            const request = { account, mode, sale: 'sale-1' };
            expect(rebuilt.refuseSession(request, now + later)).toEqual(governor.refuseSession(request, now + later));
          }
        }
      }
    }
  });

  it('counts the pages that a click opened by surprise', () => {
    const governor = new Governor(policy, accounts, seeded(1));
    const at = '2026-12-23T11:00:00.000Z';
    governor.observe({ seq: 1, at, node: 'n', epoch: 1, kind: 'session_start', session: 's', account: 'old', mode: 'read' } as JournalLine);
    governor.notePages('s', 30);
    expect(governor.remainingPages('s')).toBe(0);
    expect(governor.refuseAction({ session: 's', page: true }, Date.parse(at) + MINUTE)?.criterion).toBe('pace');
    expect(governor.refuseAction({ session: 's', page: false }, Date.parse(at) + MINUTE)).toBeNull();
  });
});
