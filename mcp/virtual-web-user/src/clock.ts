export interface SleepOptions {
  signal?: AbortSignal | undefined;
  /** A deliberate human-like pause, as opposed to waiting for something. Test clocks may skip it. */
  pause?: boolean;
}

/** Every instant and every delay of the service comes from here, so that limits can be tested without real waits. */
export interface Clock {
  now(): number;
  /** Milliseconds from an arbitrary instant, for durations: corrections of the system time do not change it, and it means nothing to another process. */
  monotonic(): number;
  /** Rejects with the reason of `signal` when it is aborted. */
  sleep(ms: number, options?: SleepOptions): Promise<void>;
}

/** Uniform in [0, 1). */
export type Random = () => number;

export const systemClock: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  sleep: (ms, { signal } = {}) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason as Error);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason as Error);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, Math.max(0, ms));
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

export function between(random: Random, [min, max]: readonly [number, number]): number {
  return min + random() * (max - min);
}
