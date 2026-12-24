import { rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { read, until, withProgram } from './support/program.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
const t = withProgram();
const { address, agent, allow, browsers, cli, send, state } = t;

/** What the page and its worker have asked for. */
const ticks = () => t.web.hits.filter((hit) => hit.endsWith('/tick')).length;

/** Without the entry that the other tests use. */
const alone = async (work: () => Promise<void>) => {
  await cli('disallow', 'tests');
  try {
    await work();
  } finally {
    rmSync(state('allowed-sites.json'), { force: true });
    await allow('tests', '2099-12-31');
  }
};

it('there are none at first, Chrome does not even start, and the agent is told to ask', () =>
  alone(async () => {
    t.web.hits.length = 0;
    rmSync(state('allowed-sites.json'));
    const call = await agent();
    const refused = { stoppedAt: { reason: 'site_not_allowed' }, next: expect.stringContaining('Only the user decides') };
    expect(await call('browser_run', send('Ana'))).toMatchObject(refused);
    expect(await call('browser_session', { action: 'open' })).toMatchObject({ status: 'refused', reason: 'site_not_allowed', next: refused.next });
    expect(await call('browser_session', { action: 'status' })).toMatchObject({ connected: false, accounts: { web: { allowedSites: [] } } });
    expect(await browsers()).toEqual([]);

    // What cannot be understood allows nothing, and is not replaced.
    const wrong = JSON.stringify({ good: { purpose: 'x', origins: [address('')], until: '2099-12-31' }, bad: { purpose: 'x', origins: ['*'], until: '2099-12-31' } });
    writeFileSync(state('allowed-sites.json'), wrong);
    expect(await call('browser_run', send('Ana'))).toMatchObject(refused);
    await expect(allow('tests', '2099-12-31')).rejects.toMatchObject({ stderr: expect.stringContaining('is not valid') });
    expect(read(state('allowed-sites.json'))).toBe(wrong);
    expect(t.web.hits).toEqual([]);

    rmSync(state('allowed-sites.json'));
    await allow('tests', '2099-12-31');
    expect(await call('browser_run', send('Ana'))).toMatchObject({ status: 'done' });
    // Another name of the same machine is another origin.
    expect(await call('browser_run', { steps: [{ open: `http://localhost:${t.web.port}/other` }] })).toMatchObject(refused);
    expect(await call('browser_run', { steps: [{ open: `http://127.0.0.1:${t.web.port}/go?${encodeURIComponent(`http://localhost:${t.web.port}/other`)}` }, { wait: { visible: 'heading:/other' } }] })).toMatchObject(refused);
    expect(t.web.hits).not.toContain('GET /other');
  }));

it.each(['its time ends', 'the user removes it'])('one stops in the middle of a session when %s, and so does its page', (how) =>
  alone(async () => {
    const isTimed = how === 'its time ends';
    const end = Date.now() + 12_000;
    await allow('short', isTimed ? new Date(end).toISOString() : '2099-12-31');
    const call = await agent();
    const { session } = await call('browser_session', { action: 'open' });
    expect(await call('browser_run', { session, steps: [{ open: address('/ticking') }, { expect: { visible: 'heading:Ticking' } }] })).toMatchObject({ status: 'done' });
    await until(() => ticks() > 3);
    if (isTimed) await delay(end - Date.now());
    else await cli('disallow', 'short');
    // Nobody asks for anything meanwhile.
    await delay(2500);
    const before = ticks();
    await delay(1500);
    expect(ticks()).toBe(before);
    expect(await browsers()).toHaveLength(1);
    expect(await call('browser_look', { session })).toMatchObject({ stoppedAt: { reason: 'site_not_allowed' }, next: expect.any(String) });
    expect(await call('browser_run', send('Ana'))).toMatchObject({ stoppedAt: { reason: 'site_not_allowed' } });
  }));

it('a pause holds, whatever is allowed meanwhile', async () => {
  const call = await agent();
  await cli('pause');
  await cli('stop');
  await allow('another', '2099-12-31');
  expect(await call('browser_run', send('Ana'))).toMatchObject({ stoppedAt: { reason: 'user_active' } });
  await cli('disallow', 'another');
  await cli('resume');
});
