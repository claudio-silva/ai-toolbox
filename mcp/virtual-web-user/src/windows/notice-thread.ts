import { releaseAll } from './send.ts';
import { readText, READY, Slot, ThreadMessage, type Shared } from './shared.ts';
import { win32, type Message } from './win32.ts';

/** Above the others, never with the focus, transparent to the mouse, and absent from the task bar. */
const EXTENDED = 0x0800_0000 | 0x8 | 0x20 | 0x8_0000 | 0x80;
/** A window without a title, with a border and the text in the middle. */
const STYLE = 0x8080_0001;
const TIMER = 0x113;
const SET_FONT = 0x30;
const ABOVE_ALL = -1;
const NO_ACTIVATE = 0x10;
const [HIDDEN, SHOWN_WITHOUT_FOCUS] = [0, 4];
const OPAQUE = { alpha: 240, byAlpha: 2 };
/** On a screen with the scale of 100%. */
const SIZE = { width: 900, height: 130, top: 24, font: 24, margin: 40 };

/** Owns the window of the notice, and releases what the watch cannot. It is not in the thread of the watch because drawing takes long enough to delay the user. */
export function showNotices(shared: Shared): void {
  const w = win32();
  const { slots } = shared;
  const mark = Atomics.load(slots, Slot.Mark);
  w.usePhysicalPixels();
  const window = w.CreateWindowExW(EXTENDED, 'STATIC', '', STYLE, 0, 0, 100, 100, 0, 0, 0, 0);
  if (!window) throw new Error('Windows refused the window of the notice');
  w.SetLayeredWindowAttributes(window, 0, OPAQUE.alpha, OPAQUE.byAlpha);
  let font = 0;
  let scale = 0;

  /** At the top of the main screen, as it is now: remote access may change it at any moment. */
  const place = () => {
    const now = w.GetDpiForWindow(window) / 96;
    if (now !== scale) {
      scale = now;
      const old = font;
      font = w.CreateFontW(-Math.round(SIZE.font * scale), 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, 'Segoe UI');
      w.SendMessageW(window, SET_FONT, font, 1);
      if (old) w.DeleteObject(old);
    }
    const screen = w.GetSystemMetrics(0);
    const width = Math.min(Math.round(SIZE.width * scale), screen - SIZE.margin);
    w.SetWindowPos(window, ABOVE_ALL, Math.round((screen - width) / 2), Math.round(SIZE.top * scale), width, Math.round(SIZE.height * scale), NO_ACTIVATE);
  };

  w.SetTimer(0, 0, 1000, null);
  Atomics.store(slots, Slot.NoticeThread, w.GetCurrentThreadId());
  Atomics.store(slots, Slot.Notice, READY);
  Atomics.notify(slots, Slot.Notice);

  const message: Message = { message: 0 };
  while (w.GetMessageW(message, 0, 0, 0) > 0) {
    if (message.message === ThreadMessage.Show) {
      w.SetWindowTextW(window, readText(shared));
      place();
      w.ShowWindow(window, SHOWN_WITHOUT_FOCUS);
    } else if (message.message === ThreadMessage.Hide) w.ShowWindow(window, HIDDEN);
    else if (message.message === ThreadMessage.Release) releaseAll(shared, (events) => w.send(events, mark));
    else if (message.message === TIMER && w.IsWindowVisible(window)) place();
    w.TranslateMessage(message);
    w.DispatchMessageW(message);
  }
}
