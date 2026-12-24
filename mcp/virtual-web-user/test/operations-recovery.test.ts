import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Store } from '../src/store.ts';
import { withBrowser, type Subject } from './support/harness.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const TEXT = 'Pode ser às dez';
const sent = async () => (await t.market.counts()).message;
const storeOf = (s: Subject) => (s.service as unknown as { store: Store }).store;
afterEach(() => vi.restoreAllMocks());

/** The request of an answer to a buyer who wrote `text`. */
async function answering(s: Subject, text = 'Olá', extra: Record<string, unknown> = {}) {
  const { id, approval } = await t.receive(s, text);
  return { id, body: s.request('message', id, { text: TEXT }, extra, approval) };
}
const finish = async (s: Subject, body: Record<string, unknown>) => s.operate(body.operation as 'message', body.object as string, {}, body);

describe('asking only for the proof', () => {
  it('finds later, in another session and after a restart, what could not be confirmed', async () => {
    const s = await t.start();
    const { body } = await answering(s);
    // The connection fails from the submission on.
    t.wire.onSend = ({ method, params }) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && s.log('action').at(-1)?.write) void t.market.control('POST', '/faults', { kind: 'drop-before', match: { method: 'GET' }, times: 'always' });
    };
    expect(await finish(s, body)).toMatchObject({ effect: 'unknown', stoppedAt: { reason: 'unknown_outcome' } });
    t.wire.onSend = null;
    await t.market.control('DELETE', '/faults');
    expect(await sent()).toBe(1);
    await t.stop(s);

    const again = await t.start({ dataDir: s.dataDir, options: { clock: s.clock } });
    again.rest();
    const proof = await again.verify(body.key as string);
    expect(proof).toMatchObject({ status: 'done', effect: 'done' });
    // Whoever repeats the request also knows it.
    expect(await finish(again, body)).toMatchObject({ status: 'done', effect: 'done' });
    expect(await sent()).toBe(1);
    expect(again.log('action').filter(({ write }) => write)).toHaveLength(1);
    await expect(again.verify('never')).rejects.toThrow(/no operation/);
  });
});

describe('after pressing, nothing gives not_started', () => {
  it('a finished effect stays finished when the last reading fails', async () => {
    const s = await t.start();
    const { body } = await answering(s);
    const store = storeOf(s);
    const resolve = store.resolveEffect.bind(store);
    vi.spyOn(store, 'resolveEffect').mockImplementation((...args) => {
      resolve(...args);
      vi.spyOn(s.service.gate, 'current').mockRejectedValue(new Error('DOMSnapshot.captureSnapshot failed'));
    });
    const result = await finish(s, body);
    expect(result).toMatchObject({ status: 'done', effect: 'done' });
    expect(await finish(s, body)).toEqual(result);
  });

  it.each(['resolveEffect', 'finishRun'] as const)('the database fails in %s', async (method) => {
    const s = await t.start();
    const { body } = await answering(s);
    vi.spyOn(storeOf(s), method).mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    const result = await finish(s, body);
    expect(result).toMatchObject({ effect: 'done' });
    expect(await finish(s, body)).toEqual(result);
    expect(await sent()).toBe(1);
  });

  it('the action log fails after the click', async () => {
    const s = await t.start();
    const { body } = await answering(s, 'Olá', { onStop: 'shot' });
    const { journal } = s.service;
    const append = journal.append.bind(journal) as (...args: unknown[]) => never;
    let pressed = false;
    vi.spyOn(s.service.gate, 'capture').mockRejectedValue(new Error('Page.captureScreenshot failed'));
    vi.spyOn(journal, 'append').mockImplementation((...args: unknown[]) => {
      if (pressed && args[0] === 'action_result') throw new Error('no space left on device');
      pressed ||= args[0] === 'action' && (args[1] as { write?: unknown }).write !== undefined;
      return append(...args);
    });
    const result = await finish(s, body);
    expect(result).toMatchObject({ status: 'stopped', effect: 'unknown', stoppedAt: { reason: 'unknown_outcome', acted: true } });
    expect(await finish(s, body)).toEqual(result);
    expect(await sent()).toBe(1);
  });
});
