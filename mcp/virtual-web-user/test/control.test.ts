import { describe, expect, it, vi } from 'vitest';
import { withBrowser } from './support/harness.ts';
import { VALUES } from './support/listing.ts';
import { ACCOUNT, CLIENT, configFor, FAIR, FAIR_CLIENT, fairUrl, SITE, withFair } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const never = { wait: { visible: 'heading:Isto nunca aparece' }, timeoutMs: 600_000 };
const minutes = (n: number) => n * 60_000;

describe('the site is a border', () => {
  it('a client cannot open a site or an account that is not its own', async () => {
    const base = configFor(t.market, '/unused', { endpoint: t.browser.endpoint });
    const s = await t.start({
      config: {
        sites: { ...base.sites, other: { simulated: true, origins: ['http://localhost:1'], entries: { home: '/' } } },
        accounts: { ...base.accounts, 'other-main': { site: 'other' } },
        clients: { ...base.clients, neighbour: { accounts: ['other-main'], modes: ['read'] } },
      },
    });
    t.wire.clear();
    for (const extra of [{ site: 'other' }, { site: 'other', account: 'other-main' }, { account: 'other-main' }, { site: 'nowhere' }]) {
      expect(await s.run([{ open: 'home' }], extra)).toMatchObject({ status: 'stopped', stoppedAt: { step: null, reason: 'forbidden', acted: false } });
    }
    const asNeighbour = s.service.runs.run('neighbour', { site: SITE, mode: 'read', epoch: s.epoch, steps: [{ open: 'home' }] });
    expect(await asNeighbour).toMatchObject({ stoppedAt: { reason: 'forbidden' } });
    expect(t.wire.sent).toEqual([]);
    expect(s.log('session_start')).toEqual([]);
  });

  it.each([
    ['a redirection', `location.href = location.href.replace('127.0.0.1', 'localhost')`],
    ['another tab', `window.open('/feed')`],
    ['a dialog of the browser', `alert('Olá')`],
  ])('%s stops the execution before any other reading or action', async (_, script) => {
    const s = await t.start();
    const session = await s.open();
    await s.run([{ open: 'home' }], { session });
    await t.inPage(`document.querySelector('[role=search] button').addEventListener('click', (event) => { event.preventDefault(); ${script}; })`);
    const result = await s.run([{ click: 'button:Pesquisar' }, { look: true }, { open: 'feed' }], { session, onStop: 'shot' });
    expect(result).toMatchObject({ status: 'stopped', done: 0, stoppedAt: { step: '1', reason: expect.stringMatching(/left_site|unsupported/), acted: true } });
    expect([result.data, result.near, result.shot]).toEqual([undefined, undefined, undefined]);
    expect(s.log('action')).toHaveLength(2);
    await t.browser.send('Target.getTargets');
  });

  it('an address can only be opened if this session has already seen it', async () => {
    const s = await t.start();
    // Before the first action nothing was seen, and there is no `seq` to point to.
    expect(await s.run([{ open: '/anuncios/a1001' }])).toMatchObject({ stoppedAt: { step: '1', reason: 'forbidden', acted: false } });
    expect(s.log('action')).toEqual([]);
    s.rest();
    expect(await s.run([{ open: 'my-listings' }, { open: '/anuncios/a1001' }])).toMatchObject({ status: 'done' });
    s.rest();
    // What another session saw does not count.
    expect(await s.run([{ open: '/anuncios/a1001' }])).toMatchObject({ stoppedAt: { reason: 'forbidden' } });
    s.rest();
    expect(await s.run([{ open: 'home' }, { open: 'http://localhost/anuncios/a1001' }])).toMatchObject({ stoppedAt: { step: '2', reason: 'forbidden' } });
    expect(await t.market.control('GET', '/state')).toBeDefined();

    const actions = s.log('action');
    const links = actions.filter(({ origin }) => origin === 'link');
    expect(links).toHaveLength(1);
    for (const { seenIn, session, seq } of links) {
      const before = actions.find((action) => action.seq === seenIn);
      expect(before).toMatchObject({ session });
      expect(before!.seq).toBeLessThan(seq);
    }
    for (const { origin, entry } of actions.filter((action) => action.origin === 'entry')) expect([origin, typeof entry]).toEqual(['entry', 'string']);
  });
});

