import type { JournalLine, Mode, WriteRecord } from '../../src/journal.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const isPrice = (w: WriteRecord) => w.kind === 'price' || (w.spends ?? []).includes('price');
const isEdit = (w: WriteRecord) => ['edit', 'price', 'withdraw'].includes(w.kind);

/**
 * The default limits, written a second time and without anything of the governor: it
 * goes through the whole log for every question, and knows the clock changes of Lisbon by their rule.
 */
export class Oracle {
  private readonly accounts: Record<string, { createdAt?: string | undefined }>;

  constructor(accounts: Record<string, { createdAt?: string | undefined }>) {
    this.accounts = accounts;
  }

  /** Clocks change at 01:00 UTC, on the last Sundays of March and October. */
  local(t: number): number {
    const change = (month: number) => {
      const last = new Date(Date.UTC(new Date(t).getUTCFullYear(), month, 31, 1));
      return last.getTime() - last.getUTCDay() * DAY;
    };
    return t >= change(2) && t < change(9) ? t + HOUR : t;
  }

  day(t: number): number {
    return Math.floor(this.local(t) / DAY);
  }

  /** 09:00 to 24:00, ending two seconds earlier. */
  isOpen(t: number): boolean {
    return this.local(t) % DAY >= 9 * HOUR && this.day(t + 2 * SECOND) === this.day(t);
  }

  isBlocked(lines: JournalLine[], account: string, mode: Mode, now: number): boolean {
    const own = lines.filter((line) => line.kind === 'challenge' || line.kind === 'account_resumed').filter((line) => line.account === account);
    const solved = own.findLast(({ kind }) => kind === 'account_resumed')?.seq ?? 0;
    const challenges = own.filter((line) => line.kind === 'challenge');
    if (challenges.some(({ type, seq }) => (type === 'login' || type === 'unexpected') && seq > solved)) return true;
    const serious = challenges.filter(({ type }) => type !== 'login' && type !== 'unexpected');
    const again = serious.some((c, i) => i > 0 && c.seq > solved && Date.parse(c.at) - Date.parse(serious[i - 1]!.at) < 7 * DAY);
    if (again) return true;
    const last = serious.at(-1);
    return last !== undefined && now - Date.parse(last.at) < DAY && !(mode === 'withdraw' && last.seq < solved);
  }

  sessions(lines: JournalLine[]) {
    const ends = new Map(lines.flatMap((line) => (line.kind === 'session_end' ? [[line.session, Date.parse(line.at)]] : [])));
    return lines.flatMap((line) => (line.kind === 'session_start' ? [{ ...line, from: Date.parse(line.at), to: ends.get(line.session) ?? Number.NaN }] : []));
  }

  mayStart(lines: JournalLine[], account: string, mode: Mode, sale: string | undefined, now: number): boolean {
    const all = this.sessions(lines);
    if (all.some(({ to }) => Number.isNaN(to)) || this.isBlocked(lines, account, mode, now)) return false;
    if (mode === 'withdraw') return all.filter((s) => s.mode === 'withdraw' && s.sale === sale && s.account === account).length < 3;
    const routine = all.filter((s) => s.mode !== 'withdraw');
    const today = routine.filter(({ from }) => this.day(from) === this.day(now));
    const own = routine.filter((s) => s.account === account);
    return this.isOpen(now) && today.length < 12 && today.filter((s) => s.account === account).length < 6 && own.every(({ to }) => now - to >= 20 * MINUTE);
  }

  mayAct(lines: JournalLine[], session: string, page: boolean, write: WriteRecord | undefined, now: number): boolean {
    const current = this.sessions(lines).find((s) => s.session === session)!;
    const { mode, account, from, to } = current;
    if (!Number.isNaN(to) || this.isBlocked(lines, account, mode, now)) return false;
    const urgent = mode === 'withdraw';
    if (!urgent && !this.isOpen(now)) return false;
    if (now - from >= (urgent ? 5 : 25) * MINUTE - 2 * SECOND) return false;
    const pages = lines.filter((line) => line.kind === 'action' && line.session === session && line.page).length;
    if (page && pages >= (urgent ? 10 : 30)) return false;
    return urgent || !write || this.mayWrite(lines, account, write, now);
  }

  mayWrite(lines: JournalLine[], account: string, write: WriteRecord, now: number): boolean {
    const routine = new Set(this.sessions(lines).filter((s) => s.mode !== 'withdraw' && s.account === account).map((s) => s.session));
    const writes = lines.flatMap((line) => (line.kind === 'action' && line.write && routine.has(line.session) ? [{ ...line.write, t: Date.parse(line.at) }] : []));
    const today = writes.filter(({ t }) => this.day(t) === this.day(now));
    const created = this.accounts[account]?.createdAt;
    const isNew = !created || this.day(now) - Date.parse(created) / DAY < 7;
    if (write.kind === 'publish') return today.filter(({ kind }) => kind === 'publish').length < (isNew ? 1 : 3);
    if (write.kind === 'message') {
      const messages = writes.filter(({ kind }) => kind === 'message');
      if (write.receivedAt ? now - Date.parse(write.receivedAt) < 2 * MINUTE : !write.initiated) return false;
      return messages.filter(({ t }) => now - t < HOUR).length < 6 && messages.filter(({ t }) => this.day(t) === this.day(now)).length < 20;
    }
    if (isPrice(write) && writes.some((w) => isPrice(w) && w.object === write.object && now - w.t < 48 * HOUR)) return false;
    return today.filter(isEdit).length < 4;
  }
}
