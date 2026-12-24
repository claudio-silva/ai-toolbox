/**
 * Trials of the input of Windows on a real desktop, against the simulated marketplace. They use the real mouse and
 * keyboard, so they wait until nobody has used the machine for five minutes, and end if a person arrives.
 *
 *     node test/windows.ts page | published | market | speed | user | touch | focus | cycle
 *
 * They run in the session of the user. A scheduled task can start them there from a remote shell.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { signAuthorization } from '../src/authorization.ts';
import { systemClock, type Clock, type SleepOptions } from '../src/clock.ts';
import { configSchema, type Config, type OperationName } from '../src/config.ts';
import { findChrome } from '../src/local/find-chrome.ts';
import { installationFrom } from '../src/local/installation.ts';
import type { RunResult } from '../src/result.ts';
import { Service, type ServiceOptions } from '../src/service.ts';
import { windowsDesktop } from '../src/windows/desktop.ts';
import { WindowsMachine } from '../src/windows/machine.ts';
import { win32 } from '../src/windows/win32.ts';
import { connect } from './support/chromium.ts';
import { VALUES, valuesOf, type MarketListing } from './support/listing.ts';
import { startMarket, type Market } from './support/market.ts';
import { ACCOUNT, addPhotos, CLIENT, configFor, digestsOf, secretsFor, SITE } from './support/setup.ts';
import { isAction, Kind, type Seen, SimulatedUser, Witness, type Gesture } from './support/windows-user.ts';

const QUIET_MS = 300_000;
const LONGEST_WAIT_MS = 900_000;
/** The trials with a simulated user do not wait as long as for a real one, whom the witness notices. */
const SHORT_QUIET_MS = 4000;
const SHIFT = 0x10;
const LAST_TICK = join(tmpdir(), 'virtual-web-user-trial-tick');
const NOTICE = 'TRIAL, with a simulated user. The automation stopped; it continues by itself in a few seconds.';
const TASK = 'test/windows.ts';

