import type { Clock, SleepOptions } from '../../src/clock.ts';

interface Sleeper {
  at: number;
  wake: () => void;
}

/**
 * Real time plus whatever was skipped: deliberate pauses take no time, waits for something to happen take the
 * time they need, and a test can jump ahead. Every sleeper sees the jumps.
 */
export class TestClock implements Clock {
  private offset: number;
  private skipped = 0;
  private readonly sleepers = new Set<Sleeper>();
  private timer: NodeJS.Timeout | undefined;
  /** Total of the pauses skipped, to tell the time of the service from the time of a person. */
  paused = 0;

  constructor(start: string | number) {
    this.offset = new Date(start).getTime() - Date.now();
  }

  now(): number {
    return Date.now() + this.offset;
  }

  monotonic(): number {
    return performance.now() + this.skipped;
  }

  /** Time goes by. */
  advance(ms: number): void {
    this.skipped += Math.ceil(ms);
    this.correct(ms);
  }

  /** Somebody changes the system time, forwards or backwards. */
  correct(ms: number): void {
    this.offset += Math.ceil(ms);
    this.fire();
  }

  /** Jumps to an instant, one deadline at a time, so that whatever expires on the way happens first. */
  private skipTo(sleeper: Sleeper): void {
    // Through the event loop, so that messages from Chrome are not starved.
    setImmediate(() => {
      if (!this.sleepers.has(sleeper)) return;
      const next = Math.min(...[...this.sleepers].map(({ at }) => at));
      if (next > this.now()) this.advance(next - this.now());
      else this.fire();
      this.skipTo(sleeper);
    });
  }

  sleep(ms: number, { signal, pause = false }: SleepOptions = {}): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason as Error);
      const sleeper: Sleeper = {
        at: this.now() + Math.ceil(Math.max(0, ms)),
        wake: () => {
          this.sleepers.delete(sleeper);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        this.sleepers.delete(sleeper);
        this.schedule();
        reject(signal?.reason as Error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.sleepers.add(sleeper);
      if (pause && ms > 0) {
        this.paused += ms;
        this.skipTo(sleeper);
      } else this.schedule();
    });
  }

  private fire(): void {
    const now = this.now();
    for (const sleeper of this.sleepers) if (sleeper.at <= now) sleeper.wake();
    this.schedule();
  }

  private schedule(): void {
    clearTimeout(this.timer);
    const next = Math.min(...[...this.sleepers].map(({ at }) => at));
    if (!Number.isFinite(next)) return;
    this.timer = setTimeout(() => this.fire(), Math.max(0, Math.min(next - this.now(), 2 ** 31 - 1)));
  }
}

/** Reproducible randomness (mulberry32). */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
