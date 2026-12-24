import { Faults } from './faults.ts';
import { DEFAULT_PRESENTATION, type Presentation } from './presentation.ts';
import { createRandom, type Random } from './random.ts';
import { Market } from './store.ts';

export type Delay = number | { min: number; max: number };

export interface InstanceOptions {
  seed: number;
  delayMs: Delay;
  empty: boolean;
  feedSize: number;
  presentation: Partial<Presentation>;
}

/** Everything one instance holds; nothing is shared between instances or written to disk. */
export class Instance {
  readonly options: InstanceOptions;
  readonly market: Market;
  readonly faults = new Faults();
  readonly closing = new AbortController();
  presentation: Presentation;
  sessions = new Set<string>();
  decoyClicks: string[] = [];
  events: Record<string, unknown>[] = [];
  environments: Record<string, unknown>[] = [];
  port = 0;
  private sessionCounter = 0;
  private random: Random;

  constructor(options: InstanceOptions) {
    this.options = options;
    this.market = new Market(options.seed, options);
    this.presentation = { ...DEFAULT_PRESENTATION, ...options.presentation };
    this.random = createRandom('instance', options.seed);
  }

  reset(overrides: { seed?: number; empty?: boolean; feedSize?: number } = {}): void {
    const { seed, empty, feedSize } = { ...this.options, ...overrides };
    this.market.reset(seed, { empty, feedSize });
    this.faults.clear();
    this.presentation = { ...DEFAULT_PRESENTATION, ...this.options.presentation };
    this.random = createRandom('instance', seed);
    this.sessions.clear();
    this.sessionCounter = 0;
    this.decoyClicks = [];
    this.events = [];
    this.environments = [];
  }

  createSession(): string {
    this.sessionCounter += 1;
    const token = `s${this.sessionCounter}-${Math.floor(this.random() * 1e12).toString(36)}`;
    this.sessions.add(token);
    return token;
  }

  /** Cookies are shared between ports of a host, so their names include the port. */
  cookie(name: 'sessao' | 'cookies'): string {
    return `trocai_${name}_${this.port}`;
  }

  requestDelay(): number {
    const delay = this.options.delayMs;
    if (typeof delay === 'number') return delay;
    return Math.round(delay.min + this.random() * (delay.max - delay.min));
  }
}