const w = win32();
const report = (what: string, data: unknown) => console.log(`${what}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;
const ms = (from: bigint, to: bigint) => round(Number(to - from) / 1e6, 3);

class PersonArrived extends Error {}

/** Without the last input being of an earlier trial, which waited for the user as well. */
async function waitUntilAway(): Promise<void> {
  if (existsSync(LAST_TICK) && Math.abs(Number(readFileSync(LAST_TICK, 'utf8')) - w.lastInputTick()) <= 40) return;
  const from = Date.now();
  while (w.idleMs() < QUIET_MS) {
    if (Date.now() - from > LONGEST_WAIT_MS) throw new PersonArrived('the machine is in use');
    await delay(1000);
  }
}

/** Real time, that can skip the hours between sessions. */
class SkippingClock implements Clock {
  private skipped = 0;
  now = () => Date.now() + this.skipped;
  monotonic = () => performance.now();
  sleep = (time: number, options?: SleepOptions) => systemClock.sleep(time, options);
  advance(time: number): void {
    this.skipped += time;
  }
}

type Browser = Pick<Awaited<ReturnType<typeof connect>>, 'send'>;
interface Trial {
  service: Service;
  machine: WindowsMachine;
  market: Market;
  browser: Browser;
  run: (request: Record<string, unknown>) => Promise<RunResult>;
  /** Waits for it as an agent does, by asking again: a request that nobody asks about leaves the queue. */
  open: () => Promise<string>;
  steps: (...steps: unknown[]) => Promise<RunResult>;
  stop: () => Promise<void>;
}

/** The service as it is installed, but for the wait for the user and the text of the notice. */
async function startService(market: Market, folder: string, witness: Witness, { quietMs = SHORT_QUIET_MS, notice = false, strict = false, isReady = true, clock = systemClock as Clock } = {}): Promise<Trial> {
  let options: Pick<ServiceOptions, 'config' | 'secrets'>;
  if (strict) {
    const base = configFor(market, folder, { executable: findChrome(), profileDir: join(folder, 'chrome-profile'), flags: ['--no-first-run', '--no-default-browser-check'] });
    options = { config: configSchema.parse({ ...base, input: 'windows', settle: {}, policy: { ...base.policy, userQuietMs: quietMs } }), secrets: secretsFor([CLIENT]) };
  } else {
    const { config, secrets } = installationFrom(writeInstallation(market, folder));
    options = { config: { ...config, userNotice: NOTICE, policy: { ...config.policy, userQuietMs: quietMs } } satisfies Config, secrets };
  }
  const machine = new WindowsMachine();
  const service = await Service.start({ ...options, clock, input: machine.input, machine: { source: machine, notice: notice ? machine : { show() {}, hide() {} } } });
  witness.mark = machine['mark'];
  // The service only starts Chrome for work, after the user has gone.
  const attach = async () => {
    while (!service.gate['chrome']?.port) await delay(20);
    const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${service.gate['chrome'].port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    const connection = await connect(webSocketDebuggerUrl);
    await connection.setCookie(market.url, market.cookie);
    return connection;
  };
  const attached = attach();
  const send: Browser['send'] = async (...command) => (await attached).send(...command);
  const run = async (request: Record<string, unknown>) => {
    let result = await service.runs.run(CLIENT, { ...(!('session' in request) && { site: strict ? SITE : 'market', epoch: service.sessions.epoch }), ...request });
    while (result.status === 'running') result = await service.runs.result(CLIENT, result.run);
    if (witness.sawPerson) throw new PersonArrived('a person is using the machine');
    return result;
  };
  const open = async () => {
    let opened = await service.runs.openSession(CLIENT, { site: 'market', mode: 'write', epoch: service.sessions.epoch });
    while (opened.status === 'queued') opened = await service.runs.describeSession(CLIENT, opened.session);
    return opened.session;
  };
  if (isReady && service.sessions.manual === null) {
    if (!service.gate.connected) {
      const { general } = service.config.sites.market ?? {};
      if (!general) throw new Error('a strict site has no session of its own to start Chrome with');
      await service.runs.closeSession(CLIENT, await open());
    }
    await attached;
  }
  return { service, machine, market, browser: { send }, run, open, steps: (...steps) => run({ mode: 'write', steps }), stop: () => service.stop() };
}

function writeInstallation(market: Market, folder: string): string {
  const path = join(folder, 'config.json');
  writeFileSync(path, JSON.stringify({ listen: { port: 0 }, dataDir: folder, input: 'windows', sites: { market: { origins: [market.url] } }, clients: { [CLIENT]: { uploadDir: join(folder, 'photos') } } }));
  return path;
}

/** Runs a script in the tab that is in front. An interrupted session leaves its own open. */
async function inPage<T>({ browser, market }: Pick<Trial, 'browser' | 'market'>, expression: string): Promise<T> {
  const { targetInfos } = await browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  for (const { targetId } of targetInfos.filter(({ url }) => url.startsWith(market.url))) {
    const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const { result } = await browser.send<{ result: { value: { is: T } | null } }>('Runtime.evaluate', { expression: `document.hidden ? null : { is: ${expression} }`, returnByValue: true }, sessionId);
    await browser.send('Target.detachFromTarget', { sessionId });
    if (result.value) return result.value.is;
  }
  throw new Error('no page of the marketplace is in front');
}

/** Memory of processes that belong only to them, in MB. */
function memoryOf(pids: number[]): number {
  const script = `(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Measure-Object PrivateMemorySize64 -Sum).Sum`;
  return round(Number(execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim()) / 2 ** 20, 0);
}
async function chromeMemory({ browser }: Trial) {
  const { processInfo } = await browser.send<{ processInfo: { id: number; type: string }[] }>('SystemInfo.getProcessInfo');
  return { 'Chrome (MB)': memoryOf(processInfo.map(({ id }) => id)), processes: processInfo.length, 'service and trial (MB)': memoryOf([process.pid]) };
}

/** Uses the program that is installed, through its server, as an agent does. */
async function withPublished(market: Market, folder: string, work: (run: (steps: unknown[]) => Promise<RunResult>) => Promise<void>): Promise<void> {
  const program = fileURLToPath(new URL('../dist/virtual-web-user.cjs', import.meta.url));
  const child = spawn(process.execPath, [program, 'serve', '--config', writeInstallation(market, folder)], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      child.stdout.on('data', (data: Buffer) => {
        const [, found] = /listening on (http:\S+),/.exec(String(data)) ?? [];
        if (found) resolve(found);
      });
      child.once('exit', (code) => reject(new Error(`the service ended with code ${code}`)));
    });
    const key = (JSON.parse(readFileSync(join(folder, 'keys.json'), 'utf8')) as Record<string, string>)[CLIENT]!;
    const call = async <T>(path: string, body?: unknown): Promise<T> => {
      const response = await fetch(url + path, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) });
      const answer = (await response.json()) as T;
      if (!response.ok) throw new Error(JSON.stringify(answer));
      return answer;
    };
    await work(async (steps) => {
      const { epoch } = await call<{ epoch: number }>('/status');
      let result = await call<RunResult>('/run', { site: 'market', mode: 'write', epoch, steps });
      while (result.status === 'running') result = await call<RunResult>(`/runs/${result.run}`);
      if (result.stoppedAt?.reason === 'user_active') throw new PersonArrived('a person is using the machine');
      return result;
    });
  } finally {
    // On Windows this ends it at once, and the keeper then closes its Chrome.
    child.kill();
  }
}

/** What a page of the simulated marketplace sees. */
async function page(market: Market, folder: string, witness: Witness): Promise<void> {
  // The marker of the service is unknown here, so the witness would take its events for those of a person.
  witness.stop();
  await withPublished(market, folder, async (run) => {
    const text = 'Olá, João! São 45 € (ação nº 3) → 你好 🙂';
    const steps = [{ open: `${market.url}/instrumentada` }, { click: 'button:Botão de teste' }, { fill: { 'Texto livre': text } }, { check: { 'Caixa de teste': true } }, { scroll: 'page' }];
    report('result', await run(steps));
    await delay(500);
    const { events, environments } = await market.control<{ events: { type: string; isTrusted: boolean; key: string | null; code: string | null; target: string }[]; environments: unknown[] }>('GET', '/events');
    report('environment', environments);
    report('events by type, all of them trusted / total', Object.fromEntries(Object.entries(Object.groupBy(events, ({ type }) => type)).map(([type, some]) => [type, `${some!.filter(({ isTrusted }) => isTrusted).length}/${some!.length}`])));
    report('keys', events.filter(({ type }) => type === 'keydown').map(({ key: name, code }) => `${name}:${code}`).join(' '));
  });
}

/** A withdrawal and a publication with two photos, with the steps that an agent would choose. */
async function published(market: Market, folder: string, witness: Witness): Promise<void> {
  witness.stop();
  const { listings } = await market.control<{ listings: MarketListing[] }>('GET', '/state');
  const other = listings.find(({ title }) => title.includes('Keychron'))!;
  await withPublished(market, folder, async (run) => {
    const all: [string, unknown[]][] = [
      ['sign in', [{ open: `${market.url}/entrar` }, { fill: { Email: 'vendedor@exemplo.pt', 'Palavra-passe': 'segredo-de-teste' } }, { click: 'button:Iniciar sessão', expect: { visible: 'heading:Os meus anúncios' } }]],
      ['withdraw', [{ open: `${market.url}/os-meus-anuncios` }, { click: { role: 'button', name: 'Remover', within: `article:${other.title}` } }, { click: 'button:Confirmar remoção', expect: { gone: { role: 'button', name: 'Remover', within: `article:${other.title}` } } }]],
      [
        'publish',
        [
          { open: `${market.url}/anuncios/novo` },
          { upload: { to: 'button:Carregar fotografias', files: ['1.png', '2.png'] } },
          { fill: { Título: VALUES.title, Descrição: VALUES.description, 'Preço (€)': VALUES.price } },
          { choose: { Categoria: VALUES.category, Estado: VALUES.condition } },
          { check: { 'Envio por correio': true } },
          { click: 'button:Publicar', expect: { visible: `heading:${VALUES.title}` } },
        ],
      ],
    ];
    for (const [what, steps] of all) {
      const from = performance.now();
      const { status, stoppedAt, done } = await run(steps);
      report(what, { seconds: round((performance.now() - from) / 1000), status, done, stoppedAt });
    }
  });
  const { listings: now } = await market.control<{ listings: MarketListing[] }>('GET', '/state');
  report('in the marketplace', { ...(await market.counts()), withdrawn: now.find(({ id }) => id === other.id)?.status, published: now.filter(({ title }) => title === VALUES.title).map((one) => ({ ...one, photoIds: one.photoIds.length })) });
}

/** The four operations with real time and real input. */
async function operations(market: Market, folder: string, witness: Witness): Promise<void> {
  const clock = new SkippingClock();
  const s = await startService(market, folder, witness, { strict: true, clock });
  try {
    const { listings } = await market.control<{ listings: MarketListing[] }>('GET', '/state');
    const [canon, other] = ['Canon', 'Keychron'].map((title) => listings.find((one) => one.title.includes(title))!) as [MarketListing, MarketListing];
    const { id: conversation } = await market.control<{ id: string }>('POST', '/messages', { listingId: canon.id, buyer: 'Teste', text: 'Ainda está disponível?' });
    const state = await market.control<{ conversations: { id: string; messages: { id: string }[] }[] }>('GET', '/state');
    const lastMessage = state.conversations.find((one) => one.id === conversation)!.messages.at(-1)!.id;
    const photos = ['1.png', '2.png'];
    const all: [OperationName, string, Record<string, string>, Record<string, unknown>, Record<string, unknown>][] = [
      ['withdraw', other.id, {}, {}, {}],
      ['edit', canon.id, valuesOf(canon, { price: '71' }), { photoCount: canon.photoIds.length }, {}],
      ['message', conversation, { text: 'Olá! Sim, continua disponível.' }, { lastMessage, initiated: true }, {}],
      ['publish', 'u12', VALUES, { photos: digestsOf(photos) }, { photos }],
    ];
    for (const [operation, object, values, approval, extra] of all) {
      const authorization = { id: `a-${operation}`, client: CLIENT, site: SITE, account: ACCOUNT, operation, declaration: 'trocai-1', object, values, version: '1', expiresAt: new Date(clock.now() + 3_600_000).toISOString(), ...approval };
      const from = performance.now();
      const result = await s.run({ operation, object, values, key: `k-${operation}`, authorization: signAuthorization(authorization, secretsFor([CLIENT])[CLIENT]!.authorizationSecret), ...extra });
      report(operation, { seconds: round((performance.now() - from) / 1000), status: result.status, effect: result.effect, ...(result.stoppedAt && { stoppedAt: result.stoppedAt }) });
      report('memory', await chromeMemory(s));
      clock.advance(21 * 60_000);
    }
    report('effects in the marketplace', await market.counts());
  } finally {
    await s.stop();
  }
}

/** Whether the size of the window and of the screen matter. */
async function speed(market: Market, folder: string, witness: Witness): Promise<void> {
  const s = await startService(market, folder, witness);
  try {
    report('screen', { width: w.GetSystemMetrics(0), height: w.GetSystemMetrics(1), scale: w.GetDpiForWindow(w.GetForegroundWindow()) / 96 });
    await s.steps({ open: `${market.url}/os-meus-anuncios` });
    const { targetInfos } = await s.browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
    const { windowId } = await s.browser.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId: targetInfos.find(({ url }) => url.startsWith(market.url))!.targetId });
    for (const windowState of ['normal', 'maximized']) {
      await s.browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
      await delay(1500);
      const session = await s.open();
      await s.run({ session, steps: [{ open: `${market.url}/instrumentada` }] });
      const times: Record<string, unknown> = { page: await inPage(s, '`${innerWidth} × ${innerHeight}`') };
      for (const step of [{ look: true }, { shot: true }, { hover: 'button:Botão de teste' }, { scroll: 'page' }]) {
        const each: number[] = [];
        for (let turn = 0; turn < 5; turn += 1) {
          const from = performance.now();
          const result = await s.run({ session, steps: [step] });
          if (result.status !== 'done') throw new Error(JSON.stringify(result));
          each.push(performance.now() - from);
        }
        times[`${Object.keys(step)[0]} (ms, median of 5)`] = round(each.toSorted((a, b) => a - b)[2]!, 0);
      }
      report(windowState, { ...times, ...(await chromeMemory(s)) });
      await s.service.runs.closeSession(CLIENT, session);
    }
  } finally {
    await s.stop();
  }
}

const LONG_TEXT = 'UMA MESA de madeira MACIÇA com quatro cadeiras';
const typing = (market: Market) => [{ open: `${market.url}/instrumentada` }, { fill: { 'Texto livre': LONG_TEXT } }];
const travelling = (market: Market) => [{ open: `${market.url}/instrumentada` }, ...Array.from({ length: 6 }, (_, index) => ({ move: { x: index % 2 ? 0.1 : 0.9, y: 0.3 + index / 20 } }))];

/** Resolves with the instant in which it became true. */
const until = async (what: string, condition: () => boolean, longest = 20_000) => {
  const from = performance.now();
  while (!condition()) {
    if (performance.now() - from > longest) throw new Error(`it never happened: ${what}`);
    await delay(1);
  }
  return performance.now();
};

const moving = (events: Seen[]) => events.filter(isAction).length >= 12;
const writing = (events: Seen[]) => events.filter(({ kind }) => kind === Kind.Key).length >= 12;
const clicked = (events: Seen[]) => events.at(-1)?.kind === Kind.Release && events.some(({ kind }) => kind === Kind.Button);
/** The button is down, and the pointer has already moved with it. */
const dragging = (events: Seen[]) => {
  const press = events.findLastIndex(({ kind }) => kind === Kind.Button);
  const after = events.slice(press + 1);
  return press >= 0 && after.length >= 15 && after.every(({ kind }) => kind === Kind.Move);
};

/** A simulated user, and what it takes to make them arrive at a certain moment. */
async function rehearse(market: Market, folder: string, witness: Witness) {
  const simulated = await SimulatedUser.start();
  let s = await startService(market, folder, witness);
  let isStopped = false;
  const isPaused = () => s.service.sessions.manual !== null;

  /** Runs the steps and does something as soon as the last one has got far enough. */
  const interrupt = async (what: string, steps: unknown[], isTime: (events: Seen[]) => boolean, act: () => Promise<unknown>, ready?: () => Promise<unknown>) => {
    const session = await s.open();
    const run = (some: unknown[]) => s.run({ session, steps: some });
    const prepared = await run(steps.slice(0, -1));
    if (prepared.status !== 'done') throw new Error(JSON.stringify(prepared));
    await ready?.();
    const from = witness.count;
    const running = run(steps.slice(-1));
    await until('the moment to interrupt', () => isTime(witness.since(from)));
    await act();
    const { stoppedAt, status } = await running;
    await delay(100);
    const seen = witness.since(from);
    const first = seen.find(({ kind }) => kind === Kind.Simulated);
    const later = first ? seen.filter((one) => isAction(one) && one.at > first.at) : [];
    const release = seen.findLast(({ kind }) => kind === Kind.Release);
    report(what, {
      status,
      reason: stoppedAt?.reason,
      detail: stoppedAt?.detail,
      'own events before': seen.filter((one) => isAction(one) && (!first || one.at < first.at)).length,
      ...(first && { 'presses or movements after the user': later.length, 'last of them (ms)': later.length > 0 ? ms(first.at, later.at(-1)!.at) : null }),
      ...(first && { 'last release, from the event of the user (ms)': release ? ms(first.at, release.at) : null }),
      held: s.machine.isHeld(),
    });
    return { first, closing: s.service.runs.closeSession(CLIENT, session).catch(() => {}) };
  };
  const resumed = async (what: string, from: bigint) => {
    await until('resuming', () => !isPaused(), SHORT_QUIET_MS + 20_000);
    report(what, { 'resumed after the last event of the user (s)': round(ms(from, process.hrtime.bigint()) / 1000, 3) });
  };
  const arrive = (gesture: Gesture) => async () => void (await simulated.act(gesture));
  const lastOfUser = () => witness.since(0).findLast(({ kind }) => kind === Kind.Simulated)!.at;
  const restart = async (options = {}) => {
    isStopped = true;
    await s.stop();
    s = await startService(market, folder, witness, options);
    isStopped = false;
  };
  const stop = async () => {
    simulated.stop();
    if (!isStopped) await s.stop();
  };
  return { simulated, isPaused, interrupt, resumed, arrive, lastOfUser, restart, stop, service: () => s };
}

/** What the service does when a simulated user arrives in the middle of something. */
async function user(market: Market, folder: string, witness: Witness): Promise<void> {
  const { simulated, isPaused, interrupt, resumed, arrive, lastOfUser, restart, stop, service } = await rehearse(market, folder, witness);
  let s = service();
  const desktop = windowsDesktop();
  try {
    await interrupt('the mouse, in a movement', travelling(market), moving, arrive('move'));
    await resumed('resumption', lastOfUser());

    await interrupt('a key, in a text with capital letters', typing(market), writing, arrive('key'));
    report('the field', await inPage(s, `[...document.querySelectorAll('input')].find((one) => one.labels?.[0]?.textContent === 'Texto livre').value`));
    await resumed('resumption', lastOfUser());

    await interrupt('a click, while Shift is down in a text', typing(market), (events) => writing(events) && w.isDown(SHIFT), arrive('click'));
    await resumed('resumption', lastOfUser());

    const drag = { drag: { from: 'button:Mover fotografia 3', to: 'button:Mover fotografia 1' } };
    const form = [{ open: `${market.url}/anuncios/novo` }, { upload: { to: 'button:Carregar fotografias', files: ['1.png', '2.png', '3.png'] } }];
    const order = () => inPage<string[]>(s, `[...document.querySelectorAll('[data-photo]')].map((one) => one.dataset.photo)`);
    const before = async () => report('photos before', await order());
    await interrupt('a click, in a drag', [...form, drag], dragging, arrive('click'), before);
    report('photos after', await order());
    await resumed('resumption', lastOfUser());

    const [window = 0] = desktop.pageWindows((await s.browser.send<{ processInfo: { id: number; type: string }[] }>('SystemInfo.getProcessInfo')).processInfo.find(({ type }) => type === 'browser')!.id);
    const frame = w.frameOf(window)!;
    const moveWindow = (dx: number) => w.SetWindowPos(window, 0, frame.x + dx, frame.y, frame.width, frame.height, 0x4 | 0x10);
    await (await interrupt('the window moves, in a drag', [...form, drag], dragging, async () => moveWindow(60), before)).closing;
    report('photos after', await order());
    moveWindow(0);

    const complete = await s.steps(...form, drag, { look: { only: 'interactive', maxTokens: 300 } });
    report('a whole drag', { status: complete.status, stoppedAt: complete.stoppedAt, photos: await order() });

    // Before its file window opens.
    await interrupt('the mouse, in an upload', [form[0], { hover: 'button:Carregar fotografias' }, form[1]], clicked, async () => {
      report('the file window was open when the user arrived', desktop.fileWindow(window) !== null);
      await simulated.act('move');
    });
    await delay(2000);
    report('two seconds later', { fileWindow: desktop.fileWindow(window) !== null, 'a point of the title bar was found': desktop.emptyTitle(window) !== null });
    await resumed('resumption', lastOfUser());
    const later = await s.steps({ open: `${market.url}/instrumentada` }, { scroll: 'page' }, { click: 'button:Botão de teste' });
    report('later work', { status: later.status, stoppedAt: later.stoppedAt, fileWindow: desktop.fileWindow(window) !== null });

    await interrupt('a key that is held, in a movement', travelling(market), moving, arrive('hold'));
    await delay(SHORT_QUIET_MS + 4000);
    report('while it is held', { paused: isPaused(), 'time since it went down (s)': round(ms(lastOfUser(), process.hrtime.bigint()) / 1000) });
    await simulated.act('letGo');
    await delay(100);
    await resumed('after it is released', lastOfUser());

    // The only trial with the notice on the screen, whose text says that it is a trial.
    await restart({ notice: true });
    s = service();
    const noticeWindow = w.windows().find((one) => w.ownerOf(one).pid === process.pid && w.classOf(one) === 'Static')!;
    let shown = 0;
    let focus = [0, 0];
    await interrupt('the notice, in a movement', travelling(market), moving, async () => {
      focus = [w.GetForegroundWindow(), 0];
      const from = performance.now();
      await simulated.act('move');
      shown = (await until('the notice', () => w.IsWindowVisible(noticeWindow) !== 0)) - from;
      focus[1] = w.GetForegroundWindow();
    });
    report('notice', { 'visible after (ms)': round(shown), 'focus unchanged': focus[0] === focus[1] });

    // Another start of the service, while the user counts as being there.
    await restart();
    s = service();
    report('after a restart', { paused: isPaused() });
    await resumed('resumption', lastOfUser());
    const last = await s.steps({ open: `${market.url}/instrumentada` }, { click: 'button:Botão de teste' });
    report('work after all that', { status: last.status, stoppedAt: last.stoppedAt });
  } finally {
    await stop();
  }
}

/** Input that does not pass through the hooks of Windows. */
async function touch(market: Market, folder: string, witness: Witness): Promise<void> {
  const { simulated, isPaused, interrupt, resumed, stop, service } = await rehearse(market, folder, witness);
  witness.pen = true;
  try {
    await service().steps({ open: `${market.url}/instrumentada` });
    const frame = w.frameOf(w.GetForegroundWindow())!;
    const place = { x: Math.round(frame.x + frame.width * 0.9), y: Math.round(frame.y + frame.height * 0.6) };
    for (const [where, steps, isTime] of [['a movement', travelling(market), moving], ['a text', typing(market), writing]] as const) {
      for (const device of ['finger', 'pen', 'pen that hovers'] as const) {
        for (let turn = 0; turn < 3; turn += 1) {
          const at: { sent?: bigint } = {};
          const { closing } = await interrupt(`a ${device}, in ${where}`, steps, isTime, async () => void (at.sent = await simulated.act({ device, ...place })));
          await closing;
          const last = witness.since(0).findLast(isAction)!;
          report('last press or movement of the service, from it (ms)', ms(at.sent!, last.at));
          if (isPaused()) await resumed('resumption', at.sent!);
        }
      }
    }
    // The release after a drag is the one that finds the touch, and the user goes on with the mouse.
    const form = [{ open: `${market.url}/anuncios/novo` }, { upload: { to: 'button:Carregar fotografias', files: ['1.png', '2.png', '3.png'] } }, { drag: { from: 'button:Mover fotografia 3', to: 'button:Mover fotografia 1' } }];
    let sent = 0n;
    for (const device of ['instant finger', 'instant finger', 'instant finger', 'finger', 'finger', 'finger'] as const) {
      if (isPaused()) await resumed('resumption', sent);
      let up = 0n;
      const { closing } = await interrupt(`a ${device}, in a drag`, form, dragging, async () => {
        const acting = simulated.act({ device, ...place });
        await until('the release', () => !w.isDown(1));
        up = process.hrtime.bigint();
        sent = await acting;
      });
      await closing;
      report('from the touch', { 'button up after (ms)': ms(sent, up), paused: isPaused(), held: service().machine.isHeld() });
    }
    const paused: boolean[] = [];
    for (const from = performance.now(); performance.now() - from < 3 * SHORT_QUIET_MS; ) {
      sent = await simulated.act('move');
      for (let turn = 0; turn < 10; turn += 1) {
        await delay(100);
        paused.push(isPaused());
      }
    }
    report('while the mouse moves every second', { checks: paused.length, 'paused in all': paused.every(Boolean) });
    await resumed('resumption', sent);
  } finally {
    await stop();
  }
}

/** A window of this trial, which a person could have left open. */
async function openWindow(border: 'Sizable' | 'None') {
  const script = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.Form; $f.Text = 'Trial'; $f.FormBorderStyle = '${border}'; $f.WindowState = 'Maximized'; [Windows.Forms.Application]::Run($f)`;
  const program = spawn('powershell.exe', ['-NoProfile', '-Command', script], { stdio: 'ignore', windowsHide: true });
  const find = () => w.windows().find((one) => w.IsWindowVisible(one) && w.ownerOf(one).pid === program.pid && w.classOf(one).startsWith('WindowsForms'));
  await until('the window of the trial', () => find() !== undefined);
  return { window: find()!, close: () => program.kill() };
}

