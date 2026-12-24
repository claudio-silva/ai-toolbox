import { describe, expect, it, vi } from 'vitest';
import { CdpInput } from '../src/chrome/cdp-input.ts';
import type { Network } from '../src/sessions.ts';
import { SimulatedInputSource, SimulatedNotice } from '../src/user/simulated.ts';
import { withBrowser, type Subject } from './support/harness.ts';
import { VALUES } from './support/listing.ts';
import type { Sent } from './support/wire.ts';
import { ACCOUNT, CLIENT, FORMS, type Overrides } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DRAG = { drag: { from: 'button:Mover fotografia 3', to: 'button:Mover fotografia 1' } };
const withdrawal = (s: Subject) => s.request('withdraw', 'a1001', {}, { sale: 'sale-1' });
const isLettingGo = ({ params }: Sent) => params.type === 'mouseReleased' || params.type === 'keyUp';
const isDragging = ({ params }: Sent) => params.type === 'mouseMoved' && params.buttons === 1;

async function start(overrides: Overrides = {}, before: number | null = null) {
  const source = new SimulatedInputSource(before);
  const notice = new SimulatedNotice();
  const s = await t.start({ ...overrides, options: { machine: { source, notice }, ...overrides.options } });
  return { s, source, notice };
}

/** The form of a new listing, with three photos. */
async function withPhotos() {
  const started = await start({ site: FORMS });
  const session = await started.s.open();
  await started.s.run([{ open: 'new-listing' }], { session });
  await t.choosePhotos(3);
  return { ...started, session };
}

/** The user moves the mouse right after the service has sent its nth event of a kind. */
function touchAt(source: SimulatedInputSource, nth: number, kind: (sent: Sent) => boolean, act = () => source.emit()): { after: () => Sent[] } {
  let seen = 0;
  let at = Number.POSITIVE_INFINITY;
  t.wire.onSend = (sent) => {
    if (kind(sent)) seen += 1;
    if (seen !== nth || at !== Number.POSITIVE_INFINITY) return;
    at = t.wire.sent.length + 1;
    act();
  };
  return { after: () => t.wire.sent.slice(at) };
}

