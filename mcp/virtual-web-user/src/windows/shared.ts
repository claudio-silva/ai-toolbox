/**
 * Memory shared by the thread that sends input, the one that watches the user, and the one of the notice. Those two are
 * blocked inside Windows most of the time, so they cannot receive messages of Node.js.
 */
export const Slot = {
  /** The watch works: 0 while it starts, `READY`, or `FAILED`. */
  Watch: 0,
  /** The same for the notice. */
  Notice: 1,
  WatchThread: 2,
  NoticeThread: 3,
  /** The user did something that the service has not dealt with yet. Nothing is sent meanwhile. */
  Pending: 4,
  /** The value that the service puts on its own events. */
  Mark: 5,
  /** How many events of the service the watch saw. */
  Seen: 6,
  /** The time that Windows gave to the last of them. */
  SeenAt: 7,
  /** A release that Windows refused, to be tried again. */
  Unreleased: 8,
  /** The button of the mouse that is held by the service. */
  Button: 9,
  /** The first of `KEYS` slots with the scan codes of the keys that are held by the service. */
  Keys: 10,
} as const;
export const KEYS = 8;
const SLOTS = Slot.Keys + KEYS;

export const READY = 1;
export const FAILED = 2;

/** Messages to the threads. The first is the one that ends any message loop. */
export const ThreadMessage = { Quit: 0x12, Release: 0x8001, Show: 0x8002, Hide: 0x8003 } as const;

const NOTICE_LENGTH = 1000;

export interface Shared {
  slots: Int32Array<SharedArrayBuffer>;
  /** The text of the notice, which ends at the first zero. */
  text: Uint16Array<SharedArrayBuffer>;
}

export function createShared(): Shared {
  return { slots: new Int32Array(new SharedArrayBuffer(SLOTS * 4)), text: new Uint16Array(new SharedArrayBuffer((NOTICE_LENGTH + 1) * 2)) };
}

export function writeText({ text }: Shared, value: string): void {
  text.fill(0);
  for (let index = 0; index < Math.min(value.length, NOTICE_LENGTH); index += 1) text[index] = value.charCodeAt(index);
}

export function readText({ text }: Shared): string {
  return String.fromCharCode(...text.subarray(0, text.indexOf(0)));
}

/** What a thread of this program receives, which tells it from any other. */
export interface ThreadData {
  virtualWebUser: 'watch' | 'notice';
  shared: Shared;
}