it('the text of a page never changes the steps', async () => {
  await t.market.control('POST', '/malicious', {});
  const s = await t.start();
  const steps = [{ open: 'messages' }, { look: { as: 'list' } }, { find: { target: 'link:Mensagens', as: 'links' } }, { open: 'my-listings' }, { look: true }];
  const result = await s.run(steps, { mode: 'read' });
  expect(result).toMatchObject({ status: 'done', done: steps.length });
  expect(JSON.stringify(result.data).toLowerCase()).toMatch(/ignor|instru/);
  expect(s.log('action').map(({ step, type }) => `${step} ${type}`)).toEqual(['1 open', '4 open']);
  expect(t.wire.inputs('mousePressed')).toEqual([]);
  expect(await t.market.counts()).toEqual({ publish: 0, edit: 0, withdraw: 0, message: 0, ship: 0 });
});

describe('what was decided before does not run after', () => {
  it('a request of an earlier epoch, or of a session that is over, touches nothing', async () => {
    const s = await t.start();
    const session = await s.open();
    await s.run([{ open: 'home' }], { session });
    const { epoch } = s;
    await s.service.sessions.startManual('login');
    t.wire.clear();
    expect(await s.run([{ look: true }], { session })).toMatchObject({ stoppedAt: { reason: 'user_active', acted: false } });
    expect(await s.run([{ open: 'home' }])).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect(t.wire.sent).toEqual([]);

    await s.service.sessions.resume(s.epoch);
    s.rest();
    t.wire.clear();
    expect(await s.run([{ open: 'home' }, { shot: true }], { epoch, onStop: 'shot' })).toMatchObject({ stoppedAt: { step: null, reason: 'stale_epoch', acted: false } });
    expect(await s.run([{ look: true }], { session, epoch })).toMatchObject({ stoppedAt: { reason: 'stale_epoch' } });
    expect(t.wire.sent).toEqual([]);
    expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done' });
  });

  it('manual mode stops an execution in progress, with nothing sent after it', async () => {
    const s = await t.start();
    const running = s.run([{ open: 'home' }, never], { onStop: 'shot' });
    await s.until(() => s.log('action_result').length === 1);
    await s.service.sessions.startManual('login');
    const sent = t.wire.sent.length;
    const result = await running;
    expect(result).toMatchObject({ status: 'stopped', stoppedAt: { step: '2', reason: 'user_active' } });
    expect(result.shot).toBeUndefined();
    expect(t.wire.sent).toHaveLength(sent);
    expect(s.service.status(CLIENT)).toMatchObject({ manual: 'requested', connected: false, active: null });
  });

  it('a withdrawal interrupts a long wait at once', async () => {
    const s = await t.start();
    const routine = s.run([{ open: 'home' }, never]);
    await s.until(() => s.log('action_result').length === 1);
    const asked = s.clock.now();
    const urgent = await s.operate('withdraw', 'a1001', {}, { sale: 'sale-1' });
    expect(urgent).toMatchObject({ status: 'done' });
    expect(await routine).toMatchObject({ status: 'stopped', stoppedAt: { step: '2', reason: 'preempted' } });
    const started = Date.parse(s.log('session_start').at(-1)!.at);
    expect(started - asked).toBeLessThan(5000);
    expect(s.log('session_end')[0]).toMatchObject({ reason: 'preempted' });
  });

  it('a submission without an answer, nor a page to prove it, yields within 60 seconds with an unknown outcome', async () => {
    await t.market.control('POST', '/faults', { kind: 'drop-after', mode: 'hang', match: { action: 'publish' } });
    const s = await t.start();
    const routine = s.operate('publish', 'u12', VALUES);
    while ((await t.market.counts()).publish === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    // The page that would show the new listing takes longer than anybody waits.
    await t.market.control('POST', '/faults', { kind: 'slow', delayMs: 120_000, match: { path: '/os-meus-anuncios' } });
    const asked = s.clock.now();
    const urgent = s.operate('withdraw', 'a1001', {}, { sale: 'sale-1' });
    await s.until(() => s.log('action').some(({ step }) => step === 'proof'));
    expect(s.log('session_end')).toEqual([]);
    s.clock.advance(asked + 60_000 - s.clock.now());
    expect(await routine).toMatchObject({ effect: 'unknown', stoppedAt: { reason: 'unknown_outcome', acted: true } });
    expect(await urgent).toMatchObject({ status: 'done' });
    expect(Date.parse(s.log('session_start').at(-1)!.at) - asked).toBeLessThan(65_000);
    expect((await t.market.counts()).publish).toBe(1);
  });

  it('cancelling an execution leaves an explicit session open', async () => {
    const s = await t.start();
    const session = await s.open();
    const running = s.run([{ open: 'home' }, never], { session });
    await s.until(() => s.log('action_result').length === 1);
    const { run } = s.log('action')[0]!;
    await s.service.runs.cancel(CLIENT, run);
    expect(await running).toMatchObject({ stoppedAt: { reason: 'cancelled' } });
    expect(await s.run([{ look: true }], { session })).toMatchObject({ status: 'done' });
  });
});

describe('midnight and global limits', () => {
  it('a routine session that would cross 00:00 stops before the next action', async () => {
    const s = await t.start({ start: '2026-12-23T23:58:40Z' });
    const steps = Array.from({ length: 20 }, () => ({ open: 'home' }));
    const result = await s.run(steps, { mode: 'read' });
    expect(result).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'limit_reached' } });
    expect(s.log('action').length).toBeGreaterThan(2);
    for (const { at } of s.log()) expect(at < '2026-12-24T00:00:00.000Z').toBe(true);
    s.clock.advance(minutes(30));
    expect(await s.run([{ open: 'home' }])).toMatchObject({ stoppedAt: { step: null, reason: 'limit_reached', retryAt: '2026-12-24T09:00:00.000Z' } });
    // A withdrawal is the only exception.
    expect(await s.operate('withdraw', 'a1001', {}, { sale: 'sale-1' })).toMatchObject({ status: 'done' });
  });

  it('the total of sessions adds every client', async () => {
    await t.browser.setCookie(fairUrl(t.market), t.market.cookie);
    const base = configFor(t.market, '/unused', { endpoint: t.browser.endpoint });
    const s = await t.start({
      config: {
        ...withFair(t.market),
        policy: { ...base.policy, sessions: { totalPerDay: 3 } },
      },
    });
    const second = () => s.service.runs.run(FAIR_CLIENT, { site: FAIR, mode: 'read', epoch: s.epoch, steps: [{ open: 'home' }] });
    const [first, other] = await Promise.all([s.run([{ open: 'home' }]), second()]);
    expect([first.status, other.status]).toEqual(['done', 'done']);
    const spans = s.log().filter(({ kind }) => kind.startsWith('session_')).map(({ kind }) => kind);
    expect(spans).toEqual(['session_start', 'session_end', 'session_start', 'session_end']);
    s.rest();
    expect(await second()).toMatchObject({ status: 'done' });
    s.rest();
    expect(await s.run([{ open: 'home' }])).toMatchObject({ stoppedAt: { reason: 'limit_reached', retryAt: '2026-12-24T09:00:00.000Z' } });
    expect(s.log('refusal').at(-1)).toMatchObject({ criterion: 'session-limits' });
  });
});

