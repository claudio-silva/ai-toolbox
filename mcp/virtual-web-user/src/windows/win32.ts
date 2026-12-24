import type { Point, Rect } from '../protocol.ts';
import { loadKoffi } from './koffi.ts';

export interface Message {
  message: number;
}
/** What Windows gives to a hook about a key or the mouse. */
export interface HookEvent {
  scanCode: number;
  flags: number;
  time: number;
  dwExtraInfo: number | bigint;
}
/** One event for `SendInput`. */
export type Emission = { mouse: { flags: number; x?: number; y?: number; data?: number } } | { key: { scan: number; flags: number } };

export type Win32 = ReturnType<typeof declare>;
let declared: Win32 | null = null;

/** The functions of Windows that the service uses. Each thread declares its own. */
export function win32(): Win32 {
  declared ??= declare();
  return declared;
}

const WINDOW_TEXT = 0x0d;
const PER_MONITOR_AWARE = -4;
const ANSWER_MS = 500;
const NEAREST = 2;

function required(what: string, ok: unknown): void {
  if (!ok) throw new Error(`Windows refused ${what}`);
}

function rectOf(read: (hwnd: number, rect: object) => number, hwnd: number): Rect | null {
  const rect = { left: 0, top: 0, right: 0, bottom: 0 };
  return read(hwnd, rect) ? { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top } : null;
}

function list(enumerate: (callback: (hwnd: number) => number) => void): number[] {
  const found: number[] = [];
  enumerate((hwnd) => (found.push(hwnd), 1));
  return found;
}

