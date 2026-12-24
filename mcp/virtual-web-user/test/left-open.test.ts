import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { connect } from './support/chromium.ts';
import { until, withProgram } from './support/program.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const t = withProgram();
const { address, agent, browsers, cli } = t;

it('when a site is no longer allowed, everything that agents left open there stops, and nothing of the user', async () => {
  const who = () => [...new Set(t.web.hits.flatMap((hit) => /\/tick\/(\w+)/.exec(hit)?.[1] ?? []))].toSorted();
  const call = await agent();
  const open = (name: string, ...more: object[]) => call('browser_run', { steps: [{ open: address(`/alone/${name}`) }, { expect: { visible: 'heading:Alone' } }, ...more] });
  expect(await open('paused')).toMatchObject({ status: 'done' });
  await cli('pause');
  // The user opens a tab by hand, at the same site.
  const [, port] = /--remote-debugging-port=(\d+)/.exec((await browsers())[0]!)!;
  const { webSocketDebuggerUrl } = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as { webSocketDebuggerUrl: string };
  await (await connect(webSocketDebuggerUrl)).send('Target.createTarget', { url: address('/alone/user') });
  await cli('resume');
  expect(await open('pushed')).toMatchObject({ status: 'done' });
  await until(() => who().includes('pushed'));
  for (const name of ['window', 'empty']) {
    expect(await open(name, { click: 'button:Go' })).toMatchObject({ status: 'done' });
    await until(() => who().includes(name));
  }
  // The worker of a frame belongs to a page that is allowed.
  expect(await call('browser_run', { steps: [{ open: address(`/framing/${t.web.port}`) }] })).toMatchObject({ status: 'done' });
  await until(() => t.web.hits.includes('GET /framed-worker.js'));
  const { session } = await call('browser_session', { action: 'open' });
  expect(await call('browser_run', { session, steps: [{ open: address('/alone/blob') }] })).toMatchObject({ status: 'done' });
  await until(() => who().length === 6);

  await cli('disallow', 'tests');
  await delay(2500);
  t.web.hits.length = 0;
  await delay(1000);
  expect(who()).toEqual(['user']);
  expect(await call('browser_look', { session })).toMatchObject({ stoppedAt: { reason: 'site_not_allowed' } });
});
