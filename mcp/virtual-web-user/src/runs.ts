import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { verifyAuthorization } from './authorization.ts';
import type { Clock, Random } from './clock.ts';
import { OPERATIONS, type Config, type Operations, type Secrets } from './config.ts';
import { RequestError, StopError, type StopReason } from './errors.ts';
import { Executor } from './executor.ts';
import { prepareUpload } from './files.ts';
import type { Gate } from './gate.ts';
import { withDefaults } from './general.ts';
import type { Governor } from './governor.ts';
import type { Journal } from './journal.ts';
import { canonical, Operation, type OperationPlan, type Proof } from './operation.ts';
import type { RunResult } from './result.ts';
import type { Session } from './session.ts';
import type { SessionRequest, Sessions } from './sessions.ts';
import type { Recipes } from './recipes.ts';
import { firstIssue, parseSteps } from './steps.ts';
import type { EffectRow, Store } from './store.ts';

const name = z.string().min(1).max(200);
const sessionFields = {
  site: name,
  account: name.optional(),
  mode: z.enum(['read', 'write', 'withdraw']),
  epoch: z.int(),
  priority: z.int().min(1).max(9).optional(),
  /** Only in withdrawals, where both are required. */
  sale: name.optional(),
  object: name.optional(),
};
const sessionSchema = z.strictObject(sessionFields);
const key = z.string().regex(/^[\w.:-]{1,120}$/);
const onStop = z.literal('shot').optional();
const inSession = { session: name, epoch: z.int().optional() };
const batchFields = { key: key.optional(), onStop, steps: z.unknown() };
const batchSchema = z.union([z.strictObject({ ...batchFields, ...inSession }), z.strictObject({ ...batchFields, ...sessionFields })]);
const { site, account, epoch, priority } = sessionFields;
/** The recipe has the site and the mode. */
const recipeFields = { key: key.optional(), onStop, recipe: name, version: z.int().positive().optional(), params: z.unknown().optional() };
const recipeRunSchema = z.union([z.strictObject({ ...recipeFields, ...inSession }), z.strictObject({ ...recipeFields, account, epoch, priority })]);
const operationFields = {
  key,
  onStop,
  operation: z.enum(OPERATIONS),
  object: name,
  values: z.record(z.string(), z.string().max(20_000)).default({}),
  /** Names of files in the client's folder, in the order in which they are published. */
  photos: z.array(z.string().min(1).max(300)).max(50).optional(),
  authorization: z.string().max(100_000),
};
/** With `sale`, a withdrawal has a session of its own, with precedence over everything else. */
const operationSchema = z.union([z.strictObject({ ...operationFields, ...inSession }), z.strictObject({ ...operationFields, site, account, epoch, priority, sale: sessionFields.sale })]);
type OperationRequest = z.output<typeof operationSchema>;
/** Asks only for the proof of an operation whose result is not known, by its key. */
const verifySchema = z.union([z.strictObject({ verify: key, ...inSession }), z.strictObject({ verify: key, site, account, epoch, priority })]);
/** What an execution is about, however it was asked for. */
type Target = z.output<z.ZodObject<typeof inSession>> | z.output<typeof sessionSchema>;

/** An execution that was accepted, ready to have a session. */
interface Work {
  /** The key of a declared operation, whose effect the database knows about. */
  operation: string | null;
  perform: (session: Session) => Promise<RunResult>;
  cleanup?: () => void;
}
type Start = { session: Session; wanted: null } | { session: null; wanted: SessionRequest };

/** Who asks. */
export interface Caller {
  agent?: string;
  /** Aborted when nobody will receive the answer. */
  signal?: AbortSignal;
}

/** Something that a client waits for, and that leaves the queue if nobody does. */
interface Awaited {
  controller: AbortController;
  session: Session | null;
  /** Requests waiting for it now, and all of them so far. */
  waiting: number;
  asked: number;
  /** For how long it may stay in the queue without being asked about, or null when there is no limit. */
  patienceMs: number | null;
}

