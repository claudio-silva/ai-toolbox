import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { bundle, BUNDLE } from '../scripts/build.ts';
import { Store } from '../src/store.ts';
import { VERSION } from '../src/version.ts';
import { executable } from './support/chromium.ts';
import { servePages, type Pages } from './support/pages.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const run = promisify(execFile);
const read = (path: string) => readFileSync(path, 'utf8');

let web: Pages;
let home: string;
const clients: Client[] = [];
const page = (html: string) => `<!doctype html><title>Demo</title><main>${html}</main>`;
beforeAll(async () => {
  web = await servePages((path) => {
    if (path.startsWith('/form')) return page('<form action="/sent"><label>Name <input name="name"></label><button>Send</button></form>');
    if (path === '/webdriver') return page('<h1></h1><script>document.querySelector("h1").textContent = `webdriver is ${navigator.webdriver}`</script>');
    if (path.startsWith('/go?')) return page(`<h1>Go</h1><script>location.href = ${JSON.stringify(decodeURIComponent(path.slice(4)))}</script>`);
    return page(`<h1>${path}</h1>`);
  });
  home = mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
});
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  await cli('stop');
});
afterAll(() => {
  web.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** What an installation by aitools leaves in the environment, on a machine without any other configuration. */
const environment = (more: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PATH!,
  HOME: home,
  XDG_STATE_HOME: join(home, 'state'),
  VIRTUAL_WEB_USER_CHROME: executable,
  VIRTUAL_WEB_USER_URL: '$VIRTUAL_WEB_USER_URL',
  VIRTUAL_WEB_USER_KEY: '$VIRTUAL_WEB_USER_KEY',
  ...more,
});
const cliWith = (more: Record<string, string>, ...args: string[]) => run(process.execPath, [BUNDLE, ...args], { env: environment(more) });
const cli = (...args: string[]) => cliWith({}, ...args);
const state = (name: string) => join(home, 'state', 'virtual-web-user', name);
const service = () => JSON.parse(read(state('service.json'))) as { url: string; pid: number };

/** The main process of each Chrome that uses the profile of this test, without the process that watches over it. */
const browsers = async () => (await run('ps', ['-eo', 'pid,args'])).stdout.split('\n').filter((line) => line.includes(`--user-data-dir=${state('chrome-profile')}`) && !line.includes('--type=') && !line.includes(' -e '));

const pidOf = (line: string) => Number(line.trim().split(' ')[0]);
async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let waited = 0; !(await condition()); waited += 50) {
    if (waited > 20_000) throw new Error('it never happened');
    await delay(50);
  }
}

const configure = (config: object) => {
  const path = join(home, 'serve.json');
  writeFileSync(path, JSON.stringify(config));
  return path;
};

