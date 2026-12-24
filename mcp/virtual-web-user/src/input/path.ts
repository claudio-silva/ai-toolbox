import { createHash } from 'node:crypto';
import { between, type Random } from '../clock.ts';
import type { Point, Rect } from '../protocol.ts';
import type { PathPoint } from './driver.ts';

const round = (value: number) => Math.round(value * 100) / 100;

/** A curved path with acceleration and braking, and a small correction at the end of the longer ones. */
export function planPath(from: Point, to: Point, random: Random): PathPoint[] {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 1) return [{ x: round(to.x), y: round(to.y), wait: between(random, [8, 20]) }];
  if (distance > 250 && random() < 0.35) {
    const overshoot = between(random, [0.015, 0.05]);
    const near = {
      x: to.x + (to.x - from.x) * overshoot + between(random, [-4, 4]),
      y: to.y + (to.y - from.y) * overshoot + between(random, [-4, 4]),
    };
    return [...segment(from, near, random), ...segment(near, to, random)];
  }
  return segment(from, to, random);
}

function segment(from: Point, to: Point, random: Random): PathPoint[] {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const duration = (140 + 95 * Math.log2(distance / 12 + 1)) * between(random, [0.8, 1.25]);
  const steps = Math.max(3, Math.min(60, Math.round(duration / 13)));
  const normal = { x: -(to.y - from.y) / (distance || 1), y: (to.x - from.x) / (distance || 1) };
  const bend = distance * between(random, [0.03, 0.14]) * (random() < 0.5 ? -1 : 1);
  const control = (at: number, weight: number) => ({
    x: from.x + (to.x - from.x) * at + normal.x * bend * weight,
    y: from.y + (to.y - from.y) * at + normal.y * bend * weight,
  });
  const [a, b] = [control(between(random, [0.2, 0.4]), 1), control(between(random, [0.6, 0.85]), between(random, [0.3, 0.9]))];
  return Array.from({ length: steps }, (_, index) => {
    const t = (index + 1) / steps;
    const s = t ** 3 * (10 - 15 * t + 6 * t ** 2);
    const tremor = index + 1 < steps ? between(random, [-0.6, 0.6]) : 0;
    const axis = (p0: number, p1: number, p2: number, p3: number) =>
      (1 - s) ** 3 * p0 + 3 * (1 - s) ** 2 * s * p1 + 3 * (1 - s) * s ** 2 * p2 + s ** 3 * p3;
    return {
      x: round(axis(from.x, a.x, b.x, to.x) + tremor),
      y: round(axis(from.y, a.y, b.y, to.y) + tremor),
      wait: round((duration / steps) * between(random, [0.7, 1.3])),
    };
  });
}

export const durationOf = (path: readonly PathPoint[]) => Math.round(path.reduce((sum, { wait }) => sum + wait, 0));

/** Identifies a trajectory in the action log, where equal ones would be suspicious. */
export function digestOf(path: readonly Point[]): string {
  return createHash('sha256')
    .update(path.map(({ x, y }) => `${x},${y}`).join(';'))
    .digest('hex')
    .slice(0, 32);
}

/**
 * A point inside an element, more often near the middle. It stays between 20% and 80% of each side, which is inside a
 * round button too, and in whole pixels, so that the point that is checked is the one where the pointer is.
 */
export function pointIn({ x, y, width, height }: Rect, random: Random): Point {
  const spread = () => 0.5 + (random() + random() + random() - 1.5) * 0.2;
  return { x: Math.round(x + width * spread()), y: Math.round(y + height * spread()) };
}

export function isInside(point: Point, { x, y, width, height }: Rect): boolean {
  return point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height;
}
