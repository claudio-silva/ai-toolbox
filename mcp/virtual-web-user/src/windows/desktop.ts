import type { Point, Rect } from '../protocol.ts';
import type { Layouts } from './keyboard.ts';
import { PRIMARY } from './send.ts';
import { win32, type Emission } from './win32.ts';

/** What the input needs from Windows. A window is its handle. */
export interface Desktop extends Layouts {
  send(events: readonly Emission[], mark: number): boolean;
  /** The time of the last input of the machine, whoever caused it, in the units of Windows. */
  lastInputTick(): number;
  cursor(): Point;
  /** All the screens together. */
  screen(): Rect;
  /** The physical button that clicks. */
  primaryButton(): number;
  foreground(): number;
  /** The top-level window that would receive a click. */
  windowAt(point: Point): number;
  /** The windows of a process that show a web page. */
  pageWindows(pid: number): number[];
  /** The areas with a web page in a window, none if it is completely covered. */
  pageAreas(window: number): Rect[];
  frameOf(window: number): Rect | null;
  /** Physical pixels for each one of a screen with the scale of 100%. */
  scaleOf(window: number): number;
  isMinimised(window: number): boolean;
  restore(window: number): void;
  /** Puts a window above the others without giving it the focus. It does not stay on top of those that come later. */
  raise(window: number): void;
  /** Whether a program that occupies a whole screen has the focus, or is where a window is. A minimised one counts as being on the screen that it left. Without one, it looks at the main screen. */
  isFullScreenInFront(window: number | null): boolean;
  /** A point of the title bar without tabs or buttons, that no other window covers. */
  emptyTitle(window: number): Point | null;
  /** The layout of the keyboard in the window that has the focus. */
  layout(): number;
  capsLock(): boolean;
  /** The file window that belongs to a window. */
  fileWindow(owner: number): number | null;
  fileNameBox(fileWindow: number): number | null;
  textOf(control: number): string;
  /** What the address bar of a file window shows. */
  addressOf(fileWindow: number): string[];
  isOpen(window: number): boolean;
  close(window: number): void;
}

const PAGE_AREA = 'Chrome_RenderWidgetHostHWND';
const CHROME = 'Chrome_WidgetWin_1';
const DIALOG = '#32770';
const NAME_BOX = 1148;
const HIT_TEST = 0x84;
const TITLE_BAR = 2;
const CLOSE = 0x10;
const OWNER = 4;
const ROOT = 2;
const RESTORE = 9;
const [TOPMOST, NOT_TOPMOST] = [-1, -2];
/** Without moving it, changing its size, giving it the focus, or waiting for its program. */
const ONLY_ORDER = 0x1 | 0x2 | 0x10 | 0x4000;
const STYLE = -16;
const CAPTION = 0xc0_0000;
/** The desktop itself, which also covers the screen. */
const DESKTOPS = ['Progman', 'WorkerW'];
const SWAPPED = 23;
const CAPS_LOCK = 0x14;

const only = (found: number[]) => found[0] ?? null;

export function windowsDesktop(): Desktop {
  const w = win32();
  const allAreasOf = (window: number) => w.children(window).filter((child) => w.classOf(child) === PAGE_AREA);
  /** Chrome hides them while other windows cover the whole window, or it is minimised. */
  const areasOf = (window: number) => allAreasOf(window).filter((child) => w.IsWindowVisible(child));
  const rootAt = (point: Point) => w.GetAncestor(w.WindowFromPoint(point), ROOT);
  const isFullScreen = (window: number) => {
    const [frame, screen] = [w.frameOf(window), w.screenOf(window)];
    if (!frame || !screen || DESKTOPS.includes(w.classOf(window))) return false;
    // A maximised window also covers the screen when the taskbar hides by itself, but it keeps its title bar.
    if (w.IsZoomed(window) && (w.GetWindowLongW(window, STYLE) & CAPTION) === CAPTION) return false;
    return frame.x <= screen.x && frame.y <= screen.y && frame.x + frame.width >= screen.x + screen.width && frame.y + frame.height >= screen.y + screen.height;
  };
  return {
    send: (events, mark) => w.send(events, mark),
    lastInputTick: () => w.lastInputTick(),
    cursor: () => w.cursor(),
    screen: () => ({ x: w.GetSystemMetrics(76), y: w.GetSystemMetrics(77), width: w.GetSystemMetrics(78), height: w.GetSystemMetrics(79) }),
    primaryButton: () => (w.GetSystemMetrics(SWAPPED) ? PRIMARY.right : PRIMARY.left),
    foreground: () => w.GetForegroundWindow(),
    windowAt: rootAt,
    pageWindows: (pid) => w.windows().filter((window) => w.IsWindowVisible(window) && w.ownerOf(window).pid === pid && w.classOf(window) === CHROME && allAreasOf(window).length > 0),
    pageAreas: (window) => areasOf(window).map((area) => w.insideOf(area)).filter((area) => area !== null),
    frameOf: (window) => w.frameOf(window),
    scaleOf: (window) => w.GetDpiForWindow(window) / 96,
    isMinimised: (window) => w.IsIconic(window) !== 0,
    restore: (window) => void w.ShowWindowAsync(window, RESTORE),
    raise(window) {
      // Windows would leave it behind the window that has the focus. It is always made a normal one again.
      for (const place of [TOPMOST, NOT_TOPMOST]) w.SetWindowPos(window, place, 0, 0, 0, 0, ONLY_ORDER);
    },
    isFullScreenInFront(window) {
      const main = { x: 0, y: 0, width: w.GetSystemMetrics(0), height: w.GetSystemMetrics(1) };
      const frame = window === null ? main : w.IsIconic(window) ? w.screenOf(window) : w.frameOf(window);
      const there = frame ? rootAt({ x: Math.round(frame.x + frame.width / 2), y: Math.round(frame.y + frame.height / 2) }) : 0;
      return [w.GetForegroundWindow(), there].some((one) => one !== 0 && one !== window && isFullScreen(one));
    },
    emptyTitle(window) {
      const frame = w.frameOf(window);
      if (!frame) return null;
      const y = frame.y + Math.round((18 * w.GetDpiForWindow(window)) / 96);
      // From the right, because the tabs start on the left.
      for (let part = 0.9; part > 0.1; part -= 0.02) {
        const point = { x: Math.round(frame.x + frame.width * part), y };
        if (rootAt(point) === window && w.ask(window, HIT_TEST, point) === TITLE_BAR) return point;
      }
      return null;
    },
    layout: () => w.GetKeyboardLayout(w.ownerOf(w.GetForegroundWindow()).thread),
    capsLock: () => (w.GetKeyState(CAPS_LOCK) & 1) === 1,
    fileWindow: (owner) => only(w.windows().filter((window) => w.IsWindowVisible(window) && w.classOf(window) === DIALOG && w.GetWindow(window, OWNER) === owner)),
    fileNameBox: (window) => only(w.children(window).filter((child) => w.classOf(child) === 'Edit' && w.GetDlgCtrlID(child) === NAME_BOX)),
    textOf: (control) => w.textOf(control),
    addressOf: (window) => w.children(window).filter((child) => w.classOf(child) === 'ToolbarWindow32').map((child) => w.textOf(child)).filter(Boolean),
    isOpen: (window) => w.IsWindowVisible(window) !== 0,
    close: (window) => void w.PostMessageW(window, CLOSE, 0, 0),
    scanOf: (virtualKey, layout) => w.MapVirtualKeyExW(virtualKey, 4, layout),
    write: (virtualKey, scan, state, layout) => w.write(virtualKey, scan, state, layout),
  };
}
