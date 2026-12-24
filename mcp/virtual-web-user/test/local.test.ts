import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { bundle, BUNDLE } from '../scripts/build.ts';
import { Store } from '../src/store.ts';
import { VERSION } from '../src/version.ts';
import { read, run, until, withProgram } from './support/program.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const t = withProgram();
const { address, agent, browsers, cli, clients, connected, send, service, state } = t;

it('the published file is the one that the source gives', async () => {
  expect(read(BUNDLE) === (await bundle()), 'run "pnpm build"').toBe(true);
  expect((JSON.parse(read(fileURLToPath(new URL('../package.json', import.meta.url)))) as { version: string }).version).toBe(VERSION);
});

describe('without any configuration', () => {
  it('two agents that start together share one service and one Chrome, each with its own page', async () => {
    const [first, second] = await Promise.all([agent(), agent()]);
    const results = await Promise.all([first('browser_run', send('Ana')), second('browser_run', send('Rui')), first('browser_run', send('Eva'))]);
    expect(results).toMatchObject([{ status: 'done' }, { status: 'done' }, { status: 'done' }]);
    const { pid, url } = service();
    expect(await browsers()).toHaveLength(1);
    // Only the user may read the key, and without it nothing answers.
    expect(['keys.json', 'data', 'data/actions.jsonl', 'data/state.sqlite'].map((name) => statSync(state(name)).mode & 0o077)).toEqual([0, 0, 0, 0]);
    expect((await fetch(new URL('/status', url))).status).toBe(401);
    expect((await fetch(new URL('/mcp', url), { method: 'POST' })).status).toBe(401);

    // While one has a session the other waits, and cannot see or touch anything of it.
    const { session } = await first('browser_session', { action: 'open' });
    const mine = await first('browser_run', { session, key: 'same', steps: [{ open: address('/mine') }] });
    expect(await first('browser_session', { action: 'status' })).toMatchObject({ active: { session } });
    expect(JSON.stringify(await second('browser_session', { action: 'status' }))).not.toContain(session);
    expect(await second('browser_look', { session })).toEqual({ error: 'unknown session' });
    expect(await second('browser_session', { action: 'close', session })).toEqual({ error: 'unknown session' });
    expect(await second('browser_run', { run: mine.run })).toEqual({ error: 'unknown run' });
    // An agent that is gone does not leave its request behind.
    const third = await agent();
    void third('browser_run', { steps: [{ open: address('/nobody') }] }).catch(() => {});
    await until(async () => ((await first('browser_session', { action: 'status' })).queue as unknown[]).length === 1);
    await clients.pop()!.close();
    await until(async () => ((await first('browser_session', { action: 'status' })).queue as unknown[]).length === 0);
    const waiting = second('browser_run', { steps: [{ open: address('/theirs') }, { expect: { visible: 'heading:/theirs' } }] });
    await delay(1000);
    expect(await first('browser_look', { session, find: 'heading:/mine' })).toMatchObject({ status: 'done', untrusted: { page: { url: expect.stringContaining('/mine') } } });
    await first('browser_session', { action: 'close', session });
    expect(await waiting).toMatchObject({ status: 'done' });
    expect(t.web.hits).not.toContain('GET /nobody');

    // Ended by the user, it takes its Chrome with it, and the next call starts another one.
    await cli('stop');
    expect(await browsers()).toEqual([]);
    expect(await second('browser_run', send('Ivo'))).toMatchObject({ status: 'done' });
    expect(service().pid).not.toBe(pid);
  });

  it('Chrome does not report automation to the pages, and no agent reaches the port that controls it', async () => {
    const call = await agent();
    expect(await call('browser_run', { steps: [{ open: address('/webdriver') }, { expect: { visible: 'heading:webdriver is false' } }] })).toMatchObject({ status: 'done' });
    const [, port] = /--remote-debugging-port=(\d+)/.exec((await browsers())[0]!)!;
    const tabs = `http://localhost:${port}/json/list`;
    expect(await call('browser_run', { steps: [{ open: tabs }] })).toMatchObject({ stoppedAt: { reason: 'forbidden' } });
    const taken = await call('browser_run', { steps: [{ open: `http://127.0.0.1:${t.web.port}/go?${encodeURIComponent(tabs)}` }, { wait: { visible: 'text:devtoolsFrontendUrl' } }] });
    expect(taken).toMatchObject({ stoppedAt: { reason: 'left_site' } });
    expect(JSON.stringify(taken)).not.toContain('devtoolsFrontendUrl');
  });

  it('a service that cannot start yet creates no key, and is started again', async () => {
    rmSync(state('keys.json'), { force: true });
    rmSync(state('service.log'), { force: true });
    mkdirSync(state('data'), { recursive: true });
    const other = new Store(state('data/state.sqlite'));
    const answer = agent().then((call) => call('browser_session', { action: 'status' }));
    try {
      await until(() => existsSync(state('service.log')) && read(state('service.log')).includes('already using'));
      expect(existsSync(state('keys.json'))).toBe(false);
    } finally {
      other.close();
    }
    expect(await answer).toMatchObject({ queue: [] });
  });

  it('a later version takes the place of the service, never while it is in use, and never uses one that opens any site', async () => {
    const call = await agent();
    await call('browser_session', { action: 'status' });
    const { pid } = service();
    const callAs = async (version: string) => {
      writeFileSync(state('service.json'), JSON.stringify({ ...service(), version }));
      const answer = await (await agent())('browser_session', { action: 'status' });
      return { pid: service().pid, answer: JSON.stringify(answer) };
    };
    expect(await callAs('99.0.0')).toEqual({ pid, answer: expect.stringContaining('allowedSites') });
    const { session } = await call('browser_session', { action: 'open' });
    const refused = { pid, answer: expect.stringContaining('This version sends nothing to it') };
    expect(await callAs('0.2.0')).toEqual(refused);
    await call('browser_session', { action: 'close', session });
    // Announced as what it really is, so that the pause reaches it.
    writeFileSync(state('service.json'), JSON.stringify({ ...service(), version: VERSION }));
    await cli('pause');
    expect(await callAs('0.2.0')).toEqual(refused);
    await cli('stop');
    expect(await call('browser_run', send('Ana'))).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    await cli('resume');
    const { pid: next } = service();
    expect(await callAs('0.2.0')).toEqual({ pid: expect.not.toSatisfy((other: number) => other === next), answer: expect.stringContaining('allowedSites') });
  });

  it('the key is not sent to another program that is now where the service was', async () => {
    await cli('stop');
    const received: string[] = [];
    const other = createServer((request, response) => {
      received.push(request.headers.authorization ?? 'nothing');
      response.end('{}');
    });
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    try {
      writeFileSync(state('service.json'), JSON.stringify({ url: `http://127.0.0.1:${(other.address() as AddressInfo).port}`, pid: process.pid, version: VERSION }));
      expect((await cli('status')).stdout).toContain('is not running');
      expect(received).toEqual(['nothing']);
    } finally {
      other.close();
      rmSync(state('service.json'));
    }
  });

  it('says what is missing', async () => {
    const call = await agent({ VIRTUAL_WEB_USER_CHROME: '', PATH: '/nowhere' });
    expect(await call('browser_session', { action: 'status' })).toEqual({ text: expect.stringContaining('Google Chrome was not found') });
    const half = await agent({ VIRTUAL_WEB_USER_URL: 'http://127.0.0.1:1' });
    expect(await half('browser_session', { action: 'status' })).toEqual({ text: expect.stringContaining('go together') });
    const open = await agent({ VIRTUAL_WEB_USER_URL: 'http://192.0.2.1:4720', VIRTUAL_WEB_USER_KEY: 'k'.repeat(40) });
    expect(await open('browser_session', { action: 'status' })).toEqual({ text: expect.stringContaining('refusing to send the key') });
  });
});

