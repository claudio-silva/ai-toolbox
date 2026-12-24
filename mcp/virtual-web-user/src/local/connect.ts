import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isListenHost } from '../config.ts';
import { NotSent, type Send } from '../mcp/adapter.ts';
import { AGENT_HEADER } from '../server.ts';
import { VERSION } from '../version.ts';
import { findChrome } from './find-chrome.ts';
import { LOCAL } from './installation.ts';
import { proofOf } from './proof.ts';
import { announcementPath, type Announcement } from './run-service.ts';
import { makePrivate, readJson, stateDir } from './state.ts';

const START_MS = 30_000;
/** For how long a service that ends at once is started again. One that is ending needs less than this. */
const GIVE_UP_MS = 15_000;
const MAX_LOG = 1024 * 1024;
/** A service that an agent started ends after this long without use. */
const IDLE_MINUTES = 30;

interface Address {
  url: string;
  key: string;
}

/** The first version without access to every site. One before it is never used, not even while it cannot be replaced. */
const CLOSED_SINCE = '0.3.0';

/** A variable that still has its own name is one that nobody filled in: that is how `aitools` leaves them. */
function variable(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value && value !== `$${name}` && value !== `\${${name}}` ? value : undefined;
}

/** The service given by the environment, or null for the one of this machine. */
export function remoteAddress(): Address | null {
  const url = variable('VIRTUAL_WEB_USER_URL');
  const key = variable('VIRTUAL_WEB_USER_KEY');
  if (url === undefined && key === undefined) return null;
  if (url === undefined || key === undefined) throw new NotSent('VIRTUAL_WEB_USER_URL and VIRTUAL_WEB_USER_KEY go together: set both to use a service at that address, or none to use the one of this machine');
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new NotSent('VIRTUAL_WEB_USER_URL is not an http or https address');
  const { protocol, hostname } = new URL(url);
  // Without encryption, the key and the pages would be readable on the way.
  if (protocol === 'http:' && !isListenHost(hostname.replace(/^\[|\]$/g, '')) && !hostname.endsWith('.ts.net')) {
    throw new NotSent('refusing to send the key over http to an address that is neither this machine nor in a Tailscale network; use https or an SSH tunnel');
  }
  return { url, key };
}

const request = ({ url, key, agent }: Address & { agent?: string }, method: string, path: string, body?: object) =>
  fetch(new URL(path, url), { method, redirect: 'error', headers: { authorization: `Bearer ${key}`, ...(agent !== undefined && { [AGENT_HEADER]: agent }) }, ...(body && { body: JSON.stringify(body) }) });

/** Whether nobody was listening, so that nothing was received. */
const wasRefused = (error: unknown) => error instanceof Error && (error.cause as { code?: string } | undefined)?.code === 'ECONNREFUSED';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Asks whoever is there to show that it has the key, before the key is sent to it. */
async function isOurs({ url, key }: Address): Promise<boolean> {
  const nonce = randomUUID();
  try {
    const response = await fetch(new URL(`/proof?nonce=${nonce}`, url), { redirect: 'error', signal: AbortSignal.timeout(5000) });
    return ((await response.json()) as { proof?: unknown }).proof === proofOf(key, Number(new URL(url).port), nonce);
  } catch {
    return false;
  }
}

/** The service of this machine, if it is running. */
export async function findLocal(): Promise<(Address & Announcement) | null> {
  const announced = readJson(announcementPath()) as Announcement | null;
  const keys = readJson(join(stateDir(), 'keys.json')) as Record<string, string> | null;
  const key = keys?.[LOCAL];
  if (!announced || key === undefined || !isAlive(announced.pid)) return null;
  const found = { ...announced, key };
  return (await isOurs(found)) ? found : null;
}

/** Refused when somebody is using it; `running` when it was asked to end and has not done it yet. */
export async function stopLocal(force: boolean): Promise<'refused' | 'running' | 'ended'> {
  const found = await findLocal();
  if (!found) return 'ended';
  const answer = await request(found, 'POST', '/stop', { force });
  if (!answer.ok) return 'refused';
  // Chrome is still saving its profile, which the next one will use.
  for (let waited = 0; waited < START_MS && isAlive(found.pid); waited += 100) await delay(100);
  return isAlive(found.pid) ? 'running' : 'ended';
}

