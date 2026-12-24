import { describe, expect, it } from 'vitest';
import { addDays, civilDay, instantOf, nextWindowStart, windowOn } from '../../src/civil-time.ts';

const LISBON = 'Europe/Lisbon';
const HOUR = 3_600_000;
const window = { start: 9 * 60, end: 24 * 60 };
const iso = (instant: number) => new Date(instant).toISOString();

describe('civil time', () => {
  it.each([
    ['2026-07-01T22:59:59.999Z', '2026-07-01'],
    ['2026-07-01T23:00:00.000Z', '2026-07-02'],
    ['2026-12-23T23:59:59.999Z', '2026-12-23'],
    ['2026-12-24T00:00:00.000Z', '2026-12-24'],
  ])('%s is in %s', (instant, day) => {
    expect(civilDay(Date.parse(instant), LISBON)).toBe(day);
  });

  it.each([
    ['2026-03-29', 23],
    ['2026-10-25', 25],
    ['2026-10-26', 24],
  ])('%s has %d hours', (day, hours) => {
    expect((instantOf(addDays(day, 1), 0, LISBON) - instantOf(day, 0, LISBON)) / HOUR).toBe(hours);
    expect(instantOf(day, 24 * 60, LISBON)).toBe(instantOf(addDays(day, 1), 0, LISBON));
  });

  it('the window keeps its local times on the days when the clocks change', () => {
    const times = ['2026-03-28', '2026-03-29', '2026-10-24', '2026-10-25'].map((day) => {
      const { start, end } = windowOn(Date.parse(`${day}T12:00:00Z`), window, LISBON);
      return [iso(start), iso(end)];
    });
    expect(times).toEqual([
      ['2026-03-28T09:00:00.000Z', '2026-03-29T00:00:00.000Z'],
      ['2026-03-29T08:00:00.000Z', '2026-03-29T23:00:00.000Z'],
      ['2026-10-24T08:00:00.000Z', '2026-10-24T23:00:00.000Z'],
      ['2026-10-25T09:00:00.000Z', '2026-10-26T00:00:00.000Z'],
    ]);
  });

  it('the next window starts later today or tomorrow', () => {
    expect(iso(nextWindowStart(Date.parse('2026-10-25T03:00:00Z'), window, LISBON))).toBe('2026-10-25T09:00:00.000Z');
    expect(iso(nextWindowStart(Date.parse('2026-10-24T12:00:00Z'), window, LISBON))).toBe('2026-10-25T09:00:00.000Z');
    expect(iso(nextWindowStart(Date.parse('2026-10-24T08:00:00Z'), window, LISBON))).toBe('2026-10-25T09:00:00.000Z');
  });

  it('works in other time zones, including one that is a day ahead', () => {
    expect(civilDay(Date.parse('2026-12-23T11:00:00Z'), 'Pacific/Auckland')).toBe('2026-12-24');
    expect(iso(instantOf('2026-12-24', 0, 'Pacific/Auckland'))).toBe('2026-12-23T11:00:00.000Z');
  });
});
