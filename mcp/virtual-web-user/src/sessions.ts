import { between, type Clock, type Random } from './clock.ts';
import type { Config } from './config.ts';
import { StopError, type StopReason } from './errors.ts';
import type { Gate } from './gate.ts';
import { whyNothing } from './general.ts';
import type { Governor, Refusal } from './governor.ts';
import { Grant } from './grant.ts';
import type { Journal, JournalEvents, Mode } from './journal.ts';
import { References } from './page/target.ts';
import { Session } from './session.ts';
import type { ScreenNotice, UserPresence } from './user/presence.ts';
import type { Store } from './store.ts';

export interface SessionRequest {
  /** Identifier of the future session. */
  id: string;
  client: string;
  agent: string;
  site: string;
  account: string;
  mode: Mode;
  /** The control epoch in which the client decided to ask for it. */
  epoch: number;
  /** 1 is the most urgent. */
  priority: number;
  sale?: string | undefined;
  object?: string | undefined;
}

export interface Network {
  /** The MAC address of the router. */
  router: string;
}
export const NOT_CHECKED: Network = { router: 'not-checked' };
/** Tells through which router the machine reaches the internet, or null when it cannot. The signal says that nobody waits for the answer any more. */
export type NetworkProbe = (signal: AbortSignal) => Promise<Network | null>;

/**
 * Why the browser is in the hands of the user: somebody asked for it, the user touched the machine during a session, or
 * the service can no longer notice that. Only the second one ends by itself.
 */
export type Manual = 'requested' | 'user_active' | 'watch_failed';
/** In the order of their numbers in the database. */
export const MANUAL: readonly (Manual | null)[] = [null, 'requested', 'user_active', 'watch_failed'];

/** The user arrived before the session began, so its request goes back to the queue. */
class Postponed extends Error {}
/** How long to wait before trying again to end the manual mode. */
const RETRY_MS = 1000;

interface Waiting {
  request: SessionRequest;
  /** Withdrawals come before everything else. */
  rank: number;
  order: number;
  plannedAt: number;
  jitterMs: number;
  notBefore: number;
  expiresAt: number;
  /** Aborted when the client gives up. */
  signal: AbortSignal | undefined;
  resolve: (session: Session) => void;
  reject: (error: Error) => void;
}

const REFS_AT_A_TIME = 10_000;

/** One session at a time, and a queue by priority. */
export class Sessions {
  active: Session | null = null;
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly journal: Journal;
  private readonly governor: Governor;
  private readonly store: Store;
  private readonly gate: Gate;
  private readonly probe: NetworkProbe;
  private readonly presence: UserPresence;
  private readonly notice: ScreenNotice;
  private queue: Waiting[] = [];
  private order = 0;
  /** Everything that changes who has the browser runs here, one piece at a time. */
  private turn: Promise<unknown> = Promise.resolve();
  private wake = new AbortController();
  private closing = false;
  /** The execution in progress in the active session, which has to let go before the browser changes hands. */
  private work: Promise<unknown> | null = null;
  /** The session being prepared, which can still be given up without a trace. */
  private preparing: AbortController | null = null;
  /** The passage to manual mode in progress: it ends when the work has stopped and the log says so. */
  private entering: Promise<void> = Promise.resolve();
  /** Since which epoch the decisions of clients are valid. A challenge starts another one, but only concerns its account. */
  private validSince: number;
  private readonly validSinceIn = new Map<string, number>();
  /** Since when the queue has been waiting for the user to be away. That time does not count for its limit. */
  private pausedAt: number | null = null;
  private nextRef = 0;
  private lastRef = -1;

