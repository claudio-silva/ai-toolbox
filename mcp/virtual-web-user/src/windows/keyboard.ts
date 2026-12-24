/** The keys that write something: one, or a dead key and another. */
export interface Stroke {
  scan: number;
  shift: boolean;
  altGr: boolean;
}

/** Keys by position. Those above 0xE000 are the extended ones. */
export const Scan = { Escape: 0x01, Tab: 0x0f, Enter: 0x1c, Ctrl: 0x1d, Shift: 0x2a, AltGr: 0xe038, Up: 0xe048, Down: 0xe050, Delete: 0xe053 } as const;

/** How Windows describes a keyboard layout. */
export interface Layouts {
  /** The position of a virtual key, or 0. */
  scanOf(virtualKey: number, layout: number): number;
  /** What a key writes with the given state of the others. A negative count is a dead key, which stays pending until the next call. */
  write(virtualKey: number, scan: number, state: Uint8Array, layout: number): { count: number; text: string };
}

const VK = { Shift: 0x10, Control: 0x11, Alt: 0x12, CapsLock: 0x14, Space: 0x20 };
export const VK_A = 0x41;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
/** Space, digits, letters, and the keys that each layout uses as it wants. The numeric keypad is left out. */
const WRITING = [VK.Space, ...range(0x30, 0x39), ...range(0x41, 0x5a), ...range(0xba, 0xc0), ...range(0xdb, 0xdf), 0xe2];

/** Finds the physical keys of each character in the layout in use. */
export class Keyboard {
  private readonly layouts: Layouts;
  private readonly known = new Map<string, Map<string, Stroke[]>>();

  constructor(layouts: Layouts) {
    this.layouts = layouts;
  }

  /** The keys that write a character, or null when the layout has none for it. */
  strokesFor(character: string, layout: number, capsLock: boolean): Stroke[] | null {
    const key = `${layout} ${capsLock}`;
    const map = this.known.get(key) ?? this.explore(layout, capsLock);
    this.known.set(key, map);
    return map.get(character.normalize('NFC')) ?? null;
  }

  private explore(layout: number, capsLock: boolean): Map<string, Stroke[]> {
    const found = new Map<string, Stroke[]>();
    const press = (virtualKey: number, { scan, shift, altGr }: Stroke) => {
      const state = new Uint8Array(256);
      if (shift) state[VK.Shift] = 0x80;
      if (altGr) state[VK.Control] = state[VK.Alt] = 0x80;
      if (capsLock) state[VK.CapsLock] = 1;
      return this.layouts.write(virtualKey, scan, state, layout);
    };
    const space = { scan: this.layouts.scanOf(VK.Space, layout), shift: false, altGr: false };
    const dead: [number, Stroke][] = [];
    const plain: [number, Stroke][] = [];
    for (const altGr of [false, true]) {
      for (const shift of [false, true]) {
        for (const virtualKey of WRITING) {
          const scan = this.layouts.scanOf(virtualKey, layout);
          if (scan === 0) continue;
          const stroke = { scan, shift, altGr };
          const { count, text } = press(virtualKey, stroke);
          if (count < 0) {
            dead.push([virtualKey, stroke]);
            press(VK.Space, space);
          } else if (count === 1 && text >= ' ') {
            plain.push([virtualKey, stroke]);
            if (!found.has(text)) found.set(text, [stroke]);
          }
        }
      }
    }
    for (const [deadKey, first] of dead) {
      for (const [virtualKey, second] of plain) {
        press(deadKey, first);
        const { count, text } = press(virtualKey, second);
        if (count === 1 && !found.has(text)) found.set(text, [first, second]);
      }
    }
    return found;
  }
}
