import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client, type StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { BUNDLE } from '../../scripts/build.ts';
import { executable } from './chromium.ts';
import { servePages, type Pages } from './pages.ts';

export const run = promisify(execFile);
export const read = (path: string) => readFileSync(path, 'utf8');
export type Call = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export const pidOf = (line: string) => Number(line.trim().split(' ')[0]);
export async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
  for (let waited = 0; !(await condition()); waited += 50) {
    if (waited > 20_000) throw new Error('it never happened');
    await delay(50);
  }
}

const page = (html: string) => `<!doctype html><title>Demo</title><main>${html}</main>`;
const tick = (who: string) => `setInterval(() => fetch("/tick/${who}"), 100);`;
const later = (what: string) => `document.querySelector("button").onclick = () => setTimeout(() => { ${what} }, 1500);`;
const ALONE: Record<string, string> = {
  pushed: `setTimeout(() => { history.pushState(null, "", "/elsewhere"); ${tick('pushed')} }, 2500);`,
  paused: tick('paused'),
  user: tick('user'),
  window: later('open("/window/window", "_blank", "noopener")'),
  empty: later('const w = open(""); w.document.write("<script>setInterval(() => fetch(\\"/tick/empty\\"), 100)<\\/script>")'),
  blob: `setTimeout(() => { location.href = URL.createObjectURL(new Blob(["<h1>Blob</h1><script>setInterval(() => fetch(origin + '/tick/blob'), 100)<\\/script>"], { type: "text/html" })) }, 1000);`,
};
function answer(path: string): string {
  if (path.startsWith('/form')) return page('<form action="/sent"><label>Name <input name="name"></label><button>Send</button></form>');
  if (path === '/webdriver') return page('<h1></h1><script>document.querySelector("h1").textContent = `webdriver is ${navigator.webdriver}`</script>');
  if (path.startsWith('/go?')) return page(`<h1>Go</h1><script>location.href = ${JSON.stringify(decodeURIComponent(path.slice(4)))}</script>`);
  // The worker goes on after its page.
  if (path === '/ticking') return page('<h1>Ticking</h1><script>setInterval(() => fetch("/tick"), 100); navigator.serviceWorker.register("/worker.js")</script>');
  // What a page may do so as to go on without the agent. Each one says who it is, and its windows appear after the click.
  if (path.startsWith('/alone/')) return page(`<h1>Alone</h1><button>Go</button><script>${ALONE[path.slice(7)]}</script>`);
  if (path.startsWith('/window/')) return page(`<script>${tick(path.slice(8))}</script>`);
  if (path.startsWith('/framing/')) return page(`<h1>Framing</h1><iframe src="http://localhost:${path.slice(9)}/framed"></iframe>`);
  if (path === '/framed') return page('<script>navigator.serviceWorker.register("/framed-worker.js")</script>');
  if (path === '/framed-worker.js') return 'self.oninstall = () => self.skipWaiting()';
  if (path === '/worker.js') return 'self.oninstall = () => self.skipWaiting(); setInterval(() => fetch("/tick"), 100)';
  return page(`<h1>${path}</h1>`);
}

/** The published program, as an agent and a user would run it, with a state folder of its own and pages that it may open. */
export function withProgram() {
  let web: Pages;
  let home: string;
  const clients: Client[] = [];
  beforeAll(async () => {
    web = await servePages(answer);
    home = mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
    await allow('tests', '2099-12-31');
  });
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close();
    await cli('stop');
  });
  afterAll(() => {
    web.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  const address = (path: string) => `http://127.0.0.1:${web.port}${path}`;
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
  /** Allows the pages of these tests. */
  const allow = (name: string, until: string) => cli('allow', name, '--purpose', 'automated tests', '--origin', address(''), '--until', until);
  const state = (name: string) => join(home, 'state', 'virtual-web-user', name);
  const service = () => JSON.parse(read(state('service.json'))) as { url: string; pid: number };

  /** The main process of each Chrome that uses the profile of this test, without the process that watches over it. */
  const browsers = async () => (await run('ps', ['-eo', 'pid,args'])).stdout.split('\n').filter((line) => line.includes(`--user-data-dir=${state('chrome-profile')}`) && !line.includes('--type=') && !line.includes(' -e '));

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
  const send = (name: string) => ({ steps: [{ open: address('/form') }, { fill: { Name: name } }, { click: 'button:Send', expect: { url: `/sent?name=${name}` } }] });

  /** Runs `serve` with a configuration during some work, which receives its address. */
  async function serving(config: object, work: (url: string) => Promise<void>): Promise<void> {
    const server = execFile(process.execPath, [BUNDLE, 'serve', '--config', configure(config)], { env: environment() });
    const over = new Promise((resolve) => server.once('exit', resolve));
    try {
      const url = await new Promise<string>((resolve, reject) => {
        server.stdout!.on('data', (text: string) => /listening on (\S+),/.exec(text)?.[1] && resolve(/listening on (\S+),/.exec(text)![1]!));
        server.stderr!.on('data', (text: string) => reject(new Error(text)));
      });
      await work(url);
    } finally {
      server.kill();
      await over;
    }
  }
  const configure = (config: object) => {
    const path = join(home, 'serve.json');
    writeFileSync(path, JSON.stringify(config));
    return path;
  };

  return {
    get web() {
      return web;
    },
    get home() {
      return home;
    },
    clients, address, environment, cli, cliWith, allow, state, service, browsers, connected, agent, send, configure, serving,
  };
}
