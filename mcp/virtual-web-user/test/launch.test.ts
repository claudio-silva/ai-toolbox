import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ConfigInput } from '../src/config.ts';
import { executable, TEST_FLAGS } from './support/chromium.ts';
import { withBrowser } from './support/harness.ts';
import { servePages } from './support/pages.ts';
import { CLIENT } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const folders = () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
  return { dataDir, profileDir: join(dataDir, 'profile') };
};

it.each(['port', 'pipe'] as const)('starts its own Chrome, controlled through a %s, and starts it again if it is closed', async (connection) => {
  const { dataDir, profileDir } = folders();
  const s = await t.start({ dataDir, config: { chrome: { executable, profileDir, connection, testFlags: TEST_FLAGS } } });
  const options = [connection === 'pipe' ? '--remote-debugging-pipe' : expect.stringMatching(/^--remote-debugging-port=[1-9]\d+$/), `--user-data-dir=${profileDir}`, ...TEST_FLAGS];
  expect(s.log('service_start')).toMatchObject([{ epoch: 1, chrome: { options, extensions: [] }, selfCheck: { ok: false, problems: expect.arrayContaining(['extra option --headless=new']) } }]);
  expect(await s.run([{ open: 'home' }, { look: true }])).toMatchObject({ status: 'done' });
  // The lock of the profile names the process that holds it.
  const pid = Number(readlinkSync(join(profileDir, 'SingletonLock')).split('-').at(-1));

  // Somebody closes the window between two sessions.
  process.kill(pid);
  await s.until(() => s.service.status(CLIENT).connected === false);
  s.rest();
  // The request that finds it closed was decided before, and only opens it again.
  expect(await s.run([{ open: 'home' }])).toMatchObject({ epoch: 2, stoppedAt: { step: null, reason: 'stale_epoch' } });
  expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done', epoch: 2 });
  expect(s.log('service_start').map(({ epoch }) => epoch)).toEqual([1, 2]);
  // What was decided before the restart of Chrome is not valid any more.
  s.rest();
  expect(await s.run([{ open: 'home' }], { epoch: 1 })).toMatchObject({ stoppedAt: { reason: 'stale_epoch' } });
});

it('never talks to another program that has the port', async () => {
  const { dataDir, profileDir } = folders();
  let connections = 0;
  const other = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  try {
    // The last option wins, so this is the port that Chrome tries to open.
    const testFlags = [...TEST_FLAGS, `--remote-debugging-port=${(other.address() as AddressInfo).port}`];
    const s = await t.start({ dataDir, config: { chrome: { executable, profileDir, testFlags } } });
    expect(s.log('service_start')).toMatchObject([{ selfCheck: { ok: false, problems: [expect.stringContaining('in use by another program')] } }]);
    expect(connections).toBe(0);
  } finally {
    other.close();
  }
});

it('a page cannot reach an excluded site by asking Chrome to load it in advance, nor leave files in this machine', async () => {
  t.wire.fenced = true;
  const { dataDir, profileDir } = folders();
  const saved = join(dataDir, 'saved');
  mkdirSync(saved);
  mkdirSync(join(profileDir, 'Default'), { recursive: true });
  writeFileSync(join(profileDir, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: saved } }));
  const away = await servePages(() => 'never');
  const web = await servePages((path) => {
    const rules = JSON.stringify({ prefetch: [{ urls: [`http://127.0.0.1:${away.port}/ahead`], eagerness: 'immediate' }] });
    return path === '/' ? `<!doctype html><title>Demo</title><h1>Demo</h1><script type="speculationrules">${rules}</script><a id="a" download="evil.sh" href="/evil">x</a><script>a.click(); setTimeout(() => fetch('/later').then(() => { document.querySelector('h1').textContent = 'Later' }), 1000)</script>` : 'x';
  });
  try {
    const general = { general: { origins: '*', except: [`http://127.0.0.1:${away.port}`], pauseMs: [0, 0] }, origins: [], entries: {} } as unknown as ConfigInput['sites'][string];
    const clients = { [CLIENT]: { accounts: ['web'], modes: ['read' as const] } };
    const s = await t.start({ dataDir, config: { chrome: { executable, profileDir, flags: TEST_FLAGS }, sites: { web: general }, accounts: { web: { site: 'web' } }, clients } });
    const { session } = await s.service.runs.openSession(CLIENT, { mode: 'read' });
    const opened = await s.service.runs.run(CLIENT, { session, steps: [{ open: `http://127.0.0.1:${web.port}/` }] });
    await s.until(() => web.hits.includes('GET /later'));
    const { refusedDownloads = [] } = await s.service.runs.run(CLIENT, { session, steps: [{ look: true }] });
    expect([...(opened.refusedDownloads ?? []), ...refusedDownloads]).toEqual([`"evil.sh", from http://127.0.0.1:${web.port}/evil`]);
    expect(readdirSync(saved)).toEqual([]);
    expect(away.hits).toEqual([]);
  } finally {
    away.close();
    web.close();
  }
});