function declare() {
  const koffi = loadKoffi();
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');
  const gdi32 = koffi.load('gdi32.dll');
  const winmm = koffi.load('winmm.dll');
  // Handles are declared as integers, so that they are plain numbers here.
  const POINT = koffi.struct('POINT', { x: 'long', y: 'long' });
  koffi.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
  koffi.struct('MSG', { hwnd: 'intptr_t', message: 'uint32_t', wParam: 'uintptr_t', lParam: 'intptr_t', time: 'uint32_t', pt: POINT, private: 'uint32_t' });
  koffi.struct('LASTINPUTINFO', { cbSize: 'uint32_t', dwTime: 'uint32_t' });
  const mouseInput = koffi.struct('MOUSEINPUT', { dx: 'long', dy: 'long', mouseData: 'int32_t', dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const keyInput = koffi.struct('KEYBDINPUT', { wVk: 'uint16_t', wScan: 'uint16_t', dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const INPUT = koffi.struct('INPUT', { type: 'uint32_t', u: koffi.union('INPUT_UNION', { mi: mouseInput, ki: keyInput }) });
  const keyEvent = koffi.struct('KBDLLHOOKSTRUCT', { vkCode: 'uint32_t', scanCode: 'uint32_t', flags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const mouseEvent = koffi.struct('MSLLHOOKSTRUCT', { pt: POINT, mouseData: 'uint32_t', flags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const hookPointer = koffi.pointer(koffi.proto('intptr_t __stdcall HOOKPROC(int code, uintptr_t wParam, void *lParam)'));
  koffi.proto('int __stdcall ENUMPROC(intptr_t hwnd, intptr_t lParam)');

  const SendInput = user32.func('uint32_t __stdcall SendInput(uint32_t n, const INPUT *inputs, int size)');
  const SetWindowsHookExW = user32.func('intptr_t __stdcall SetWindowsHookExW(int id, HOOKPROC *proc, intptr_t module, uint32_t thread)');
  const UnhookWindowsHookEx = user32.func('int __stdcall UnhookWindowsHookEx(intptr_t hook)');
  const CallNextHookEx = user32.func('intptr_t __stdcall CallNextHookEx(intptr_t hook, int code, uintptr_t wParam, void *lParam)');
  const SetThreadDpiAwarenessContext = user32.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)');
  const GetLastInputInfo = user32.func('int __stdcall GetLastInputInfo(_Inout_ LASTINPUTINFO *info)');
  const GetCursorPos = user32.func('int __stdcall GetCursorPos(_Out_ POINT *point)');
  const MonitorFromWindow = user32.func('intptr_t __stdcall MonitorFromWindow(intptr_t hwnd, uint32_t otherwise)');
  const GetMonitorInfoW = user32.func('int __stdcall GetMonitorInfoW(intptr_t monitor, void *info)');
  const GetWindowRect = user32.func('int __stdcall GetWindowRect(intptr_t hwnd, _Out_ RECT *rect)');
  const GetClientRect = user32.func('int __stdcall GetClientRect(intptr_t hwnd, _Out_ RECT *rect)');
  const ClientToScreen = user32.func('int __stdcall ClientToScreen(intptr_t hwnd, _Inout_ POINT *point)');
  const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ uint32_t *pid)');
  const EnumWindows = user32.func('int __stdcall EnumWindows(ENUMPROC *callback, intptr_t data)');
  const EnumChildWindows = user32.func('int __stdcall EnumChildWindows(intptr_t parent, ENUMPROC *callback, intptr_t data)');
  const GetClassNameW = user32.func('int __stdcall GetClassNameW(intptr_t hwnd, _Out_ uint16_t *text, int length)');
  const ToUnicodeEx = user32.func('int __stdcall ToUnicodeEx(uint32_t key, uint32_t scan, const uint8_t *state, _Out_ uint16_t *text, int length, uint32_t flags, intptr_t layout)');
  const SendMessageForText = user32.func('intptr_t __stdcall SendMessageTimeoutW(intptr_t hwnd, uint32_t message, uintptr_t length, _Out_ uint16_t *text, uint32_t flags, uint32_t ms, _Out_ uintptr_t *result)');
  const SendMessageTimeoutW = user32.func('SendMessageTimeoutW', 'intptr_t', ['intptr_t', 'uint32_t', 'uintptr_t', 'intptr_t', 'uint32_t', 'uint32_t', koffi.out('uintptr_t *')]);
  const ProcessIdToSessionId = kernel32.func('int __stdcall ProcessIdToSessionId(uint32_t pid, _Out_ uint32_t *session)');
  const GetTickCount = kernel32.func('uint32_t __stdcall GetTickCount()');
  const GetAsyncKeyState = user32.func('int16_t __stdcall GetAsyncKeyState(int key)');
  const inputSize = koffi.sizeof(INPUT);

  const lastInputTick = (): number => {
    const info = { cbSize: 8, dwTime: 0 };
    required('the time of the last input', GetLastInputInfo(info));
    return info.dwTime;
  };

  return {
    /** The calling thread sees physical pixels, whatever the scale of each screen. */
    usePhysicalPixels: () => required('physical pixels', SetThreadDpiAwarenessContext(PER_MONITOR_AWARE)),

    send(events: readonly Emission[], mark: number): boolean {
      const inputs = events.map((event) =>
        'mouse' in event
          ? { type: 0, u: { mi: { dx: event.mouse.x ?? 0, dy: event.mouse.y ?? 0, mouseData: event.mouse.data ?? 0, dwFlags: event.mouse.flags, time: 0, dwExtraInfo: mark } } }
          : { type: 1, u: { ki: { wVk: 0, wScan: event.key.scan, dwFlags: event.key.flags, time: 0, dwExtraInfo: mark } } },
      );
      return SendInput(inputs.length, inputs, inputSize) === inputs.length;
    },
    /** Calls the listener with every event of the machine; when it returns true, the event goes no further. */
    hook(id: 13 | 14, listener: (message: number, event: HookEvent) => boolean): () => void {
      const layout = id === 13 ? keyEvent : mouseEvent;
      const callback = koffi.register((code: number, message: number, data: bigint) => {
        if (code === 0 && listener(message, koffi.decode(data, layout) as HookEvent)) return 1;
        return CallNextHookEx(0, code, message, data) as number;
      }, hookPointer);
      const handle = SetWindowsHookExW(id, callback, 0, 0) as number;
      required('the watch of the mouse and the keyboard', handle);
      return () => void UnhookWindowsHookEx(handle);
    },

    lastInputTick,
    idleMs: (): number => ((GetTickCount() as number) - lastInputTick()) >>> 0,
    isDown: (virtualKey: number): boolean => ((GetAsyncKeyState(virtualKey) as number) & 0x8000) !== 0,
    cursor(): Point {
      const point = { x: 0, y: 0 };
      required('the position of the pointer', GetCursorPos(point));
      return point;
    },

    frameOf: (hwnd: number): Rect | null => rectOf(GetWindowRect as never, hwnd),
    /** The inside of a window, on the screen. */
    insideOf(hwnd: number): Rect | null {
      const rect = rectOf(GetClientRect as never, hwnd);
      const origin = { x: 0, y: 0 };
      return rect && ClientToScreen(hwnd, origin) ? { ...rect, ...origin } : null;
    },
    ownerOf(hwnd: number): { thread: number; pid: number } {
      const pid = [0];
      const thread = GetWindowThreadProcessId(hwnd, pid) as number;
      return { thread, pid: pid[0]! };
    },
    /** The area of the screen that has most of a window, with the taskbar. */
    screenOf(hwnd: number): Rect | null {
      const info = Buffer.alloc(40);
      info.writeUInt32LE(info.length);
      if (!GetMonitorInfoW(MonitorFromWindow(hwnd, NEAREST), info)) return null;
      const [left, top, right, bottom] = [4, 8, 12, 16].map((offset) => info.readInt32LE(offset)) as [number, number, number, number];
      return { x: left, y: top, width: right - left, height: bottom - top };
    },
    windows: (): number[] => list((callback) => EnumWindows(callback, 0)),
    children: (parent: number): number[] => list((callback) => EnumChildWindows(parent, callback, 0)),
    classOf(hwnd: number): string {
      const text = new Uint16Array(256);
      return String.fromCharCode(...text.subarray(0, GetClassNameW(hwnd, text, text.length) as number));
    },
    /** The text of a control, also in another process. */
    textOf(hwnd: number): string {
      const text = new Uint16Array(2048);
      const length = [0];
      return SendMessageForText(hwnd, WINDOW_TEXT, text.length, text, 2, ANSWER_MS, length) ? String.fromCharCode(...text.subarray(0, Number(length[0]))) : '';
    },
    /** Asks a window something, but not for longer than it takes a working one to answer. */
    ask(hwnd: number, message: number, position: Point): number | null {
      const result = [0];
      const packed = ((position.y & 0xffff) << 16) | (position.x & 0xffff);
      return SendMessageTimeoutW(hwnd, message, 0, packed, 2, ANSWER_MS, result) ? Number(result[0]) : null;
    },

    write(virtualKey: number, scan: number, state: Uint8Array, layout: number): { count: number; text: string } {
      const text = new Uint16Array(8);
      const count = ToUnicodeEx(virtualKey, scan & 0xff, state, text, text.length, 0, layout) as number;
      return { count, text: String.fromCharCode(...text.subarray(0, Math.abs(count))) };
    },
    session(): number {
      const session = [0];
      required('the number of the session', ProcessIdToSessionId(process.pid, session));
      return session[0]!;
    },

    GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()') as () => number,
    GetAncestor: user32.func('intptr_t __stdcall GetAncestor(intptr_t hwnd, uint32_t flags)') as (hwnd: number, flags: number) => number,
    GetWindow: user32.func('intptr_t __stdcall GetWindow(intptr_t hwnd, uint32_t which)') as (hwnd: number, which: number) => number,
    WindowFromPoint: user32.func('intptr_t __stdcall WindowFromPoint(POINT point)') as (point: Point) => number,
    IsWindowVisible: user32.func('int __stdcall IsWindowVisible(intptr_t hwnd)') as (hwnd: number) => number,
    IsZoomed: user32.func('int __stdcall IsZoomed(intptr_t hwnd)') as (hwnd: number) => number,
    GetWindowLongW: user32.func('int32_t __stdcall GetWindowLongW(intptr_t hwnd, int index)') as (hwnd: number, index: number) => number,
    IsIconic: user32.func('int __stdcall IsIconic(intptr_t hwnd)') as (hwnd: number) => number,
    GetDpiForWindow: user32.func('uint32_t __stdcall GetDpiForWindow(intptr_t hwnd)') as (hwnd: number) => number,
    GetDlgCtrlID: user32.func('int __stdcall GetDlgCtrlID(intptr_t hwnd)') as (hwnd: number) => number,
    GetSystemMetrics: user32.func('int __stdcall GetSystemMetrics(int index)') as (index: number) => number,
    GetKeyboardLayout: user32.func('intptr_t __stdcall GetKeyboardLayout(uint32_t thread)') as (thread: number) => number,
    GetKeyState: user32.func('int16_t __stdcall GetKeyState(int key)') as (key: number) => number,
    MapVirtualKeyExW: user32.func('uint32_t __stdcall MapVirtualKeyExW(uint32_t code, uint32_t type, intptr_t layout)') as (code: number, type: number, layout: number) => number,
    ShowWindowAsync: user32.func('int __stdcall ShowWindowAsync(intptr_t hwnd, int how)') as (hwnd: number, how: number) => number,
    ShowWindow: user32.func('int __stdcall ShowWindow(intptr_t hwnd, int how)') as (hwnd: number, how: number) => number,
    PostMessageW: user32.func('int __stdcall PostMessageW(intptr_t hwnd, uint32_t message, uintptr_t w, intptr_t l)') as (hwnd: number, message: number, w: number, l: number) => number,
    SendMessageW: user32.func('intptr_t __stdcall SendMessageW(intptr_t hwnd, uint32_t message, uintptr_t w, intptr_t l)') as (hwnd: number, message: number, w: number, l: number) => number,
    CreateWindowExW: user32.func('intptr_t __stdcall CreateWindowExW(uint32_t extended, str16 class, str16 title, uint32_t style, int x, int y, int width, int height, intptr_t parent, intptr_t menu, intptr_t instance, intptr_t data)') as (extended: number, name: string, title: string, style: number, x: number, y: number, width: number, height: number, parent: number, menu: number, instance: number, data: number) => number,
    SetWindowTextW: user32.func('int __stdcall SetWindowTextW(intptr_t hwnd, str16 text)') as (hwnd: number, text: string) => number,
    SetWindowPos: user32.func('int __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int width, int height, uint32_t flags)') as (hwnd: number, after: number, x: number, y: number, width: number, height: number, flags: number) => number,
    SetLayeredWindowAttributes: user32.func('int __stdcall SetLayeredWindowAttributes(intptr_t hwnd, uint32_t key, uint8_t alpha, uint32_t flags)') as (hwnd: number, key: number, alpha: number, flags: number) => number,
    CreateFontW: gdi32.func('intptr_t __stdcall CreateFontW(int height, int width, int escapement, int orientation, int weight, uint32_t italic, uint32_t underline, uint32_t strike, uint32_t charset, uint32_t output, uint32_t clip, uint32_t quality, uint32_t pitch, str16 face)') as (height: number, ...rest: (number | string)[]) => number,
    DeleteObject: gdi32.func('int __stdcall DeleteObject(intptr_t object)') as (object: number) => number,
    SetTimer: user32.func('uintptr_t __stdcall SetTimer(intptr_t hwnd, uintptr_t id, uint32_t ms, void *callback)') as (hwnd: number, id: number, ms: number, callback: null) => number,
    GetMessageW: user32.func('int __stdcall GetMessageW(_Out_ MSG *message, intptr_t hwnd, uint32_t from, uint32_t to)') as (message: Message, hwnd: number, from: number, to: number) => number,
    TranslateMessage: user32.func('int __stdcall TranslateMessage(const MSG *message)') as (message: Message) => number,
    DispatchMessageW: user32.func('intptr_t __stdcall DispatchMessageW(const MSG *message)') as (message: Message) => number,
    PostThreadMessageW: user32.func('int __stdcall PostThreadMessageW(uint32_t thread, uint32_t message, uintptr_t w, intptr_t l)') as (thread: number, message: number, w: number, l: number) => number,
    GetCurrentThreadId: kernel32.func('uint32_t __stdcall GetCurrentThreadId()') as () => number,
    timeBeginPeriod: winmm.func('uint32_t __stdcall timeBeginPeriod(uint32_t ms)') as (ms: number) => number,
  };
}