const isDesktop = (window: number) => ['Progman', 'WorkerW'].includes(w.classOf(window));
const middle = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) => ({ x: Math.round(x + width / 2), y: Math.round(y + height / 2) });

/** Work that starts while something else has the focus, and then in a session whose Chrome was left behind it. */
async function focus(market: Market, folder: string, witness: Witness): Promise<void> {
  const [MINIMISE, SHOW_WITHOUT_FOCUS, EXTENDED_STYLE, TOPMOST] = [6, 4, -20, 8];
  const desktop = windowsDesktop();
  const simulated = await SimulatedUser.start();
  witness.pen = true;
  const presses = async () => (await market.control<{ events: { type: string; target: string }[] }>('GET', '/events')).events.filter(({ type }) => type === 'mousedown').map(({ target }) => target);
  const steps = [{ open: `${market.url}/instrumentada` }, { click: 'button:Botão de teste' }];
  try {
    for (const [what, border] of [['the desktop', null], ['a maximised window', 'Sizable'], ['a window in full screen', 'None']] as const) {
      let other = border && (await openWindow(border));
      let s: Trial | null = null;
      try {
        await delay(500);
        const { width, height } = desktop.screen();
        const free = Array.from({ length: 12 }, (_, index) => ({ x: Math.round(width * 0.95), y: Math.round((height * (index + 1)) / 15) })).find((point) => isDesktop(desktop.windowAt(point)));
        const place = other ? middle(w.frameOf(other.window)!) : free;
        if (!place) throw new Error('the desktop is not visible');
        await simulated.act({ device: 'finger', ...place });
        await delay(300);
        let front = w.GetForegroundWindow();
        if (front !== other?.window && !isDesktop(front)) throw new Error('the focus is somewhere else');
        const state = () => JSON.stringify({ frame: w.frameOf(front), minimised: w.IsIconic(front), maximised: w.IsZoomed(front), visible: w.IsWindowVisible(front) });
        const before = state();
        s = await startService(market, folder, witness, { isReady: false });
        const { browser, run, service } = s;
        const windowOfChrome = async () => {
          const { processInfo } = await browser.send<{ processInfo: { id: number; type: string }[] }>('SystemInfo.getProcessInfo');
          const [window] = desktop.pageWindows(processInfo.find(({ type }) => type === 'browser')!.id);
          if (window === undefined) throw new Error('Chrome has no window');
          return window;
        };
        const attempt = async (when: string, session?: string) => {
          const [from, seen] = [witness.count, (await presses()).length];
          const { status, stoppedAt } = await (session === undefined ? run({ mode: 'write', steps }) : run({ session, steps }));
          await delay(300);
          const chrome = service.gate.connected ? await windowOfChrome() : null;
          report(`${what}, ${when}`, {
            status,
            stoppedAt,
            ...(chrome && { 'Chrome has the focus': w.GetForegroundWindow() === chrome, minimised: w.IsIconic(chrome) === 1, frame: w.frameOf(chrome), 'always on top': (w.GetWindowLongW(chrome, EXTENDED_STYLE) & TOPMOST) !== 0 }),
            'Chrome is running': chrome !== null,
            'the other still has the focus': w.GetForegroundWindow() === front,
            'the other is as it was': state() === before,
            'presses of the service': witness.since(from).filter(({ kind }) => kind === Kind.Button).length,
            'presses in the page': (await presses()).slice(seen),
          });
        };
        await attempt('when the service starts');
        if (border === 'None') {
          // Chrome has to be there before the other one.
          other!.close();
          await delay(500);
          other = null;
        }
        const session = await s.open();
        await run({ session, steps });
        const chrome = await windowOfChrome();
        if (border === 'None') {
          other = await openWindow(border);
          front = other.window;
          await delay(500);
        }
        for (const minimised of [false, true]) {
          w.ShowWindow(chrome, MINIMISE);
          await delay(700);
          if (!minimised) w.ShowWindow(chrome, SHOW_WITHOUT_FOCUS);
          await delay(700);
          const frame = w.frameOf(chrome)!;
          report('Chrome', { 'has the focus': w.GetForegroundWindow() === chrome, 'is behind': minimised ? null : desktop.windowAt(middle(frame)) !== chrome, minimised, 'the other has the focus': w.GetForegroundWindow() === front });
          await attempt(minimised ? 'with Chrome minimised' : 'with Chrome behind', session);
        }
      } finally {
        await s?.stop();
        other?.close();
      }
    }
  } finally {
    simulated.stop();
  }
}

