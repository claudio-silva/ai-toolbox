import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configSchema, type ConfigInput } from '../src/config.ts';
import { createApp, listen } from '../src/server.ts';
import { Service } from '../src/service.ts';
import { TestClock } from './support/clock.ts';
import { configFor, PHOTOS, secretsFor } from './support/setup.ts';

/** Nothing here needs Chrome: the port is closed on purpose. */
const chrome = { endpoint: 'http://127.0.0.1:1' };
const market = { url: 'http://127.0.0.1:1' };
const secrets = secretsFor(['demo', 'reader']);
const key = secrets.demo!.key;
let dataDir: string;
let service: Service;
let config: ConfigInput;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'virtual-web-user-server-'));
  const base = configFor(market, dataDir, chrome);
  // These run with the real clock, at any time of the day.
  config = { ...base, policy: { ...base.policy, window: { start: '00:00', end: '24:00' } }, clients: { ...base.clients, reader: { accounts: ['trocai-main'], modes: ['read'] } } };
  service = await Service.start({ config: configSchema.parse(config), secrets });
});
afterEach(async () => {
  await service.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

const call = (path: string, { headers = {}, ...init }: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> } = {}) =>
  createApp(service, { address: '127.0.0.1', port: 4020 }).request(`http://127.0.0.1${path}`, { ...init, headers: { host: '127.0.0.1:4020', authorization: `Bearer ${key}`, ...headers } });
const send = (name: string, body: Buffer, headers = {}) => call(`/uploads/${name}`, { method: 'PUT', body: new Uint8Array(body), headers });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const post = (path: string, body: unknown, headers = {}) => call(path, { method: 'POST', body: JSON.stringify(body), headers });

describe('HTTP server', () => {
  it.each([
    ['no key', { authorization: '' }, 401],
    ['a wrong key', { authorization: `Bearer ${key.slice(0, -1)}x` }, 401],
    ['part of a key', { authorization: `Bearer ${key.slice(0, 10)}` }, 401],
    ['another scheme', { authorization: `Basic ${key}` }, 401],
    ['a request from a web page', { origin: 'http://127.0.0.1:4020' }, 403],
    ['a request from a file', { origin: 'null' }, 403],
    ['a name that was made to point here', { host: 'attacker.example:4020' }, 403],
    ['another port', { host: '127.0.0.1:1' }, 403],
    ['no port', { host: '127.0.0.1' }, 403],
    ['another loopback address', { host: '127.0.0.2:4020' }, 403],
    ['an address with a user', { host: 'x@127.0.0.1:4020' }, 403],
    ['the right key', {}, 200],
    ['localhost', { host: 'localhost:4020' }, 200],
  ])('%s', async (_, headers, status) => {
    expect((await call('/status', { headers })).status).toBe(status);
  });

  it('the state is only that of the client', async () => {
    const status = (await (await call('/status')).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ node: 'local', version: 'fake-market-1', epoch: 1, manual: null, connected: false, active: null, queue: [] });
    expect(status.accounts).toMatchObject({ 'trocai-main': { site: 'trocai', sessions: 6, writes: { publish: 3, edit: 4, message: 6 } } });
  });

  it.each([
    ['a body that is not JSON', '{', 400],
    ['no steps', JSON.stringify({ site: 'trocai', mode: 'read', epoch: 1 }), 400],
    ['no epoch', JSON.stringify({ site: 'trocai', mode: 'read', steps: [{ look: true }] }), 400],
    ['an unknown field', JSON.stringify({ site: 'trocai', mode: 'read', epoch: 1, steps: [{ look: true }], force: true }), 400],
    ['a recipe that says what is already in it', JSON.stringify({ recipe: 'publish', site: 'trocai', epoch: 1 }), 400],
    ['a recipe with steps', JSON.stringify({ recipe: 'publish', steps: [], epoch: 1 }), 400],
    ['an unknown recipe', JSON.stringify({ recipe: 'publish', epoch: 1 }), 404],
    ['a very large body', 'x'.repeat(1024 * 1024 + 1), 413],
  ])('refuses %s', async (_, body, status) => {
    expect((await call('/run', { method: 'POST', body })).status).toBe(status);
    expect(readFileSync(join(dataDir, 'actions.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('unknown things are not found, also when they belong to another client', async () => {
    const run = (await (await post('/run', { site: 'trocai', mode: 'read', epoch: 1, steps: [{ open: 'home' }], key: 'k' })).json()) as { run: string; stoppedAt: unknown };
    expect(run.stoppedAt).toMatchObject({ reason: 'session_expired' });
    expect((await call(`/runs/${run.run}`)).status).toBe(200);
    const other = { authorization: `Bearer ${secrets.reader!.key}` };
    expect((await call(`/runs/${run.run}`, { headers: other })).status).toBe(404);
    expect((await call(`/runs/${run.run}/cancel`, { method: 'POST', headers: other })).status).toBe(404);
    for (const path of ['/runs/x', '/sessions/x', '/evaluate']) expect((await call(path)).status).toBe(404);
  });

  it('recipes are registered by version, and belong to a client', async () => {
    const put = (body: unknown, headers = {}) => call('/recipes/read.home', { method: 'PUT', body: JSON.stringify(body), headers });
    const recipe = { version: 2, description: 'Open the home page', site: 'trocai', mode: 'read', steps: [{ open: 'home' }] };
    expect(await (await put(recipe)).json()).toEqual({ name: 'read.home', version: 2 });
    expect((await put(recipe)).status).toBe(200);
    // The same version, or an older one, never has another content.
    for (const version of [1, 2]) expect((await put({ ...recipe, version, steps: [{ open: 'feed' }] })).status).toBe(409);
    expect((await put({ ...recipe, version: 3, steps: [{ open: 'feed' }] })).status).toBe(200);
    expect(await (await call('/recipes')).json()).toEqual([{ name: 'read.home', version: 3, description: 'Open the home page', site: 'trocai', mode: 'read', params: {} }]);
    expect(await (await call('/recipes/read.home')).json()).toMatchObject({ version: 3, steps: [{ open: 'feed' }] });
    expect((await post('/run', { recipe: 'read.home', version: 2, epoch: 1 })).status).toBe(409);

    const reader = { authorization: `Bearer ${secrets.reader!.key}` };
    expect(await (await call('/recipes', { headers: reader })).json()).toEqual([]);
    expect((await call('/recipes/read.home', { headers: reader })).status).toBe(404);
    expect((await put({ ...recipe, mode: 'write' }, reader)).status).toBe(400);
    expect((await put({ ...recipe, site: 'elsewhere' })).status).toBe(400);
  });

  it('stores a picture that a client sends, under its hash', async () => {
    const png = PHOTOS['1.png']!;
    // Larger than what the other routes accept.
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024)]);
    const names = [`${hash(png)}.png`, `${hash(jpeg)}.jpg`] as const;
    for (const [name, bytes] of [[names[0], png], [names[1], jpeg], [names[0], png]] as const) expect((await send(name, bytes)).status).toBe(204);
    expect(readFileSync(join(dataDir, 'photos', names[1])).equals(jpeg)).toBe(true);

    const text = Buffer.from('text');
    const tooLarge = Buffer.concat([jpeg, Buffer.alloc(13 * 1024 * 1024)]);
    const refused = [[names[0], jpeg], [`${hash(png)}.jpg`, png], [`${hash(text)}.png`, text], ['photo.png', png], [`..%2F${names[0]}`, png]] as const;
    for (const [name, bytes] of refused) expect((await send(name, bytes)).status).toBe(400);
    expect((await send(`${hash(tooLarge)}.jpg`, tooLarge)).status).toBe(413);
    expect((await send(names[0], png, { authorization: 'Bearer x' })).status).toBe(401);
    expect(readdirSync(join(dataDir, 'photos')).toSorted()).toEqual(names.toSorted());
  });

  it('removes the pictures that were sent and not used for 7 days, and never those of the owner', async () => {
    await service.stop();
    const clock = new TestClock(Date.now());
    const start = () => Service.start({ config: configSchema.parse(config), secrets, clock });
    service = await start();
    const names = Object.values(PHOTOS).map((bytes) => `${hash(bytes)}.png`);
    const [owned, used] = names as [string, string];
    const photos = join(dataDir, 'photos');
    mkdirSync(photos, { recursive: true });
    writeFileSync(join(photos, owned), PHOTOS['1.png']!);
    for (const [index, bytes] of Object.values(PHOTOS).entries()) expect((await send(names[index]!, bytes)).status).toBe(204);
    const day = 24 * 60 * 60_000;
    clock.advance(4 * day);
    service.uploads.prepare('demo', [owned, used]).cleanup();
    clock.advance(4 * day);
    await vi.waitFor(() => expect(readdirSync(photos).toSorted()).toEqual([owned, used].toSorted()));
    await service.stop();
    clock.advance(4 * day);
    service = await start();
    expect(readdirSync(photos)).toEqual([owned]);
  });

  it('only a client that is allowed to can start the manual mode, and only the current epoch ends it', async () => {
    expect((await post('/manual', { reason: 'login' }, { authorization: `Bearer ${secrets.reader!.key}` })).status).toBe(403);
    expect(await (await post('/manual', { reason: 'login' })).json()).toMatchObject({ manual: 'requested', epoch: 2 });
    const refused = await call('/sessions', { method: 'POST', body: JSON.stringify({ site: 'trocai', mode: 'read', epoch: 2 }) });
    expect([refused.status, await refused.json()]).toMatchObject([409, { reason: 'user_active', epoch: 2 }]);
    const old = await call('/manual', { method: 'DELETE', body: JSON.stringify({ epoch: 1 }) });
    expect([old.status, await old.json()]).toMatchObject([409, { reason: 'stale_epoch', epoch: 2 }]);
    expect((await call('/manual', { method: 'DELETE', body: '{}' })).status).toBe(400);
  });

  it('keys never reach the disk or the console', async () => {
    const outputs = (['log', 'error', 'warn'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    await call('/status', { headers: { authorization: `Bearer ${key}x` } });
    await post('/run', { site: 'trocai', mode: 'read', epoch: 1, steps: [{ open: key }], key: 'k' });
    await call(`/runs/${key}`);
    const printed = JSON.stringify(outputs.flatMap((output) => output.mock.calls));
    for (const output of outputs) output.mockRestore();
    expect(printed).not.toContain(key);
    for (const name of readdirSync(dataDir)) if (!name.startsWith('photos')) expect(readFileSync(join(dataDir, name), 'latin1')).not.toContain(key);
  });

  it('listens on the loopback only, and answers over the network', async () => {
    await expect(listen({ ...service, config: { ...service.config, listen: { host: '0.0.0.0', port: 0 } } } as Service)).rejects.toThrow(/refusing to listen/);
    const server = await listen(service);
    try {
      const { hostname, port } = new URL(server.url);
      const statusFor = (host: string) =>
        new Promise((resolve, reject) => {
          request({ hostname, port, path: '/status', headers: { host, authorization: `Bearer ${key}` } }, (response) => resolve(response.resume().statusCode)).once('error', reject).end();
        });
      expect(hostname).toBe('127.0.0.1');
      expect(await Promise.all(['attacker.example', '127.0.0.1:1', '127.0.0.2:3000', `localhost:${port}`].map(statusFor))).toEqual([403, 403, 403, 200]);
      expect((await fetch(`${server.url}/status`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe('command line', () => {
  const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  function main(changes: Partial<ConfigInput>, secretsFile = JSON.stringify(secrets)) {
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ ...config, dataDir: join(dataDir, 'main'), ...changes }));
    writeFileSync(join(dataDir, 'secrets.json'), secretsFile);
    const child = spawn(process.execPath, [MAIN, '--config', join(dataDir, 'config.json'), '--secrets', join(dataDir, 'secrets.json')], { stdio: 'pipe' });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (data: Buffer) => (output += String(data)));
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    return { child, exited, output: () => output };
  }

  it('starts, answers and stops when asked', async () => {
    const { child, exited, output } = main({});
    try {
      await vi.waitFor(() => expect(output()).toContain('listening on'), { timeout: 10_000, interval: 20 });
      const url = /http:\S+/.exec(output())![0];
      const response = await fetch(`${url}/status`, { headers: { authorization: `Bearer ${key}` } });
      expect(await response.json()).toMatchObject({ epoch: 1, connected: false });
      expect(output()).not.toContain(key);
    } finally {
      child.kill('SIGTERM');
    }
    expect(await exited).toBe(0);
    const log = readFileSync(join(dataDir, 'main', 'actions.jsonl'), 'utf8').trim().split('\n');
    expect(log.map((line) => (JSON.parse(line) as { kind: string }).kind)).toEqual(['service_start']);
  });

  it('a signal that arrives during the startup still ends the service in order', async () => {
    const file = join(dataDir, 'serve.json');
    writeFileSync(file, JSON.stringify({ listen: { port: 0 }, dataDir: join(dataDir, 'serve'), chrome: { executable: process.execPath }, sites: { any: { origins: '*' } }, clients: { one: {} } }));
    // The process sends the signal to itself as it starts to listen, when it already owns the database.
    const early = `import net from 'node:net'; const { listen } = net.Server.prototype; net.Server.prototype.listen = function (...a) { process.kill(process.pid, 'SIGTERM'); return listen.apply(this, a); };`;
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(early)}`, cli, 'serve', '--config', file], { stdio: 'ignore' });
    expect(await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))).toEqual({ code: 0, signal: null });
    // Closed, and not only abandoned: the last connection removes this file.
    expect(readdirSync(join(dataDir, 'serve', 'data')).filter((name) => name.startsWith('state'))).toEqual(['state.sqlite']);
  });

  it.each([
    ['is not JSON', `${JSON.stringify(secrets).slice(0, -1)},}`],
    ['has a key that is too short', JSON.stringify({ ...secrets, demo: { ...secrets.demo, key: 'segredo-curto' } })],
    ['has a key in the place of a name', JSON.stringify({ ...secrets, demo: { ...secrets.demo, [key]: 'x' } })],
    ['has the same key twice', JSON.stringify({ ...secrets, reader: { ...secrets.reader, key } })],
    ['has a key for two purposes', JSON.stringify({ ...secrets, reader: { ...secrets.reader, authorizationSecret: key } })],
    ['has no key for a client', JSON.stringify({ demo: secrets.demo })],
  ])('does not start when the secrets file %s, and never shows it', async (_, file) => {
    const { exited, output } = main({}, file);
    expect(await exited).not.toBe(0);
    expect(output()).toMatch(/secrets file|key/);
    for (const secret of [key, 'segredo-curto', secrets.demo!.authorizationSecret, secrets.reader!.key]) expect(output()).not.toContain(secret);
    expect(output()).not.toContain('    at ');
    expect(readdirSync(dataDir)).not.toContain('main');
  });

  it.each(['0.0.0.0', '::'])('refuses to listen on %s before touching anything', async (host) => {
    const { exited, output } = main({ listen: { host } });
    expect(await exited).not.toBe(0);
    expect(output()).toContain('refusing to listen');
    expect(readdirSync(dataDir)).not.toContain('main');
  });
});
