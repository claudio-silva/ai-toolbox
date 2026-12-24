import { describe, expect, it, vi } from 'vitest';
import type { Network } from '../src/sessions.ts';
import { SimulatedInputSource, SimulatedNotice } from '../src/user/simulated.ts';
import { withBrowser, type Subject } from './support/harness.ts';
import { ACCOUNT, CLIENT, FAIR, FAIR_CLIENT, fairUrl, SITE, withFair, type Overrides } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const NETWORK: Network = { operator: 'simulated', ip: '127.0.0.1' };
const withdraw = (s: Subject, extra: Record<string, unknown> = {}) => s.operate('withdraw', 'a1001', {}, { sale: 'sale-1', ...extra });
const home = [{ open: 'home' }];

async function start(overrides: Overrides = {}) {
  const source = new SimulatedInputSource();
  const s = await t.start({ ...overrides, options: { machine: { source, notice: new SimulatedNotice() }, ...overrides.options } });
  return { s, source };
}
/** The user asked for the browser, and left it in a page of the site. */
async function inManual(overrides: Overrides = {}) {
  const started = await start(overrides);
  await started.s.run(home);
  await started.s.manual('POST');
  started.s.rest();
  return started;
}
/** Runs something once, when the service sends a command to Chrome. */
function during(method: string, act: () => void): void {
  t.wire.onSend = (sent) => {
    if (sent.method !== method) return;
    t.wire.onSend = null;
    act();
  };
}
const reasons = (s: Subject) => s.log().filter(({ kind }) => kind.startsWith('manual_')).map(({ kind }) => kind);
/** A service with two accounts, and an execution of the second one. */
const both = async (extra: Overrides = {}) => {
  await t.browser.setCookie(fairUrl(t.market), t.market.cookie);
  return start({ config: withFair(t.market), ...extra });
};
const other = (s: Subject, steps: unknown[] = home) => s.service.runs.run(FAIR_CLIENT, { site: FAIR, mode: 'read', epoch: s.epoch, steps });
const silence = () => new Promise<Network>(() => {});

