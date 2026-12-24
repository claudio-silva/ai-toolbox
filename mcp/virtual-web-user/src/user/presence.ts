import type { Clock } from '../clock.ts';

/** One mouse or keyboard event of the machine, whoever caused it. */
export interface MachineInput {
  /** The value that the service puts on its own events; anything else came from the user. */
  mark: number;
}

/**
 * Every mouse and keyboard event of the machine, including those that arrive through remote access. The
 * implementation runs apart from the executor, for as long as the service does, and calls the listener as soon as each
 * event happens. Input that it only learns about indirectly, without knowing whose it is, counts as the user's.
 */
export interface InputSource {
  /** `failed` is called when events may be missed from then on. May be called again, after `stop` or a failure. */
  start(listener: (event: MachineInput) => void, failed: (error: Error) => void): void;
  /** When the machine was last used before `start`, or null when that is not known. It may include the service's own input. */
  lastBefore(): number | null;
  /** Whether a button or a key is down now. One that is held still causes no events. */
  isHeld(): boolean;
  stop(): void;
}

/** A small window above all others. It never takes the focus, clicks or keys, and stays until it is hidden. */
export interface ScreenNotice {
  show(text: string): void;
  hide(): void;
}

/** Where the last instant of the user is kept, for the next start of the service. */
export interface LastInput {
  read(): number | null;
  write(at: number): void;
}

/** The instant is not written more often than this. */
const SAVE_MS = 1000;
/** How soon to look again at a button that is held. */
const HELD_MS = 1000;

/** Tells the input of the user from the input of the service, and remembers when the user was last there. */
export class UserPresence {
  private readonly source: InputSource;
  private readonly mark: number;
  private readonly clock: Clock;
  private readonly saved: LastInput;
  private saveAgainAt = Number.NEGATIVE_INFINITY;
  /** On the monotonic clock, so that correcting the system time neither shortens nor prolongs the wait. */
  private last: number | null = null;
  private listeners: { touched: () => void; failed: (error: Error) => void } | null = null;
  /** Events may have been missed, so nobody knows whether the user is there. */
  failed = false;

  constructor(parts: { source: InputSource; mark: number; clock: Clock; saved: LastInput }) {
    this.source = parts.source;
    this.mark = parts.mark;
    this.clock = parts.clock;
    this.saved = parts.saved;
  }

  /** `touched` runs inside the event, before anything else can be emitted. */
  start(touched: () => void, failed: (error: Error) => void): void {
    this.listeners = { touched, failed };
    // The machine's own counter includes the input of the service, so it can only make the wait longer.
    const known = [this.saved.read(), this.source.lastBefore()].filter((at) => at !== null);
    if (known.length > 0) this.last = this.clock.monotonic() - Math.max(0, this.clock.now() - Math.max(...known));
    this.listen();
  }

  /** After a failure, tries again. Whatever happened meanwhile is not known, so the user counts as having been there. */
  restart(): void {
    this.source.stop();
    this.failed = false;
    this.last = this.clock.monotonic();
    this.listen();
  }

  stop(): void {
    this.listeners = null;
    this.source.stop();
  }

  /** Milliseconds until the user counts as away: 0 when that is already so, and infinite when it cannot be known. */
  untilAway(quietMs: number): number {
    if (this.failed) return Number.POSITIVE_INFINITY;
    const left = this.last === null ? 0 : Math.max(0, this.last + quietMs - this.clock.monotonic());
    return left === 0 && this.source.isHeld() ? HELD_MS : left;
  }

  private listen(): void {
    const fail = (error: Error) => {
      if (this.failed || !this.listeners) return;
      this.failed = true;
      this.listeners.failed(error);
    };
    try {
      this.source.start(({ mark }) => {
        if (mark === this.mark) return;
        this.last = this.clock.monotonic();
        this.listeners?.touched();
        this.save(this.last);
      }, fail);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** What is written is never earlier than the last event, so a crash can only make the wait longer. */
  private save(now: number): void {
    if (now < this.saveAgainAt) return;
    this.saveAgainAt = now + SAVE_MS;
    try {
      // Another process can only compare it with the time of the system.
      this.saved.write(this.clock.now() + SAVE_MS);
    } catch (error) {
      console.error(error);
    }
  }
}