  constructor(parts: { config: Config; clock: Clock; random: Random; journal: Journal; governor: Governor; store: Store; gate: Gate; probe: NetworkProbe; presence: UserPresence; notice: ScreenNotice }) {
    this.config = parts.config;
    this.clock = parts.clock;
    this.random = parts.random;
    this.journal = parts.journal;
    this.governor = parts.governor;
    this.store = parts.store;
    this.gate = parts.gate;
    this.probe = parts.probe;
    this.presence = parts.presence;
    this.notice = parts.notice;
    this.validSince = this.epoch;
    this.showNotice(this.manual);
    // Without a listener of its own the user would only be noticed by the steps, which may be busy.
    this.presence.start(() => this.userTouched(), (error) => this.watchFailed(error));
    void this.serve();
  }

  get manual(): Manual | null {
    return MANUAL[this.store.get('manual')] ?? null;
  }

  /**
   * The control epoch. It increases with everything that somebody may later undo or continue: a start
   * of the service, a connection to Chrome, a request for the browser, a challenge. The action log follows it, once
   * it has written why it changed.
   */
  get epoch(): number {
    return this.store.get('epoch');
  }

  /** How long until sessions may start, as far as the user is concerned. */
  get untilAway(): number {
    return this.presence.untilAway(this.config.policy.userQuietMs);
  }

  /** Refuses what was decided before the browser last changed hands, or before a challenge of the account or its solution. */
  checkEpoch(epoch: number, account: string): void {
    if (epoch < Math.max(this.validSince, this.validSinceIn.get(account) ?? 0) || epoch > this.epoch) throw this.refuse('stale_epoch', 'epoch', `the current epoch is ${this.epoch}`);
  }

  get waiting(): readonly SessionRequest[] {
    return this.ordered().map(({ request }) => request);
  }

  /**
   * Waits for a session, for as long as the user is at the machine. Anything already known to make it impossible
   * refuses it at once.
   */
  async request(request: SessionRequest, signal?: AbortSignal): Promise<Session> {
    const { policy } = this.config;
    if (this.manual !== null && this.manual !== 'user_active') throw this.refuseManual();
    const { general } = this.config.sites[request.site]!;
    const nothing = general ? whyNothing(general) : null;
    if (nothing !== null) throw this.refuse('site_not_allowed', 'policy', nothing);
    const now = this.journal.now();
    const refusal = this.governor.refuseSession(request, now, { real: this.clock.now(), queued: true });
    if (refusal) throw this.refuseBy(refusal);

    const { promise, resolve, reject } = Promise.withResolvers<Session>();
    const jitterMs = general ? 0 : Math.round(between(this.random, request.mode === 'withdraw' ? policy.startJitterMs.withdraw : policy.startJitterMs.routine));
    this.order += 1;
    const waiting: Waiting = {
      request,
      rank: request.mode === 'withdraw' ? 0 : request.priority,
      order: this.order,
      plannedAt: now,
      jitterMs,
      notBefore: now + jitterMs,
      expiresAt: now + policy.queueMs,
      signal,
      resolve,
      reject,
    };
    const leave = () => {
      this.drop(waiting);
      reject(signal?.reason as Error);
    };
    if (signal?.aborted) throw signal.reason as Error;
    signal?.addEventListener('abort', leave, { once: true });
    this.queue.push(waiting);
    this.wake.abort();
    try {
      return await promise;
    } finally {
      signal?.removeEventListener('abort', leave);
    }
  }

  /** Runs work inside the active session. */
  async use<T>(session: Session, work: () => Promise<T>): Promise<T> {
    if (this.work) throw new Error('the session is already busy');
    session.grant.beginWork();
    const running = work();
    this.work = Promise.allSettled([running]);
    try {
      return await running;
    } finally {
      this.work = null;
      session.grant.endWork();
    }
  }

  get busy(): boolean {
    return this.work !== null;
  }

  /** Ends a session. The reason goes to the action log, unless it had already ended for another one. */
  async close(session: Session, reason = 'closed'): Promise<void> {
    if (session.grant.stopped === null) session.closedAs = reason;
    session.grant.stop('session_expired', 'the session was closed');
    await session.over;
  }

