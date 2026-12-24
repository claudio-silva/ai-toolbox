import { closeSync, existsSync, fsyncSync, ftruncateSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import type { Clock } from './clock.ts';

export type Mode = 'read' | 'write' | 'withdraw';
export type ChallengeType = 'captcha' | '2fa' | 'identity' | 'block' | 'login' | 'unexpected';
export type ActionType = 'open' | 'click' | 'fill' | 'choose' | 'check' | 'upload' | 'move' | 'hover' | 'drag' | 'scroll' | 'back';
export type Outcome = 'done' | 'failed' | 'unknown';

export interface WriteRecord {
  kind: string;
  object: string;
  authorization: string;
  /** When the message being answered was received. */
  receivedAt?: string;
  /** A message that answers nothing. */
  initiated?: true;
  /** Names of the fields changed by an edit. */
  fields?: string[];
  /** Other kinds of write whose limits it spends, such as that of a price. */
  spends?: string[];
}

/** The fields of each kind of line. Nothing here may carry typed values or page text. */
export interface JournalEvents {
  service_start: {
    chrome: { version: string | null; options: string[] | null; extensions: string[] | null };
    selfCheck: { ok: boolean; problems: string[] };
    policy: { version: string; homeOperator: string; accounts: { account: string; site: string; createdAt: string | null }[] };
  };
  manual_start: { reason: string };
  manual_end: { reason: string };
  session_start: {
    session: string;
    generation: number;
    client: string;
    site: string;
    account: string;
    mode: Mode;
    priority: number;
    plannedAt: string;
    jitterMs: number;
    network: { operator: string; ip: string };
    sale?: string;
    object?: string;
  };
  session_end: { session: string; reason: string; recovered?: true };
  action: {
    session: string;
    generation: number;
    run: string;
    step: string;
    type: ActionType;
    input: 'windows' | 'cdp';
    page: boolean;
    url: string;
    /** `address` is one that the agent gave, with the general policy. */
    origin?: 'entry' | 'link' | 'email' | 'address';
    /** In an `open`: the name of the entry point, or the action after which the address was seen. */
    entry?: string;
    seenIn?: number;
    write?: WriteRecord;
  };
  action_result: {
    action: number;
    outcome: Outcome;
    durationMs: number;
    /** In CSS pixels, relative to the element. */
    point?: { x: number; y: number; width: number; height: number };
    /** Hexadecimal digest of the pointer's path. */
    trajectory?: string;
    recovered?: true;
  };
  /** A write that may have happened without the line of an action having announced it. */
  presumed_write: { session: string; run: string; step: string; write: WriteRecord; recovered?: true };
  motion: { session: string; generation: number; input: 'windows' | 'cdp'; durationMs: number };
  refusal: { session: string | null; reason: string; criterion: string };
  challenge: { session: string; account: string; type: ChallengeType; expected?: boolean };
  account_resumed: { account: string; by: 'user' };
}

export type JournalKind = keyof JournalEvents;
interface Common {
  seq: number;
  at: string;
  node: string;
  epoch: number;
}
export type JournalLine = { [K in JournalKind]: Common & { kind: K } & JournalEvents[K] }[JournalKind];

/**
 * The append-only action log. `append` returns only after the line is on disk, so whoever appends before
 * emitting an input knows that no input can be missing from the log.
 */
/** Lines about what cannot be undone or refused any more, which are missing from the log until they are written. */
const HAPPENED: ReadonlySet<JournalKind> = new Set(['action_result', 'presumed_write', 'session_end', 'manual_start', 'challenge']);

export class Journal {
  /** The control epoch written on every line. */
  epoch = 0;
  readonly history: readonly JournalLine[];
  private readonly fd: number;
  private readonly node: string;
  private readonly clock: Clock;
  private readonly listeners: ((line: JournalLine) => void)[] = [];
  private seq: number;
  private lastAt: number;
  private broken = false;
  /** What already happened and is not in the file yet. It goes before anything else. */
  private readonly owed: { kind: JournalKind; fields: object; at: number; epoch: number }[] = [];

  constructor(path: string, node: string, clock: Clock) {
    this.node = node;
    this.clock = clock;
    const content = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
    // A line without its terminator was being written when the process died: `append` had not returned, so nothing followed it.
    const complete = content.lastIndexOf(0x0a) + 1;
    this.history = parse(content.subarray(0, complete).toString('utf8'), path);
    this.fd = openSync(path, content.length > 0 ? 'r+' : 'w+');
    if (complete < content.length) {
      writeFileSync(`${path}.torn-${this.history.length + 1}`, content.subarray(complete));
      ftruncateSync(this.fd, complete);
      fsyncSync(this.fd);
    }
    this.position = complete;
    this.seq = this.history.length;
    this.lastAt = Date.parse(this.history.at(-1)?.at ?? '') || 0;
  }
  private position: number;

  /** Lines written so far, including those of earlier runs of the service. */
  get length(): number {
    return this.seq;
  }

  onLine(listener: (line: JournalLine) => void): void {
    this.listeners.push(listener);
  }

  /** The clock, never going back past the last line: a correction of the system time must not release a limit. */
  now(): number {
    return Math.max(this.clock.now(), this.lastAt);
  }

  /** `at` is only given for events established after the fact, such as the end of a session cut short by a crash. */
  append<K extends JournalKind>(kind: K, fields: JournalEvents[K], at: number = this.now()): JournalLine {
    const entry = { kind, fields, at, epoch: this.epoch };
    if (HAPPENED.has(kind)) this.owed.push(entry);
    const last = this.settle();
    return HAPPENED.has(kind) ? last! : this.write(entry);
  }

  /** Writes what could not be written before, as when the disk was full. Throws while that is still not possible. */
  settle(): JournalLine | undefined {
    let last: JournalLine | undefined;
    while (this.owed.length > 0) {
      last = this.write(this.owed[0]!);
      this.owed.shift();
    }
    return last;
  }

  private write({ kind, fields, at, epoch }: (typeof this.owed)[number]): JournalLine {
    if (this.broken) throw new Error('the action log is not writable');
    const instant = Math.max(at, this.lastAt);
    const line = { seq: this.seq + 1, at: new Date(instant).toISOString(), node: this.node, epoch, kind, ...fields } as unknown as JournalLine;
    const bytes = Buffer.from(`${JSON.stringify(line)}\n`);
    this.broken = true;
    try {
      let written = 0;
      while (written < bytes.length) written += writeSync(this.fd, bytes, written, bytes.length - written, this.position + written);
      fsyncSync(this.fd);
    } catch (error) {
      this.removePartialLine();
      throw error;
    }
    this.broken = false;
    this.position += bytes.length;
    this.seq = line.seq;
    this.lastAt = instant;
    for (const listener of this.listeners) listener(line);
    return line;
  }

  /** While part of a line may be in the file, nothing else can be written after it. */
  private removePartialLine(): void {
    try {
      ftruncateSync(this.fd, this.position);
      fsyncSync(this.fd);
      this.broken = false;
    } catch (error) {
      console.error(error);
    }
  }

  close(): void {
    this.broken = true;
    closeSync(this.fd);
  }
}

function parse(text: string, path: string): JournalLine[] {
  const lines = text.split('\n').slice(0, -1);
  return lines.map((raw, index) => {
    let line: JournalLine | undefined;
    try {
      line = JSON.parse(raw) as JournalLine;
    } catch {
      // Reported below, like a missing line.
    }
    if (line?.seq !== index + 1) {
      throw new Error(`the action log ${path} is damaged at line ${index + 1}; the service cannot know which limits were spent`);
    }
    return line;
  });
}
