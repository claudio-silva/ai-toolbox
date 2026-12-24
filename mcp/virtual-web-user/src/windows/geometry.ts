import type { Point, Rect } from '../protocol.ts';

/** Where the page is on the screen, in physical pixels. */
export interface Geometry {
  /** The top-level window. */
  window: number;
  /** All of the window. */
  frame: Rect;
  /** All the screens together. */
  screen: Rect;
  /** The visible area of the page. */
  area: Rect;
  /** Physical pixels of a CSS pixel: the scale of Windows and the zoom of the page. */
  scale: number;
}

export function toScreen({ area, scale }: Geometry, { x, y }: Point): Point {
  return { x: Math.round(area.x + x * scale), y: Math.round(area.y + y * scale) };
}

const round = (value: number) => Math.round(value * 100) / 100;

export function toPage({ area, scale }: Geometry, { x, y }: Point): Point {
  return { x: round((x - area.x) / scale), y: round((y - area.y) / scale) };
}

export const samePlace = (a: Rect, b: Rect): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

const part = (value: number, start: number, size: number) => Math.floor(((value - start + 0.5) * 65_536) / size);

/** The middle of a physical pixel in the units of `SendInput`, which divides all the screens in 65536 parts. */
export function absolute(point: Point, screen: Rect): Point {
  return { x: part(point.x, screen.x, screen.width), y: part(point.y, screen.y, screen.height) };
}
