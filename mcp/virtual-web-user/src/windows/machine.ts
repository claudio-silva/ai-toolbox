import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { InputFactory } from '../gate.ts';
import type { InputSource, MachineInput, ScreenNotice } from '../user/presence.ts';
import { windowsDesktop } from './desktop.ts';
import { WindowsInput } from './input.ts';
import { PROGRAM } from './koffi.ts';
import { createShared, READY, Slot, ThreadMessage, writeText, type Shared, type ThreadData } from './shared.ts';
// The installed program is a single file, which runs again in each thread, so the code of the threads has to be in it.
import './thread.ts';
import { win32, type Win32 } from './win32.ts';

const START_MS = 15_000;
const END_MS = 1000;
/** All the keys and buttons, except the one that Windows uses for text without keys. */
const VIRTUAL_KEYS = Array.from({ length: 254 }, (_, index) => index + 1).filter((key) => key !== 0xe7);

/** What the input needs to know about the user. */
export interface Watch {
  readonly shared: Shared;
  /** Deals at once with what the user did, if anything. Returns whether there was something. */
  userActed(): boolean;
  /** The watch does not see everything, so the user could be there without being noticed. */
  fail(error: Error): void;
}

/** The mouse, the keyboard, and the screen of the user of this machine. */
export class WindowsMachine implements InputSource, ScreenNotice, Watch {
  shared = createShared();
  private readonly w: Win32;
  private mark = 0;
  private listener: ((event: MachineInput) => void) | null = null;
  private failed: ((error: Error) => void) | null = null;
  /** The text of the notice, while there is one. */
  private text: string | null = null;

  constructor() {
    if (process.platform !== 'win32') throw new Error('the input of Windows only exists on Windows');
    this.w = win32();
    if (this.w.session() === 0) throw new Error('the input of Windows needs the desktop of the user, and this program was started as a service or through a remote shell; start it from the desktop, or with a scheduled task that runs when the user signs in');
    this.w.usePhysicalPixels();
    // The pauses between the points of a movement are shorter than the usual timer of Windows.
    this.w.timeBeginPeriod(1);
    // Node.js cannot end a thread that is inside Windows: without this, the program would fail or never end after an error.
    process.on('exit', () => this.stop());
  }

  readonly input: InputFactory = (channel, mark) => {
    this.mark = mark;
    return new WindowsInput(channel, windowsDesktop(), this, mark);
  };

  start(listener: (event: MachineInput) => void, failed: (error: Error) => void): void {
    this.shared = createShared();
    Atomics.store(this.shared.slots, Slot.Mark, this.mark);
    this.listener = listener;
    this.failed = failed;
    this.run('watch', Slot.Watch);
    this.run('notice', Slot.Notice);
    if (this.text !== null) this.show(this.text);
  }

  lastBefore(): number {
    return Date.now() - this.w.idleMs();
  }

  isHeld(): boolean {
    return VIRTUAL_KEYS.some((key) => this.w.isDown(key));
  }

  stop(): void {
    this.listener = null;
    this.failed = null;
    for (const [slot, thread] of [[Slot.Watch, Slot.WatchThread], [Slot.Notice, Slot.NoticeThread]] as const) {
      if (Atomics.load(this.shared.slots, slot) !== READY) continue;
      this.tell(thread, ThreadMessage.Quit);
      Atomics.wait(this.shared.slots, slot, READY, END_MS);
    }
  }

  userActed(): boolean {
    if (Atomics.exchange(this.shared.slots, Slot.Pending, 0) === 0) return false;
    this.listener?.({ mark: 0 });
    return true;
  }

  fail(error: Error): void {
    this.failed?.(error);
  }

  show(text: string): void {
    this.text = text;
    writeText(this.shared, text);
    this.tell(Slot.NoticeThread, ThreadMessage.Show);
  }

  hide(): void {
    this.text = null;
    this.tell(Slot.NoticeThread, ThreadMessage.Hide);
  }

  private tell(slot: number, message: number): void {
    const thread = Atomics.load(this.shared.slots, slot);
    if (thread !== 0) this.w.PostThreadMessageW(thread, message, 0, 0);
  }

  /** Starts a thread and waits for it, because nothing may happen while nobody is watching. */
  private run(role: ThreadData['virtualWebUser'], slot: number): void {
    const { shared } = this;
    const worker = new Worker(PROGRAM.endsWith('.ts') ? join(dirname(PROGRAM), 'thread.ts') : PROGRAM, { workerData: { virtualWebUser: role, shared } satisfies ThreadData });
    worker.on('message', () => this.userActed());
    worker.on('error', (error) => console.error(error));
    worker.on('exit', () => {
      // One that was told to end has already been replaced, or nobody is listening.
      if (this.shared !== shared) return;
      if (role === 'watch') this.fail(new Error('the watch of the mouse and the keyboard ended'));
      else if (this.failed) console.error(new Error('the notices on the screen are no longer possible'));
    });
    Atomics.wait(shared.slots, slot, 0, START_MS);
    if (Atomics.load(shared.slots, slot) !== READY) throw new Error(`Windows did not allow the ${role === 'watch' ? 'watch of the mouse and the keyboard' : 'notice on the screen'}`);
  }
}
