import { between, type Random } from './clock.ts';
import type { Config } from './config.ts';
import type { General } from './general.ts';
import { Governor, type ActionRequest, type Refusal, type SessionRequest } from './governor.ts';
import type { JournalLine, Mode } from './journal.ts';

const MINUTE = 60_000;

/**
 * The limits of an installation. Sites with the general policy have a pace and a duration, and nothing else; everything
 * about the others is decided by `Governor`, which never hears of the general ones: none of its limits is about them.
 */
export class InstallationGovernor extends Governor {
  private readonly general: ReadonlyMap<string, General>;
  private readonly draw: Random;
  private current: { id: string; policy: General; start: number; isOver: boolean } | null = null;
  private free = Number.NEGATIVE_INFINITY;

  constructor({ policy, accounts, sites }: Config, random: Random) {
    super(policy, accounts, random);
    this.draw = random;
    this.general = new Map(
      Object.entries(accounts).flatMap(([account, { site }]) => {
        const found = sites[site]?.general;
        return found ? [[account, found] as const] : [];
      }),
    );
  }

  override observe(line: JournalLine): void {
    if ('account' in line && this.general.has(line.account)) {
      if (line.kind === 'session_start') this.current = { id: line.session, policy: this.general.get(line.account)!, start: Date.parse(line.at), isOver: false };
      return;
    }
    if (line.kind === 'session_start') this.current = null;
    if (!this.current || (line.kind !== 'action' && line.kind !== 'action_result' && line.kind !== 'session_end')) return super.observe(line);
    if (line.kind === 'session_end') this.current.isOver = true;
    else this.free = Date.parse(line.at) + Math.round(between(this.draw, this.current.policy.pauseMs));
  }

  override refuseSession(request: SessionRequest, now: number, options: { queued?: boolean; real?: number } = {}): Refusal | null {
    if (!options.queued && this.current && !this.current.isOver) return { criterion: 'one-session', detail: 'another session is active' };
    return this.general.has(request.account) ? null : super.refuseSession(request, now, options);
  }

  override sessionEnd(mode: Mode, start: number, account?: string): number {
    const policy = account === undefined ? undefined : this.general.get(account);
    return policy ? start + policy.maxMinutes * MINUTE : super.sessionEnd(mode, start);
  }

  override nextActionAt(): number {
    return this.isGeneral() ? this.free : super.nextActionAt();
  }

  override refuseAction(request: ActionRequest, now: number, real = now): Refusal | null {
    const { current } = this;
    if (current?.id !== request.session) return super.refuseAction(request, now, real);
    if (current.isOver) return { criterion: 'one-session', detail: 'the session is not active' };
    if (now >= current.start + current.policy.maxMinutes * MINUTE) return { criterion: 'session-limits', detail: 'the session reached its longest duration' };
    return now < this.free ? { criterion: 'pace', detail: 'pace between actions', retryAt: this.free } : null;
  }

  override notePages(session: string, opened: number): void {
    if (this.current?.id !== session) super.notePages(session, opened);
  }

  /** Infinite with the general policy, which does not count them. */
  override remainingPages(session: string): number {
    return this.current?.id === session ? Number.POSITIVE_INFINITY : super.remainingPages(session);
  }

  private isGeneral(): boolean {
    return this.current !== null && !this.current.isOver;
  }
}
