import type { StopReason } from './errors.ts';
import type { EffectState } from './store.ts';

/** What the client receives. */
export interface RunResult {
  run: string;
  /** The control epoch to use in the next request. */
  epoch: number;
  status: 'done' | 'stopped' | 'running';
  /** Top-level steps completed, in a batch. */
  done?: number;
  stoppedAt?: {
    /** Path of the step, from 1, or part of the operation; null when nothing started. */
    step: string | null;
    reason: StopReason;
    detail?: string;
    /** An input of that step was emitted. */
    acted: boolean;
    suggestions?: string[];
    candidates?: string[];
    retryAt?: string;
  };
  /** Only in declared operations. With `already_satisfied`, the site already had what was asked, and nothing was submitted. */
  effect?: EffectState | 'already_satisfied';
  /** Identifier given by the site to the object that the effect created. */
  object?: string;
  data?: Record<string, unknown>;
  page?: { url: string; title: string };
  changes?: string;
  /** Files that the page tried to download. None is ever saved. */
  refusedDownloads?: string[];
  /** The part of the page around the target, when the execution stopped. */
  near?: string;
  /** JPEG in base64, with `onStop: "shot"`. */
  shot?: string;
  remaining?: { /** Absent when they are not limited. */ pages?: number; sessionSeconds: number };
}