interface Run extends Awaited {
  id: string;
  client: string;
  agent: string;
  /** Under which name its key is remembered. An operation can be asked about by an agent that has restarted; everything else is only for the one that did it. */
  owner: string;
  hash: string;
  result: RunResult | null;
  finished: Promise<RunResult>;
}

/** A session asked for by a client, from the moment it joins the queue. */
interface Handle extends Awaited {
  id: string;
  client: string;
  agent: string;
  request: SessionRequest;
  error: StopError | null;
  ready: Promise<void>;
}

const MAX_REMEMBERED = 200;
/** An agent that still wants something asks again much sooner than this. */
const PATIENCE_MS = 120_000;

/** What clients can ask for: executions and explicit sessions. Every request is checked here before it waits for anything. */
export class Runs {
  private readonly config: Config;
  private readonly secrets: Secrets;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly journal: Journal;
  private readonly governor: Governor;
  private readonly store: Store;
  private readonly gate: Gate;
  private readonly sessions: Sessions;
  private readonly recipes: Recipes;
  private readonly runs = new Map<string, Run>();
  private readonly byKey = new Map<string, Run>();
  private readonly handles = new Map<string, Handle>();

  constructor(parts: {
    config: Config;
    secrets: Secrets;
    clock: Clock;
    random: Random;
    journal: Journal;
    governor: Governor;
    store: Store;
    gate: Gate;
    sessions: Sessions;
    recipes: Recipes;
  }) {
    this.config = parts.config;
    this.secrets = parts.secrets;
    this.clock = parts.clock;
    this.random = parts.random;
    this.journal = parts.journal;
    this.governor = parts.governor;
    this.store = parts.store;
    this.gate = parts.gate;
    this.sessions = parts.sessions;
    this.recipes = parts.recipes;
  }

  // Executions

  /** Accepts a batch, a recipe or an operation, and answers with its result, or with `running` if it takes long. */
  async run(client: string, body: unknown, caller: Caller = {}): Promise<RunResult> {
    const completed = this.complete(client, body);
    const has = (name: string) => typeof body === 'object' && body !== null && name in body;
    // Before anything else, so that repeating a request still answers after its recipe has changed.
    const accept = <T extends { key?: string | undefined }>(schema: z.ZodType<T>, prepare: (request: T, id: string) => { start: Start; work: Work }) => {
      const request = read(schema, completed);
      const hash = hashOf(body as object);
      const known = request.key === undefined ? null : this.findByKey(client, request.key, hash, caller);
      if (known) return known instanceof Promise ? known : Promise.resolve({ ...known, epoch: this.sessions.epoch });
      return this.begin(client, caller, request.key, hash, has('operation'), (id) => prepare(request, id));
    };
    if (has('operation')) return accept(operationSchema, (request, id) => this.prepareOperation(client, id, request, caller));
    if (has('verify')) return this.verify(client, read(verifySchema, body), caller);
    if (has('recipe')) {
      return accept(recipeRunSchema, (request, id) => {
        const { recipe, steps } = this.recipes.expand(client, request.recipe, request.version, request.params ?? {});
        const { site, mode } = recipe;
        const start = this.startOf(client, 'session' in request ? request : { account: request.account, epoch: request.epoch, priority: request.priority, site, mode }, caller);
        const info = start.session?.grant.info;
        if (info && (site !== info.site || mode !== info.mode)) throw new RequestError(400, 'the recipe is for another site or mode than this session');
        return { start, work: this.batch(client, id, steps, request.onStop) };
      });
    }
    return accept(batchSchema, (request, id) => {
      const steps = parseSteps(request.steps);
      return { start: this.startOf(client, request, caller), work: this.batch(client, id, steps, request.onStop) };
    });
  }