describe('the last thing the user asked for prevails', () => {
  it('asking for the browser while it is being given back', async () => {
    const { s } = await inManual();
    let asked: ReturnType<Subject['manual']> | undefined;
    during('Browser.getVersion', () => (asked = s.manual('POST', { reason: 'login' })));
    const back = await s.manual('DELETE', { epoch: s.epoch });
    expect(back).toMatchObject({ status: 409, body: { reason: 'stale_epoch' } });
    expect(await asked).toMatchObject({ status: 200, body: { manual: 'requested', connected: false, epoch: s.epoch } });
    expect(await s.run(home)).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect(reasons(s)).toEqual(['manual_start']);
    // With the epoch of the last answer, it can be given back.
    expect(await s.manual('DELETE', { epoch: s.epoch })).toMatchObject({ status: 200, body: { manual: null } });
  });

  it('giving it back twice, with a new request in between', async () => {
    const { s } = await inManual();
    const { epoch } = s;
    const first = s.manual('DELETE', { epoch });
    const asked = first.then(() => s.manual('POST', { reason: 'login' }));
    const second = s.manual('DELETE', { epoch });
    expect((await first).status).toBe(200);
    await second;
    expect(await asked).toMatchObject({ body: { manual: 'requested' } });
    expect(await s.manual('DELETE', { epoch })).toMatchObject({ status: 409 });
    expect(s.service.sessions.manual).toBe('requested');
    expect(await s.run(home)).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect(reasons(s)).toEqual(['manual_start', 'manual_end', 'manual_start']);
  });

  it('giving it back before the work has stopped', async () => {
    const { s, source } = await start();
    const session = await s.open();
    await s.run(home, { session });
    let back: ReturnType<Subject['manual']> | undefined;
    t.wire.onSend = ({ params }) => {
      if (params.type !== 'mouseMoved' || back) return;
      source.emit();
      back = s.manual('DELETE', { epoch: s.epoch });
    };
    expect(await s.run([{ click: 'button:Pesquisar' }], { session })).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect((await back!).status).toBe(200);
    expect(s.log().slice(-3).map(({ kind }) => kind)).toEqual(['session_end', 'manual_start', 'manual_end']);
    expect(s.service.sessions.manual).toBeNull();
  });

  it('the same answer, received again, does not release a later challenge', async () => {
    const { s } = await start();
    const challenge = async () => {
      await t.market.control('POST', '/faults', { kind: 'challenge' });
      expect(await s.run(home)).toMatchObject({ stoppedAt: { reason: 'challenge' } });
      s.rest();
    };
    await challenge();
    const { epoch } = s;
    expect(await s.manual('DELETE', { epoch, accounts: [ACCOUNT] })).toMatchObject({ status: 200 });
    expect(await s.manual('DELETE', { epoch, accounts: [ACCOUNT] })).toMatchObject({ status: 409 });
    expect(s.log('account_resumed')).toHaveLength(1);
    s.clock.advance(24 * 3_600_000);
    await challenge();
    expect(await s.manual('DELETE', { epoch, accounts: [ACCOUNT] })).toMatchObject({ status: 409, body: { reason: 'stale_epoch' } });
    expect(await withdraw(s)).toMatchObject({ stoppedAt: { reason: 'limit_reached' } });
  });

  it('using the machine while it is being given back only makes the work wait', async () => {
    const { s, source } = await inManual({ config: { waitMs: 30 } });
    during('Browser.getVersion', () => source.emit());
    expect(await s.manual('DELETE', { epoch: s.epoch })).toMatchObject({ status: 200, body: { manual: null, connected: true } });
    const waiting = await s.start(home);
    s.clock.advance(4 * 60_000);
    expect(await s.service.runs.result(CLIENT, waiting.run)).toMatchObject({ status: 'running' });
    s.clock.advance(3 * 60_000);
    expect(await s.finish(waiting)).toMatchObject({ status: 'done' });
    expect(reasons(s)).toEqual(['manual_start', 'manual_end']);
  });

  it('what was decided before a challenge, or before its solution, does not run after it', async () => {
    const { s } = await both();
    const { epoch } = s;
    await t.market.control('POST', '/faults', { kind: 'challenge' });
    const session = await s.open();
    // In the queue since before the challenge.
    const queued = s.run(home);
    expect(await s.run(home, { session })).toMatchObject({ stoppedAt: { reason: 'challenge' } });
    const during = s.epoch;
    expect(await s.manual('DELETE', { epoch: during, accounts: [ACCOUNT] })).toMatchObject({ status: 200, body: { epoch: during + 1 } });
    expect(await queued).toMatchObject({ stoppedAt: { acted: false } });
    for (const old of [epoch, during]) expect(await withdraw(s, { epoch: old })).toMatchObject({ stoppedAt: { step: null, reason: 'stale_epoch' } });
    expect(s.log('session_start')).toHaveLength(1);
    // The other accounts have nothing to do with it.
    expect(await s.service.runs.run(FAIR_CLIENT, { site: FAIR, mode: 'read', epoch, steps: home })).toMatchObject({ status: 'done' });
    s.rest();
    expect(await withdraw(s)).toMatchObject({ status: 'done' });
  });
});

