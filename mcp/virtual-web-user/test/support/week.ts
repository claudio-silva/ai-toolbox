import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { signAuthorization } from '../../src/authorization.ts';
import { civilDay, instantOf } from '../../src/civil-time.ts';
import { configSchema, type OperationName } from '../../src/config.ts';
import type { JournalLine } from '../../src/journal.ts';
import type { RunResult } from '../../src/result.ts';
import { Service } from '../../src/service.ts';
import type { Network } from '../../src/sessions.ts';
import { SimulatedInputSource, SimulatedNotice } from '../../src/user/simulated.ts';
import { startChromium, type TestBrowser } from './chromium.ts';
import { seeded, TestClock } from './clock.ts';
import { VALUES, valuesOf, type MarketListing } from './listing.ts';
import { startMarket, type Market } from './market.ts';
import { Oracle } from './oracle.ts';
import { addPhotos, configFor, digestsOf, FAIR, fairUrl, secretsFor, SITE } from './setup.ts';
import { readLog, Wire } from './wire.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const LISBON = 'Europe/Lisbon';
const SELLER = 'vendas';
const READER = 'leitor';
const THIRD = 'bazar';
/** Addresses reserved for documentation. */
const HOME: Network = { operator: 'simulated', ip: '192.0.2.10' };
const AWAY: Network = { operator: 'mobile', ip: '198.51.100.7' };

export interface WeekOptions {
  /** First civil day. */
  from: string;
  days: number;
  seed: number;
  /** Where the action log is left. */
  dataDir: string;
  report?: (text: string) => void;
}

/**
 * Days of work of two clients with an account in each of three sites, with what goes wrong on the way: lost answers,
 * challenges, logins, the user at the machine, restarts and crashes. Everything is done by the real service in
 * a real Chromium; only time is virtual.
 */
export async function simulate(options: WeekOptions): Promise<JournalLine[]> {
  const [market, browser] = await Promise.all([startMarket(), startChromium()]);
  const wire = new Wire();
  wire.install();
  try {
    return await live(options, market, browser, wire);
  } finally {
    wire.uninstall();
    market.close();
    await browser.close();
  }
}