  private batch(client: string, run: string, steps: ReturnType<typeof parseSteps>, onStop: 'shot' | undefined): Work {
    const { clock, random, gate } = this;
    const folders = { upload: this.config.clients[client]!.uploadDir, work: this.workDir };
    const plan = { run, steps, onStop: onStop ?? null };
    return { operation: null, perform: (session) => new Executor({ gate, session, plan, clock, random, folders }).run(this.sessions.epoch) };
  }

  private prepareOperation(client: string, run: string, request: OperationRequest, caller: Caller): { start: Start; work: Work } {
    const { operation, object, onStop, key: id } = request;
    let target: Target;
    if ('session' in request) target = request;
    else {
      const { site, account, epoch, priority, sale } = request;
      if (sale !== undefined && operation !== 'withdraw') throw new RequestError(400, 'sale only applies to withdrawals');
      target = { site, account, epoch, priority, ...(sale === undefined ? { mode: 'write' } : { mode: 'withdraw', sale, object }) };
    }
    const start = this.startOf(client, target, caller);
    const { authorization, photos } = this.approve(client, request, start.session?.grant.info ?? start.wanted!);
    const plan: OperationPlan = { run, client, key: id, operation, authorization, photos, onStop: onStop ?? null };
    return { start, work: { operation: id, perform: (session) => this.operationIn(session, run).run(plan, this.sessions.epoch), ...(photos && { cleanup: photos.cleanup }) } };
  }

  /** Opens the site only to look for the proof of an operation. When it is found, the operation also gets its result. */
  private async verify(client: string, { verify: id, ...target }: z.output<typeof verifySchema>, caller: Caller): Promise<RunResult> {
    const row = this.store.findEffect(client, id);
    if (!row) throw new RequestError(404, 'no operation with this key has reached the site');
    const known = { run: this.store.findRun(client, id)!.run, epoch: this.sessions.epoch, status: 'done' as const, effect: row.state, ...(row.created !== null && { object: row.created }) };
    if (row.state !== 'unknown') return known;
    if (this.byKey.has(keyOf(client, id))) throw new RequestError(409, 'the operation is still in progress');
    return this.begin(client, caller, undefined, '', true, (run) => {
      const start = this.startOf(client, 'session' in target ? target : { ...target, mode: 'read' }, caller);
      const { account } = start.session?.grant.info ?? start.wanted!;
      if (account !== row.account) throw new RequestError(400, 'the operation was in another account');
      const perform = async (session: Session): Promise<RunResult> => {
        const result = await this.operationIn(session, run).verify(run, { client, key: id, proof: JSON.parse(row.proof) as Proof }, this.sessions.epoch);
        if (result.effect === 'done') this.settle(client, id, { ...known, effect: 'done', ...(result.object !== undefined && { object: result.object }) });
        return result;
      };
      return { start, work: { operation: null, perform } };
    });
  }

  private operationIn(session: Session, run: string): Operation {
    const { gate, config, clock, random, store } = this;
    return new Operation({ gate, session, run, config, clock, random, store });
  }

  /** Replaces the result of an operation, once it is known. */
  private settle(client: string, id: string, result: RunResult): void {
    this.store.finishRun(client, id, JSON.stringify(result));
    const run = this.runs.get(result.run);
    if (run) run.result = result;
  }

  private begin(client: string, caller: Caller, key: string | undefined, hash: string, hasEffect: boolean, prepare: (id: string) => { start: Start; work: Work }): Promise<RunResult> {
    const id = randomUUID();
    let prepared: { start: Start; work: Work };
    try {
      prepared = prepare(id);
    } catch (error) {
      // Nothing is remembered under the key, so a corrected request can use it again.
      if (error instanceof StopError) return Promise.resolve(this.refused(id, error, hasEffect));
      throw error;
    }
    const { start, work } = prepared;
    const { agent = '' } = caller;
    const owner = work.operation === null ? ownerOf(client, caller) : client;
    if (key !== undefined) this.store.addRun({ client: owner, key, run: id, hash, effect: work.operation === null ? 0 : 1 }, this.clock.now());
    const run: Run = { id, client, agent, owner, hash, ...this.awaited(start.wanted), session: start.session, result: null, finished: Promise.resolve(null as never) };
    run.finished = this.execute(run, work, start.wanted).then((result) => {
      run.result = result;
      if (key !== undefined) this.save(run, key, result);
      return result;
    });
    this.remember(run, key);
    return this.answer(run, caller);
  }

