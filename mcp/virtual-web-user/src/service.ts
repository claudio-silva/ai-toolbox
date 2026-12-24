import { randomInt } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { systemClock, type Clock, type Random } from './clock.ts';
import { assertSecrets, type Config, type Secrets } from './config.ts';
import { Gate, type InputFactory } from './gate.ts';
import { InstallationGovernor } from './general-governor.ts';
import type { General } from './general.ts';
import type { Governor } from './governor.ts';
import { homeProbe } from './home-router.ts';
import { Journal, type JournalEvents } from './journal.ts';
import { Recipes } from './recipes.ts';
import type { RunResult } from './result.ts';
import { Runs } from './runs.ts';
import { MANUAL, NOT_CHECKED, policyFacts, Sessions, type NetworkProbe } from './sessions.ts';
import { Store } from './store.ts';
import { Uploads } from './uploads.ts';
import { UserPresence, type InputSource, type ScreenNotice } from './user/presence.ts';
import { SimulatedInputSource, SimulatedNotice } from './user/simulated.ts';
import { WindowsMachine } from './windows/machine.ts';

export interface ServiceOptions {
  config: Config;
  /** A function is only called when no other service can be using the same data, so it may create what is missing. */
  secrets: Secrets | (() => Secrets);
  clock?: Clock;
  random?: Random;
  input?: InputFactory;
  probe?: NetworkProbe;
  /** What shares the machine with the user. Both are needed for real sites. */
  machine?: { source: InputSource; notice: ScreenNotice };
}

const DAY = 24 * 60 * 60_000;
/** Executions without effects are forgotten after this time, and their keys can be used again. */
const KEEP_RUNS_MS = 90 * DAY;

/** The whole service, without its HTTP server. */
export class Service {
  readonly config: Config;
  readonly secrets: Secrets;
  readonly journal: Journal;
  readonly governor: Governor;
  readonly gate: Gate;
  readonly sessions: Sessions;
  readonly recipes: Recipes;
  readonly runs: Runs;
  readonly uploads: Uploads;
  private readonly stopping = new AbortController();
  private readonly store: Store;
  private readonly clock: Clock;

  private constructor(options: ServiceOptions & { secrets: Secrets }, store: Store, journal: Journal, governor: Governor) {
    const { config, secrets, clock = systemClock, random = Math.random, probe = defaultProbe(config) } = options;
    const windows = config.input === 'windows' && !options.machine ? new WindowsMachine() : null;
    const input = options.input ?? windows?.input;
    const machine = options.machine ?? (windows ? { source: windows, notice: windows } : simulatedMachine(config));
    // Never 0, which is what the events of a real mouse carry.
    const mark = randomInt(1, 2 ** 31);
    this.config = config;
    this.secrets = secrets;
    this.clock = clock;
    this.store = store;
    this.journal = journal;
    this.governor = governor;
    this.gate = new Gate({ config, clock, random, journal, governor, store, mark, input });
    const saved = { read: () => store.get('lastInput') || null, write: (at: number) => store.set('lastInput', at) };
    const presence = new UserPresence({ source: machine.source, mark, clock, saved });
    this.sessions = new Sessions({ config, clock, random, journal, governor, store, gate: this.gate, probe, presence, notice: machine.notice });
    this.recipes = new Recipes(config, store);
    this.uploads = new Uploads({ config, store, clock });
    this.runs = new Runs({ config, secrets, clock, random, journal, governor, store, gate: this.gate, sessions: this.sessions, recipes: this.recipes, uploads: this.uploads });
  }