describe('at an address', () => {
  it('each client uses its own key and sites, by stdio or by Streamable HTTP, and nobody without a key', async () => {
    const config = {
      listen: { port: 0, names: ['browser.example'] },
      dataDir: 'serve',
      sites: { demo: { origins: [address('')] }, other: { origins: ['https://example.com'] } },
      clients: { desk: { sites: ['demo'] }, laptop: { sites: ['other'] } },
    };
    await t.serving(config, async (url) => {
      const keys = JSON.parse(read(join(t.home, 'serve', 'keys.json'))) as Record<string, string>;
      const http = (key: string) => connected(new StreamableHTTPClientTransport(new URL('/mcp', url), { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
      const stdio = await agent({ VIRTUAL_WEB_USER_URL: url, VIRTUAL_WEB_USER_KEY: keys.desk! });
      const desk = await http(keys.desk!);
      expect(await desk('browser_run', send('Ana'))).toMatchObject({ status: 'done' });
      expect(await stdio('browser_run', send('Rui'))).toMatchObject({ status: 'done' });
      expect(await (await http(keys.laptop!))('browser_run', send('Eva'))).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'forbidden' } });
      await expect(http('x'.repeat(43))).rejects.toThrow();
      expect(await (await agent({ VIRTUAL_WEB_USER_URL: url, VIRTUAL_WEB_USER_KEY: 'x'.repeat(43) }))('browser_session', { action: 'status' })).toEqual({ error: 'unknown key' });
      const ask = async (headers: Record<string, string>) => (await run('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-X', 'POST', ...Object.entries({ authorization: `Bearer ${keys.desk}`, ...headers }).flatMap(([name, value]) => ['-H', `${name}: ${value}`]), `${url}/mcp`])).stdout;
      expect([await ask({ origin: url }), await ask({ host: 'attacker.example' })]).toEqual(['403', '403']);
      expect(await ask({ host: 'browser.example' })).not.toBe('403');
    });
  });

  it('refuses an open address, and any site beyond this machine', async () => {
    const base = { sites: { web: { origins: '*' } }, clients: { desk: {} } };
    const refusal = async (change: object) => cli('serve', '--config', t.configure({ ...base, ...change })).then(() => 'started', (error: { stderr: string }) => error.stderr);
    expect(await refusal({ listen: { host: '0.0.0.0' } })).toContain('refusing to listen');
    expect(await refusal({ listen: { host: '100.64.0.1' } })).toContain('explicit list');
  });
});
