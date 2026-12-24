/**
 * Two periods of the timer of Windows, as a margin. An event has exactly the same time here and in the watch: they never
 * differed in 336,000 events, so the driver, which compares them right after each of its events, admits no difference.
 */
const TOLERANCE_MS = 32;

/**
 * Finds input that reached Windows but not the watch, such as that of a window with more privileges or of a pen, by
 * comparing the time of the last input of the machine with that of the last event seen. Windows updates it before it
 * calls the watch, so one difference proves nothing: it has to be there at the next check too.
 */
export class TickCheck {
  private seen: number;
  private suspect: number | null = null;

  /** `tick` is the time of the last input, in milliseconds that start again after 32 bits. */
  constructor(tick: number) {
    this.seen = tick;
  }

  saw(tick: number): void {
    this.seen = tick;
  }

  /** Whether there was input that nobody saw. */
  misses(tick: number): boolean {
    const isAhead = (at: number) => ((at - this.seen) | 0) > TOLERANCE_MS;
    if (this.suspect !== null && isAhead(this.suspect)) {
      this.seen = tick;
      this.suspect = null;
      return true;
    }
    this.suspect = isAhead(tick) ? tick : null;
    return false;
  }
}
