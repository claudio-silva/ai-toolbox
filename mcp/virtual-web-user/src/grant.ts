import type { Clock, SleepOptions } from './clock.ts';
import { StopError, type StopReason } from './errors.ts';
import type { Mode } from './journal.ts';

export interface GrantInfo {
  session: string;
  generation: number;
  client: string;
  /** Which of the agents that share the key of the client; empty when it did not say. */
  agent: string;
  site: string;
  account: string;
  mode: Mode;
  priority: number;
  /** Only in withdrawals: the sale that justifies it and the only object it may touch. */
  sale?: string | undefined;
  object?: string | undefined;
}

/**
 * The right to use the browser. It ends once, for one reason, and everything that waits on it wakes up then.
 * It is checked before every single read and input, so work that outlives it cannot do anything. An execution
 * can also be interrupted by itself, which leaves the session open for the next one.
 */
export class Grant {
  readonly info: GrantInfo;
  /** Nothing continues past this instant, not even with renewals. */
  readonly end: number;
  private readonly clock: Clock;
  private readonly leaseMs: number;
  private readonly controller = new AbortController();
  private work = new AbortController();
  private expiresAt: number;
  private pending: { error: StopError; at: number; whole: boolean } | null = null;
  private submitting = false;

  constructor(info: GrantInfo, clock: Clock, leaseMs: number, end: number) {
    this.info = info;
    this.clock = clock;
    this.leaseMs = leaseMs;
    this.end = end;
    this.expiresAt = clock.now() + leaseMs;
    void this.watch();
  }

  /** Aborted when the session is over. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get stopped(): StopError | null {
    return this.signal.aborted ? (this.signal.reason as StopError) : null;
  }

  /** Whether the work in progress has to stop, because of the session or of itself. */
  get interrupted(): StopError | null {
    return this.work.signal.aborted ? (this.work.signal.reason as StopError) : this.stopped;
  }

  /** Throws when the work may not continue. */
  check(): void {
    if (!this.signal.aborted) this.evaluate();
    this.signal.throwIfAborted();
    this.work.signal.throwIfAborted();
  }

  renew(): void {
    this.expiresAt = this.clock.now() + this.leaseMs;
  }

  /** Starts another execution in the same session. */
  beginWork(): void {
    this.check();
    this.work = new AbortController();
    this.renew();
  }

  /** Forgets the interruption of an execution that has already stopped. */
  endWork(): void {
    if (!this.signal.aborted) this.work = new AbortController();
    if (this.pending && !this.pending.whole) this.pending = null;
  }

  stop(reason: StopReason, detail: string): void {
    this.finish(new StopError(reason, detail), true);
  }

  /** Stops at the next safe point: at once, or when the submission in progress has its answer or `withinMs` have passed. */
  yield(reason: StopReason, detail: string, withinMs: number): void {
    this.request(new StopError(reason, detail), withinMs, true);
  }

  /** Stops only the execution in progress, with the same care. */
  interrupt(reason: StopReason, detail: string, withinMs: number): void {
    this.request(new StopError(reason, detail), withinMs, false);
  }

  /** From a click with an effect until its confirmation, a request to stop can wait for the answer of the site. */
  beginSubmission(): void {
    this.submitting = true;
  }

  endSubmission(): void {
    this.submitting = false;
    if (this.pending) this.finish(this.pending.error, this.pending.whole);
  }

  async sleep(ms: number, options: Pick<SleepOptions, 'pause'> = {}): Promise<void> {
    this.check();
    await this.clock.sleep(ms, { ...options, signal: this.work.signal });
    this.check();
  }

  /** Waits for `work`, or for the end of the grant if it comes first. */
  async race<T>(work: Promise<T>): Promise<T> {
    // The caller may never look at it, if the check below fails.
    work.catch(() => {});
    this.check();
    const { signal } = this.work;
    const { promise, reject } = Promise.withResolvers<never>();
    const onAbort = () => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([work, promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private request(error: StopError, withinMs: number, whole: boolean): void {
    if (!this.submitting) return this.finish(error, whole);
    // The end of the session prevails over the end of one execution.
    if (this.pending && (this.pending.whole || !whole)) return;
    this.pending = { error, at: this.clock.now() + withinMs, whole };
    void this.evaluateIn(withinMs);
  }

  private async evaluateIn(ms: number): Promise<void> {
    await this.clock.sleep(ms, { signal: this.signal }).catch(() => {});
    if (!this.signal.aborted) this.evaluate();
  }

  private finish(error: StopError, whole: boolean): void {
    if (whole && !this.signal.aborted) this.controller.abort(error);
    if (!this.work.signal.aborted) this.work.abort(error);
  }

  private evaluate(): void {
    const now = this.clock.now();
    if (now >= this.end) this.stop('limit_reached', 'the session reached the end of its time or of the activity window');
    else if (now >= this.expiresAt) this.stop('session_expired', 'the session ended for lack of activity');
    else if (this.pending && now >= this.pending.at) this.finish(this.pending.error, this.pending.whole);
  }

  private async watch(): Promise<void> {
    while (!this.signal.aborted) {
      await this.evaluateIn(Math.min(this.expiresAt, this.end) - this.clock.now());
    }
  }
}
