/**
 * Measures sizes and times against the simulated marketplace.
 *
 *     node test/measure.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { signAuthorization } from '../src/authorization.ts';
import type { SleepOptions } from '../src/clock.ts';
import { configSchema, type OperationName } from '../src/config.ts';
import { estimateTokens } from '../src/page/text.ts';
import type { RunResult } from '../src/result.ts';
import { Service } from '../src/service.ts';
import { startChromium } from './support/chromium.ts';
import { seeded, TestClock } from './support/clock.ts';
import { VALUES, valuesOf, type MarketListing } from './support/listing.ts';
import { startMarket } from './support/market.ts';
import { ACCOUNT, addPhotos, CLIENT, configFor, digestsOf, FORMS, secretsFor, SITE, START } from './support/setup.ts';
import { Wire } from './support/wire.ts';

/** Also adds up the short real waits: for a page to settle, or for a condition to become true. */
class MeasuringClock extends TestClock {
  waited = 0;
  override async sleep(ms: number, options: SleepOptions = {}): Promise<void> {
    const from = performance.now();
    await super.sleep(ms, options);
    if (!options.pause && ms <= 200) this.waited += performance.now() - from;
  }
}

const dataDir = mkdtempSync(join(tmpdir(), 'virtual-web-user-measure-'));
const wire = new Wire();
const [market, browser] = await Promise.all([startMarket(), startChromium()]);
wire.install();
try {
  addPhotos(dataDir);
  await market.control('PUT', '/presentation', { cookieBanner: false });
  await market.signIn();
  await browser.setCookie(market.url, market.cookie);
  const clock = new MeasuringClock(START);
  const secrets = secretsFor([CLIENT]);
  const config = configSchema.parse(configFor(market, dataDir, { endpoint: browser.endpoint }, { site: FORMS }));
  const service = await Service.start({ config, secrets, clock, random: seeded(1) });
  wire.journal = join(dataDir, 'actions.jsonl');
  const { epoch } = service.sessions;

  /** Milliseconds of work of the service, without deliberate pauses or waits for the page. */
  const times = new Map<string, number[]>();
  const timed = async (steps: unknown[], extra: Record<string, unknown>): Promise<RunResult> => {
    const [from, waited] = [performance.now(), clock.waited];
    let result = await service.runs.run(CLIENT, { steps, ...extra });
    while (result.status === 'running') result = await service.runs.result(CLIENT, result.run);
    if (result.status !== 'done') throw new Error(JSON.stringify(result));
    const [verb] = Object.keys(steps[0] as object);
    if (steps.length === 1) times.set(verb!, [...(times.get(verb!) ?? []), performance.now() - from - (clock.waited - waited)]);
    return result;
  };
  const inSession = async (mode: string, work: (session: string) => Promise<void>) => {
    const { session } = await service.runs.openSession(CLIENT, { site: SITE, mode, epoch });
    await work(session);
    await service.runs.closeSession(CLIENT, session);
    clock.advance(21 * 60_000);
  };

  console.log('Outline (estimated tokens, whole page / with the default limit)');
  await inSession('read', async (session) => {
    for (const entry of ['home', 'my-listings', 'new-listing', 'messages', 'orders', 'feed']) {
      await timed([{ open: entry }], { session });
      const { data } = await timed([{ look: { maxTokens: 10_000 } }], { session });
      const { data: limited } = await timed([{ look: true }], { session });
      console.log(`  ${entry}: ${[data, limited].map((d) => estimateTokens(String(d!['1']))).join(' / ')}`);
    }
  });

  await inSession('write', async (session) => {
    // One field at a time, so that a step is comparable with the goal.
    const { title, description, price, category, condition } = VALUES;
    const form = [{ fill: { Título: title } }, { fill: { Descrição: description } }, { fill: { 'Preço (€)': price } }, { choose: { Categoria: category } }, { choose: { Estado: condition } }, { check: { 'Envio por correio': true } }];
    for (const step of [{ open: 'new-listing' }, ...form, { open: 'home' }, { scroll: 'page' }, { hover: 'link:Mensagens' }, { open: 'my-listings' }, { find: 'button:Editar' }, { back: true }]) await timed([step], { session });
    for (let i = 0; i < 5; i += 1) await timed([{ click: 'button:Pesquisar' }], { session });
  });

  console.log('\nDeclared operations (one request each; estimated tokens; time without and with the deliberate pauses)');
  const { listings } = await market.control<{ listings: MarketListing[] }>('GET', '/state');
  const [canon, other] = ['Canon', 'Keychron'].map((title) => listings.find((one) => one.title.includes(title))!) as [MarketListing, MarketListing];
  const { id: conversation } = await market.control<{ id: string }>('POST', '/messages', { listingId: canon.id, buyer: 'Teste', text: 'Ainda está disponível?' });
  const state = await market.control<{ conversations: { id: string; messages: { id: string }[] }[] }>('GET', '/state');
  const lastMessage = state.conversations.find((one) => one.id === conversation)!.messages.at(-1)!.id;
  const photos = ['1.png', '2.png'];
  const operations: [OperationName, string, Record<string, string>, Record<string, unknown>, Record<string, unknown>][] = [
    ['publish', 'u12', VALUES, { photos: digestsOf(photos) }, { photos }],
    ['edit', canon.id, valuesOf(canon, { price: '71' }), { photoCount: canon.photoIds.length }, {}],
    ['message', conversation, { text: 'Olá! Sim, continua disponível.' }, { lastMessage, initiated: true }, {}],
    ['withdraw', other.id, {}, {}, {}],
  ];
  const rows = [];
  for (const [operation, object, values, approval, extra] of operations) {
    const authorization = { id: `a-${operation}`, client: CLIENT, site: SITE, account: ACCOUNT, operation, declaration: 'trocai-1', object, values, version: '1', expiresAt: '2026-12-24T11:00:00Z', ...approval };
    const token = signAuthorization(authorization, secrets[CLIENT]!.authorizationSecret);
    const request = { operation, object, values, key: `k-${operation}`, site: SITE, epoch, authorization: token, ...extra };
    const [from, started, pages] = [performance.now(), clock.now(), wire.sent.filter(({ method }) => method === 'Page.navigate').length];
    let result = await service.runs.run(CLIENT, request);
    while (result.status === 'running') result = await service.runs.result(CLIENT, result.run);
    if (result.effect !== 'done') throw new Error(JSON.stringify(result));
    const seconds = Math.round((clock.now() - started) / 1000);
    rows.push({
      operation,
      calls: 1 + Math.floor((seconds * 1000) / config.waitMs),
      request: estimateTokens(JSON.stringify(request)),
      authorization: estimateTokens(token),
      answer: estimateTokens(JSON.stringify(result)),
      'pages opened': wire.sent.filter(({ method }) => method === 'Page.navigate').length - pages,
      'work (ms)': Math.round(performance.now() - from),
      'with pauses (s)': seconds,
    });
    clock.advance(21 * 60_000);
  }
  console.table(rows);

  const tools = new Client({ name: 'measure', version: '1' });
  await tools.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../src/mcp/main.ts', import.meta.url))], env: { VIRTUAL_WEB_USER_URL: 'http://127.0.0.1:1', VIRTUAL_WEB_USER_KEY: 'x' } }));
  const definitions = (await tools.listTools()).tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  await tools.close();
  console.log(`\nTools for agents: ${definitions.map((tool) => `${tool.name} ${estimateTokens(JSON.stringify(tool))}`).join(', ')} estimated tokens`);

  const steps = [...times].map(([verb, list]) => {
    const sorted = list.toSorted((a, b) => a - b);
    return { verb, times: list.length, median: Math.round(sorted[Math.floor(sorted.length / 2)]!), max: Math.round(sorted.at(-1)!) };
  });
  console.log('\nWork of the service by step (ms, one field in each fill and choose)');
  console.table(steps);

  // What changes in the page after these commands is only noticed after the click.
  for (const [what, method] of [
    ['the last reading of the whole page', 'DOMSnapshot.captureSnapshot'],
    ['the last look under the pointer', 'DOM.getNodeForLocation'],
  ] as const) {
    const gaps = wire.sent.flatMap(({ params, at }, index) => {
      if (params.type !== 'mousePressed') return [];
      const checked = wire.sent.slice(0, index).findLast((sent) => sent.method === method);
      return checked ? [at - checked.at] : [];
    });
    const sorted = gaps.toSorted((a, b) => a - b);
    console.log(`From ${what} to the press: median ${sorted[Math.floor(sorted.length / 2)]!.toFixed(1)} ms, maximum ${sorted.at(-1)!.toFixed(1)} ms (${gaps.length} clicks)`);
  }
  await service.stop();
} finally {
  wire.uninstall();
  market.close();
  await browser.close();
  rmSync(dataDir, { recursive: true, force: true });
}