  async result(client: string, id: string, caller: Caller = {}): Promise<RunResult> {
    const run = this.runs.get(id);
    if (run && isOwn(run, client, caller)) return this.answer(run, caller);
    const row = this.store.findRunById(ownerOf(client, caller), id) ?? this.store.findRunById(client, id);
    if (!row?.result) throw new RequestError(404, 'unknown run');
    return { ...(JSON.parse(row.result) as RunResult), epoch: this.sessions.epoch };
  }

  /** Stops an execution at the next safe point. The session it runs in, if it was opened before, stays open. */
  async cancel(client: string, id: string, caller: Caller = {}): Promise<RunResult> {
    const run = this.runs.get(id);
    if (!run || !isOwn(run, client, caller)) throw new RequestError(404, 'unknown run');
    if (!run.result) {
      run.controller.abort(new StopError('cancelled', 'the run was cancelled'));
      run.session?.grant.interrupt('cancelled', 'the run was cancelled', this.config.policy.preemptMs);
    }
    return this.answer(run, caller);
  }

  // Sessions

  /** Joins the queue. The identifier can be used in executions as soon as the session is active. */
  async openSession(client: string, body: unknown, caller: Caller = {}) {
    const parsed = sessionSchema.safeParse(this.complete(client, body));
    if (!parsed.success) throw new RequestError(400, firstIssue(parsed.error));
    const request = this.wanted(client, parsed.data, caller);
    const handle: Handle = { id: request.id, client, agent: request.agent, request, ...this.awaited(request), error: null, ready: Promise.resolve() };
    handle.ready = this.sessions.request(request, handle.controller.signal).then(
      (session) => void (handle.session = session),
      (error: unknown) => void (handle.error = asStop(error)),
    );
    this.handles.set(handle.id, handle);
    trim(this.handles, (old) => old.error !== null || (old.session !== null && old.session.grant.stopped !== null));
    const described = await this.describeSession(client, handle.id, caller);
    // Nobody will know that it exists.
    if (caller.signal?.aborted && handle.session) await this.sessions.close(handle.session);
    return described;
  }

  async describeSession(client: string, id: string, caller: Caller = {}) {
    const handle = this.ownHandle(client, id, caller);
    await this.attend(handle, handle.ready, caller);
    if (handle.error) throw handle.error;
    const { session } = handle;
    const epoch = this.sessions.epoch;
    if (!session) return { session: id, status: 'queued' as const, epoch };
    const { stopped, end } = session.grant;
    if (stopped) return { session: id, status: 'closed' as const, reason: session.closedAs ?? stopped.reason, epoch };
    session.grant.renew();
    const pages = this.governor.remainingPages(id);
    return { session: id, status: 'active' as const, epoch, remaining: { ...(Number.isFinite(pages) && { pages }), sessionSeconds: Math.round((end - this.clock.now()) / 1000) } };
  }

  async closeSession(client: string, id: string, caller: Caller = {}): Promise<{ session: string; status: 'closed'; epoch: number }> {
    const handle = this.ownHandle(client, id, caller);
    handle.controller.abort(new StopError('cancelled', 'the request for a session was cancelled'));
    await handle.ready;
    if (handle.session) await this.sessions.close(handle.session);
    return { session: id, status: 'closed', epoch: this.sessions.epoch };
  }

  // Checks

  private complete(client: string, body: unknown): unknown {
    const { accounts, clients, sites } = this.config;
    return withDefaults(sites, clients[client]!.accounts.map((account) => accounts[account]!.site), this.sessions.epoch, body);
  }