async function live({ from, days, seed, dataDir, report = () => {} }: WeekOptions, market: Market, browser: TestBrowser, wire: Wire): Promise<JournalLine[]> {
  const random = seeded(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const chance = (p: number) => random() < p;
  const clock = new TestClock(instantOf(from, 8 * 60 + 40, LISBON));
  const end = instantOf(from, days * 24 * 60, LISBON);
  wire.journal = join(dataDir, 'actions.jsonl');
  mkdirSync(dataDir, { recursive: true });
  addPhotos(dataDir);

  // The same marketplace under three names is three sites for the service, and for the cookies of the browser.
  const fair = fairUrl(market);
  const third = fairUrl(market, 'bazar.localhost');
  const signIn = async () => {
    await market.signIn();
    for (const url of [market.url, fair, third]) await browser.setCookie(url, market.cookie);
  };
  await market.control('PUT', '/presentation', { cookieBanner: false });
  await signIn();
  const base = configFor(market, dataDir, { endpoint: browser.endpoint }, { site: { readingMotion: {} } });
  const accounts = { 'trocai-main': { site: SITE, createdAt: '2026-01-15' }, 'bazar-new': { site: THIRD, createdAt: from }, 'feira-main': { site: FAIR } };
  const config = configSchema.parse({
    ...base,
    version: `week-${from}-${seed}`,
    policy: { timeZone: LISBON },
    sites: { ...base.sites, [FAIR]: { ...base.sites[SITE]!, origins: [fair] }, [THIRD]: { ...base.sites[SITE]!, origins: [third] } },
    accounts,
    clients: {
      [SELLER]: { accounts: Object.keys(accounts), modes: ['read', 'write', 'withdraw'], maxPriority: 2, uploadDir: join(dataDir, 'photos'), manual: true },
      [READER]: { accounts: Object.keys(accounts), modes: ['read'] },
    },
  });
  const secrets = secretsFor([SELLER, READER]);

  let service: Service;
  let source: SimulatedInputSource;
  let network: Network = HOME;
  const start = async () => {
    source = new SimulatedInputSource();
    service = await Service.start({ config, secrets, clock, random, probe: () => Promise.resolve(network), machine: { source, notice: new SimulatedNotice() } });
  };
  await start();

  let count = 0;
  const run = async (client: string, account: string, request: Record<string, unknown>): Promise<RunResult> => {
    count += 1;
    const body = { site: accounts[account as keyof typeof accounts].site, account, epoch: service.sessions.epoch, ...request };
    let over = false;
    const finished = (async () => {
      let answer = await service.runs.run(client, body);
      while (answer.status === 'running') {
        await delay(5);
        answer = await service.runs.result(client, answer.run);
      }
      return answer;
    })().finally(() => (over = true));
    // The random wait before a session is a wait for time, and time is free here.
    const hurry = async (): Promise<void> => {
      await Promise.race([finished, delay(5)]);
      if (over) return;
      if (service.sessions.waiting.length > 0 && !service.sessions.active) clock.advance(2000);
      return hurry();
    };
    await hurry();
    return finished;
  };
  const steps = (client: string, account: string, mode: string, list: unknown[]) => run(client, account, { mode, steps: list });
  /** An approved operation, with its photos and what else the approval has to say. */
  const operate = (account: string, operation: OperationName, object: string, values: Record<string, string>, approval: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    count += 1;
    const { site } = accounts[account as keyof typeof accounts];
    const photos = operation === 'publish' ? ['1.png', '2.png'] : undefined;
    const authorization = { id: `auth-${count}`, client: SELLER, site, account, operation, declaration: 'trocai-1', object, values, version: '1', expiresAt: new Date(clock.now() + 24 * HOUR).toISOString(), ...(photos && { photos: digestsOf(photos) }), ...approval };
    return run(SELLER, account, { operation, object, values, key: `key-${count}`, authorization: signAuthorization(authorization, secrets[SELLER]!.authorizationSecret), ...(photos && { photos }), ...extra });
  };
  const listings = async () => (await market.control<{ listings: MarketListing[] }>('GET', '/state')).listings.filter(({ status }) => status === 'active');

  const read = async () => {
    const { id } = pick(await listings());
    const some = [
      [{ open: 'home' }, { look: true }, { scroll: 'page' }, { look: true }],
      [{ open: 'my-listings' }, { open: `/anuncios/${id}` }, { hover: 'button:Mais opções' }, { look: true }, { back: true }],
      [{ open: 'messages' }, { look: true }, { move: { x: 0.6, y: 0.4 } }, { open: 'orders' }, { look: true }],
    ];
    const reader = chance(0.6);
    await steps(reader ? READER : SELLER, pick(Object.keys(accounts)), 'read', Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(some)).flat());
  };
  const publish = async () => {
    count += 1;
    const title = `${pick(['Interface', 'Teclado', 'Objetiva', 'Coluna', 'Microfone'])} em segunda mão n.º ${count}`;
    const price = String(20 + Math.floor(random() * 200));
    const account = pick(Object.keys(accounts));
    if (chance(0.15)) await market.control('POST', '/faults', { kind: pick(['drop-after', 'drop-before']), match: { action: 'publish' } });
    const result = await operate(account, 'publish', `item-${count}`, { ...VALUES, title, price });
    await market.control('DELETE', '/faults');
    // What could not be confirmed is looked for later, without publishing again.
    if (result.effect === 'unknown' && service.sessions.manual === null) {
      clock.advance(25 * MINUTE);
      await run(SELLER, account, { verify: `key-${count - 1}` });
    }
  };
  const edit = async () => {
    const listing = pick(await listings());
    const account = pick(Object.keys(accounts));
    const isPrice = chance(0.6);
    const price = isPrice ? 20 + Math.floor(random() * 200) : listing.priceCents / 100;
    const description = isPrice ? listing.description : `${VALUES.description} Atualizado ${count}.`;
    await operate(account, 'edit', listing.id, valuesOf(listing, { description, price: String(price).replace('.', ',') }), { photoCount: listing.photoIds.length });
  };
  const answer = async () => {
    const { id: listingId } = pick(await listings());
    const account = pick(Object.keys(accounts));
    const many = chance(0.25) ? 5 : 1 + Math.floor(random() * 2);
    const received = clock.now();
    const conversations: { id: string; lastMessage: string }[] = [];
    for (let i = 0; i < many; i += 1) {
      const { id } = await market.control<{ id: string }>('POST', '/messages', { listingId, buyer: `Comprador ${count}-${i}`, text: 'Ainda está disponível?' });
      const state = await market.control<{ conversations: { id: string; messages: { id: string }[] }[] }>('GET', '/state');
      conversations.push({ id, lastMessage: state.conversations.find((one) => one.id === id)!.messages.at(-1)!.id });
    }
    // Sometimes sooner than the limits allow.
    clock.advance(chance(0.15) ? 20_000 : 3 * MINUTE + random() * 40 * MINUTE);
    for (const { id, lastMessage } of conversations) {
      const text = `Olá! Sim, continua disponível (${count}).`;
      const kind = chance(0.1) ? { initiated: true as const } : { receivedAt: new Date(received).toISOString() };
      await operate(account, 'message', id, { text }, { lastMessage, ...kind });
      clock.advance(21 * MINUTE);
    }
  };
  const withdraw = async () => {
    const candidates = await listings();
    if (candidates.length < 3) return;
    const listing = pick(candidates);
    const account = pick(Object.keys(accounts));
    await operate(account, 'withdraw', listing.id, {}, {}, { sale: `sale-${count}` });
  };
  /** The user is asked, and answers when it suits them. */
  const resume = async (solved: string[] = []) => {
    const { targetInfos } = await browser.send<{ targetInfos: { type: string; targetId: string }[] }>('Target.getTargets');
    const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url: market.url });
    for (const target of targetInfos) if (target.type === 'page' && target.targetId !== targetId) await browser.send('Target.closeTarget', { targetId: target.targetId });
    const isThere = async (): Promise<boolean> => {
      const tabs = await browser.send<{ targetInfos: { type: string; url: string }[] }>('Target.getTargets');
      return tabs.targetInfos.filter(({ type }) => type === 'page').every(({ url }) => url.startsWith(market.url));
    };
    while (!(await isThere())) await delay(10);
    await service.sessions.resume(service.sessions.epoch, solved);
  };
  const interruption = async (body: () => Promise<void>, after: number, act: () => void) => {
    let inputs = 0;
    wire.onSend = ({ method }) => {
      if (!method.startsWith('Input.')) return;
      inputs += 1;
      if (inputs === after) act();
    };
    await body();
    wire.onSend = null;
  };
  const userArrives = async () => {
    await interruption(pick([publish, read, edit]), 20 + Math.floor(random() * 60), () => source.emit());
    if (service.sessions.manual === null) return;
    // Requests go on arriving meanwhile, and are refused.
    clock.advance(random() * 40 * MINUTE);
    await read();
    clock.advance(random() * 60 * MINUTE);
    await resume();
  };
  const maintenance = async () => {
    await service.sessions.startManual(pick(['login', 'maintenance']));
    clock.advance(5 * MINUTE + random() * 30 * MINUTE);
    await resume();
  };
  const challenge = async (type: 'captcha' | 'login') => {
    const account = pick(Object.keys(accounts));
    if (type === 'captcha') await market.control('POST', '/faults', { kind: 'challenge' });
    else await market.control('POST', '/logout', {});
    await steps(SELLER, account, 'read', [{ open: 'my-listings' }, { look: true }]);
    await market.control('DELETE', '/faults');
    await signIn();
    clock.advance(30 * MINUTE);
    await steps(SELLER, account, 'write', [{ open: 'my-listings' }]);
    if (chance(0.8)) await service.sessions.resume(service.sessions.epoch, [account]);
  };
  const restart = async () => {
    await service.stop();
    clock.advance(MINUTE + random() * 20 * MINUTE);
    await start();
  };
  /** What a process killed right after an input leaves on disk is a copy of its files at that instant. */
  const crash = async () => {
    const copy = mkdtempSync(join(tmpdir(), 'virtual-web-user-crash-'));
    let died = false;
    await interruption(pick([publish, edit]), 10 + Math.floor(random() * 80), () => {
      cpSync(dataDir, copy, { recursive: true });
      died = true;
    });
    await service.stop();
    if (died) {
      rmSync(dataDir, { recursive: true, force: true });
      cpSync(copy, dataDir, { recursive: true });
    }
    rmSync(copy, { recursive: true, force: true });
    clock.advance(MINUTE + random() * 30 * MINUTE);
    await start();
  };
  const otherNetwork = async () => {
    network = AWAY;
    await read();
    network = HOME;
  };

  try {
    // Every kind of trouble happens at least once in a week; the rest is chance.
    const troubles = [userArrives, crash, () => challenge('captcha'), maintenance, restart, () => challenge('login'), userArrives, otherNetwork];
    const everyMs = (end - clock.now()) / troubles.length;
    let nextTrouble = clock.now() + everyMs / 3;
    let day = '';
    while (clock.now() < end - HOUR) {
      const today = civilDay(clock.now(), LISBON);
      if (today !== day) report(`${from} (${seed}): ${(day = today)}, ${service!.journal.length} lines`);
      if (troubles.length > 0 && clock.now() > nextTrouble && clock.now() > instantOf(today, 9 * 60, LISBON)) {
        await troubles.shift()!();
        nextTrouble += everyMs;
      } else await pick([read, read, publish, edit, edit, answer, withdraw])();
      const open = clock.now() >= instantOf(today, 9 * 60, LISBON);
      // At night only withdrawals and the odd request that is refused.
      clock.advance(open ? 5 * MINUTE + random() * 150 * MINUTE : 2 * HOUR + random() * 3 * HOUR);
    }
  } finally {
    wire.onSend = null;
    await service!.stop();
  }
  if (wire.violations.length > 0) throw new Error(`inputs without a line in the action log: ${wire.violations.join('; ')}`);
  const lines = readLog(join(dataDir, 'actions.jsonl'));
  const problems = check(lines, accounts);
  if (problems.length > 0) throw new Error(`the log breaks the limits:\n${problems.slice(0, 20).join('\n')}`);
  return lines;
}

