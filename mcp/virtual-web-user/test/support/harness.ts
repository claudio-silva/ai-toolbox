import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import { signAuthorization, type Authorization } from '../../src/authorization.ts';
import { configSchema, type OperationName } from '../../src/config.ts';
import type { JournalKind, JournalLine } from '../../src/journal.ts';
import type { RunResult } from '../../src/result.ts';
import { createApp } from '../../src/server.ts';
import { Service } from '../../src/service.ts';
import { startChromium, type TestBrowser } from './chromium.ts';
import { seeded, TestClock } from './clock.ts';
import type { MarketListing } from './listing.ts';
import { startMarket, type Market } from './market.ts';
import { ACCOUNT, addPhotos, CLIENT, configFor, digestsOf, secretsFor, SITE, START, type Overrides } from './setup.ts';
import { readLog, Wire } from './wire.ts';

/** One service, with its own data. */
export class Subject {
  readonly service: Service;
  readonly clock: TestClock;
  readonly dataDir: string;
  private keys = 0;

  constructor(service: Service, clock: TestClock, dataDir: string) {
    this.service = service;
    this.clock = clock;
    this.dataDir = dataDir;
  }

  get journalPath(): string {
    return join(this.dataDir, 'actions.jsonl');
  }

  log(): JournalLine[];
  log<K extends JournalKind>(kind: K): Extract<JournalLine, { kind: K }>[];
  log(kind?: JournalKind): JournalLine[] {
    return readLog(this.journalPath).filter((line) => kind === undefined || line.kind === kind);
  }

  get epoch(): number {
    return this.service.sessions.epoch;
  }

  /** Waits past the interval between sessions of an account. */
  rest(): void {
    this.clock.advance(21 * 60_000);
  }

  /** Waits in real time for something to be true. */
  async until(condition: () => boolean): Promise<void> {
    for (let waited = 0; !condition(); waited += 5) {
      if (waited > 20_000) throw new Error('it never happened');
      await delay(5);
    }
  }

  /** Skips the wait for an answer that never comes, once the marketplace has what was `sent` to it. */
  async skipAnswer(sent: () => Promise<boolean>): Promise<void> {
    while (!(await sent())) await delay(20);
    await delay(300);
    this.clock.advance(15_000);
  }

  /** Runs a batch and waits for its end, however long it takes in virtual time. */
  async run(steps: unknown[], extra: Record<string, unknown> = {}): Promise<RunResult> {
    return this.finish(await this.start(steps, extra));
  }