  static async start(options: ServiceOptions): Promise<Service> {
    const { config, clock = systemClock, random = Math.random } = options;
    if (typeof options.secrets === 'object') assertSecrets(config, options.secrets);
    mkdirSync(config.dataDir, { recursive: true });
    const store = new Store(join(config.dataDir, 'state.sqlite'));
    try {
      const secrets = typeof options.secrets === 'function' ? options.secrets() : options.secrets;
      assertSecrets(config, secrets);
      const journal = new Journal(join(config.dataDir, 'actions.jsonl'), config.node, clock);
      assertAgreement(store, journal);
      const governor = new InstallationGovernor(config, random);
      for (const line of journal.history) governor.observe(line);
      journal.onLine((line) => {
        governor.observe(line);
        if (line.kind === 'session_end' || line.kind === 'service_start') store.set('journal', line.seq);
      });
      writePresumed(store, journal, config);
      closeWhatWasOpen(journal, governor);
      writeManualStart(store, journal);
      finishRuns(store);
      store.pruneRuns(clock.now() - KEEP_RUNS_MS);
      journal.epoch = store.increment('epoch');

      const service = new Service({ ...options, secrets }, store, journal, governor);
      journal.append('service_start', { ...(await service.connect()), policy: policyFacts(config) });
      void service.uploads.keepPruned(service.stopping.signal);
      return service;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  /** What a client may know: its own accounts, and only that somebody else is using the browser. Another agent of the same client is somebody else. */
  status(client: string, agent = '') {
    const { config, governor, journal, sessions } = this;
    const now = journal.now();
    const own = config.clients[client]!;
    const { active } = sessions;
    const info = active?.grant.info;
    return {
      node: config.node,
      version: config.version,
      epoch: sessions.epoch,
      /** Who has the browser: null for the service, otherwise why the user has it. */
      manual: sessions.manual,
      /** Seconds until the user counts as away, before which no session starts: 0 when nothing waits for that, and null when it cannot be known. */
      userAwayIn: Number.isFinite(sessions.untilAway) ? Math.ceil(sessions.untilAway / 1000) : null,
      connected: this.gate.connected,
      /** Nobody can use the browser by hand. */
      ...('flags' in config.chrome && config.chrome.flags.some((flag) => flag.startsWith('--headless')) && { headless: true }),
      active: info
        ? info.client === client
          ? { ...(info.agent === agent && { session: info.session }), site: info.site, account: info.account, mode: info.mode, busy: sessions.busy, secondsLeft: Math.round((active!.grant.end - this.clock.now()) / 1000) }
          : { mode: info.mode }
        : null,
      queue: sessions.waiting.map((request, index) => ({ position: index + 1, mode: request.mode, ...(request.client === client && { ...(request.agent === agent && { session: request.id }), site: request.site, account: request.account }) })),
      accounts: Object.fromEntries(
        own.accounts.map((account) => {
          const { site } = config.accounts[account]!;
          const { general } = config.sites[site]!;
          return [account, general ? { site, policy: 'general', ...reachOf(general), except: general.except } : { site, ...governor.remaining(account, now) }];
        }),
      ),
      /** Where the files for `upload` have to be, on the machine of the service. */
      ...(own.uploadDir !== undefined && { uploadDir: own.uploadDir }),
    };
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await this.sessions.stop();
    await this.gate.close();
    this.store.set('journal', this.journal.length);
    this.journal.close();
    this.store.close();
  }

  private async connect(): Promise<Pick<JournalEvents['service_start'], 'chrome' | 'selfCheck'>> {
    if (this.sessions.manual !== null) return notRead('manual mode: Chrome was not contacted');
    if (Object.values(this.config.sites).some(({ general }) => typeof general?.origins === 'function')) return notRead('Chrome starts with the first session');
    // Its window could come to the front of what the user is doing.
    if (this.sessions.untilAway > 0) return notRead('the user is at the machine: Chrome starts with the first session');
    try {
      return await this.gate.connect();
    } catch (error) {
      await this.gate.disconnect();
      return notRead(`no connection to Chrome: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** What an agent may open, as the state of the service shows it. */
function reachOf({ origins }: General) {
  if (typeof origins !== 'function') return { origins };
  const { sites, problem } = origins();
  return { allowedSites: sites, ...(problem !== null && { problem }) };
}

const notRead = (problem: string) => ({ chrome: { version: null, options: null, extensions: null }, selfCheck: { ok: false, problems: [problem] } });

/** Input through CDP goes to the page, and not through the mouse that the user shares. */
const isApart = (config: Config) => Object.values(config.sites).every((site) => site.simulated || site.general);

/** Without the input of Windows nobody notices the user, so no strict site can be used, except simulated ones. */
function simulatedMachine(config: Config): { source: InputSource; notice: ScreenNotice } {
  if (!isApart(config)) throw new Error('strict sites need the input of Windows, which is also what notices the user');
  return { source: new SimulatedInputSource(), notice: new SimulatedNotice() };
}

/** Simulated sites are not on the internet. */
function defaultProbe(config: Config): NetworkProbe {
  return isApart(config) ? () => Promise.resolve(NOT_CHECKED) : homeProbe();
}

/**
 * The database knows which keys, authorizations and epochs were used, and the action log knows what was done with
 * them. If one of them was lost or replaced by an older copy, an effect could be repeated, so the service does not start.
 */
function assertAgreement(store: Store, { history }: Journal): void {
  const recorded = store.get('journal');
  if (history.length < recorded) throw new Error(`the action log has ${history.length} lines and should have at least ${recorded}; without it the limits already spent are not known`);
  const last = history.at(-1);
  const isOlder = last !== undefined && last.epoch > store.get('epoch');
  const isMissing = history.some((line) => 'write' in line && line.write !== undefined && !store.hasIntent(line.write.authorization));
  if (isOlder || isMissing) throw new Error('the database is older than the action log, or was lost; without it the effects already done could be repeated');
}

/**
 * Some sites already write with an input that only prepares the operation: a field that is saved by itself, or a
 * button that was expected to ask first. If the process died after one, before knowing what it did, the limits are
 * spent as if it had written.
 */
function writePresumed(store: Store, journal: Journal, { accounts, sites }: Config): void {
  const { history } = journal;
  const written = new Set(history.flatMap((line) => ((line.kind === 'action' && line.write) || line.kind === 'presumed_write' ? [line.run] : [])));
  for (const { client, key, authorization, effect, account, object } of store.unknownEffects()) {
    const run = store.findRun(client, key)?.run;
    if (run === undefined || written.has(run)) continue;
    const inputs = history.filter((line) => line.kind === 'action').filter((line) => line.run === run && (line.step === 'withdraw' || line.step.startsWith('fields.')));
    const last = inputs.at(-1);
    if (!last) continue;
    const declared = sites[accounts[account]?.site ?? '']?.operations?.edit?.form.fields ?? {};
    const fields = effect === 'edit' ? [...new Set(inputs.map(({ step }) => step.slice('fields.'.length)))].toSorted() : [];
    const spends = [...new Set(fields.flatMap((name) => declared[name]?.spends ?? []))];
    const write = { kind: effect, object, authorization, ...(fields.length > 0 && { fields }), ...(spends.length > 0 && { spends }) };
    journal.epoch = history.at(-1)!.epoch;
    journal.append('presumed_write', { session: last.session, run, step: last.step, write, recovered: true }, Date.parse(last.at));
  }
}

/**
 * After a crash, closes the action and the session that were in progress, so that the gap has an explanation.
 * A client may have kept the session alive without leaving a line, so its end is taken as the latest possible: now,
 * or the longest that a session can last.
 */
function closeWhatWasOpen(journal: Journal, governor: Governor): void {
  const { history } = journal;
  const ended = new Set(history.flatMap((line) => (line.kind === 'session_end' ? [line.session] : [])));
  const answered = new Set(history.flatMap((line) => (line.kind === 'action_result' ? [line.action] : [])));
  for (const session of history) {
    if (session.kind !== 'session_start' || ended.has(session.session)) continue;
    journal.epoch = history.at(-1)!.epoch;
    const at = Math.min(journal.now(), governor.sessionEnd(session.mode, Date.parse(session.at), session.account));
    for (const line of history) {
      if (line.kind !== 'action' || line.session !== session.session || answered.has(line.seq)) continue;
      journal.append('action_result', { action: line.seq, outcome: 'unknown', durationMs: Math.max(0, at - Date.parse(line.at)), recovered: true }, at);
    }
    journal.append('session_end', { session: session.session, reason: 'crash', recovered: true }, at);
  }
}

/** The manual mode is stored before anything else is done about it, so a crash may come before its line in the action log. */
function writeManualStart(store: Store, journal: Journal): void {
  const written = journal.history.findLast(({ kind }) => kind === 'manual_start' || kind === 'manual_end')?.kind === 'manual_start';
  if (store.get('manual') === 0 || written) return;
  journal.epoch = store.get('epoch');
  journal.append('manual_start', { reason: MANUAL[store.get('manual')]! });
}

/** Gives a result to the executions that a crash interrupted. */
function finishRuns(store: Store): void {
  for (const { client, key, run, effect } of store.unfinishedRuns()) {
    const intent = store.findEffect(client, key);
    const state = intent?.state ?? 'not_started';
    const stoppedAt = {
      step: null,
      reason: state === 'unknown' ? ('unknown_outcome' as const) : ('session_expired' as const),
      detail: 'the service restarted during the run',
      acted: intent !== undefined,
    };
    const result: RunResult = {
      run,
      epoch: store.get('epoch'),
      ...(state === 'done' ? { status: 'done' } : { status: 'stopped', stoppedAt }),
      ...(effect === 1 && { effect: state }),
      ...(intent?.created && { object: intent.created }),
    };
    store.finishRun(client, key, JSON.stringify(result));
  }
}