/**
 * The process of the Chrome that is using the profile of this machine, according to the lock that Chrome keeps there; null
 * when there is none, and undefined on Windows, where the lock does not name the process.
 */
export function chromeInUse(): number | null | undefined {
  if (process.platform === 'win32') return undefined;
  let lock: string;
  try {
    lock = readlinkSync(join(stateDir(), 'chrome-profile', 'SingletonLock'));
  } catch {
    return null;
  }
  // A Chrome that was killed leaves its lock behind.
  const pid = Number(lock.split('-').at(-1));
  return Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : null;
}

/** Whether a version is later than another. */
export function isNewer(version: string, than: string): boolean {
  const [a, b] = [version, than].map((text) => text.split('.').map(Number)) as [number[], number[]];
  const at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && a[at]! > (b[at] ?? -1);
}

function closed<T extends Announcement>(found: T): T {
  if (!isNewer(CLOSED_SINCE, found.version)) return found;
  throw new Error(`a service of version ${found.version} is still running, which can open any site, and it is in use or in the hands of the user. This version sends nothing to it. Ask the user to run "stop" when they no longer need its Chrome window; a pause stays in force until they run "resume"`);
}

async function startLocal(): Promise<Address> {
  const found = await findLocal();
  // Two versions may be installed: if each one replaced the other, neither would last.
  if (found && (!isNewer(VERSION, found.version) || (await stopLocal(false)) === 'refused')) return closed(found);
  // Here the reason reaches the agent; in the other process it would stay in a file.
  findChrome();
  const folder = makePrivate(stateDir());
  const logPath = join(folder, 'service.log');
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  let pause = 200;
  let isOver = launch(folder, logPath);
  while (elapsed() < START_MS) {
    // Two agents may start at the same time: only one service stays, and serves both.
    const running = await findLocal();
    if (running) return closed(running);
    if (!isOver()) {
      await delay(100);
      continue;
    }
    // It was not the only one, and the other may have been just ending, or have given up for the same reason.
    if (elapsed() > GIVE_UP_MS) break;
    await delay(pause * (1 + Math.random()));
    pause = Math.min(2000, pause * 2);
    if (!(await findLocal())) isOver = launch(folder, logPath);
  }
  throw new Error(`the service of this machine did not start: ${lastLine(logPath)} (all of it is in ${logPath})`);
}

/** Starts the service as a process of its own. Returns a way to know whether it has ended. */
function launch(folder: string, logPath: string): () => boolean {
  // Another service may be writing to it.
  const log = openSync(logPath, existsSync(logPath) && statSync(logPath).size > MAX_LOG ? 'w' : 'a', 0o600);
  const child = spawn(process.execPath, [process.argv[1]!, 'serve', '--idle-minutes', String(IDLE_MINUTES)], { cwd: folder, detached: true, stdio: ['ignore', log, log], windowsHide: true });
  closeSync(log);
  let isOver = false;
  child.once('exit', () => (isOver = true));
  child.once('error', () => (isOver = true));
  child.unref();
  return () => isOver;
}

const lastLine = (path: string) => readFileSync(path, 'utf8').trim().split('\n').at(-1) ?? '';

/** Talks to the service, starting the one of this machine when it is the one to use and is not running. */
export function connect(): Send {
  // Agents of the same machine share a key, and this is what tells them apart.
  const agent = randomUUID();
  let starting: Promise<Address> | null = null;
  const local = () => (starting ??= startLocal().catch((error: unknown) => {
    starting = null;
    throw new NotSent(error instanceof Error ? error.message : String(error), { cause: error });
  }));
  return async (method, path, body) => {
    const remote = remoteAddress();
    if (remote) return request({ ...remote, agent }, method, path, body);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const address = await local();
      try {
        if (await isOurs(address)) return await request({ ...address, agent }, method, path, body);
      } catch (error) {
        if (!wasRefused(error)) throw error;
      }
      // It ended by itself, or was stopped.
      starting = null;
    }
    throw new NotSent('the service of this machine ends as soon as it starts; its log is in the folder of its data');
  };
}
