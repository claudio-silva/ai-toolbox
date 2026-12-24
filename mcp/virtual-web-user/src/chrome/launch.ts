import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../config.ts';
import { Connection, ConnectionLost } from './connection.ts';

export interface RunningChrome {
  connection: Connection;
  /** The exact command-line options, or null when Chrome was started by someone else. */
  options: string[] | null;
  extensions: string[] | null;
  /** Where other programs of the machine could control it; null when there is no such port, or it was not opened by the service. */
  port: number | null;
  /** Ends Chrome and waits until it no longer holds its profile; null when it was started by someone else. */
  close: (() => Promise<void>) | null;
}

const START_MS = 30_000;
const END_MS = 10_000;
/** Another program may take the port between its choice and its use. */
const PORT_ATTEMPTS = 3;

/** A Chrome that the service started, and that ends with it. */
interface Started {
  connection: Connection;
  port: number | null;
  /** Asks the process to end, or forces it. */
  end: () => void;
  ended: Promise<void>;
}

/**
 * Connects to a Chrome that is already running, or starts one with a fixed command line, which never outlives the
 * service. `alone` turns off what Chrome loads before it is needed, because those requests do not go through the fence.
 */
export async function openChrome(chrome: Config['chrome'], alone: boolean): Promise<RunningChrome> {
  if ('endpoint' in chrome) {
    // The only HTTP request of the service: the debugging port of a local Chrome.
    const response = await fetch(new URL('/json/version', chrome.endpoint)).catch((cause: unknown) => {
      throw new ConnectionLost('Chrome is not listening on its debugging port', { cause });
    });
    const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl: string };
    return { connection: await Connection.open(webSocketDebuggerUrl), options: null, extensions: null, port: null, close: null };
  }

  const { executable, profileDir, testFlags, flags } = chrome;
  if (alone) turnOffPreloading(profileDir);
  const rest = [...flags, ...testFlags];
  const { options, started } = chrome.connection === 'pipe' ? await startOnPipes(executable, profileDir, rest) : await startOnPort(executable, profileDir, rest);
  const { connection, port, end, ended } = started;
  const close = async () => {
    // The connection may be lost before the answer arrives.
    if (connection.closed) end();
    else await connection.send('Browser.close').catch(() => {});
    const over = new AbortController();
    await Promise.race([ended, delay(END_MS, undefined, { signal: over.signal }).catch(() => {})]);
    over.abort();
    connection.close();
    end();
    await ended;
  };
  return { connection, options, extensions: extensionsIn(profileDir), port, close };
}

type Start = Promise<{ options: string[]; started: Started }>;

/** Only the service has the pipes, and Chrome ends when they close. Chrome reports to the pages that it is automated. */
async function startOnPipes(executable: string, profileDir: string, rest: string[]): Start {
  const options = ['--remote-debugging-pipe', `--user-data-dir=${profileDir}`, ...rest];
  // Chrome reads commands from descriptor 3 and answers in descriptor 4. In a group of its own, so that a signal from
  // the terminal does not end it before the service has asked it to.
  const child = spawn(executable, options, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: true });
  const { ended, failure } = endOf(child, profileDir);
  const connection = Connection.over(child.stdio[3] as Writable, child.stdio[4] as Readable);
  const end = () => void child.kill('SIGKILL');
  try {
    await connection.send('Browser.getVersion', {}, '', START_MS);
  } catch (cause) {
    end();
    await ended;
    throw new ConnectionLost(`Chrome did not start: ${failure() ?? 'it did not answer'}`, { cause });
  }
  return { options, started: { connection, port: null, end, ended } };
}

/**
 * The parent of Chrome when it has a port, since nothing else would end it if the service were killed. Its input is
 * held open by the service, and closes however the service ends. It only ever signals its own child, whose number
 * cannot belong to another process before it has seen it end.
 */
const KEEPER = [
  "const chrome = require('node:child_process').spawn(process.argv[1], process.argv.slice(2), { stdio: ['ignore', 'ignore', 'inherit'] });",
  "chrome.on('error', () => process.exit(127));",
  "chrome.on('exit', (code) => process.exit(code ?? 1));",
  `const end = () => { chrome.kill(); setTimeout(() => chrome.kill('SIGKILL'), ${END_MS}); };`,
  "process.stdin.on('close', end).resume();",
  "for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, end);",
].join(' ');

/** A port chosen here, and not by Chrome, which with `--remote-debugging-port=0` reports to the pages that it is automated. */
async function startOnPort(executable: string, profileDir: string, rest: string[]): Start {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort();
    const options = [`--remote-debugging-port=${port}`, `--user-data-dir=${profileDir}`, ...rest];
    // In a group of its own, for the same reason as above.
    const child = spawn(process.execPath, ['-e', KEEPER, '--', executable, ...options], { stdio: ['pipe', 'ignore', 'pipe'], detached: true, windowsHide: true });
    const { ended, failure } = endOf(child, profileDir);
    child.stdin.on('error', () => {});
    const end = () => void child.stdin.destroy();
    const address = await Promise.race([addressFrom(child.stderr), ended.then(() => null), delay(START_MS, null, { ref: false })]);
    // When the port is taken, Chrome opens the same one at the IPv6 address, and whoever has this one is not Chrome.
    if (address?.startsWith(`ws://127.0.0.1:${port}/`)) {
      const connection = await Connection.open(address).catch(() => null);
      // Chrome has held the port since it wrote the address, so if it is still there, it is what answered.
      if (connection && failure() === null) return { options, started: { connection, port, end, ended } };
      connection?.close();
    }
    const reason = failure() ?? (address === null ? 'it did not open its debugging port' : 'its debugging port is in use by another program');
    end();
    await ended;
    if (address === null || attempt === PORT_ATTEMPTS) throw new ConnectionLost(`Chrome did not start: ${reason}`);
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** The address of the debugging port, which Chrome writes after opening it. Only the service reads this output. */
function addressFrom(output: Readable): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    let isFound = false;
    // It is read until the end, because Chrome would stop if nobody did.
    output.on('data', (chunk: Buffer) => {
      if (isFound) return;
      text += chunk.toString('utf8');
      const [, address] = /^DevTools listening on (ws:\S+)\s/m.exec(text) ?? [];
      if (address === undefined) return;
      isFound = true;
      resolve(address);
    });
  });
}

/** When a process ends, and why; null while it runs. */
function endOf(child: ChildProcess, profileDir: string): { ended: Promise<void>; failure: () => string | null } {
  let failure: string | null = null;
  const ended = new Promise<void>((resolve) => {
    child.once('error', (error) => {
      failure = error.message;
      resolve();
    });
    child.once('exit', (code) => {
      failure = `it ended with code ${code}. If another Chrome is using the profile ${profileDir}, close that Chrome and try again`;
      resolve();
    });
  });
  return { ended, failure: () => failure };
}

/** The setting of Chrome called "Preload pages", which also applies to what pages ask to be loaded in advance. */
function turnOffPreloading(profileDir: string): void {
  const path = join(profileDir, 'Default', 'Preferences');
  const known = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { net?: object }) : {};
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ ...known, net: { ...known.net, network_prediction_options: 2 } }));
}

function extensionsIn(profileDir: string): string[] {
  const folder = join(profileDir, 'Default', 'Extensions');
  return existsSync(folder) ? readdirSync(folder).filter((name) => /^[a-p]{32}$/.test(name)) : [];
}