describe('the user takes the mouse', () => {
  it.each([
    ['a movement', 'click', [{ open: 'home' }, { click: 'button:Pesquisar' }], 5, ({ params }: Sent) => params.type === 'mouseMoved'],
    ['a text', 'fill', [{ open: 'new-listing' }, { fill: { Título: 'Um título com muitas letras' } }], 8, ({ params }: Sent) => params.type === 'keyDown' && params.text !== undefined],
  ])('in the middle of %s, nothing else leaves', async (_, type, steps, nth, kind) => {
    const { s, source, notice } = await start({ site: FORMS });
    const { epoch } = s;
    const { after } = touchAt(source, nth, kind);
    const result = await s.run(steps, { onStop: 'shot' });
    expect(result).toMatchObject({ status: 'stopped', done: 1, epoch: epoch + 1, stoppedAt: { reason: 'user_active' } });
    expect([result.shot, result.near]).toEqual([undefined, undefined]);
    expect(after().filter((sent) => !isLettingGo(sent)).map(({ method }) => method)).toEqual([]);
    await s.until(() => s.log().at(-1)!.kind === 'manual_start');
    expect(s.log().slice(-4)).toMatchObject([
      { kind: 'action', type, epoch },
      { kind: 'action_result', epoch },
      { kind: 'session_end', reason: 'user_active', epoch },
      { kind: 'manual_start', reason: 'user_active', epoch: epoch + 1 },
    ]);
    expect(notice.text).toContain('The automation stopped');
    if (type === 'fill') expect((await t.inPage<string>(`document.querySelector('[name=title]').value`)).length).toBeLessThanOrEqual(8);
  });

  it('in the middle of a drag, the button is released where it is', async () => {
    const { s, source, session } = await withPhotos();
    const { after } = touchAt(source, 6, isDragging);
    const result = await s.run([DRAG], { session });
    expect(result).toMatchObject({ stoppedAt: { step: '1', reason: 'user_active', acted: true } });
    expect(after().map(({ params }) => params.type)).toEqual(['mouseReleased']);
    const [release] = after();
    const last = t.wire.sent.findLast(isDragging)!;
    expect([release!.params.x, release!.params.y]).toEqual([last.params.x, last.params.y]);
  });

  it('while the pointer returns from an interrupted drag, it stops returning', async () => {
    const { s, source, session } = await withPhotos();
    let moves = 0;
    let urgent: Promise<unknown> | null = null;
    let last = 0;
    t.wire.onSend = (sent) => {
      if (!isDragging(sent)) return;
      moves += 1;
      if (moves === 12) urgent = s.service.runs.run(CLIENT, withdrawal(s));
      if (moves === 15) {
        last = t.wire.sent.length + 1;
        source.emit();
      }
    };
    await s.run([DRAG], { session });
    expect(await urgent).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect(t.wire.sent.slice(last).map(({ params }) => params.type)).toEqual(['mouseReleased']);
  });

  it('while a button goes down, it goes up at once', async () => {
    const { s, source } = await start();
    const { after } = touchAt(source, 1, ({ params }) => params.type === 'mousePressed');
    expect(await s.run([{ open: 'home' }, { click: 'button:Pesquisar' }])).toMatchObject({ stoppedAt: { step: '2', reason: 'user_active' } });
    expect(after().map(({ params }) => params.type)).toEqual(['mouseReleased']);
  });

  it('after a click with an effect, its outcome stays unknown until somebody looks', async () => {
    await t.market.control('POST', '/faults', { kind: 'drop-after', mode: 'hang', match: { action: 'publish' } });
    const { s, source } = await start();
    const request = s.request('publish', 'u12', VALUES);
    const running = s.service.runs.run(CLIENT, request);
    while ((await t.market.counts()).publish === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    source.emit();
    const { run } = await running;
    await s.until(() => s.log('manual_start').length === 1);
    const result = await s.service.runs.result(CLIENT, run);
    expect(result).toMatchObject({ effect: 'unknown', stoppedAt: { step: 'submit', reason: 'unknown_outcome', acted: true } });
    // Asking again does not repeat it, and looking for it waits like any other work.
    expect(await s.service.runs.run(CLIENT, request)).toEqual(result);
    s.rest();
    expect(await s.verify(request.key as string)).toMatchObject({ effect: 'done' });
    expect((await t.market.counts()).publish).toBe(1);
  });
});

describe('work waits for the user to be away', () => {
  it('after a stop it resumes by itself, with new requests and also after a restart', async () => {
    const { s, source, notice } = await start();
    const { epoch } = s;
    const session = await s.open();
    touchAt(source, 3, ({ params }) => params.type === 'mouseMoved');
    await s.run([{ open: 'home' }, { click: 'button:Pesquisar' }], { session });
    // A correction of the clock of the machine does not change the wait.
    s.clock.correct(-2 * HOUR);
    expect(s.service.status(CLIENT)).toMatchObject({ manual: 'user_active', epoch: epoch + 1, userAwayIn: 300 });
    s.clock.correct(2 * HOUR);
    expect(notice.text).toContain('5 minutes');
    await s.until(() => s.log().at(-1)!.kind === 'manual_start');
    expect(await s.run([{ look: true }], { session })).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect(await s.run([{ open: 'home' }], { epoch })).toMatchObject({ stoppedAt: { reason: 'stale_epoch' } });
    s.clock.advance(4 * MINUTE);
    source.emit();
    await t.stop(s);

    t.wire.clear();
    const { s: again, notice: shown } = await start({ dataDir: s.dataDir, config: { waitMs: 30 }, options: { clock: s.clock } });
    expect(shown.text).toContain('The automation stopped');
    const waiting = await again.service.runs.run(CLIENT, withdrawal(again));
    s.clock.advance(4 * MINUTE);
    expect(await again.service.runs.result(CLIENT, waiting.run)).toMatchObject({ status: 'running' });
    expect([again.service.status(CLIENT).manual, t.wire.sent]).toEqual(['user_active', []]);
    s.clock.advance(MINUTE + 2000);
    await again.until(() => again.service.status(CLIENT).manual === null);
    expect(shown.text).toBeNull();
    s.clock.advance(MINUTE);
    expect(await again.finish(waiting)).toMatchObject({ status: 'done' });
    expect(again.log().filter(({ kind }) => kind.startsWith('manual_'))).toMatchObject([{ reason: 'user_active' }, { kind: 'manual_end', reason: 'user_away' }]);
  });

  it('there is no notice when the user arrives between two pieces of work, nor after a restart', async () => {
    const { s, source, notice } = await start();
    const session = await s.open();
    await s.run([{ open: 'home' }], { session });
    source.emit();
    await s.until(() => s.log().at(-1)!.kind === 'manual_start');
    expect([s.service.status(CLIENT).manual, notice.text]).toEqual(['user_active', null]);
    await t.stop(s);
    const { s: again, notice: shown } = await start({ dataDir: s.dataDir, options: { clock: s.clock } });
    expect([again.service.status(CLIENT).manual, shown.text]).toEqual(['user_active', null]);
  });

  it('a request made while the user is there waits without a notice, for as long as it takes, and a withdrawal goes first', async () => {
    const { s, source, notice } = await start({ config: { waitMs: 30 } });
    const { epoch } = s;
    source.emit();
    t.wire.clear();
    const routine = await s.start([{ open: 'home' }], { mode: 'read' });
    const urgent = await s.service.runs.run(CLIENT, withdrawal(s));
    // Much longer than a request may wait in the queue.
    for (let i = 0; i < 12; i += 1) {
      s.clock.advance(4 * MINUTE);
      source.emit();
    }
    expect(s.service.status(CLIENT)).toMatchObject({ manual: null, epoch, queue: [{ mode: 'withdraw' }, { mode: 'read' }] });
    expect([notice.text, s.log('session_start'), t.wire.sent]).toEqual([null, [], []]);
    s.clock.advance(6 * MINUTE);
    expect(await s.finish(urgent)).toMatchObject({ status: 'done' });
    expect(await s.finish(routine)).toMatchObject({ status: 'done' });
    expect(s.log('session_start').map(({ mode }) => mode)).toEqual(['withdraw', 'read']);
  });

  it('the user arrives while a session is being prepared, or holds a button without moving', async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Network>();
    const probe = () => {
      asked.resolve();
      return answer.promise;
    };
    const { s, source } = await start({ config: { waitMs: 30 }, options: { probe } });
    const waiting = await s.start([{ open: 'home' }]);
    await asked.promise;
    source.emit();
    source.held = true;
    answer.resolve({ operator: 'simulated', ip: '127.0.0.1' });
    await s.until(() => s.service.sessions.waiting.length === 1);
    s.clock.advance(6 * MINUTE);
    expect(await s.service.runs.result(CLIENT, waiting.run)).toMatchObject({ status: 'running' });
    expect(s.log('session_start')).toEqual([]);
    source.held = false;
    s.clock.advance(2000);
    expect(await s.finish(waiting)).toMatchObject({ status: 'done' });
  });

  it('the wait is configurable, and counts what the machine knows from before the service started', async () => {
    const now = Date.parse('2026-12-23T11:00:00Z');
    const policy = { startJitterMs: { routine: [0, 0] as [number, number] } };
    const early = await start({ config: { waitMs: 30, policy } }, now - MINUTE);
    const waiting = await early.s.start([{ open: 'home' }]);
    expect(early.s.service.status(CLIENT).userAwayIn).toBeGreaterThan(200);
    early.s.clock.advance(4 * MINUTE);
    expect(await early.s.finish(waiting)).toMatchObject({ status: 'done' });
    const { s } = await start({ config: { policy: { ...policy, userQuietMs: 30_000 } } }, now - MINUTE);
    expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done' });
  });

  it('what the user asked for never ends by itself, even if the machine was used first', async () => {
    const { s, source, notice } = await start();
    await s.open();
    source.emit();
    const waiting = s.service.runs.run(CLIENT, withdrawal(s));
    expect(await s.manual('POST', { reason: 'login' })).toMatchObject({ body: { manual: 'requested' } });
    expect(await waiting).toMatchObject({ stoppedAt: { reason: 'user_active' } });
    expect(notice.text).toBeNull();
    s.clock.advance(3 * HOUR);
    expect(await s.run([{ open: 'home' }])).toMatchObject({ stoppedAt: { reason: 'user_active', acted: false } });
    expect(s.service.status(CLIENT).manual).toBe('requested');
    const passages = s.log().filter(({ kind }) => kind.startsWith('manual_'));
    expect(passages.map(({ kind }) => kind)).toEqual(['manual_start', 'manual_end', 'manual_start']);
  });

  it('when the user can no longer be noticed, everything stops until somebody answers', async () => {
    const { s, source, notice } = await start();
    const { after } = touchAt(source, 5, ({ params }) => params.type === 'mouseMoved', () => source.fail());
    expect(await s.run([{ open: 'home' }, { click: 'button:Pesquisar' }])).toMatchObject({ stoppedAt: { step: '2' } });
    expect(after().filter((sent) => !isLettingGo(sent))).toEqual([]);
    expect(notice.text).toContain('detected');
    s.clock.advance(3 * HOUR);
    expect(s.service.status(CLIENT)).toMatchObject({ manual: 'watch_failed', userAwayIn: null });
    expect(await s.manual('DELETE', { epoch: s.epoch })).toMatchObject({ status: 409 });
    source.broken = false;
    expect(await s.manual('DELETE', { epoch: s.epoch })).toMatchObject({ status: 200, body: { manual: null, userAwayIn: 300 } });
    s.rest();
    expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done' });
  });

  it('the tabs of the user stay as they are, and those of the service are closed when nobody used them', async () => {
    const { s, source } = await start();
    const { targetId } = await t.browser.send<{ targetId: string }>('Target.createTarget', { url: `${t.market.url}/messages` });
    const before = (await t.pages()).length;
    for (const entry of ['home', 'my-listings']) {
      expect(await s.run([{ open: entry }])).toMatchObject({ status: 'done' });
      s.rest();
    }
    expect(await t.pages()).toHaveLength(before + 1);
    // The user goes on in the tab that the service left.
    await t.leaveAt(`${t.market.url}/feed`);
    source.emit();
    s.clock.advance(6 * MINUTE);
    expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done' });
    const left = await t.pages();
    expect(left).toHaveLength(before + 2);
    expect(left.find((one) => one.targetId === targetId)?.url).toBe(`${t.market.url}/messages`);
  });

  it('Chrome neither opens nor gets a tab while a program occupies the whole screen, or before the user is away', async () => {
    let obstacle: string | null = 'the whole screen';
    const input = (channel: ConstructorParameters<typeof CdpInput>[0]) => Object.assign(new CdpInput(channel), { obstacle: () => obstacle });
    const { s, source } = await start({ options: { input } });
    const { epoch } = s;
    const refused = { status: 'stopped', stoppedAt: { reason: 'moved', acted: false, detail: 'the whole screen' } };
    expect(await s.run([{ open: 'home' }], { epoch })).toMatchObject(refused);
    expect([s.service.status(CLIENT).connected, t.wire.sent]).toEqual([false, []]);
    obstacle = null;
    // Nobody can have used Chrome since that decision.
    expect(await s.run([{ open: 'home' }], { epoch })).toMatchObject({ status: 'done' });
    s.rest();
    const before = await t.pages();
    obstacle = 'the whole screen';
    expect(await s.run([{ open: 'home' }])).toMatchObject(refused);
    expect(await t.pages()).toEqual(before);
    source.emit();
    await t.stop(s);
    const { s: again } = await start({ dataDir: s.dataDir, options: { clock: s.clock } });
    expect(again.service.status(CLIENT)).toMatchObject({ connected: false, userAwayIn: 300 });
  });

  it('the input of the service itself is never taken for the user', async () => {
    let own = 0;
    const { s, source } = await start({
      options: {
        input: (channel, mark) => {
          own = mark;
          return new CdpInput(channel);
        },
      },
    });
    let events = 0;
    t.wire.onSend = ({ method }) => {
      if (!method.startsWith('Input.')) return;
      events += 1;
      source.emit(own);
    };
    expect(await s.operate('publish', 'u12', VALUES)).toMatchObject({ status: 'done', effect: 'done' });
    expect(own).toBeGreaterThan(0);
    expect(events).toBeGreaterThan(100);
    expect(s.service.status(CLIENT)).toMatchObject({ manual: null, accounts: { [ACCOUNT]: { sessions: 5 } } });
  });
});
