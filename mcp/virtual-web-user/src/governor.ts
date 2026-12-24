import { addDays, civilDay, instantOf, nextWindowStart, windowOn } from './civil-time.ts';
import { between, type Random } from './clock.ts';
import type { Policy, WriteLimits } from './config.ts';
import type { ChallengeType, JournalLine, Mode, WriteRecord } from './journal.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Longer than every limit that looks back in time. */
const MEMORY = 10 * DAY;

export interface Refusal {
  /** The rule that refused, such as `pace` or `write-limits`. */
  criterion: string;
  detail: string;
  retryAt?: number;
}

export interface SessionRequest {
  account: string;
  mode: Mode;
  sale?: string | undefined;
}

export interface ActionRequest {
  session: string;
  /** Whether the action may open another page. */
  page: boolean;
  write?: WriteRecord | undefined;
}

interface SessionRecord {
  id: string;
  account: string;
  mode: Mode;
  start: number;
  end: number | null;
  pages: number;
}

interface WriteEntry {
  account: string;
  /** Every kind whose limits this write spends. */
  kinds: string[];
  object: string;
  at: number;
}

interface ChallengeRecord {
  account: string;
  type: ChallengeType;
  at: number;
  resumed: boolean;
}

/**
 * Decides whether and when something may happen. Its state is what the action log says, line by line, so a
 * restart rebuilds exactly the same decisions. It never acts, waits or reads the clock.
 */
export class Governor {
  private readonly policy: Policy;
  private readonly accounts: Record<string, { createdAt?: string | undefined }>;
  private readonly random: Random;
  private sessions: SessionRecord[] = [];
  private writes: WriteEntry[] = [];
  private challenges: ChallengeRecord[] = [];
  private readonly withdrawals = new Map<string, number>();
  private lastAction = Number.NEGATIVE_INFINITY;
  private nextAction = Number.NEGATIVE_INFINITY;

  constructor(policy: Policy, accounts: Record<string, { createdAt?: string | undefined }>, random: Random) {
    this.policy = policy;
    this.accounts = accounts;
    this.random = random;
  }

  observe(line: JournalLine): void {
    const at = Date.parse(line.at);
    if (line.kind === 'session_start') {
      this.prune(at);
      this.sessions.push({ id: line.session, account: line.account, mode: line.mode, start: at, end: null, pages: 0 });
      if (line.mode === 'withdraw') {
        const key = JSON.stringify([line.sale, line.account]);
        this.withdrawals.set(key, (this.withdrawals.get(key) ?? 0) + 1);
      }
    } else if (line.kind === 'session_end') {
      const session = this.find(line.session);
      if (session) session.end = at;
    } else if (line.kind === 'action') {
      const session = this.find(line.session);
      if (session && line.page) session.pages += 1;
      if (line.write) this.wrote(line.session, line.write, at);
      this.acted(at);
    } else if (line.kind === 'presumed_write') {
      this.wrote(line.session, line.write, at);
    } else if (line.kind === 'action_result') {
      this.acted(at);
    } else if (line.kind === 'challenge') {
      this.challenges.push({ account: line.account, type: line.type, at, resumed: false });
    } else if (line.kind === 'account_resumed') {
      for (const challenge of this.challenges) if (challenge.account === line.account) challenge.resumed = true;
    }
  }

  /** Pages really opened by a session, which may be more than those its actions announced. */
  notePages(session: string, opened: number): void {
    const record = this.find(session);
    if (record) record.pages = Math.max(record.pages, opened);
  }