  private ownHandle(client: string, id: string, caller: Caller): Handle {
    const handle = this.handles.get(id);
    if (!handle || !isOwn(handle, client, caller)) throw new RequestError(404, 'unknown session');
    return handle;
  }

  private startOf(client: string, target: Target, caller: Caller): Start {
    return 'session' in target ? { session: this.explicitSession(client, target, caller), wanted: null } : { session: null, wanted: this.wanted(client, target, caller) };
  }

  private explicitSession(client: string, { session: id, epoch }: { session: string; epoch?: number | undefined }, caller: Caller): Session {
    const { session, request } = this.ownHandle(client, id, caller);
    if (epoch !== undefined) this.sessions.checkEpoch(epoch, request.account);
    if (!session) throw new StopError('session_expired', 'the session has not started yet');
    if (session.grant.stopped) throw session.grant.stopped;
    if (this.sessions.active !== session) throw new StopError('session_expired', 'the session ended');
    if (this.sessions.busy) throw new RequestError(409, 'the session already has an execution in progress');
    return session;
  }

  /** What a client may ask for, regardless of limits and of who has the browser. */
  private wanted(clientName: string, request: z.output<typeof sessionSchema>, { agent = '' }: Caller): SessionRequest {
    const client = this.config.clients[clientName]!;
    const { site, mode, sale, object } = request;
    // A site has a single account.
    const own = client.accounts.find((account) => this.config.accounts[account]!.site === site);
    if (own === undefined) throw this.refuse('forbidden', 'client', `this client has no access to the site ${site}`);
    const account = request.account ?? own;
    if (account !== own) throw this.refuse('forbidden', 'client', `this client has no access to the account ${account} on this site`);
    this.sessions.checkEpoch(request.epoch, account);
    if (!client.modes.includes(mode)) throw this.refuse('forbidden', 'client', `this client may not use the mode ${mode}`);
    const priority = request.priority ?? Math.max(5, client.maxPriority);
    if (priority < client.maxPriority) throw this.refuse('forbidden', 'client', `the highest priority of this client is ${client.maxPriority}`);
    if (mode === 'withdraw') {
      if (sale === undefined || object === undefined) throw new RequestError(400, 'a withdrawal needs sale and object');
      if (!this.config.sites[site]!.operations?.withdraw) throw this.refuse('unclassified', 'mode', 'this site does not declare the operation withdraw');
    } else if (sale !== undefined || object !== undefined) throw new RequestError(400, 'sale and object only apply to withdrawals');
    return { id: randomUUID(), client: clientName, agent, site, account, mode, epoch: request.epoch, priority, sale, object };
  }

