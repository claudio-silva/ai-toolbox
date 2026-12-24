import { isDeepStrictEqual } from 'node:util';
import { between, type Clock, type Random } from './clock.ts';
import type { Config } from './config.ts';
import { AgentPages, type TargetInfo } from './chrome/agent-pages.ts';
import { CdpInput, type InputChannel } from './chrome/cdp-input.ts';
import { ConnectionLost, NoAnswer, type Connection } from './chrome/connection.ts';
import { Fence } from './chrome/fence.ts';
import { openChrome, type RunningChrome } from './chrome/launch.ts';
import { readBox, readElement, readHit, readPage, readPreviousEntry, readScreenshot, readSubtree, readViewport, type HistoryEntry } from './chrome/reader.ts';
import { DialogOpen, Tab } from './chrome/tab.ts';
import { StopError, type StopReason } from './errors.ts';
import { needsFence, shown, wallIn, whyNot, type General } from './general.ts';
import type { Governor, Refusal } from './governor.ts';
import { Hand, onScreen, pixelAt, type Eyes } from './hand.ts';
import type { InputContext, InputDriver } from './input/driver.ts';
import { durationOf, isInside, planPath } from './input/path.ts';
import type { ActionType, Journal, JournalEvents, Outcome, WriteRecord } from './journal.ts';
import { buildPage, nodeFor, type Page, type PageNode } from './page/model.ts';
import { pathMatches } from './page/pattern.ts';
import { cover } from './page/picture.ts';
import { ACTIONABLE } from './page/roles.ts';
import { cssOf, findAll, findOne, type Target } from './page/target.ts';
import { quoted, shownUrl } from './page/text.ts';
import type { Point } from './protocol.ts';
import type { Session } from './session.ts';
import type { Store } from './store.ts';

/** `mark` goes in every event of an implementation that acts on the machine, so that it is not taken for the user. */
export type InputFactory = (channel: InputChannel, mark: number) => InputDriver;

export interface ActionSpec {
  run: string;
  step: string;
  type: ActionType;
  /** The page may be replaced by another one. */
  opensPage: boolean;
  /** Destination of a navigation; otherwise, the current address. */
  url?: string;
  origin?: 'entry' | 'link' | 'address';
  entry?: string;
  seenIn?: number;
  /** Of an input that may have the effect of an operation. `commits` is false when the site still asks for a confirmation. */
  effect?: { client: string; key: string; name: string; proof: string; write: WriteRecord; commits: boolean };
}

/** What the caller learns from an action, even when it fails. */
export interface ActionReport {
  acted: boolean;
  /** The input with the effect was emitted, so its result is only known by looking at the page. */
  committed: boolean;
  /** The action is in the action log, so what it announced counts for the limits. */
  logged?: boolean;
}

const PREPARATION: ReadonlySet<ActionType> = new Set(['fill', 'choose', 'check', 'upload', 'drag']);

/**
 * The only way to Chrome. Every reading and every input passes through here, and is refused unless there is a
 * valid grant, the page belongs to the site, the governor agrees and, for inputs, the action is already in the
 * action log on disk. Nothing else in the service imports the modules in `chrome/`.
 */
export class Gate {
  private readonly config: Config;
  private readonly clock: Clock;
  private readonly random: Random;
  private readonly journal: Journal;
  private readonly governor: Governor;
  private readonly store: Store;
  private readonly driver: InputDriver;
  private chrome: RunningChrome | null = null;
  /** Chrome is with the user. If the service started it, the connection stays open, because closing it would end Chrome, but nothing is sent or received. */
  private silent = false;
  private tab: Tab | null = null;
  /** Whose tab it is. */
  private session: Session | null = null;
  private fence: Fence | null = null;
  /** Set while an action or a reading motion may emit input. */
  private open: Session | null = null;
  /** Lets a pressed button be released after the grant is over. */
  private releasing = false;
  /** Aborted when the user takes the mouse: from then on only releases leave, until the next connection. */
  private halted = new AbortController();
  /** The tabs that this connection opened, with the address at which the last session left each one. The others are the user's. */
  private readonly own = new Map<string, string | null>();

  private readonly agentPages = new AgentPages();
  private closing = false;