  /** Runs a recipe that was already registered. */
  async recipe(recipe: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<RunResult> {
    return this.finish(await this.service.runs.run(CLIENT, { recipe, params, ...('session' in extra ? {} : { epoch: this.epoch }), ...extra }));
  }

  async finish(first: RunResult): Promise<RunResult> {
    let result = first;
    while (result.status === 'running') {
      await delay(5);
      result = await this.service.runs.result(CLIENT, result.run);
    }
    return result;
  }

  start(steps: unknown[], extra: Record<string, unknown> = {}): Promise<RunResult> {
    return this.service.runs.run(CLIENT, { ...('session' in extra ? {} : { site: SITE, mode: 'write', epoch: this.epoch }), steps, ...extra });
  }

  async open(extra: Record<string, unknown> = {}): Promise<string> {
    const { session, status } = await this.service.runs.openSession(CLIENT, { site: SITE, mode: 'write', epoch: this.epoch, ...extra });
    expect(status).toBe('active');
    return session;
  }

  /** Asks for the browser, or gives it back, as the application of the user does. */
  async manual(method: 'POST' | 'DELETE', body: Record<string, unknown> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const answer = await createApp(this.service, { address: '127.0.0.1', port: 80 }).request('http://127.0.0.1/manual', {
      method,
      headers: { host: '127.0.0.1', authorization: `Bearer ${secretsFor([CLIENT])[CLIENT]!.key}` },
      body: JSON.stringify(body),
    });
    return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
  }

  /** Asks for an operation that was approved, and waits for its end. */
  async operate(operation: OperationName, object: string, values: Record<string, string> = {}, extra: Record<string, unknown> = {}, approval: Partial<Authorization> = {}): Promise<RunResult> {
    return this.finish(await this.service.runs.run(CLIENT, this.request(operation, object, values, extra, approval)));
  }

  /** The body of the request of an approved operation. */
  request(operation: OperationName, object: string, values: Record<string, string> = {}, extra: Record<string, unknown> = {}, approval: Partial<Authorization> = {}): Record<string, unknown> {
    const photos = operation === 'publish' ? ['1.png', '2.png'] : undefined;
    const authorization = this.authorize(operation, object, values, { ...(photos && { photos: digestsOf(photos) }), ...(operation === 'edit' && { photoCount: 0 }), ...approval });
    return { operation, object, values, authorization, key: `key-${this.keys}`, ...(photos && { photos }), ...('session' in extra ? {} : { site: SITE, epoch: this.epoch }), ...extra };
  }

  /** Asks only for the proof of an operation. */
  async verify(key: string, extra: Record<string, unknown> = {}): Promise<RunResult> {
    return this.finish(await this.service.runs.run(CLIENT, { verify: key, ...('session' in extra ? {} : { site: SITE, epoch: this.epoch }), ...extra }));
  }

  authorize(operation: OperationName, object: string, values: Record<string, string> = {}, extra: Partial<Authorization> = {}): string {
    this.keys += 1;
    return signAuthorization(
      {
        id: `auth-${this.keys}-${this.clock.now()}`,
        client: CLIENT,
        site: SITE,
        account: ACCOUNT,
        operation,
        declaration: 'trocai-1',
        object,
        values,
        version: 'v1',
        expiresAt: new Date(this.clock.now() + 3_600_000).toISOString(),
        ...extra,
      },
      secretsFor([CLIENT])[CLIENT]!.authorizationSecret,
    );
  }
}

/** A marketplace and a Chromium for a test file, and services on demand. */
export function withBrowser() {
  let market: Market;
  let browser: TestBrowser;
  const wire = new Wire();
  const running = new Set<Service>();
  const folders: string[] = [];

  beforeAll(async () => {
    [market, browser] = await Promise.all([startMarket(), startChromium()]);
    wire.install();
  });
  afterAll(async () => {
    wire.uninstall();
    market.close();
    await browser.close();
  });
  beforeEach(async () => {
    await market.control('POST', '/reset', {});
    await market.control('PUT', '/presentation', { cookieBanner: false });
    await market.signIn();
    await browser.setCookie(market.url, market.cookie);
    // The service leaves open whatever it did not open itself.
    const old = await pages();
    await browser.send('Target.createTarget', { url: 'about:blank' });
    await Promise.all(old.map(({ targetId }) => browser.send('Target.closeTarget', { targetId }).catch(() => {})));
    wire.clear();
  });
  afterEach(async () => {
    wire.onSend = null;
    wire.mute = null;
    await Promise.all([...running].map((service) => service.stop()));
    wire.fenced = false;
    running.clear();
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
    expect(wire.violations.splice(0)).toEqual([]);
  });

  const start = async (overrides: Overrides = {}): Promise<Subject> => {
    const dataDir = overrides.dataDir ?? mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
    folders.push(dataDir);
    addPhotos(dataDir);
    const clock = (overrides.options?.clock as TestClock | undefined) ?? new TestClock(overrides.start ?? START);
    const config = configSchema.parse(configFor(market, dataDir, { endpoint: browser.endpoint }, overrides));
    wire.journal = join(dataDir, 'actions.jsonl');
    const service = await Service.start({ config, secrets: secretsFor(Object.keys(config.clients)), clock, random: seeded(overrides.seed ?? 1), ...overrides.options });
    running.add(service);
    return new Subject(service, clock, dataDir);
  };
  const stop = async (subject: Subject) => {
    running.delete(subject.service);
    await subject.service.stop();
  };
  const pages = async () => (await browser.send<{ targetInfos: { type: string; targetId: string; url: string }[] }>('Target.getTargets')).targetInfos.filter(({ type }) => type === 'page');
  /** The tab of the service, or any other before it has one. */
  const currentTab = async (): Promise<string> => {
    const open = await pages();
    return (open.find(({ targetId }) => targetId === wire.tab) ?? open[0]!).targetId;
  };
  /** Runs a script in the page, as the site itself could. It does not go through the service. */
  const inPage = async <T = unknown>(expression: string): Promise<T> => {
    const targetId = await currentTab();
    const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const { result, exceptionDetails } = await browser.send<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId,
    );
    await browser.send('Target.detachFromTarget', { sessionId });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? 'the script failed');
    return result.value;
  };
  /** Runs a script in every page that a session opens from now on, before the scripts of the site. It needs a session already open. */
  const inEveryPage = async (source: string): Promise<void> => {
    const targetId = await currentTab();
    const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    await browser.send('Page.enable', {}, sessionId);
    await browser.send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
  };
  const listings = async () => (await market.control<{ listings: MarketListing[] }>('GET', '/state')).listings;
  const listing = async (title: string) => (await listings()).find((one) => one.title.includes(title))!;
  const withdrawn = async () => (await listings()).filter(({ status }) => status === 'withdrawn').map(({ id }) => id);
  /** A buyer writes, and what an authorization to answer has to say about it. */
  const receive = async (s: Subject, text = 'Olá') => {
    const { id } = await market.control<{ id: string }>('POST', '/messages', { listingId: (await listing('Canon')).id, buyer: 'Teste', text });
    const approval = { lastMessage: (await conversation(id)).at(-1)!.id, receivedAt: new Date(s.clock.now() - 40 * 60_000).toISOString() };
    return { id, approval };
  };
  const conversation = async (id: string) => {
    const { conversations } = await market.control<{ conversations: { id: string; messages: { id: string; from: string; text: string }[] }[] }>('GET', '/state');
    return conversations.find((one) => one.id === id)!.messages;
  };
  /** Skips the wait for the answer that a fault loses. */
  const loseAnswer = (s: Subject): Promise<void> => s.skipAnswer( async () => (await market.control<{ pendingFaults: unknown[] }>('GET', '/state')).pendingFaults.length === 0);
  /** Photos in the form of a new listing, as if the user had chosen them. */
  const choosePhotos = (count: number): Promise<unknown> =>
    inPage(`(async () => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 8, height: 8 });
      const blob = await new Promise((resolve) => canvas.toBlob(resolve));
      const files = new DataTransfer();
      for (let i = 1; i <= ${count}; i += 1) files.items.add(new File([blob], i + '.png', { type: 'image/png' }));
      const input = document.querySelector('[data-files]');
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      while (document.querySelectorAll('[data-photo]').length < ${count}) await new Promise((resolve) => setTimeout(resolve, 5));
    })()`);
  /** Replaces the content of the page, as the site itself could. `hits` collects what was clicked. */
  const setPage = (html: string, script = ''): Promise<unknown> =>
    inPage(`{
      document.body.innerHTML = ${JSON.stringify(`<main>${html}</main>`)};
      window.hits = [];
      document.addEventListener('click', ({ target }) => hits.push(target.id || target.tagName), true);
      const $ = (window.$ = (id) => document.getElementById(id));
      ${script}
    }`);
  /** The page goes to an address by itself, or because of the user. */
  const leaveAt = async (url: string): Promise<void> => {
    await inPage(`location.href = ${JSON.stringify(url)}`);
    while (!(await pages()).some((page) => page.url.startsWith(url))) await delay(10);
  };
  return {
    start,
    stop,
    wire,
    inPage,
    inEveryPage,
    listings,
    listing,
    withdrawn,
    receive,
    conversation,
    loseAnswer,
    choosePhotos,
    setPage,
    leaveAt,
    pages,
    get market() {
      return market;
    },
    get browser() {
      return browser;
    },
  };
}
