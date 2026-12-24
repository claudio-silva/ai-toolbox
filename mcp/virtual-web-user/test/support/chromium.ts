import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

/** Without the limit of frames per second, a movement of the pointer takes a fraction of the time. */
export const TEST_FLAGS = ['--headless=new', '--no-sandbox', '--window-size=1280,900', '--no-first-run', '--disable-gpu-vsync', '--disable-frame-rate-limit'];
export const executable = chromium.executablePath();

/** The original class: what tests do on their own is not mistaken for what the service sends. */
export const PlainWebSocket = globalThis.WebSocket;

export interface TestBrowser {
  endpoint: string;
  /** A command to the browser, outside the service. */
  send: <T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<T>;
  setCookie: (url: string, cookie: { name: string; value: string }) => Promise<void>;
  close: () => Promise<void>;
}

/** A Chromium of its own, with a temporary profile and a free port. */
export async function startChromium(): Promise<TestBrowser> {
  const profile = mkdtempSync(join(tmpdir(), 'virtual-web-user-chromium-'));
  const child = spawn(executable, ['--remote-debugging-port=0', `--user-data-dir=${profile}`, ...TEST_FLAGS, 'about:blank'], { stdio: 'ignore' });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const { port, path } = await debuggerOf(profile);
  const connection = await connect(`ws://127.0.0.1:${port}${path}`);
  return {
    endpoint: `http://127.0.0.1:${port}`,
    ...connection,
    close: async () => {
      child.kill();
      await exited;
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

export async function debuggerOf(profile: string): Promise<{ port: string; path: string }> {
  const file = join(profile, 'DevToolsActivePort');
  for (let waited = 0; waited < 30_000; waited += 25) {
    const [port, path] = existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
    if (port && path) return { port, path };
    await delay(25);
  }
  throw new Error('Chromium did not start');
}

export async function connect(url: string): Promise<Pick<TestBrowser, 'send' | 'setCookie'>> {
  const socket = new PlainWebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve);
    socket.addEventListener('error', reject);
  });
  const pending = new Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>();
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(String(data)) as { id?: number; result?: never; error?: { message: string } };
    const waiting = message.id === undefined ? undefined : pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id!);
    if (message.error) waiting.reject(new Error(message.error.message));
    else waiting.resolve(message.result!);
  });
  let last = 0;
  const send: TestBrowser['send'] = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      last += 1;
      pending.set(last, { resolve, reject });
      socket.send(JSON.stringify({ id: last, method, params, ...(sessionId && { sessionId }) }));
    });
  return {
    send,
    setCookie: async (url_, { name, value }) => void (await send('Storage.setCookies', { cookies: [{ name, value, url: url_, httpOnly: true }] })),
  };
}
