import type { InputSource, MachineInput, ScreenNotice } from './presence.ts';

/** Input of the machine for simulated sites, where nobody shares the mouse with the service. Tests emit the events. */
export class SimulatedInputSource implements InputSource {
  private readonly before: number | null;
  private listener: ((event: MachineInput) => void) | null = null;
  private failed: ((error: Error) => void) | null = null;
  /** Something that the user holds down without moving. */
  held = false;
  /** Prevents the next starts. */
  broken = false;

  constructor(before: number | null = null) {
    this.before = before;
  }

  start(listener: (event: MachineInput) => void, failed: (error: Error) => void): void {
    if (this.broken) throw new Error('the input cannot be watched');
    this.listener = listener;
    this.failed = failed;
  }

  lastBefore(): number | null {
    return this.before;
  }

  isHeld(): boolean {
    return this.held;
  }

  stop(): void {
    this.listener = null;
  }

  emit(mark = 0): void {
    this.listener?.({ mark });
  }

  fail(): void {
    this.broken = true;
    this.listener = null;
    this.failed?.(new Error('the input is no longer watched'));
  }
}

export class SimulatedNotice implements ScreenNotice {
  /** What is on the screen now. */
  text: string | null = null;

  show(text: string): void {
    this.text = text;
  }

  hide(): void {
    this.text = null;
  }
}
