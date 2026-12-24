import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { signAuthorization } from '../src/authorization.ts';
import { connect } from './support/chromium.ts';
import { startMarket, type Market } from './support/market.ts';
import { read, run, withProgram } from './support/program.ts';
import { siteConfig } from './support/setup.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const t = withProgram();
let market: Market;
beforeAll(async () => {
  market = await startMarket();
  await market.signIn();
});
afterAll(() => market.close());

it('the published program withdraws a listing of a strict site only with an authorization signed outside the agent', async () => {
  const listings = async () => (await market.control<{ listings: { id: string; status: string }[] }>('GET', '/state')).listings;
  const before = await listings();
  const listing = before.find(({ status }) => status === 'active');
  const config = {
    listen: { port: 0 },
    dataDir: 'strict',
    strict: { enabled: true, limits: { window: { start: '00:00', end: '24:00' }, startJitterMs: { routine: [0, 0], withdraw: [0, 0] }, pace: { minMs: 100, pauseMs: [100, 200] } } },
    sites: { market: { ...siteConfig(), policy: 'strict', origins: [market.url] } },
    clients: { seller: { sites: ['market'] } },
  };
  await t.serving(config, async (url) => {
    const [key, secret] = ['keys.json', 'authorization-secrets.json'].map((name) => (JSON.parse(read(join(t.home, 'strict', name))) as { seller: string }).seller) as [string, string];
    const seller = await t.agent({ VIRTUAL_WEB_USER_URL: url, VIRTUAL_WEB_USER_KEY: key });
    // The seller signs in.
    const { stdout } = await run('ps', ['-eo', 'args']);
    const [, port] = new RegExp(`--remote-debugging-port=(\\d+).*--user-data-dir=${join(t.home, 'strict', 'chrome-profile')}`).exec(stdout)!;
    const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    await (await connect(webSocketDebuggerUrl)).setCookie(market.url, market.cookie);

    const withdraw = async (id: string, signedWith: string) => {
      const { epoch } = await seller('browser_session', { action: 'status' });
      const authorization = signAuthorization({ id, client: 'seller', site: 'market', account: 'market', operation: 'withdraw', declaration: 'trocai-1', object: listing!.id, values: {}, version: 'v1', expiresAt: new Date(Date.now() + 600_000).toISOString() }, signedWith);
      return seller('browser_run', { site: 'market', epoch, operation: 'withdraw', object: listing!.id, sale: 'sale-1', key: id, authorization });
    };
    expect(await withdraw('by-the-agent', key)).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'forbidden' } });
    expect(await listings()).toEqual(before);
    expect(await withdraw('by-the-application', secret)).toMatchObject({ status: 'done', effect: 'done' });
    expect((await listings()).filter(({ id, status }) => status !== before.find((other) => other.id === id)?.status).map(({ id }) => id)).toEqual([listing!.id]);
  });
});