  /**
   * Whether a session may start now, or join the queue while another one is active. `null` is a yes. `real` is the
   * clock of the machine, when it went back and `now` is still the instant of the last line of the action log.
   */
  refuseSession(request: SessionRequest, now: number, { queued = false, real = now }: { queued?: boolean; real?: number } = {}): Refusal | null {
    const { policy } = this;
    if (!queued && this.sessions.some((s) => s.end === null)) return { criterion: 'one-session', detail: 'another session is active' };
    const paused = this.refuseAccount(request.account, request.mode, now);
    if (paused) return paused;

    if (request.mode === 'withdraw') {
      const used = this.withdrawals.get(JSON.stringify([request.sale, request.account])) ?? 0;
      if (used >= policy.withdrawal.perSalePerAccount) {
        return { criterion: 'session-limits', detail: `this sale already had ${used} withdrawal sessions in this account` };
      }
      return null;
    }

    const closed = this.refuseInstant(now) ?? this.refuseInstant(real);
    if (closed) return closed;
    const routine = this.sessions.filter((s) => s.mode !== 'withdraw');
    const today = civilDay(now, policy.timeZone);
    const started = routine.filter((s) => civilDay(s.start, policy.timeZone) === today);
    const tomorrow = nextWindowStart(now, policy.window, policy.timeZone);
    if (started.length >= policy.sessions.totalPerDay) {
      return { criterion: 'session-limits', detail: `limit of ${policy.sessions.totalPerDay} sessions per day`, retryAt: tomorrow };
    }
    if (started.filter((s) => s.account === request.account).length >= policy.sessions.perAccountPerDay) {
      return { criterion: 'session-limits', detail: `limit of ${policy.sessions.perAccountPerDay} sessions per day in this account`, retryAt: tomorrow };
    }
    const lastEnd = Math.max(...routine.filter((s) => s.account === request.account).map((s) => s.end ?? now));
    const free = lastEnd + policy.sessions.gapMinutes * MINUTE;
    if (now < free) {
      return { criterion: 'session-limits', detail: `interval of ${policy.sessions.gapMinutes} minutes between sessions of the account`, retryAt: this.insideWindow(free) };
    }
    return null;
  }

  /** The instant at which a session starting now has to be over, whatever it is doing. */
  sessionEnd(mode: Mode, start: number, _account?: string): number {
    const { policy } = this;
    if (mode === 'withdraw') return start + policy.withdrawal.maxMinutes * MINUTE - policy.marginMs;
    const window = windowOn(start, policy.window, policy.timeZone);
    return Math.min(start + policy.sessions.maxMinutes * MINUTE, window.end) - policy.marginMs;
  }

  /** The earliest instant of the next action, with a pause drawn once after each action. */
  nextActionAt(): number {
    return this.nextAction;
  }

  /** Whether an action may happen now. `null` is a yes. */
  refuseAction(request: ActionRequest, now: number, real = now): Refusal | null {
    const session = this.find(request.session);
    if (!session || session.end !== null) return { criterion: 'one-session', detail: 'the session is not active' };
    const paused = this.refuseAccount(session.account, session.mode, now);
    if (paused) return paused;
    if (session.mode !== 'withdraw') {
      const closed = this.refuseInstant(now) ?? this.refuseInstant(real);
      if (closed) return closed;
    }
    if (now >= this.sessionEnd(session.mode, session.start)) return { criterion: 'session-limits', detail: 'the session reached its longest duration' };
    if (now < this.nextAction) return { criterion: 'pace', detail: 'pace between actions', retryAt: this.nextAction };
    if (request.page && session.pages >= this.maxPages(session.mode)) {
      return { criterion: 'pace', detail: `limit of ${this.maxPages(session.mode)} pages per session` };
    }
    return request.write && session.mode !== 'withdraw' ? this.refuseWrite(session.account, request.write, now) : null;
  }

