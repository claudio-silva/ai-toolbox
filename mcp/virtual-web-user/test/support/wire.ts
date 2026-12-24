import { existsSync, readFileSync } from 'node:fs';
import { ALLOWED_METHODS } from '../../src/chrome/methods.ts';
import type { JournalLine } from '../../src/journal.ts';
import { PlainWebSocket } from './chromium.ts';

export interface Sent {
  method: string;
  params: Record<string, unknown>;
  at: number;
}

/** Everything the service sends to Chrome, recorded where it leaves the process. */
export class Wire {
  readonly sent: Sent[] = [];
  readonly violations: string[] = [];
  /** The action log against which every input is compared at the moment it is sent. */
  journal: string | null = null;
  /** Called before a message leaves; it may throw to simulate a failure. */
  onSend: ((sent: Sent) => void) | null = null;

  /** Set by the tests of installations in which the general policy does not reach every site; no other may stop requests. */
  fenced = false;

  /** The tab that the service attached to last. */
  tab: string | null = null;
  /** Events of Chrome that never arrive, as if they were still on their way. */
  mute: RegExp | null = null;

  install(): void {
    const isMuted = ({ data }: MessageEvent) => this.mute !== null && this.mute.test((JSON.parse(String(data)) as { method?: string }).method ?? '');
    const record = (sent: Sent) => {
      this.check(sent);
      if (sent.method === 'Target.attachToTarget') this.tab = sent.params.targetId as string;
      this.onSend?.(sent);
      this.sent.push(sent);
    };
    globalThis.WebSocket = class extends PlainWebSocket {
      override send(data: Parameters<WebSocket['send']>[0]): void {
        const { method, params } = JSON.parse(String(data)) as { method: string; params: Record<string, unknown> };
        record({ method, params, at: performance.now() });
        super.send(data);
      }

      override dispatchEvent(event: Event): boolean {
        return event.type === 'message' && isMuted(event as MessageEvent) ? true : super.dispatchEvent(event);
      }
    };
  }

  uninstall(): void {
    globalThis.WebSocket = PlainWebSocket;
  }

  clear(): void {
    this.sent.length = 0;
  }

  inputs(type?: string): Sent[] {
    return this.sent.filter(({ method, params }) => method.startsWith('Input.') && (type === undefined || params.type === type));
  }

  private check({ method, params }: Sent): void {
    if (!ALLOWED_METHODS.has(method) || /^(Runtime|Network|Debugger|Emulation)\./.test(method) || (method.startsWith('Fetch.') && !this.fenced)) this.violations.push(`${method} was sent`);
    const isInput = method.startsWith('Input.') || method === 'Page.navigate' || method === 'Page.navigateToHistoryEntry' || method === 'DOM.setFileInputFiles';
    if (!isInput) return;
    const lines = this.journal && existsSync(this.journal) ? readLog(this.journal) : [];
    const last = lines.findLast((line) => line.kind !== 'refusal');
    const isMotion = last?.kind === 'motion' && params.type === 'mouseMoved';
    if (last?.kind !== 'action' && !isMotion) this.violations.push(`${method} ${String(params.type ?? '')} was sent after ${last?.kind ?? 'nothing'} in the action log`);
  }
}

export function readLog(path: string): JournalLine[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JournalLine);
}
