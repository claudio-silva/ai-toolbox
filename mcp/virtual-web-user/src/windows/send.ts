import type { Point } from '../protocol.ts';
import { KEYS, Slot, type Shared } from './shared.ts';
import type { Emission } from './win32.ts';

const Mouse = { Move: 0x0001, LeftDown: 0x0002, LeftUp: 0x0004, RightDown: 0x0008, RightUp: 0x0010, Wheel: 0x0800, AllScreens: 0x4000, Absolute: 0x8000 };
const Key = { Extended: 0x0001, Up: 0x0002, Unicode: 0x0004, Scan: 0x0008 };

/** In the units of `SendInput`. */
export const moveTo = ({ x, y }: Point): Emission => ({ mouse: { flags: Mouse.Move | Mouse.Absolute | Mouse.AllScreens, x, y } });
/** `button` is a physical one: Windows exchanges them for whoever uses the mouse with the left hand. */
export const PRIMARY = { left: 1, right: 2 } as const;
export const buttonDown = (button: number): Emission => ({ mouse: { flags: button === PRIMARY.right ? Mouse.RightDown : Mouse.LeftDown } });
export const buttonUp = (button: number): Emission => ({ mouse: { flags: button === PRIMARY.right ? Mouse.RightUp : Mouse.LeftUp } });
/** Positive turns it away from the user, which scrolls up; a notch is 120. */
export const turnWheel = (amount: number): Emission => ({ mouse: { flags: Mouse.Wheel, data: amount } });
/** By position, so that the page sees the physical key. */
export const keyDown = (scan: number): Emission => ({ key: { scan: scan & 0xff, flags: Key.Scan | (scan > 0xff ? Key.Extended : 0) } });
export const keyUp = (scan: number): Emission => ({ key: { scan: scan & 0xff, flags: Key.Scan | Key.Up | (scan > 0xff ? Key.Extended : 0) } });
/** A character that no key has, whole. Windows delivers it as text, as it does with that of its emoji panel. */
export const unicode = (character: string): Emission[] =>
  Array.from({ length: character.length }, (_, index) => character.charCodeAt(index)).flatMap((unit) => [Key.Unicode, Key.Unicode | Key.Up].map((flags) => ({ key: { scan: unit, flags } })));

export type Send = (events: readonly Emission[]) => boolean;

/** Lets go of what is held in a slot. Of the two threads that may try, only the first does it. */
export function releaseSlot({ slots }: Shared, slot: number, send: Send): void {
  const held = Atomics.exchange(slots, slot, 0);
  if (held === 0) return;
  if (send([slot === Slot.Button ? buttonUp(held) : keyUp(held)])) return;
  Atomics.store(slots, slot, held);
  Atomics.store(slots, Slot.Unreleased, 1);
}

/** Lets go of everything that the service holds, the last key first. */
export function releaseAll(shared: Shared, send: Send): void {
  releaseSlot(shared, Slot.Button, send);
  releaseKeys(shared, send);
}

export function releaseKeys(shared: Shared, send: Send): void {
  for (let index = KEYS - 1; index >= 0; index -= 1) releaseSlot(shared, Slot.Keys + index, send);
}