  /** Everything about an operation and its authorization that does not depend on the page. */
  private approve(client: string, request: OperationRequest, target: { site: string; account: string; mode: string; object?: string | undefined }): Pick<OperationPlan, 'authorization' | 'photos'> {
    const denied = (detail: string) => this.refuse('forbidden', 'authorization', detail);
    const { operation, object, values, photos } = request;
    const declared = this.config.sites[target.site]!.operations;
    if (!declared?.[operation]) throw this.refuse('unclassified', 'operation', `the operation ${operation} is not declared for this site`);
    if (target.mode === 'read') throw denied('a reading session has no operations');
    if (target.mode === 'withdraw' && (operation !== 'withdraw' || object !== target.object)) throw denied('a withdrawal session may only withdraw its own object');
    const authorization = verifyAuthorization(request.authorization, this.secrets[client]!.authorizationSecret);
    if (!authorization) throw denied('the authorization is not valid');
    if (authorization.client !== client || authorization.site !== target.site || authorization.account !== target.account || authorization.operation !== operation) {
      throw denied('the authorization is for another client, site, account, or operation');
    }
    if (authorization.declaration !== declared.version) throw denied(`the authorization is for another version of the declaration; the current one is ${declared.version}`);
    if (authorization.object !== object) throw denied('the authorization is for another object');
    if (this.clock.now() >= Date.parse(authorization.expiresAt)) throw denied('the authorization expired');
    if (this.store.isAuthorizationSpent(client, authorization.id)) throw denied('the authorization was already used');
    this.compareValues(operation, declared, authorization, values, denied);
    const missing = { photos: operation === 'publish', photoCount: operation === 'edit', lastMessage: operation === 'message' };
    for (const [name, isNeeded] of Object.entries(missing)) {
      if ((authorization[name as keyof typeof missing] !== undefined) !== isNeeded) throw denied(isNeeded ? `the authorization must include ${name}` : `${name} does not apply to ${operation}`);
    }
    if ((photos !== undefined) !== (operation === 'publish')) throw new RequestError(400, 'photos are required in publish, and only there');
    if (target.mode !== 'withdraw') {
      const { receivedAt, initiated } = authorization;
      const write = { kind: operation, object, authorization: authorization.id, ...(receivedAt && { receivedAt }), ...(initiated && { initiated }) };
      // Checked again before the click; knowing it now avoids a session that would lead nowhere.
      const refusal = this.governor.refuseWrite(target.account, write, this.journal.now());
      if (refusal) throw this.refuse('limit_reached', refusal.criterion, refusal.detail, refusal.retryAt);
    }
    if (!photos) return { authorization, photos: null };
    const upload = prepareUpload(this.config.clients[client]!.uploadDir, photos, this.workDir);
    if (upload.digests.join() === authorization.photos!.join()) return { authorization, photos: upload };
    upload.cleanup();
    throw denied('the photos, or their order, are not the authorized ones');
  }

  /** The approval has every field of the form, with a value that can be compared. */
  private compareValues(operation: OperationPlan['operation'], declared: Operations, { values: approved }: OperationPlan['authorization'], values: Record<string, string>, denied: (detail: string) => StopError): void {
    const fields = operation === 'withdraw' ? {} : declared[operation]!.form.fields;
    const names = Object.keys(fields).toSorted();
    if (Object.keys(approved).toSorted().join() !== names.join()) throw denied(`the authorization must include exactly these values: ${names.join(', ') || 'none'}`);
    if (Object.keys(values).toSorted().join() !== names.join() || names.some((name) => values[name] !== approved[name])) throw denied('the values of the request are not the authorized ones');
    for (const name of names) if (canonical(fields[name]!.as, approved[name]!) === null) throw denied(`${name} does not have a value of the declared type`);
  }

  private get workDir(): string {
    return join(this.config.dataDir, 'uploads');
  }

  private refuse(reason: StopReason, criterion: string, detail: string, retryAt?: number): StopError {
    return this.sessions.refuse(reason, criterion, detail, retryAt);
  }

  // Inside

  private async execute(run: Run, work: Work, wanted: SessionRequest | null): Promise<RunResult> {
    const { sessions } = this;
    let result: RunResult | null = null;
    try {
      run.session ??= await sessions.request(wanted!, run.controller.signal);
      const { session } = run;
      result = await sessions.use(session, () => work.perform(session));
    } catch (error) {
      result = this.interrupted(run, work, asStop(error));
    } finally {
      work.cleanup?.();
    }
    if (wanted && run.session) {
      // The result is already known, and closing the session cannot change it.
      await sessions.close(run.session, result.status).catch((error: unknown) => console.error(error));
    }
    return { ...result, epoch: this.sessions.epoch };
  }

  /** The work gave no result. If the intention of an effect was recorded, only the database knows how far it went. */
  private interrupted(run: Run, { operation }: Work, error: StopError): RunResult {
    const result = this.refused(run.id, error, operation !== null);
    const row: EffectRow | undefined = operation === null ? undefined : this.store.findEffect(run.client, operation);
    if (!row || row.state === 'not_started') return result;
    const reason = row.state === 'unknown' ? 'unknown_outcome' : error.reason;
    return { ...result, effect: row.state, ...(row.created !== null && { object: row.created }), stoppedAt: { ...result.stoppedAt!, reason, acted: true } };
  }