  /** Stops everything and leaves Chrome to the user. The epoch changes, so nothing decided before can run after. */
  async startManual(reason: string): Promise<void> {
    if (this.manual !== 'requested') void this.enterManual('requested', reason, 'the browser was handed over to the user');
    // The user already has it, and wants to keep it: whatever was giving it back is no longer valid.
    else this.validSince = this.store.increment('epoch');
    await this.entering;
    await this.exclusive(() => (this.manual !== null && this.isOnlyGeneral() ? this.showBrowser() : Promise.resolve()));
  }

  /** Whoever asks for the browser of the service, to sign in for instance, needs it to be open, and to know if it is not. */
  private async showBrowser(): Promise<void> {
    try {
      await this.gate.showWindow();
    } catch (error) {
      throw new StopError('session_expired', `the agents are paused, but the browser did not open: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await this.gate.disconnect();
    }
  }

  /** The user touched the mouse or the keyboard. Outside sessions there is nothing to stop, and only the queue waits. */
  private userTouched(): void {
    if (this.closing) return;
    if (!this.active) {
      if (this.pausedAt === null) this.wake.abort();
      return;
    }
    // Also when the session is already ending for another reason, and the pointer is on its way back.
    this.gate.halt();
    if (this.manual === null) void this.enterManual('user_active', 'user_active', 'the user is using the machine');
  }

  /** From here on the user could be there without being noticed, so nothing goes on, nor resumes by itself. */
  private watchFailed(error: Error): void {
    console.error(error);
    if (this.closing) return;
    if (this.active) this.gate.halt();
    if (this.manual === null || this.manual === 'user_active') void this.enterManual('watch_failed', 'watch_failed', 'the user can no longer be detected');
  }

  /** Everything that must not be lost happens before the first `await`, so a restart changes nothing. */
  private enterManual(manual: Manual, reason: string, detail: string): Promise<void> {
    const before = this.manual;
    const { entering } = this;
    // Before the other, so that a notice never appears after a restart for something that did not happen.
    this.store.set('interrupted', this.busy || (before !== null && this.store.get('interrupted') === 1) ? 1 : 0);
    this.store.set('manual', MANUAL.indexOf(manual));
    this.validSince = this.store.increment('epoch');
    const error = new StopError('user_active', detail);
    this.rejectQueue(error);
    this.preparing?.abort(error);
    const { active } = this;
    active?.grant.stop('user_active', detail);
    this.showNotice(manual);
    this.entering = (async () => {
      await entering;
      await active?.over;
      await this.exclusive(async () => {
        await this.gate.disconnect();
        if (before !== null) this.write('manual_end', { reason });
        this.journal.epoch = this.epoch;
        this.write('manual_start', { reason });
      });
    })();
    return this.entering;
  }

  /**
   * Only for work that was interrupted, because the user does not need to know of anything else. While they asked for
   * the browser there is none either: they already have it.
   */
  private showNotice(manual: Manual | null): void {
    const { userNotice, watchNotice, policy } = this.config;
    if (this.store.get('interrupted') === 0) this.notice.hide();
    else if (manual === 'user_active') this.notice.show(userNotice.replace('{minutes}', String(Math.ceil(policy.userQuietMs / 60_000))));
    else if (manual === 'watch_failed') this.notice.show(watchNotice);
    else this.notice.hide();
  }

  /** Writes what already happened. When the log is not writable it stays owed, and no session starts before it is written. */
  private write<K extends 'session_end' | 'manual_start' | 'manual_end'>(kind: K, fields: JournalEvents[K]): void {
    try {
      this.journal.append(kind, fields);
    } catch (error) {
      console.error(error);
    }
  }

  /** The user has been away for long enough. Nothing is asked, and whatever the user does meanwhile prevails. */
  private async endUserActivity(): Promise<void> {
    const mayEnd = () => this.manual === 'user_active' && this.untilAway === 0;
    await this.entering;
    await this.exclusive(async () => {
      if (!mayEnd()) return;
      // Without Chrome, whoever asks for a session is told so.
      await this.gate.connect().catch(() => this.gate.disconnect());
      if (mayEnd()) this.endManual('user_away');
      else await this.gate.disconnect();
    });
  }

  private endManual(reason: string): void {
    this.journal.epoch = this.epoch;
    this.journal.append('manual_end', { reason });
    this.store.set('manual', 0);
    this.showNotice(null);
  }

  /**
   * The user says that work can go on, and which accounts are no longer stopped by a challenge. `epoch` is the one in
   * which that was said. A later request for the browser prevails, so it is checked again right before the change,
   * which happens all at once. Using the machine meanwhile only makes the queue wait.
   */
  async resume(epoch: number, accounts: readonly string[] = []): Promise<void> {
    const { gate, governor, journal, presence, store } = this;
    const check = () => {
      if (epoch !== this.epoch) throw new StopError('stale_epoch', `the current epoch is ${this.epoch}`);
    };
    await this.entering;
    await this.exclusive(async () => {
      check();
      if (this.manual !== null) {
        if (presence.failed) presence.restart();
        if (presence.failed) throw new StopError('user_active', 'the user still cannot be detected');
        try {
          await gate.connect({ byUser: true });
          check();
        } catch (error) {
          await gate.disconnect();
          throw error instanceof StopError ? error : new StopError('user_active', 'the connection to Chrome could not be made');
        }
        this.endManual('resumed');
      }
      for (const account of accounts) {
        if (governor.isStopped(account)) {
          journal.append('account_resumed', { account, by: 'user' });
          this.validSinceIn.set(account, store.increment('epoch'));
          if (!this.active) journal.epoch = this.epoch;
        }
        await gate.takeBack(store.releaseTabs(account)).catch((error: unknown) => console.error(error));
      }
    });
    this.wake.abort();
  }

  private isOnlyGeneral(): boolean {
    return Object.values(this.config.sites).every(({ general }) => general !== undefined);
  }

  async stop(): Promise<void> {
    this.closing = true;
    this.presence.stop();
    const error = new StopError('cancelled', 'the service is shutting down');
    this.rejectQueue(error);
    this.preparing?.abort(error);
    const { active } = this;
    if (active) await this.close(active, 'shutdown');
    this.wake.abort();
    await this.exclusive(() => Promise.resolve());
  }

  /** Writes a refusal that has no session in the action log. */
  refuse(reason: StopReason, criterion: string, detail: string, retryAt?: number): StopError {
    this.journal.append('refusal', { session: null, reason, criterion });
    return new StopError(reason, { detail, ...(retryAt !== undefined && { retryAt: new Date(retryAt).toISOString() }) });
  }

  private refuseManual(): StopError {
    const detail = this.manual === 'watch_failed' ? 'the user cannot be detected, and only they can allow the automation to continue' : 'the browser is in the hands of the user';
    return this.refuse('user_active', 'manual', detail);
  }

  private checkUser(): void {
    if (this.manual !== null) throw this.refuseManual();
    if (this.untilAway > 0) throw new Postponed();
  }

  private refuseBy({ criterion, detail, retryAt }: Refusal): StopError {
    return this.refuse('limit_reached', criterion, detail, retryAt);
  }

  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.turn.then(work);
    this.turn = result.catch(() => {});
    return result;
  }

  private ordered(): Waiting[] {
    return this.queue.toSorted((a, b) => a.rank - b.rank || a.order - b.order);
  }

  private drop(waiting: Waiting): void {
    this.queue = this.queue.filter((other) => other !== waiting);
  }

  private rejectQueue(error: StopError): void {
    for (const waiting of this.queue.splice(0)) waiting.reject(error);
  }

  /** Hands the browser to whoever comes next, for as long as the service runs. */
  private async serve(): Promise<void> {
    while (!this.closing) {
      this.wake = new AbortController();
      const now = this.clock.now();
      const userFor = this.active ? 0 : this.untilAway;
      if (userFor > 0) this.pausedAt ??= now;
      else this.unpause(now);
      if (userFor === 0 && !this.active && this.manual === 'user_active') {
        await this.endUserActivity().catch((error: unknown) => console.error(error));
        if (this.manual === 'user_active') await this.clock.sleep(RETRY_MS, { signal: this.wake.signal }).catch(() => {});
        continue;
      }
      for (const waiting of this.queue.filter((w) => userFor === 0 && now >= w.expiresAt)) {
        this.drop(waiting);
        waiting.reject(this.refuse('limit_reached', 'queue', 'the request waited too long in the queue'));
      }
      if (this.active && this.active.grant.info.mode !== 'withdraw' && this.queue.some((w) => w.request.mode === 'withdraw')) {
        this.active.grant.yield('preempted', 'the session gave way to an urgent withdrawal', this.config.policy.preemptMs);
      }
      const next = this.active || this.manual || userFor > 0 ? undefined : this.ordered().find((w) => now >= w.notBefore);
      if (next) {
        this.drop(next);
        await this.exclusive(() => this.start(next));
        continue;
      }
      const instants = this.queue.map((w) => (this.active || this.manual ? w.expiresAt : Math.min(w.notBefore, w.expiresAt)));
      const until = userFor > 0 ? now + userFor : Math.min(...instants);
      await (Number.isFinite(until) ? this.clock.sleep(until - now, { signal: this.wake.signal }) : aborted(this.wake.signal)).catch(() => {});
    }
  }

  private unpause(now: number): void {
    if (this.pausedAt === null) return;
    for (const waiting of this.queue) waiting.expiresAt += now - Math.max(this.pausedAt, waiting.plannedAt);
    this.pausedAt = null;
  }

  private async start(waiting: Waiting): Promise<void> {
    const { request, signal } = waiting;
    let session: Session;
    this.preparing = new AbortController();
    try {
      session = await this.create(waiting, AbortSignal.any([this.preparing.signal, ...(signal ? [signal] : [])]));
    } catch (error) {
      if (!(error instanceof Postponed)) waiting.reject(error instanceof Error ? error : new Error(String(error)));
      else if (!signal?.aborted) this.queue.push(waiting);
      return;
    } finally {
      this.preparing = null;
    }
    // From here on it exists, and giving up means ending it.
    const giveUp = () => session.grant.stop('cancelled', 'the request was cancelled');
    if (signal?.aborted) giveUp();
    signal?.addEventListener('abort', giveUp, { once: true });
    try {
      await this.gate.handOver(session);
      session.grant.check();
      waiting.resolve(session);
    } catch (error) {
      session.grant.stop('session_expired', `the browser could not be opened for ${request.account}`);
      waiting.reject(session.grant.stopped ?? (error as Error));
    } finally {
      signal?.removeEventListener('abort', giveUp);
    }
  }

  /** Everything that is checked before a session exists. The last check and its line in the action log are not separated by any wait. */
  private async create({ request, plannedAt, jitterMs }: Waiting, signal: AbortSignal): Promise<Session> {
    const { config, governor, journal, store } = this;
    try {
      journal.settle();
    } catch (error) {
      console.error(error);
      throw new StopError('session_expired', 'the action log cannot be written');
    }
    this.checkUser();
    this.checkEpoch(request.epoch, request.account);
    const site = config.sites[request.site]!;
    if (!this.gate.accepts(site)) throw this.refuse('forbidden', 'input-driver', 'this site only accepts the input of Windows');
    // Only strict sites depend on the connection.
    const network = site.general ? NOT_CHECKED : await this.askNetwork(request.mode, signal);
    signal.throwIfAborted();
    if (!network || (network !== NOT_CHECKED && network.router !== config.homeRouter)) throw this.refuse('forbidden', 'network', 'the internet connection does not go only through the router of the home, as with a VPN or an exit node, or this could not be confirmed');
    const { obstacle } = this.gate;
    if (obstacle) throw this.refuse('moved', 'screen', obstacle);
    const isNew = !this.gate.connected;
    if (isNew) await this.reconnect(signal);
    if (!site.simulated && !site.general && !this.gate.trusted) throw this.refuse('forbidden', 'chrome-check', 'Chrome did not pass the self-check');
    // Connecting took a moment, in which the user may have arrived.
    signal.throwIfAborted();
    this.checkUser();
    // With the general policy nothing depends on who used the browser before, and closing its window is not a refusal.
    if (!(isNew && site.general)) this.checkEpoch(request.epoch, request.account);

    const start = journal.now();
    const refusal = governor.refuseSession(request, start, { real: this.clock.now() });
    if (refusal) throw this.refuseBy(refusal);
    const { id, client, agent, account, mode, priority, sale, object } = request;
    const info = { session: id, generation: store.increment('generation'), client, agent, site: request.site, account, mode, priority, sale, object };
    journal.append('session_start', {
      session: info.session,
      generation: info.generation,
      client,
      site: request.site,
      account,
      mode,
      priority,
      plannedAt: new Date(plannedAt).toISOString(),
      jitterMs,
      network,
      ...(sale !== undefined && { sale }),
      ...(object !== undefined && { object }),
    });
    const grant = new Grant(info, this.clock, site.general?.leaseMs ?? config.policy.leaseMs, governor.sessionEnd(mode, start, account));
    const session = new Session(grant, site, new References(() => this.allocateRef()));
    this.active = session;
    session.over = this.finishWhenOver(session);
    return session;
  }

  /** The answer of the probe, or null when it fails or takes too long. */
  private async askNetwork(mode: Mode, signal: AbortSignal): Promise<Network | null> {
    const { withdraw, routine } = this.config.policy.networkMs;
    const over = new AbortController();
    const either = AbortSignal.any([signal, over.signal]);
    const limit = this.clock.sleep(mode === 'withdraw' ? withdraw : routine, { signal: either }).then(() => null, () => null);
    try {
      return await Promise.race([this.probe(either).catch(() => null), limit]);
    } finally {
      over.abort();
    }
  }

  /** Chrome was closed or restarted, as after a manual intervention, so earlier decisions are no longer valid. That includes the request that is waiting for it. The first time, nobody can have used it. */
  private async reconnect(signal: AbortSignal): Promise<void> {
    const isFirst = !this.gate.tried;
    try {
      const facts = await this.gate.connect();
      signal.throwIfAborted();
      const epoch = this.store.increment('epoch');
      if (!isFirst) this.validSince = epoch;
      this.journal.epoch = epoch;
      this.journal.append('service_start', { ...facts, policy: policyFacts(this.config) });
    } catch (error) {
      await this.gate.disconnect();
      signal.throwIfAborted();
      if (error instanceof StopError) throw error;
      throw new StopError('session_expired', `there is no connection to Chrome (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  private async finishWhenOver(session: Session): Promise<void> {
    await aborted(session.grant.signal);
    const { reason } = session.grant.stopped!;
    // The gate has already started another epoch.
    if (reason === 'challenge' || reason === 'login_required') this.validSinceIn.set(session.grant.info.account, this.epoch);
    await this.work;
    if (reason !== 'user_active') await this.gate.release();
    session.end();
    this.write('session_end', { session: session.id, reason: session.closedAs ?? reason });
    // A challenge started another one.
    if (this.manual === null) this.journal.epoch = this.epoch;
    this.active = null;
    this.wake.abort();
  }

  private allocateRef(): number {
    if (this.nextRef > this.lastRef) {
      this.lastRef = this.store.increment('refs', REFS_AT_A_TIME);
      this.nextRef = this.lastRef - REFS_AT_A_TIME + 1;
    }
    this.nextRef += 1;
    return this.nextRef - 1;
  }
}

export function policyFacts(config: Config) {
  return {
    version: config.version,
    homeRouter: config.homeRouter ?? null,
    accounts: Object.entries(config.accounts).map(([account, { site, createdAt }]) => ({ account, site, createdAt: createdAt ?? null })),
  };
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}
