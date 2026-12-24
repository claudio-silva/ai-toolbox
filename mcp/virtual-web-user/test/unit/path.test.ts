import { describe, expect, it } from 'vitest';
import { planPath } from '../../src/input/path.ts';
import type { Point } from '../../src/protocol.ts';
import { seeded } from '../support/clock.ts';

/** Many movements of the same length, in a direction that is not one of the axes. */
function movements(distance: number) {
  const from = { x: 100, y: 100 };
  const [ux, uy] = [0.8, 0.6];
  const to = { x: from.x + distance * ux, y: from.y + distance * uy };
  return Array.from({ length: 200 }, (_, seed) => {
    const path = planPath(from, to, seeded(seed + 1));
    const total = path.reduce((sum, { wait }) => sum + wait, 0);
    let at = 0;
    /** Each point by its time, from 0 to 1, how far it is along the straight line, and how far from it. */
    const points = path.map(({ x, y, wait }) => ({ x, y, time: (at += wait) / total, along: (x - from.x) * ux + (y - from.y) * uy, aside: (y - from.y) * ux - (x - from.x) * uy }));
    return { points, total, end: points.at(-1)!, to };
  });
}
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const bend = (points: { aside: number }[]) => Math.max(...points.map(({ aside }) => Math.abs(aside)));

/** How many go past the target. */
const passes = (distance: number) => movements(distance).filter(({ points }) => points.some(({ along }) => along > distance + 5)).length;

// The user asked for each of these; see "Mouse movement" in DEVELOPING.md.
describe('the mouse moves as a hand does', () => {
  it('along a curve, which is another one each time', () => {
    const bends = movements(800).map(({ points }) => bend(points));
    expect(Math.min(...bends)).toBeGreaterThan(5);
    expect(new Set(bends.map(Math.round)).size).toBeGreaterThan(20);
  });

  it('accelerating and then braking', () => {
    for (const { points } of movements(200)) {
      const until = (time: number) => points.findLast((point) => point.time <= time)?.along ?? 0;
      const middle = until(0.6) - until(0.4);
      expect(middle).toBeGreaterThan(2 * until(0.2));
      expect(middle).toBeGreaterThan(2 * (200 - until(0.8)));
    }
  });

  it('for a time that grows with the logarithm of the distance', () => {
    // Four times farther adds a similar time, not four times as much.
    const [short, medium, long] = [15, 60, 240].map((distance) => mean(movements(distance).map(({ total }) => total))) as [number, number, number];
    expect(medium - short).toBeGreaterThan(50);
    expect((long - medium) / (medium - short)).toBeGreaterThan(0.8);
    expect((long - medium) / (medium - short)).toBeLessThan(2);
  });

  it('sometimes past a distant target, and then back to it', () => {
    expect(passes(800)).toBeGreaterThan(30);
    expect(passes(800)).toBeLessThan(120);
    expect(passes(200)).toBe(0);
    for (const { end, to } of movements(800)) expect([end.x, end.y]).toEqual([to.x, to.y]);
  });

  it('with a tremor', () => {
    // On a smooth curve with this many points, the third difference is close to zero.
    const third = (points: Point[]) => mean(points.slice(3).map(({ x }, index) => Math.abs(x - 3 * points[index + 2]!.x + 3 * points[index + 1]!.x - points[index]!.x)));
    expect(mean(movements(200).map(({ points }) => third(points)))).toBeGreaterThan(0.5);
  });
});
