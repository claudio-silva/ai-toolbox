import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

type Env = Record<string, string | undefined>;

/** Where the service of this machine keeps its Chrome profile, its key, and its log. */
export function stateDir(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const own = 'virtual-web-user';
  if (platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), own);
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', own);
  return join(env.XDG_STATE_HOME?.startsWith('/') ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state'), own);
}

/** Only for folders of the service: one that already exists is closed to other users as well. */
export function makePrivate(folder: string): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);
  return folder;
}

/** Null when it does not exist. What cannot be understood is an error, and never replaced. */
export function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`${path} cannot be read (${(error as NodeJS.ErrnoException).code})`, { cause: error });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // oxlint-disable-next-line preserve-caught-error -- the cause quotes the content, which may be a key
    throw new Error(`${path} is not valid JSON`);
  }
}

/** Readable only by the user, and never seen half written. */
export function writePrivate(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const draft = `${path}.${process.pid}`;
  writeFileSync(draft, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(draft, 0o600);
  renameSync(draft, path);
}

/** The key of each client, created the first time that a client exists. */
export function keysFor(path: string, clients: readonly string[]): Record<string, string> {
  const known = readJson(path) ?? {};
  if (typeof known !== 'object' || Array.isArray(known) || Object.values(known).some((key) => typeof key !== 'string' || key.length < 32)) {
    throw new Error(`${path} needs, for each client, a key with at least 32 characters`);
  }
  const keys = known as Record<string, string>;
  const missing = clients.filter((client) => !Object.hasOwn(keys, client));
  if (missing.length === 0) return keys;
  const all = { ...keys, ...Object.fromEntries(missing.map((client) => [client, randomBytes(32).toString('base64url')])) };
  writePrivate(path, all);
  return all;
}