/** The five minutes, for real, without a notice. */
async function cycle(market: Market, folder: string, witness: Witness): Promise<void> {
  const simulated = await SimulatedUser.start();
  const s = await startService(market, folder, witness, { quietMs: QUIET_MS });
  try {
    const session = await s.open();
    const from = witness.count;
    const running = s.run({ session, steps: travelling(market) });
    while (!moving(witness.since(from))) await delay(1);
    const at = await simulated.act('move');
    report('stopped', (await running).stoppedAt);
    while (s.service.sessions.manual !== null) await delay(20);
    report('resumed after (s)', round(ms(at, process.hrtime.bigint()) / 1000, 3));
    report('next work', (await s.steps({ open: `${market.url}/instrumentada` }, { click: 'button:Botão de teste' })).status);
  } finally {
    simulated.stop();
    await s.stop();
  }
}

const trials = { page, published, market: operations, speed, user, touch, focus, cycle };
const chosen = trials[process.argv[2] as keyof typeof trials] as typeof page | undefined;
if (!chosen) throw new Error(`usage: node ${TASK} ${Object.keys(trials).join(' | ')}`);
if (w.session() === 0) throw new Error('this has to run in the session of the user');
w.usePhysicalPixels();
const folder = mkdtempSync(join(tmpdir(), 'virtual-web-user-trial-'));
addPhotos(folder);
const market = await startMarket();
try {
  await market.control('PUT', '/presentation', { cookieBanner: false });
  await market.signIn();
  await waitUntilAway();
  const witness = await Witness.start();
  process.on('exit', () => witness.stop());
  try {
    await chosen(market, folder, witness);
  } finally {
    // In the first trial nobody told the events of the service from those of a person.
    if (chosen !== page && chosen !== published && !witness.sawPerson) writeFileSync(LAST_TICK, String(w.lastInputTick()));
  }
} catch (error) {
  process.exitCode = error instanceof PersonArrived ? 5 : 1;
  console.error(error);
} finally {
  market.close();
  // Chrome may still be closing, and Windows does not delete the files that it has open.
  for (let turn = 0; existsSync(folder); turn += 1) {
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      if (turn === 40) report('left behind', String(error));
      if (turn === 40) break;
      await delay(500);
    }
  }
}
process.exit();