  constructor(parts: { config: Config; clock: Clock; random: Random; journal: Journal; governor: Governor; store: Store; mark: number; input?: InputFactory | undefined }) {
    this.config = parts.config;
    this.clock = parts.clock;
    this.random = parts.random;
    this.journal = parts.journal;
    this.governor = parts.governor;
    this.store = parts.store;
    const channel: InputChannel = {
      send: (method, params) => {
        if (!this.open && !this.releasing) return Promise.reject(new Error('input outside an action'));
        if (this.halted.signal.aborted && !isLettingGo(method, params)) return Promise.reject(this.halted.signal.reason as Error);
        return this.requireTab().send(method, params);
      },
      once: (event, listener) => this.requireTab().once(event, listener),
      measure: () => this.asked(() => this.requireTab().send('Page.getLayoutMetrics')),
      browserProcess: () =>
        this.asked(async () => {
          const { processInfo } = await this.requireConnection().send<{ processInfo: { type: string; id: number }[] }>('SystemInfo.getProcessInfo');
          return processInfo.find(({ type }) => type === 'browser')!.id;
        }),
      bounds: () =>
        this.asked(async () => {
          const { bounds } = await this.requireConnection().send<{ bounds: { left: number; top: number; width: number; height: number } }>('Browser.getWindowForTarget', { targetId: this.requireTab().targetId });
          return { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height };
        }),
    };
    this.driver = (parts.input ?? ((c) => new CdpInput(c)))(channel, parts.mark);
  }

  /** Whether this service already tried to connect to Chrome. */
  tried = false;
  /** Whether Chrome passed its check of version, options and extensions. */
  trusted = false;

  accepts(site: { simulated: boolean; general?: unknown }): boolean {
    return this.driver.accepts(site);
  }

  /** Why Chrome may not come to the front now, or null. */
  get obstacle(): string | null {
    return this.driver.obstacle?.() ?? null;
  }

  get connected(): boolean {
    return this.isOpen && !this.silent;
  }

  /** Whether there is a Chrome, also when it is with the user. */
  get isOpen(): boolean {
    return this.chrome !== null && !this.chrome.connection.closed;
  }

  /** What an input driver may ask Chrome, which does nothing to the page. */
  private asked<T>(ask: () => Promise<T>): Promise<T> {
    return this.halted.signal.aborted ? Promise.reject(this.halted.signal.reason as Error) : ask();
  }

  // Connection

  private get policies(): General[] {
    return Object.values(this.config.sites).flatMap(({ general }) => general ?? []);
  }

  /** Connects to Chrome and checks its configuration. When the user asks for it, its window may cover anything. */
  async connect({ byUser = false } = {}): Promise<Pick<JournalEvents['service_start'], 'chrome' | 'selfCheck'>> {
    if (!this.isOpen) {
      const obstacle = byUser ? null : this.obstacle;
      if (obstacle) throw new StopError('moved', obstacle);
      this.tried = true;
      // The one that is gone may still be ending, and it holds the profile.
      await this.chrome?.close?.();
      this.chrome = null;
      this.chrome = await openChrome(this.config.chrome, this.policies.some(needsFence));
      for (const general of this.policies) general.debuggingPort = this.chrome.port;
    }
    const { connection, options, extensions } = this.chrome!;
    this.silent = false;
    this.halted = new AbortController();
    const fence = new Fence(connection, this.agentPages);
    this.fence = fence;
    connection.listen('', (method, params) => {
      fence.receive(method, params);
      if (this.connected && !this.halted.signal.aborted) this.agentPages.receive(method, params);
      if (method === 'Browser.downloadWillBegin') this.session?.refusedDownloads.push(`${quoted(String(params.suggestedFilename), 100)}, from ${shownUrl(String(params.url))}`);
      if (method === 'Target.targetDestroyed' && this.tab?.targetId === params.targetId) this.tab?.lose();
      const { targetInfo } = params as { targetInfo?: TargetInfo };
      if (method !== 'Target.targetCreated' || !this.tab || targetInfo?.openerId !== this.tab.targetId || this.halted.signal.aborted) return;
      this.tab.popup = true;
      this.own.set(targetInfo.targetId, null);
      if (this.session?.site.general) this.noteFree(targetInfo.targetId);
    });
    this.agentPages.takeBack(await this.pages());
    await connection.send('Target.setDiscoverTargets', { discover: true });
    await connection.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
    await fence.raise(this.policies);
    const { product } = await connection.send<{ product: string }>('Browser.getVersion');
    const problems = [
      ...(options === null ? ['command-line options unknown'] : options.slice(2).map((option) => `extra option ${option}`)),
      ...(extensions === null ? ['extensions unknown'] : extensions.map((id) => `extension ${id}`)),
      ...(product.startsWith('Chrome/') ? [] : [`not a regular Chrome: ${product}`]),
    ];
    this.trusted = problems.length === 0;
    return { chrome: { version: product, options, extensions }, selfCheck: { ok: problems.length === 0, problems } };
  }

