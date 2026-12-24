const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const formats = new Map<string, Intl.DateTimeFormat>();

/** The local date and time at an instant, expressed as if it were UTC. */
function localAsUtc(instant: number, timeZone: string): number {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formats.set(timeZone, format);
  }
  const part = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day, part.hour, part.minute, part.second) + (((instant % 1000) + 1000) % 1000);
}

/** The civil date (`YYYY-MM-DD`) at an instant. */
export function civilDay(instant: number, timeZone: string): string {
  return new Date(localAsUtc(instant, timeZone)).toISOString().slice(0, 10);
}

/** The instant of a local time, in minutes after midnight, on a civil date. 1440 is midnight at the end of that date. */
export function instantOf(day: string, minutes: number, timeZone: string): number {
  const local = Date.parse(`${day}T00:00:00Z`) + minutes * MINUTE;
  const guess = local - (localAsUtc(local, timeZone) - local);
  // The offset may differ between the first guess and the result, on days when the clocks change.
  return local - (localAsUtc(guess, timeZone) - guess);
}

export function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

export interface ActivityWindow {
  /** Minutes after local midnight. */
  start: number;
  end: number;
}

/** The window of the civil date of `now`; the instant may be before, inside or after it. */
export function windowOn(now: number, window: ActivityWindow, timeZone: string): { start: number; end: number } {
  const day = civilDay(now, timeZone);
  return { start: instantOf(day, window.start, timeZone), end: instantOf(day, window.end, timeZone) };
}

export function nextWindowStart(now: number, window: ActivityWindow, timeZone: string): number {
  const today = windowOn(now, window, timeZone);
  if (now < today.start) return today.start;
  return instantOf(addDays(civilDay(now, timeZone), 1), window.start, timeZone);
}