describe('a session that is only starting', () => {
  it('cancelled while the network is being checked, it never opens', async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Network>();
    const probe = () => {
      asked.resolve();
      return answer.promise;
    };
    const { s } = await start({ config: { waitMs: 30 }, options: { probe } });
    const { session } = await s.service.runs.openSession(CLIENT, { site: SITE, mode: 'read', epoch: s.epoch });
    await asked.promise;
    expect(await s.service.runs.closeSession(CLIENT, session)).toMatchObject({ status: 'closed' });
    answer.resolve(NETWORK);
    expect(await s.run(home)).toMatchObject({ status: 'done' });
    expect(s.log('session_start').map((line) => line.session)).not.toContain(session);
    expect(s.service.status(CLIENT).accounts[ACCOUNT]).toMatchObject({ sessions: 5 });
  });

  it('cancelled while the browser is being prepared, it ends at once', async () => {
    const { s } = await start();
    let closed: Promise<unknown> | undefined;
    during('Target.createTarget', () => {
      const { session } = s.log('session_start')[0]!;
      closed = s.service.runs.closeSession(CLIENT, session);
    });
    const { session } = await s.service.runs.openSession(CLIENT, { site: SITE, mode: 'read', epoch: s.epoch }).catch(() => ({ session: null }));
    await closed;
    await s.until(() => s.log('session_end').length === 1);
    expect(s.log('session_end')).toMatchObject([{ reason: 'cancelled' }]);
    expect([session, s.service.sessions.active]).toEqual([null, null]);
  });

  it('a network that never answers is refused, and sooner in a withdrawal', async () => {
    const { s } = await start({ options: { probe: silence } });
    const waited = async (running: ReturnType<Subject['run']>) => {
      const from = s.clock.now();
      const hurry = async (): Promise<void> => {
        if (s.log('refusal').length > 0 || s.clock.now() - from > 60_000) return;
        s.clock.advance(500);
        await new Promise((resolve) => setTimeout(resolve, 5));
        return hurry();
      };
      await hurry();
      expect(await running).toMatchObject({ stoppedAt: { reason: 'forbidden', acted: false } });
      return s.clock.now() - from;
    };
    expect(await waited(withdraw(s))).toBeLessThan(6000);
    expect(s.log('refusal')).toMatchObject([{ criterion: 'network' }]);
  });

  it('the user does not wait for the network', async () => {
    const asked = Promise.withResolvers<void>();
    const probe = () => {
      asked.resolve();
      return silence();
    };
    const { s } = await start({ options: { probe } });
    const running = s.run(home);
    await asked.promise;
    expect(await s.manual('POST')).toMatchObject({ body: { manual: 'requested' } });
    expect(await running).toMatchObject({ stoppedAt: { reason: 'user_active', acted: false } });
  });
});

describe('a new connection to Chrome', () => {
  it('what was decided before it does not run', async () => {
    const { s } = await start();
    const { epoch } = s;
    s.service.gate.disconnect();
    expect(await withdraw(s)).toMatchObject({ epoch: epoch + 1, stoppedAt: { step: null, reason: 'stale_epoch', acted: false } });
    expect(s.log('session_start')).toEqual([]);
    expect(await withdraw(s)).toMatchObject({ status: 'done' });
  });

  it('the user may ask for the browser meanwhile, and the log has the epoch of the service', async () => {
    const { s } = await start({ options: { probe: () => Promise.resolve(NETWORK) } });
    s.service.gate.disconnect();
    let asked: Promise<unknown> | undefined;
    during('Browser.getVersion', () => (asked = s.manual('POST')));
    expect(await s.run(home)).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    await asked;
    expect(s.log().at(-1)).toMatchObject({ kind: 'manual_start', epoch: s.epoch });
    expect(s.service.status(CLIENT)).toMatchObject({ manual: 'requested', connected: false });
  });
});

describe('a challenge stops one account', () => {
  it('the others go on, and its tab stays as it was until the user solves it', async () => {
    const { s } = await both();
    await t.market.control('POST', '/faults', { kind: 'challenge' });
    const { epoch } = s;
    expect(await s.run(home)).toMatchObject({ stoppedAt: { reason: 'challenge' } });
    const [held] = await t.pages();
    // What the other clients had decided is still valid.
    const waiting = await s.service.runs.run(FAIR_CLIENT, { site: FAIR, mode: 'read', epoch, steps: home });
    expect(waiting).toMatchObject({ status: 'done' });
    expect(s.service.sessions.manual).toBeNull();
    s.rest();
    t.wire.clear();
    expect(await other(s, [{ open: 'home' }, { look: true }, { open: 'feed' }])).toMatchObject({ status: 'done' });
    const touched = t.wire.sent.filter(({ params }) => params.targetId === held!.targetId);
    expect(touched).toEqual([]);
    expect((await t.pages()).filter(({ targetId }) => targetId === held!.targetId)).toEqual([held]);
    // The first one, the challenge and the other account.
    expect(await t.pages()).toHaveLength(3);

    // Not even another service closes it.
    await t.stop(s);
    const { s: again } = await both({ dataDir: s.dataDir, options: { clock: s.clock } });
    again.rest();
    expect(await other(again)).toMatchObject({ status: 'done' });
    expect((await t.pages()).map(({ targetId }) => targetId)).toContain(held!.targetId);

    expect(await again.manual('DELETE', { epoch: again.epoch, accounts: [ACCOUNT] })).toMatchObject({ status: 200 });
    again.rest();
    expect(await other(again)).toMatchObject({ status: 'done' });
    expect((await t.pages()).map(({ targetId }) => targetId)).not.toContain(held!.targetId);
  });

  it('it does not prevent the browser from being given back with the challenge still there', async () => {
    const { s } = await both();
    await t.market.control('POST', '/faults', { kind: 'challenge' });
    await s.run(home);
    const [held] = await t.pages();
    await other(s);
    await s.manual('POST');
    expect(await s.manual('DELETE', { epoch: s.epoch })).toMatchObject({ status: 200, body: { manual: null } });
    s.rest();
    expect(await other(s)).toMatchObject({ status: 'done' });
    expect((await t.pages()).map(({ targetId }) => targetId)).toContain(held!.targetId);
  });
});