  /** The user has the mouse. Synchronous and independent of the step in progress: nothing else is emitted after it. */
  halt(): void {
    this.halted.abort(new StopError('user_active', 'the user is using the machine'));
  }

  /** Stops talking to Chrome, which stays open, with every tab in the hands of the user. */
  async disconnect(): Promise<void> {
    const { chrome, tab, fence, silent } = this;
    this.own.clear();
    this.tab = null;
    this.session = null;
    this.driver.reset();
    if (!chrome) return;
    if (!chrome.close) {
      chrome.connection.close();
      this.chrome = null;
      return;
    }
    this.silent = true;
    if (silent || chrome.connection.closed) return;
    const { connection } = chrome;
    const quiet = [
      tab && !tab.closed && tab.leave(),
      fence?.lower(this.policies),
      connection.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false }),
      connection.send('Target.setDiscoverTargets', { discover: false }),
    ];
    // If it is gone, there is nothing to stop.
    await Promise.allSettled(quiet);
  }

  /** Also ends a Chrome that belongs to the service. */
  async close(): Promise<void> {
    await this.disconnect();
    await this.chrome?.close?.();
    this.chrome = null;
  }

  /** Leaves a window for the user, opening Chrome if it is needed. */
  async showWindow(): Promise<void> {
    if (!this.isOpen) await this.connect({ byUser: true });
    const { connection } = this.chrome!;
    const { targetInfos } = await connection.send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
    if (!targetInfos.some(({ type }) => type === 'page')) await connection.send('Target.createTarget', { url: 'about:blank' });
  }

  private async pages(): Promise<TargetInfo[]> {
    const { targetInfos } = await this.requireConnection().send<{ targetInfos: TargetInfo[] }>('Target.getTargets');
    return targetInfos.filter(({ type }) => type === 'page');
  }

  /** A tab whose challenge was solved goes back to the service. */
  async takeBack(targets: readonly string[]): Promise<void> {
    if (targets.length === 0 || !this.connected) return;
    for (const { targetId, url } of await this.pages()) if (targets.includes(targetId)) this.own.set(targetId, url);
  }

  /**
   * The tabs of earlier sessions, without those that the user took to another address, nor those of a challenge. A
   * page of a session with the general policy can also go to another address by itself, or open others. Such a page is
   * only safe while the fence is up, so none is left next to a strict site, whatever happened to it meanwhile.
   */
  private replaceable(pages: readonly TargetInfo[], isGeneral: boolean): string[] {
    const held = this.store.heldTabs();
    const free = this.store.freeTabs();
    for (const { targetId, openerId } of pages) if (openerId !== undefined && free.has(openerId)) free.add(targetId);
    return pages
      .filter(({ targetId, openerId, url }) => (!isGeneral && free.has(targetId)) || (this.own.get(targetId) === url && !held.has(targetId) && !(openerId !== undefined && held.has(openerId))))
      .map(({ targetId }) => targetId);
  }

  private noteFree(target: string): void {
    if (this.policies.some(({ strict }) => strict.length > 0)) this.store.noteFreeTab(target);
  }

  /** Gives a session a new tab, and closes the ones that earlier sessions left. */
  async handOver(session: Session): Promise<void> {
    session.grant.check();
    const connection = this.requireConnection();
    await this.tab?.dismissDialog().catch(() => {});
    const { general = null } = session.site;
    if (general) this.fence!.policy = general;
    const old = this.replaceable(await session.grant.race(this.pages()), general !== null);
    const { targetId } = await session.grant.race(connection.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' }));
    this.own.clear();
    this.own.set(targetId, null);
    if (general) this.agentPages.add(targetId, general);
    this.tab = await session.grant.race(Tab.attach(connection, targetId, this.clock));
    this.session = session;
    this.tab.mayRead = () => session.grant.check();
    // Nothing else can be done in the session, and others may be waiting for the browser.
    this.tab.onLost = (crashed) => session.grant.stop('session_expired', crashed ? 'the tab of the page crashed, which happens when a page is too large' : 'the connection to Chrome was lost, or the tab was closed');
    this.driver.reset();
    for (const target of old) await session.grant.race(connection.send('Target.closeTarget', { targetId: target }).catch(() => {}));
    // Only now is there no page of an earlier session that could go to a strict site.
    this.fence!.policy = general;
    if (general) this.noteFree(targetId);
    else for (const target of old) this.store.forgetFreeTab(target);
  }

  /** Leaves the page without questions pending, for whoever uses the browser next. The one with a challenge is not touched, nor any after the user has arrived. */
  async release(): Promise<void> {
    const { tab } = this;
    if (this.halted.signal.aborted) return;
    if (tab && this.store.heldTabs().has(tab.targetId)) {
      this.tab = null;
      await tab.leave().catch(() => {});
    } else await tab?.dismissDialog().catch(() => {});
    const pages = await this.pages().catch(() => []);
    for (const { targetId, url } of pages) if (this.own.has(targetId)) this.own.set(targetId, url);
  }

  /** Closes every page of the agents whose site is no longer allowed, which could otherwise go on by itself, and ends the session of the current one. */
  enforce(): void {
    if (!this.connected || this.halted.signal.aborted) return;
    const late = this.agentPages.late();
    if (late.size === 0) return;
    const denied = this.tab && late.get(this.tab.targetId);
    if (denied) this.session?.grant.stop(denied.reason, denied.detail);
    if (this.closing) return;
    this.closing = true;
    // One that did not close is still there the next time.
    void this.closePages([...late.keys()]).catch(() => {}).finally(() => {
      this.closing = false;
    });
  }

  /** Without its last tab, Chrome would end, and with it the sign-ins that last until then. */
  private async closePages(targets: readonly string[]): Promise<void> {
    const connection = this.requireConnection();
    if ((await this.pages()).every(({ targetId }) => targets.includes(targetId))) {
      const { targetId } = await connection.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
      this.own.set(targetId, 'about:blank');
    }
    await Promise.allSettled(targets.map((targetId) => connection.send('Target.closeTarget', { targetId })));
  }

  // Reading

  /** The whole page, and whatever is needed to evaluate the given CSS selectors on the same reading. */
  async read(session: Session, css: readonly string[] = []): Promise<Page> {
    const selectors = [...css, ...session.css];
    const tab = this.admit(session);
    const work = readPage(tab, selectors, (url) => session.owns(url)).then((raw) => buildPage(raw, session.site.ignoredFrames, tab.secretsOf(raw.document)));
    const page = await this.reading(session, work.catch((error: unknown) => Promise.reject(asTooLarge(error))));
    if (!session.owns(page.url)) throw this.leftSite(session, page.url);
    session.lastPage = { page, version: tab.version };
    session.notice(page);
    this.lookForChallenge(session, page);
    return page;
  }

  /** The last reading, when nothing has changed since; otherwise a new one. */
  async current(session: Session, css: readonly string[] = []): Promise<Page> {
    const last = session.lastPage;
    const tab = this.admit(session);
    const reusable = last && last.version === tab.version && css.every((selector) => last.page.css.has(selector));
    return reusable ? last.page : this.read(session, css);
  }

  /** `css` are selectors needed later on the same reading. */
  async resolve(session: Session, target: Target, accepts?: (node: PageNode) => boolean, css: readonly string[] = []): Promise<{ page: Page; node: PageNode }> {
    const selectors = [...cssOf(target), ...css];
    const known = session.lastPage?.page;
    const page = await this.current(session, selectors);
    if (page === known) {
      // The news of a change may still be on its way, so neither what is found nor what is missing is taken from an
      // earlier reading without asking Chrome.
      const [node, another] = findAll(page, target, session.references).filter(accepts ?? (() => true));
      const isThere = node && !another && (await this.reading(session, readBox(this.admit(session), node.id))) !== null;
      if (isThere && this.isCurrent(session, page)) return { page, node };
      const again = await this.read(session, selectors);
      return { page: again, node: findOne(again, target, session.references, accepts) };
    }
    return { page, node: findOne(page, target, session.references, accepts) };
  }

  /** Whether Chrome has reported no change since a reading. Fields and scripts may change without a report. */
  isCurrent(session: Session, page: Page): boolean {
    return session.lastPage?.page === page && session.lastPage.version === this.tab?.version;
  }

  /** The element at a fraction of the visible area, on a new reading. */
  async nodeAt(session: Session, point: Point): Promise<{ page: Page; node: PageNode }> {
    const page = await this.read(session);
    const hit = await this.reading(session, readHit(this.admit(session), pixelAt(point, page.viewport)));
    let node = hit === null ? null : nodeFor(page, hit);
    while (node && (node.role === 'StaticText' || node.role === 'InlineTextBox')) node = node.parent;
    if (!node) throw new StopError('unsupported', 'there is nothing at that point of the page');
    return { page, node };
  }

  /**
   * A reduced JPEG, in base64. Chrome draws dots in the place of a password; any other secret would be readable, and so
   * refuses the picture. What was not read may have secrets that nobody knows of, so it is painted over.
   */
  async capture(session: Session, node: PageNode | null): Promise<string> {
    // Never an earlier reading, because the news of a change may still be on its way; and again after the image,
    // which is discarded if a secret came into sight meanwhile.
    const requireNoSecret = async () => {
      const { dom, opaque } = await this.read(session);
      const readable = [...dom.values()].some(({ secret, attributes, box, visible }) => secret?.filled && box && visible && attributes.type?.toLowerCase() !== 'password');
      if (readable) throw new StopError('unsupported', 'the page shows the content of a secret field, so no image of it is taken');
      return opaque;
    };
    const opaque = await requireNoSecret();
    const tab = this.admit(session);
    const box = node && (await this.reading(session, readBox(tab, node.id)));
    if (node && !box) throw new StopError('unsupported', 'the element is not visible');
    const { width, height } = await this.reading(session, readViewport(tab));
    const area = box ?? { x: 0, y: 0, width, height };
    const zones = () => this.reading(session, Promise.all(opaque.map((id) => readBox(tab, id))));
    for (let attempt = 0, before = await zones(); attempt < 3; attempt += 1) {
      const picture = await this.reading(session, readScreenshot(tab, area, 1000));
      const after = await zones();
      // Only if they were in the same place before and after is it known where they are in the picture.
      const known = before.filter((zone) => zone !== null);
      if (known.length === opaque.length && isDeepStrictEqual(before, after)) {
        // Any zone that appeared meanwhile may be in the picture, in a place that nobody measured.
        if (!isDeepStrictEqual(await requireNoSecret(), opaque)) break;
        return opaque.length === 0 ? picture : cover(picture, area, known);
      }
      before = after;
    }
    throw new StopError('unsupported', 'the page has areas that the service does not read and that do not stay in place, so they cannot be covered in the image');
  }

  async previousEntry(session: Session): Promise<HistoryEntry | null> {
    return this.reading(session, readPreviousEntry(this.admit(session)));
  }

  /** Waits until the page stops loading and changing. It only chooses when to look; it proves nothing. */
  async settle(session: Session): Promise<void> {
    const { quietMs, maxMs } = this.config.settle;
    const limit = this.clock.now() + maxMs;
    this.requireTab().touch();
    for (;;) {
      await session.grant.sleep(25);
      const tab = this.requireTab();
      if (tab.dialog || tab.popup || tab.closed) break;
      const now = this.clock.now();
      if ((!tab.loading && now - tab.changedAt >= quietMs) || now >= limit) break;
    }
    this.countPages(session);
    this.admit(session);
  }

  /**
   * Waits for something else to happen, moving the pointer now and then if the site is configured for it.
   * A movement ends before `motionUntil`, by default the end of the wait.
   */
  async idle(session: Session, ms: number, options: { pause?: boolean; motionUntil?: number } = {}): Promise<void> {
    const until = this.clock.now() + ms;
    const motion = session.site.readingMotion;
    if (motion && session.grant.info.mode !== 'withdraw' && !this.open) {
      session.nextMotionAt ??= this.clock.now() + between(this.random, motion.everyMs);
      while (session.nextMotionAt < until) {
        await session.grant.sleep(session.nextMotionAt - this.clock.now(), options);
        await this.move(session, motion.amplitude, options.motionUntil ?? until);
        session.nextMotionAt = this.clock.now() + between(this.random, motion.everyMs);
      }
    }
    await session.grant.sleep(until - this.clock.now(), options);
  }

  remainingPages(session: Session): number {
    return this.governor.remainingPages(session.id);
  }

  // Acting

  /** Waits for the rhythm of the governor. Targets are resolved after it, so that they are fresh. */
  async pace(session: Session): Promise<void> {
    session.grant.check();
    for (let left = this.untilNextAction(); left > 0; left = this.untilNextAction()) await this.idle(session, left, { pause: true });
  }

  /**
   * One action. `perform` emits the input through the hand and checks its result; the line with the outcome is
   * written when it ends. An action that may have an effect registers its intention first. After one that commits it, the
   * grant waits for whoever asked to call `endSubmission`, once the result is proved.
   */
  async act(session: Session, spec: ActionSpec, report: ActionReport, perform: (hand: Hand) => Promise<void>): Promise<void> {
    await this.pace(session);
    const { info } = session.grant;
    if (spec.type === 'open') this.admitTab(session);
    else this.admit(session);
    if (this.open) throw new Error('another action is in progress');
    if (!this.driver.accepts(session.site)) throw this.refuse(session, 'forbidden', 'input-driver', 'this site only accepts the input of Windows');
    if (info.mode !== 'write' && PREPARATION.has(spec.type)) throw this.refuse(session, 'forbidden', 'mode', `${spec.type} is not allowed in the mode ${info.mode}`);
    const url = spec.url ?? this.requireTab().url;
    if (this.fence) this.fence.stopped = null;
    if (spec.opensPage && !session.owns(url)) throw this.refuse(session, 'forbidden', 'site-border', `${publicUrl(url)} does not belong to the site`);
    // The site may have opened pages by itself.
    this.countPages(session);
    const refusal = this.governor.refuseAction({ session: info.session, page: spec.opensPage, write: spec.effect?.write }, this.journal.now(), this.clock.now());
    if (refusal) throw this.refuseBy(session, refusal);

    const { effect } = spec;
    if (effect && !this.store.findEffect(effect.client, effect.key)) {
      this.store.recordIntent(
        { client: effect.client, key: effect.key, authorization: effect.write.authorization, effect: effect.name, account: info.account, object: effect.write.object, proof: effect.proof },
        this.clock.now(),
      );
    }
    const line = this.journal.append('action', {
      session: info.session,
      generation: info.generation,
      run: spec.run,
      step: spec.step,
      type: spec.type,
      input: this.driver.kind,
      page: spec.opensPage,
      url: publicUrl(url),
      // Whatever opens a page without an address of its own is something that the page shows.
      ...(spec.opensPage && { origin: spec.origin ?? 'link' }),
      ...(spec.entry !== undefined && { entry: spec.entry }),
      ...(spec.seenIn !== undefined && { seenIn: spec.seenIn }),
      ...(effect?.commits && { write: effect.write }),
    });
    report.logged = true;
    session.lastAction = line.seq;
    this.open = session;
    const started = this.clock.now();
    const hand = new Hand(this.driver, this.context(session, spec.type === 'open'), this.recoveryContext(), this.eyes(session), () => session.grant.beginSubmission());
    let outcome: Outcome = 'failed';
    try {
      await perform(hand);
      outcome = 'done';
    } catch (error) {
      if (hand.committed) outcome = 'unknown';
      throw this.translate(error);
    } finally {
      this.open = null;
      await this.letGo(hand);
      report.acted = hand.acted;
      report.committed = hand.committed;
      // After a failure, what was read last may no longer be what the page shows.
      if (outcome !== 'done') this.tab?.touch();
      this.countPages(session);
      this.journal.append('action_result', {
        action: line.seq,
        outcome,
        durationMs: Math.round(this.clock.now() - started),
        ...hand.pointer,
      });
    }
  }

  /** Whether the limits allow a write now, before anything is prepared for it. `act` checks it again. */
  refuseWrite(session: Session, write: WriteRecord): StopError | null {
    const { account, mode } = session.grant.info;
    const refusal = mode === 'withdraw' ? null : this.governor.refuseWrite(account, write, this.journal.now());
    return refusal && this.refuseBy(session, refusal);
  }

  /** Counts a write that may have happened without having been announced. It asks nothing of the browser, so it is also possible after the session has stopped. */
  presume(session: Session, run: string, step: string, write: WriteRecord): void {
    try {
      this.journal.append('presumed_write', { session: session.id, run, step, write });
    } catch (error) {
      // It stays owed, and nothing else starts before it is written.
      console.error(error);
    }
  }

  /** Identifies the document that the tab shows; it changes whenever another one is loaded, even from the same address. */
  get document(): string {
    return this.requireTab().document;
  }

  /** Writes a refusal in the action log and returns the error that stops the work. */
  refuse(session: Session, reason: StopReason, criterion: string, detail: string): StopError {
    this.journal.append('refusal', { session: session.id, reason, criterion });
    return new StopError(reason, detail);
  }

  private refuseBy(session: Session, { criterion, detail, retryAt }: Refusal): StopError {
    this.journal.append('refusal', { session: session.id, reason: 'limit_reached', criterion });
    return new StopError('limit_reached', { detail, ...(retryAt !== undefined && { retryAt: new Date(retryAt).toISOString() }) });
  }

  // Inside

  private requireConnection(): Connection {
    if (!this.chrome || this.chrome.connection.closed) throw new StopError('session_expired', 'there is no connection to Chrome');
    return this.chrome.connection;
  }

  private requireTab(): Tab {
    if (!this.tab || this.tab.closed) throw new StopError('session_expired', 'there is no connection to Chrome');
    return this.tab;
  }

  private untilNextAction(): number {
    return this.governor.nextActionAt() - this.journal.now();
  }

  /** The checks that precede every reading and every input. */
  private admitTab(session: Session): Tab {
    session.grant.check();
    session.grant.renew();
    const tab = this.requireTab();
    if (tab.dialog) throw new StopError('unsupported', `the page opened a browser dialog: ${quoted(tab.dialog.message)}`);
    return tab;
  }

  private admit(session: Session): Tab {
    const tab = this.admitTab(session);
    if (tab.popup) throw session.site.general ? this.closeWindows(tab) : new StopError('left_site', 'the page opened another tab');
    if (tab.url === 'about:blank') throw new StopError('left_site', 'no page is open yet; start with open');
    if (!session.owns(tab.url)) throw this.leftSite(session, tab.url);
    return tab;
  }

  /** With the general policy a new window is closed, and the work can go on in the page that opened it. */
  private closeWindows(tab: Tab): StopError {
    const address = tab.popupUrl;
    tab.popup = false;
    tab.popupUrl = '';
    void this.pages()
      .then((open) => Promise.all(open.filter(({ openerId }) => openerId === tab.targetId).map(({ targetId }) => this.requireConnection().send('Target.closeTarget', { targetId }))))
      .catch(() => {});
    return new StopError('left_site', `the page opened another window${/^https?:/.test(address) ? `, at ${shown(address)},` : ''} which was closed; the session goes on in this page, and only the user can use another window`);
  }

  private leftSite(session: Session, url: string): StopError {
    const { general } = session.site;
    if (general) {
      const address = url.startsWith('chrome-error:') ? this.fence!.stopped : url;
      const denied = address === null ? null : whyNot(general, address);
      return new StopError(denied?.reason === 'site_not_allowed' ? denied.reason : 'left_site', denied?.detail ?? 'the page did not open: no answer from its address, or it is not a page');
    }
    return new StopError('left_site', url.startsWith('chrome-error:') ? 'the page did not open' : `the page left the site for ${publicUrl(url)}`);
  }

  /** Runs a reading, and discards the result if the right to it ended or the page left the site meanwhile. */
  private async reading<T>(session: Session, work: Promise<T>): Promise<T> {
    try {
      const result = await session.grant.race(work);
      this.admit(session);
      return result;
    } catch (error) {
      throw this.translate(error);
    }
  }

  private translate(error: unknown): unknown {
    if (error instanceof DialogOpen) return new StopError('unsupported', `the page opened a browser dialog: ${quoted(error.message)}`);
    if (error instanceof ConnectionLost) return new StopError('session_expired', 'the connection to Chrome was lost');
    return error;
  }

  private countPages(session: Session): void {
    if (this.tab) this.governor.notePages(session.id, this.tab.pages);
  }

  private context(session: Session, leaving = false): InputContext {
    return {
      guard: () => {
        if (this.open !== session) throw new Error('input outside an action');
        // Only an `open` may start from a page that is not of the site, such as an empty tab.
        if (leaving) this.admitTab(session);
        else this.admit(session);
      },
      pause: (ms) => session.grant.sleep(ms, { pause: true }),
      wait: (ms) => session.grant.sleep(ms),
      until: (work) => session.grant.race(work),
      now: () => this.clock.monotonic(),
      random: this.random,
    };
  }

  /** To let go of what is pressed after the grant is over. Only the user interrupts it, and then it releases at once. */
  private recoveryContext(): InputContext {
    const { signal } = this.halted;
    return {
      guard: () => signal.throwIfAborted(),
      pause: (ms) => this.clock.sleep(ms, { pause: true, signal }).catch(() => {}),
      wait: (ms) => this.clock.sleep(ms, { signal }).catch(() => {}),
      until: (work) => work,
      now: () => this.clock.monotonic(),
      random: this.random,
    };
  }

  private async letGo(hand: Hand): Promise<void> {
    this.releasing = true;
    try {
      await hand.finish();
    } catch {
      // The page is gone or blocked, and the button with it.
    } finally {
      this.releasing = false;
    }
  }

  private eyes(session: Session): Eyes {
    const look =
      <A extends unknown[], T>(read: (tab: Tab, ...args: A) => Promise<T>) =>
      (...args: A) =>
        this.reading(session, read(this.admit(session), ...args));
    return { box: look(readBox), hit: look(readHit), element: look(readElement), subtree: look(readSubtree), viewport: look(readViewport) };
  }

  /** Challenges stop everything at once: nothing else is read or done in that account. */
  private lookForChallenge(session: Session, page: Page): void {
    if (session.site.general) return this.lookForWall(session, page);
    const found = session.challenges.find(
      ({ page: pattern, visible }) =>
        (pattern === undefined || pathMatches(pattern, page.url)) && (visible === undefined || findAll(page, visible, session.references).length > 0),
    );
    if (!found) return;
    const { account } = session.grant.info;
    this.store.holdTab(this.requireTab().targetId, account);
    // An answer of the user from before cannot be about this one.
    this.store.increment('epoch');
    const reason = found.type === 'login' ? 'login_required' : 'challenge';
    session.grant.stop(reason, `the page needs the user (${found.type})`);
    try {
      this.journal.append('challenge', { session: session.id, account, type: found.type, ...(found.type === '2fa' && { expected: false }) });
    } catch (error) {
      // It stays owed, and no session starts before it is written.
      console.error(error);
    }
    throw session.grant.stopped;
  }

  /** With the general policy it ends only the session: there is no account to protect, and the page stays open for the user. */
  private lookForWall(session: Session, page: Page): void {
    const type = wallIn(page);
    if (type === null) return;
    this.journal.append('challenge', { session: session.id, account: session.grant.info.account, type });
    session.grant.stop('challenge', 'the page asks for proof that a person is there; only the user can solve it, after taking the browser');
    throw session.grant.stopped;
  }

  /** One reading motion: a short path over an area without controls, that never presses or scrolls. */
  private async move(session: Session, amplitude: readonly [number, number], until: number): Promise<void> {
    const tab = this.tab;
    const last = session.lastPage;
    if (!tab || tab.dialog || !session.owns(tab.url) || !last || last.version !== tab.version || this.open || !this.driver.accepts(session.site)) return;
    const { page } = last;
    const { viewport } = page;
    const controls = page.nodes.filter((node) => ACTIONABLE.has(node.role) && node.dom?.box).map((node) => onScreen(node.dom!.box!, viewport));
    const free = (point: Point) =>
      point.x > 2 && point.y > 2 && point.x < viewport.width - 2 && point.y < viewport.height - 2 && !controls.some((box) => isInside(point, box));
    const known = await this.driver.position();
    const isInPage = known !== null && isInside(known, { x: 0, y: 0, width: viewport.width, height: viewport.height });
    const from = isInPage ? known : { x: Math.round(viewport.width * between(this.random, [0.2, 0.8])), y: Math.round(viewport.height * between(this.random, [0.2, 0.8])) };
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const angle = this.random() * 2 * Math.PI;
      const length = between(this.random, amplitude) * viewport.width;
      const to = { x: Math.round(from.x + Math.cos(angle) * length), y: Math.round(from.y + Math.sin(angle) * length) };
      const path = planPath(from, to, this.random);
      const durationMs = durationOf(path);
      // The first points may still be over the control that was used last.
      if (!free(to) || !path.slice(Math.ceil(path.length / 2)).every(free) || this.clock.now() + durationMs > until) continue;
      this.admit(session);
      this.journal.append('motion', { session: session.id, generation: session.grant.info.generation, input: this.driver.kind, durationMs });
      this.open = session;
      try {
        await this.driver.move(this.context(session), path);
      } catch (error) {
        throw this.translate(error);
      } finally {
        this.open = null;
      }
      return;
    }
  }
}

/** Releases, and giving the file window back to Chrome: what may still leave when the user has the mouse. */
function isLettingGo(method: string, params: Record<string, unknown>): boolean {
  return params.type === 'mouseReleased' || params.type === 'keyUp' || (method === 'Page.setInterceptFileChooserDialog' && params.enabled === false);
}

/** An address without its query and fragment, which may contain what someone typed. */
function publicUrl(url: string): string {
  return url.split(/[?#]/, 1)[0]!;
}

/** A page with too many elements takes too long to read, and one with too many levels does not fit in the stack, here or in Chrome. */
function asTooLarge(error: unknown): unknown {
  if (error instanceof NoAnswer) return new StopError('unsupported', 'the page could not be read in time: it is too large, or its scripts keep it busy');
  if (error instanceof RangeError) return new StopError('unsupported', 'the page is too large to be read: it has too many levels');
  return error;
}