/** Goes through a log with the independent reading of the limits. */
export function check(lines: JournalLine[], accounts: Record<string, { site: string; createdAt?: string }>): string[] {
  const oracle = new Oracle(accounts);
  const problems: string[] = [];
  const paths = new Set<string>();
  let last = Number.NEGATIVE_INFINITY;
  for (const [index, line] of lines.entries()) {
    const at = Date.parse(line.at);
    const before = lines.slice(0, index);
    const broken = (what: string) => problems.push(`${line.seq} (${line.at}): ${what}`);
    if (line.seq !== index + 1) broken('the sequence has a gap');
    if (line.kind === 'session_start') {
      if (!oracle.mayStart(before, line.account, line.mode, line.sale, at)) broken('this session could not start');
      if (at < Date.parse(line.plannedAt) + line.jitterMs) broken('the session started too soon');
    }
    if (line.kind === 'action') {
      if (!oracle.mayAct(before, line.session, line.page, line.write, at)) broken(`this ${line.type} could not happen`);
      if (at - last < 5000) broken('too soon after the last action');
      if (line.seenIn !== undefined && !before.some((other) => other.kind === 'action' && other.seq === line.seenIn && other.session === line.session)) broken('seenIn is of another session');
    }
    if (line.kind === 'action_result') {
      last = at;
      if (line.trajectory !== undefined && paths.has(line.trajectory)) broken('the same path twice');
      if (line.trajectory !== undefined) paths.add(line.trajectory);
    }
  }
  return problems;
}