type Call = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
async function connected(transport: StdioClientTransport | StreamableHTTPClientTransport): Promise<Call> {
  const client = new Client({ name: 'test', version: '1' });
  clients.push(client);
  await client.connect(transport);
  return async (name, args) => {
    const { content } = await client.callTool({ name, arguments: args });
    const { text } = (content as { text: string }[])[0]!;
    return text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : { text };
  };
}
const agent = (more: Record<string, string> = {}) => connected(new StdioClientTransport({ command: process.execPath, args: [BUNDLE, 'mcp'], env: environment(more), stderr: 'ignore' }));
const send = (name: string) => ({ steps: [{ open: `http://127.0.0.1:${web.port}/form` }, { fill: { Name: name } }, { click: 'button:Send', expect: { url: `/sent?name=${name}` } }] });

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
    const mine = await first('browser_run', { session, key: 'same', steps: [{ open: `http://127.0.0.1:${web.port}/mine` }] });
    expect(await first('browser_session', { action: 'status' })).toMatchObject({ active: { session } });
    expect(JSON.stringify(await second('browser_session', { action: 'status' }))).not.toContain(session);
    expect(await second('browser_look', { session })).toEqual({ error: 'unknown session' });
    expect(await second('browser_session', { action: 'close', session })).toEqual({ error: 'unknown session' });
    expect(await second('browser_run', { run: mine.run })).toEqual({ error: 'unknown run' });
    // An agent that is gone does not leave its request behind.
    const third = await agent();
    void third('browser_run', { steps: [{ open: `http://127.0.0.1:${web.port}/nobody` }] }).catch(() => {});
    await until(async () => ((await first('browser_session', { action: 'status' })).queue as unknown[]).length === 1);
    await clients.pop()!.close();
    await until(async () => ((await first('browser_session', { action: 'status' })).queue as unknown[]).length === 0);
    const waiting = second('browser_run', { steps: [{ open: `http://127.0.0.1:${web.port}/theirs` }, { expect: { visible: 'heading:/theirs' } }] });
    await delay(1000);
    expect(await first('browser_look', { session, find: 'heading:/mine' })).toMatchObject({ status: 'done', untrusted: { page: { url: expect.stringContaining('/mine') } } });
    await first('browser_session', { action: 'close', session });
    expect(await waiting).toMatchObject({ status: 'done' });
    expect(web.hits).not.toContain('GET /nobody');

    // Ended by the user, it takes its Chrome with it, and the next call starts another one.
    await cli('stop');
    expect(await browsers()).toEqual([]);
    expect(await second('browser_run', send('Ivo'))).toMatchObject({ status: 'done' });
    expect(service().pid).not.toBe(pid);
  });

  it('the user takes the browser and gives it back, and the end of Chrome or of the service breaks nothing', async () => {
    const [first, second] = [await agent(), await agent()];
    const { session } = await first('browser_session', { action: 'open' });
    const waiting = second('browser_run', send('Ana'));
    await until(async () => ((await first('browser_session', { action: 'status' })).queue as unknown[]).length === 1);
    process.kill(pidOf((await browsers())[0]!));
    // The session that lost its Chrome does not hold the other one.
    expect(await waiting).toMatchObject({ status: 'done' });
    expect(await first('browser_run', { session, steps: [{ look: true }] })).toMatchObject({ stoppedAt: { reason: 'session_expired' } });

    await cli('pause');
    expect(await first('browser_run', send('Rui'))).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'user_active' } });
    expect(await browsers()).toHaveLength(1);
    // Asking for it again opens it again, if it was closed meanwhile.
    process.kill(pidOf((await browsers())[0]!));
    await until(async () => (await browsers()).length === 0);
    await cli('pause');
    expect(await browsers()).toHaveLength(1);
    await cli('resume');
    expect(await first('browser_run', send('Eva'))).toMatchObject({ status: 'done' });
    // Nothing is left behind by a service that could not end by itself, not even when Chrome is with the user.
    await cli('pause');
    process.kill(service().pid, 'SIGKILL');
    await until(async () => (await browsers()).length === 0);
    await expect(cliWith({ VIRTUAL_WEB_USER_CHROME: '/bin/false' }, 'pause')).rejects.toMatchObject({ stderr: expect.stringContaining('did not open') });
    await cli('stop');
    await cli('resume');
  });

  it('Chrome does not report automation to the pages, and no agent reaches the port that controls it', async () => {
    const call = await agent();
    expect(await call('browser_run', { steps: [{ open: `http://127.0.0.1:${web.port}/webdriver` }, { expect: { visible: 'heading:webdriver is false' } }] })).toMatchObject({ status: 'done' });
    const [, port] = /--remote-debugging-port=(\d+)/.exec((await browsers())[0]!)!;
    const tabs = `http://localhost:${port}/json/list`;
    expect(await call('browser_run', { steps: [{ open: tabs }] })).toMatchObject({ stoppedAt: { reason: 'forbidden' } });
    const taken = await call('browser_run', { steps: [{ open: `http://127.0.0.1:${web.port}/go?${encodeURIComponent(tabs)}` }, { wait: { visible: 'text:devtoolsFrontendUrl' } }] });
    expect(taken).toMatchObject({ stoppedAt: { reason: 'left_site' } });
    expect(JSON.stringify(taken)).not.toContain('devtoolsFrontendUrl');
  });

  it('a service that is killed leaves no Chrome behind, and the next one uses the same profile', async () => {
    const call = await agent();
    await call('browser_run', send('Ana'));
    process.kill(service().pid, 'SIGKILL');
    await until(async () => (await browsers()).length === 0);
    expect(await call('browser_run', send('Rui'))).toMatchObject({ status: 'done' });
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

  it('only a later version takes the place of the service, and never while it is in use', async () => {
    const call = await agent();
    await call('browser_session', { action: 'status' });
    const { pid } = service();
    const callAs = async (version: string) => {
      writeFileSync(state('service.json'), JSON.stringify({ ...service(), version }));
      await (await agent())('browser_session', { action: 'status' });
      return service().pid;
    };
    expect(await callAs('99.0.0')).toBe(pid);
    const { session } = await call('browser_session', { action: 'open' });
    expect(await callAs('0.0.9')).toBe(pid);
    await call('browser_session', { action: 'close', session });
    expect(await callAs('0.0.9')).not.toBe(pid);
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
    const config = configure({
      listen: { port: 0, names: ['browser.example'] },
      dataDir: 'serve',
      sites: { demo: { origins: [`http://127.0.0.1:${web.port}`] }, other: { origins: ['https://example.com'] } },
      clients: { desk: { sites: ['demo'] }, laptop: { sites: ['other'] } },
    });
    const server = execFile(process.execPath, [BUNDLE, 'serve', '--config', config], { env: environment() });
    const over = new Promise((resolve) => server.once('exit', resolve));
    try {
      const url = await new Promise<string>((resolve, reject) => {
        server.stdout!.on('data', (text: string) => /listening on (\S+),/.exec(text)?.[1] && resolve(/listening on (\S+),/.exec(text)![1]!));
        server.stderr!.on('data', (text: string) => reject(new Error(text)));
      });
      const keys = JSON.parse(read(join(home, 'serve', 'keys.json'))) as Record<string, string>;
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
    } finally {
      server.kill();
      await over;
    }
  });

  it('refuses a strict site, an open address, and any site beyond this machine', async () => {
    const base = { sites: { web: { origins: '*' } }, clients: { desk: {} } };
    const refusal = async (change: object) => cli('serve', '--config', configure({ ...base, ...change })).then(() => 'started', (error: { stderr: string }) => error.stderr);
    expect(await refusal({ sites: { ...base.sites, shop: { policy: 'strict', origins: ['https://shop.example'] } } })).toContain('does not support yet');
    expect(await refusal({ listen: { host: '0.0.0.0' } })).toContain('refusing to listen');
    expect(await refusal({ listen: { host: '100.64.0.1' } })).toContain('explicit list');
  });
});
