import type { Random } from '../clock.ts';
import type { Point } from '../protocol.ts';

/** A point of a trajectory and the time since the previous one. */
export interface PathPoint extends Point {
  wait: number;
}

/** `ShiftEnter` writes a line break. `Enter` alone would submit many forms, so no driver has it. */
export type Key = 'Tab' | 'Escape' | 'ArrowDown' | 'ArrowUp' | 'Delete' | 'SelectAll' | 'ShiftEnter';

/** What an implementation receives with each call. */
export interface InputContext {
  /** Throws when the work may not continue. Implementations call it before every event, except a release. */
  guard(): void;
  /** A deliberate human-like pause. Like `wait`, it is interrupted when the work may not continue. */
  pause(ms: number): Promise<void>;
  /** Time for something to happen. */
  wait(ms: number): Promise<void>;
  /** Waits for the browser, but not beyond the moment when the work may not continue: a page may take long to answer. */
  until<T>(work: Promise<T>): Promise<T>;
  /** Milliseconds from an arbitrary instant, to measure a rhythm. */
  now(): number;
  random: Random;
}

/**
 * Mouse and keyboard. Moving, confirming, pressing and releasing are separate operations: the decision to
 * press belongs to the caller, which confirms the target in the page in between. Coordinates are CSS pixels
 * relative to the visible area of the page; converting them to the screen is up to each implementation.
 */
export interface InputDriver {
  readonly kind: 'cdp' | 'windows';
  accepts(site: { simulated: boolean }): boolean;
  /** Why no window of Chrome may appear now, or null. Chrome can come to the front by itself when it starts or opens a tab. */
  obstacle?(): string | null;
  /** Where the pointer is, which may be outside the page, or null when it is not known. */
  position(): Promise<Point | null>;
  move(context: InputContext, path: readonly PathPoint[]): Promise<void>;
  /** Checks what the page cannot show: the pointer is there and the window is in the foreground. */
  confirm(context: InputContext, at: Point): Promise<void>;
  press(context: InputContext): Promise<void>;
  /** Never refused: a button that was pressed has to be released. */
  release(): Promise<void>;
  /** Positive scrolls down. */
  wheel(context: InputContext, deltaY: number): Promise<void>;
  key(context: InputContext, key: Key): Promise<void>;
  /** One character as people see it, which may have several code points. The rhythm belongs to the caller. */
  type(context: InputContext, character: string): Promise<void>;
  /** `open` presses the button that opens the file window; resolves when the files were chosen and it closed. */
  chooseFiles(context: InputContext, open: () => Promise<void>, files: readonly string[]): Promise<void>;
  navigate(context: InputContext, url: string): Promise<void>;
  back(context: InputContext, entry: { id: number }): Promise<void>;
  /** The page is another one, so the state of the pointer is not known. */
  reset(): void;
}