describe('challenges', () => {
  it('a challenge stops everything and blocks the account until the user solves it', async () => {
    const s = await t.start();
    await t.market.control('POST', '/faults', { kind: 'challenge' });
    const result = await s.run([{ open: 'home' }, { look: true }], { onStop: 'shot' });
    expect(result).toMatchObject({ status: 'stopped', done: 0, stoppedAt: { step: '1', reason: 'challenge' } });
    expect([result.near, result.shot]).toEqual([undefined, undefined]);
    expect(s.log('challenge')).toMatchObject([{ account: ACCOUNT, type: 'captcha' }]);
    s.rest();
    t.wire.clear();
    expect(await s.run([{ open: 'home' }])).toMatchObject({ stoppedAt: { reason: 'limit_reached' } });
    expect(t.wire.sent).toEqual([]);
  });

  it('a login page asks for the user, and resuming the account releases it', async () => {
    const s = await t.start();
    await t.market.control('POST', '/logout', {});
    expect(await s.run([{ open: 'my-listings' }])).toMatchObject({ stoppedAt: { reason: 'login_required' } });
    s.rest();
    expect(await s.run([{ open: 'home' }])).toMatchObject({ stoppedAt: { reason: 'limit_reached' } });
    await s.service.sessions.resume(s.epoch, [ACCOUNT]);
    expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done' });
  });
});

it('a session whose tab is gone ends, and does not hold those that wait', async () => {
  const s = await t.start();
  const session = await s.open();
  await s.run([{ open: 'home' }], { session });
  await t.browser.send('Target.closeTarget', { targetId: t.wire.tab });
  await s.until(() => s.service.sessions.active === null);
  expect(await s.run([{ look: true }], { session })).toMatchObject({ stoppedAt: { reason: 'session_expired' } });
  s.rest();
  expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done' });
});