describe('small print', () => {
  it('a full disk at the end of a session stops the next ones only until there is space', async () => {
    const { s } = await start();
    const journal = s.service.journal as unknown as { write: (entry: { kind: string }) => unknown };
    const write = journal.write.bind(journal);
    let full = false;
    journal.write = (entry) => {
      full ||= entry.kind === 'session_end';
      if (full) throw new Error('ENOSPC: no space left on device, write');
      return write(entry);
    };
    expect(await s.run(home)).toMatchObject({ status: 'done' });
    expect(s.service.status(CLIENT).active).toBeNull();
    expect(await withdraw(s)).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'session_expired', acted: false } });
    journal.write = write;
    expect(await withdraw(s)).toMatchObject({ effect: 'done' });
    expect(s.log().filter(({ kind }) => kind.startsWith('session_')).map(({ kind }) => kind)).toEqual(['session_start', 'session_end', 'session_start', 'session_end']);
  });

  it('after the stop, not even the reading in progress sends anything else', async () => {
    const { s, source } = await start();
    let at = 0;
    during('DOMSnapshot.captureSnapshot', () => {
      at = t.wire.sent.length + 1;
      source.emit();
    });
    expect(await s.run([{ open: 'home' }, { look: true }])).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect(t.wire.sent.slice(at).map(({ method }) => method)).toEqual([]);
  });

  it('cancelled in the middle of a photograph, it is not taken', async () => {
    const { s } = await start();
    const session = await s.open();
    await s.run([{ open: 'home' }, { look: true }], { session });
    t.wire.onSend = ({ method }) => {
      // The first command of the photograph, not of a reading of the page.
      if (method === 'Page.getLayoutMetrics' && t.wire.sent.at(-1)?.method !== 'DOMSnapshot.captureSnapshot') void s.service.runs.cancel(CLIENT, [...s.service.runs['runs'].keys()].at(-1)!);
    };
    t.wire.clear();
    expect(await s.run([{ shot: true }], { session })).toMatchObject({ stoppedAt: { reason: 'cancelled' } });
    expect(t.wire.sent.map(({ method }) => method)).not.toContain('Page.captureScreenshot');
  });

  it('pages opened by the site itself count before the next one', async () => {
    const base = withFair(t.market);
    const { s } = await start({ config: { ...base, policy: { startJitterMs: { routine: [0, 0] }, pace: { maxPages: 2 } } } });
    const session = await s.open();
    await s.run(home, { session });
    await t.leaveAt(`${t.market.url}/feed`);
    expect(await s.run([{ open: 'my-listings' }], { session })).toMatchObject({ stoppedAt: { reason: 'limit_reached', acted: false } });
  });

  it('a click that opens a page says where the address came from', async () => {
    const { s } = await start();
    expect(await s.run([{ open: 'home' }, { click: 'button:Pesquisar' }])).toMatchObject({ status: 'done' });
    expect(s.log('action').map(({ page, origin }) => [page, origin])).toEqual([[true, 'entry'], [true, 'link']]);
  });

  it('a clock that goes back does not open the window', async () => {
    const { s } = await start({ start: '2026-12-23T09:00:30Z' });
    const session = await s.open();
    s.clock.correct(-120_000);
    expect(await s.run(home, { session })).toMatchObject({ stoppedAt: { reason: 'limit_reached', acted: false } });
    await s.service.runs.closeSession(CLIENT, session);
    expect(await s.run(home)).toMatchObject({ stoppedAt: { reason: 'limit_reached', acted: false } });
    expect(s.log('session_start')).toHaveLength(1);
  });
});
