import { parentPort } from 'node:worker_threads';
import { isFromTouch, originOf } from './origin.ts';
import { releaseAll, releaseKeys, type Send } from './send.ts';
import { READY, Slot, ThreadMessage, type Shared } from './shared.ts';
import { TickCheck } from './tick-check.ts';
import { win32, type HookEvent, type Message } from './win32.ts';

const KEYBOARD = 13;
const MOUSE = 14;
const TIMER = 0x113;
const CHECK_MS = 50;
const KEY_UP = 0x80;
const BUTTON_UP: ReadonlySet<number> = new Set([0x202, 0x205]);
const MOVEMENT = 0x200;

/**
 * Watches the mouse and the keyboard of the whole machine, until it is told to end. It has a thread of its own, so
 * that it depends on nothing that the service is doing, and because Windows makes the user wait for each answer.
 */
export function watch(shared: Shared): void {
  const w = win32();
  const { slots } = shared;
  w.usePhysicalPixels();
  const thread = w.GetCurrentThreadId();
  const mark = Atomics.load(slots, Slot.Mark);
  const send: Send = (events) => w.send(events, mark);
  const ticks = new TickCheck(w.lastInputTick());

  const touched = (byOther = false) => {
    const isFirst = Atomics.exchange(slots, Slot.Pending, 1) === 0;
    // Before the event goes on, so that a Shift of the service does not change the first key of the user.
    releaseKeys(shared, send);
    // While a button of the user goes down or up, or a finger touches the screen, Windows would wait up to half a second
    // for a thread that releases a button and also watches, and the watch would not see that release. The thread of the
    // notice does it instead.
    if (byOther) w.PostThreadMessageW(Atomics.load(slots, Slot.Notice) === READY ? Atomics.load(slots, Slot.NoticeThread) : thread, ThreadMessage.Release, 0, 0);
    else releaseAll(shared, send);
    if (isFirst) parentPort!.postMessage(null);
  };
  /** Returns whether the event is discarded. */
  const see = (event: HookEvent, isKey: boolean, isUp: boolean, byOther = false): boolean => {
    ticks.saw(event.time);
    const origin = originOf({ isKey, scan: event.scanCode, mark: Number(event.dwExtraInfo) }, mark);
    if (origin === 'user') touched(byOther);
    if (origin !== 'own') return false;
    Atomics.store(slots, Slot.SeenAt, event.time | 0);
    Atomics.add(slots, Slot.Seen, 1);
    // It was already on its way when the user arrived. Nothing of the user is ever discarded.
    return !isUp && Atomics.load(slots, Slot.Pending) === 1;
  };
  const unhook = [
    w.hook(KEYBOARD, (_, event) => see(event, true, (event.flags & KEY_UP) !== 0)),
    w.hook(MOUSE, (message, event) => see(event, false, BUTTON_UP.has(message), message !== MOVEMENT || isFromTouch(Number(event.dwExtraInfo)))),
  ];
  w.SetTimer(0, 0, CHECK_MS, null);
  Atomics.store(slots, Slot.WatchThread, thread);
  Atomics.store(slots, Slot.Watch, READY);
  Atomics.notify(slots, Slot.Watch);

  const message: Message = { message: 0 };
  while (w.GetMessageW(message, 0, 0, 0) > 0) {
    if (message.message === TIMER) {
      if (ticks.misses(w.lastInputTick())) touched(true);
      if (Atomics.exchange(slots, Slot.Unreleased, 0) === 1) releaseAll(shared, send);
    } else if (message.message === ThreadMessage.Release) releaseAll(shared, send);
    w.TranslateMessage(message);
    w.DispatchMessageW(message);
  }
  // The service may be ending because of an error, in the middle of a drag.
  releaseAll(shared, send);
  for (const end of unhook) end();
}