  /** Until the result is in the database, it is remembered here for whoever repeats the request. */
  private save(run: Run, key: string, result: RunResult): void {
    try {
      this.store.finishRun(run.owner, key, JSON.stringify(result));
      this.byKey.delete(keyOf(run.owner, key));
    } catch (error) {
      console.error(error);
    }
  }

  private refused(run: string, { reason, info }: StopError, hasEffect: boolean): RunResult {
    return { run, epoch: this.sessions.epoch, status: 'stopped', ...(!hasEffect && { done: 0 }), stoppedAt: { step: null, reason, acted: false, ...info }, ...(hasEffect && { effect: 'not_started' }) };
  }

  private async answer(run: Run, caller: Caller): Promise<RunResult> {
    await this.attend(run, run.finished, caller);
    return run.result ?? { run: run.id, epoch: this.sessions.epoch, status: 'running' };
  }

  private awaited(request: SessionRequest | null): Awaited {
    const isGeneral = request !== null && this.config.sites[request.site]!.general !== undefined;
    return { controller: new AbortController(), session: null, waiting: 0, asked: 0, patienceMs: isGeneral ? PATIENCE_MS : null };
  }

  /** Waits for something, and takes it from the queue if nobody waits for it any more: what it does would have no witness. */
  private async attend(item: Awaited, work: Promise<unknown>, { signal }: Caller): Promise<void> {
    const over = new AbortController();
    void work.then(() => over.abort());
    item.waiting += 1;
    item.asked += 1;
    const { asked } = item;
    await this.clock.sleep(this.config.waitMs, { signal: signal ? AbortSignal.any([over.signal, signal]) : over.signal }).catch(() => {});
    item.waiting -= 1;
    const giveUp = () => {
      if (item.waiting === 0 && item.session === null) item.controller.abort(new StopError('cancelled', 'the caller stopped waiting for the request'));
    };
    if (signal?.aborted) giveUp();
    else if (item.patienceMs !== null && !over.signal.aborted) void this.clock.sleep(item.patienceMs, { signal: over.signal }).then(() => item.asked === asked && giveUp(), () => {});
  }

  private findByKey(client: string, key: string, hash: string, caller: Caller): RunResult | Promise<RunResult> | null {
    const owner = ownerOf(client, caller);
    const live = this.byKey.get(keyOf(owner, key)) ?? this.byKey.get(keyOf(client, key));
    const row = live ?? this.store.findRun(owner, key) ?? this.store.findRun(client, key);
    if (!row) return null;
    if (row.hash !== hash) throw new RequestError(409, 'this key was already used with another content');
    if (live) return this.answer(live, caller);
    return JSON.parse((row as { result: string }).result) as RunResult;
  }

  private remember(run: Run, key: string | undefined): void {
    this.runs.set(run.id, run);
    if (key !== undefined && !run.result) this.byKey.set(keyOf(run.owner, key), run);
    trim(this.runs, (old) => old.result !== null);
  }
}

/** The epoch is not part of the content: the same operation may be repeated after it changes. */
function hashOf(body: object): string {
  const { epoch: _, ...content } = body as Record<string, unknown>;
  const ordered = Object.entries(content).toSorted(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

function read<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new RequestError(400, firstIssue(parsed.error));
  return parsed.data;
}

const isOwn = (item: { client: string; agent: string }, client: string, { agent = '' }: Caller) => item.client === client && item.agent === agent;
/** No name of a client has this separator. */
const ownerOf = (client: string, { agent }: Caller) => (agent ? `${client}#${agent}` : client);
const keyOf = (client: string, key: string) => JSON.stringify([client, key]);

function trim<T>(map: Map<string, T>, isOver: (item: T) => boolean): void {
  for (const [id, item] of map) {
    if (map.size <= MAX_REMEMBERED) return;
    if (isOver(item)) map.delete(id);
  }
}

function asStop(error: unknown): StopError {
  if (error instanceof StopError) return error;
  console.error(error);
  return new StopError('unsupported', 'internal error of the service');
}