  /** What an account can still do today, for `GET /status`. */
  remaining(account: string, now: number) {
    const { policy } = this;
    const today = civilDay(now, policy.timeZone);
    const started = this.sessions.filter((s) => s.mode !== 'withdraw' && civilDay(s.start, policy.timeZone) === today);
    const blocked = this.refuseAccount(account, 'read', now);
    return {
      sessions: Math.max(
        0,
        Math.min(
          policy.sessions.totalPerDay - started.length,
          policy.sessions.perAccountPerDay - started.filter((s) => s.account === account).length,
        ),
      ),
      writes: Object.fromEntries(
        Object.entries(policy.writes).map(([kind, limits]) => {
          const left = [kind, ...limits.countsAs].flatMap((k) => {
            const perDay = this.perDay(account, policy.writes[k], now);
            const perHour = policy.writes[k]?.perHour;
            return [
              ...(perDay === undefined ? [] : [perDay - this.writesOn(account, k, today).length]),
              ...(perHour === undefined ? [] : [perHour - this.writesSince(account, k, now - HOUR).length]),
            ];
          });
          return [kind, Math.max(0, Math.min(...left))];
        }),
      ),
      ...(blocked && { blocked: { detail: blocked.detail, ...(blocked.retryAt && { until: new Date(blocked.retryAt).toISOString() }) } }),
    };
  }

  remainingPages(session: string): number {
    const record = this.find(session);
    return record ? Math.max(0, this.maxPages(record.mode) - record.pages) : 0;
  }

  /** Whether the limits of an account allow a write now. `null` is a yes. */
  refuseWrite(account: string, write: WriteRecord, now: number): Refusal | null {
    const { policy } = this;
    const own = policy.writes[write.kind];
    if (!own) return { criterion: 'write-limits', detail: `no limits are defined for ${write.kind}` };
    if (own.minReplyDelayMs !== undefined) {
      if (!write.receivedAt && !write.initiated) return { criterion: 'reply-delay', detail: 'the time of the message being answered is missing' };
      const earliest = write.receivedAt ? Date.parse(write.receivedAt) + own.minReplyDelayMs : now;
      if (now < earliest) return { criterion: 'reply-delay', detail: 'shortest time before a reply', retryAt: this.insideWindow(earliest) };
    }
    const today = civilDay(now, policy.timeZone);
    for (const kind of this.kindsOf(write)) {
      const limits = policy.writes[kind]!;
      const perDay = this.perDay(account, limits, now);
      if (perDay !== undefined && this.writesOn(account, kind, today).length >= perDay) {
        return { criterion: 'write-limits', detail: `limit of ${perDay} per day (${kind})`, retryAt: nextWindowStart(now, policy.window, policy.timeZone) };
      }
      if (limits.perHour !== undefined) {
        const recent = this.writesSince(account, kind, now - HOUR);
        if (recent.length >= limits.perHour) {
          const free = recent.at(-limits.perHour)!.at + HOUR;
          return { criterion: 'write-limits', detail: `limit of ${limits.perHour} per hour (${kind})`, retryAt: this.insideWindow(free) };
        }
      }
      if (limits.objectIntervalHours !== undefined) {
        const last = this.writes.findLast((w) => w.account === account && w.kinds.includes(kind) && w.object === write.object);
        const free = last ? last.at + limits.objectIntervalHours * HOUR : now;
        if (now < free) {
          return { criterion: 'write-limits', detail: `interval of ${limits.objectIntervalHours} hours (${kind})`, retryAt: this.insideWindow(free) };
        }
      }
    }
    return null;
  }

  /** Whether an account has a challenge that the user has not solved yet. */
  isStopped(account: string): boolean {
    return this.challenges.some((challenge) => challenge.account === account && !challenge.resumed);
  }

