/** Why an execution stopped, or a request was refused. */
export type StopReason =
  | 'not_found'
  | 'ambiguous'
  | 'covered'
  | 'moved'
  | 'stale_ref'
  | 'unsupported'
  | 'expect_failed'
  | 'unknown_outcome'
  | 'left_site'
  | 'login_required'
  | 'challenge'
  | 'limit_reached'
  | 'preempted'
  | 'user_active'
  | 'cancelled'
  | 'stale_epoch'
  | 'session_expired'
  | 'forbidden'
  /** Only the owner of the machine can allow it. */
  | 'site_not_allowed'
  | 'unclassified';

/** Reasons that may only mean that a page is still being built. */
export const UNREADY: ReadonlySet<StopReason> = new Set(['not_found', 'ambiguous', 'unsupported', 'expect_failed']);

export interface StopInfo {
  /** Human-readable; it may quote the page, so it is never written to the action log. */
  detail?: string;
  suggestions?: string[];
  candidates?: string[];
  /** ISO instant from which the same request can succeed. */
  retryAt?: string;
}

export class StopError extends Error {
  readonly reason: StopReason;
  readonly info: StopInfo;
  constructor(reason: StopReason, info: StopInfo | string = {}) {
    const normalized = typeof info === 'string' ? { detail: info } : info;
    super(normalized.detail ? `${reason}: ${normalized.detail}` : reason);
    this.reason = reason;
    this.info = normalized;
  }
}

/** A malformed request: nothing was evaluated or executed. */
export class RequestError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}