  /** The circuit breaker: repeated challenges suspend the account. */
  private refuseAccount(account: string, mode: Mode, now: number): Refusal | null {
    const { pauseHours, suspendAfter, withinDays } = this.policy.challenges;
    const own = this.challenges.filter((c) => c.account === account);
    const pending = own.filter((c) => !c.resumed);
    const waiting = pending.find((c) => c.type === 'login' || c.type === 'unexpected');
    if (waiting) return { criterion: 'challenge', detail: `the account is waiting for the user (${waiting.type})` };

    const serious = own.filter((c) => c.type !== 'login' && c.type !== 'unexpected');
    const suspended = pending.some(
      (c) => serious.includes(c) && serious.filter((other) => other.at <= c.at && other.at > c.at - withinDays * DAY).length >= suspendAfter,
    );
    if (suspended) return { criterion: 'challenge', detail: 'the account is suspended until the user decides, because of repeated challenges' };
    const last = serious.at(-1);
    // Once the user has solved the challenge, a withdrawal does not wait for the rest of the pause.
    if (last && now < last.at + pauseHours * HOUR && !(mode === 'withdraw' && last.resumed)) {
      const free = last.at + pauseHours * HOUR;
      return { criterion: 'challenge', detail: `pause after a challenge (${last.type})`, retryAt: mode === 'withdraw' ? free : this.insideWindow(free) };
    }
    return null;
  }

  private refuseInstant(now: number): Refusal | null {
    const { window, timeZone, marginMs } = this.policy;
    const today = windowOn(now, window, timeZone);
    if (now >= today.start && now < today.end - marginMs) return null;
    return { criterion: 'activity-window', detail: 'outside the activity window', retryAt: nextWindowStart(now, window, timeZone) };
  }

  /** The instant itself or, when it falls outside the window, the next opening. */
  private insideWindow(instant: number): number {
    return this.refuseInstant(instant)?.retryAt ?? instant;
  }

  private perDay(account: string, limits: WriteLimits | undefined, now: number): number | undefined {
    if (limits?.perDayNewAccount === undefined) return limits?.perDay;
    const { timeZone, newAccountDays } = this.policy;
    const created = this.accounts[account]?.createdAt;
    // An account of unknown age is treated as new.
    const isNew = !created || now < instantOf(addDays(created, newAccountDays), 0, timeZone);
    return isNew ? limits.perDayNewAccount : limits.perDay;
  }

  private kindsOf(write: WriteRecord): string[] {
    const { writes } = this.policy;
    const direct = [write.kind, ...(write.spends ?? []).filter((kind) => writes[kind])];
    return [...new Set(direct.flatMap((kind) => [kind, ...(writes[kind]?.countsAs ?? [])]))];
  }

  private writesOn(account: string, kind: string, day: string): WriteEntry[] {
    return this.writes.filter((w) => w.account === account && w.kinds.includes(kind) && civilDay(w.at, this.policy.timeZone) === day);
  }

  private writesSince(account: string, kind: string, since: number): WriteEntry[] {
    return this.writes.filter((w) => w.account === account && w.kinds.includes(kind) && w.at > since);
  }

  private maxPages(mode: Mode): number {
    return mode === 'withdraw' ? this.policy.withdrawal.maxPages : this.policy.pace.maxPages;
  }

  /** Attempts count, whatever their result. */
  private wrote(id: string, write: WriteRecord, at: number): void {
    const session = this.find(id);
    if (session && session.mode !== 'withdraw') this.writes.push({ account: session.account, kinds: this.kindsOf(write), object: write.object, at });
  }

  private acted(at: number): void {
    this.lastAction = Math.max(this.lastAction, at);
    this.nextAction = this.lastAction + Math.max(this.policy.pace.minMs, Math.round(between(this.random, this.policy.pace.pauseMs)));
  }

  private find(session: string): SessionRecord | undefined {
    return this.sessions.findLast((s) => s.id === session);
  }

  private prune(now: number): void {
    const keep = Math.max(MEMORY, ...Object.values(this.policy.writes).map((w) => (w.objectIntervalHours ?? 0) * HOUR + DAY));
    this.sessions = this.sessions.filter((s) => s.end === null || s.end > now - keep);
    this.writes = this.writes.filter((w) => w.at > now - keep);
    // Challenges are kept: they are few, and a suspension that waits for the user depends on earlier ones.
  }
}
