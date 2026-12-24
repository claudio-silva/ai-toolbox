import { describe, expect, it, vi } from 'vitest';
import { withBrowser, type Subject } from './support/harness.ts';
import { VALUES, valuesOf } from './support/listing.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const TEXT = 'Pode ser às dez';
const lose = (kind: 'drop-before' | 'drop-after', action: string) => t.market.control('POST', '/faults', { kind, match: { action } });
const sent = async () => (await t.market.counts()).message;

/** The request of an answer to a buyer who wrote `text`. */
async function answering(s: Subject, text = 'Olá', extra: Record<string, unknown> = {}) {
  const { id, approval } = await t.receive(s, text);
  return { id, body: s.request('message', id, { text: TEXT }, extra, approval) };
}
const finish = async (s: Subject, body: Record<string, unknown>) => s.operate(body.operation as 'message', body.object as string, {}, body);

describe('the same key never repeats the effect', () => {
  it('repeated requests, also after a restart', async () => {
    const s = await t.start();
    const { body } = await answering(s);
    const [first, second] = await Promise.all([finish(s, body), finish(s, body)]);
    expect(first).toMatchObject({ status: 'done', effect: 'done' });
    expect(second).toEqual(first);
    await expect(finish(s, { ...body, values: { text: 'Outro' } })).rejects.toThrow(/another content/);

    await t.stop(s);
    const again = await t.start({ dataDir: s.dataDir, options: { clock: s.clock } });
    expect(await finish(again, { ...body, epoch: first.epoch })).toEqual({ ...first, epoch: again.epoch });
    // A new key does not make the same authorization valid again.
    again.rest();
    expect(await finish(again, { ...body, key: 'other', epoch: again.epoch })).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'forbidden' } });
    expect(await sent()).toBe(1);
  });
});

describe('the proof is what the site shows when it is opened again', () => {
  it('an answer lost after the effect does not hide it', async () => {
    const s = await t.start();
    await lose('drop-after', 'publish');
    const [result] = await Promise.all([s.operate('publish', 'u12', VALUES), t.loseAnswer(s)]);
    expect(result).toMatchObject({ status: 'done', effect: 'done', object: expect.any(String) });
    expect((await t.market.counts()).publish).toBe(1);
  });

  it.each([
    ['publish', async (s: Subject) => s.request('publish', 'u12', VALUES)],
    ['message', async (s: Subject) => (await answering(s, TEXT)).body],
    ['edit', async (s: Subject) => {
      const canon = await t.listing('Canon');
      return s.request('edit', canon.id, valuesOf(canon, { title: 'Canon, com tampa' }), {}, { photoCount: canon.photoIds.length });
    }],
  ] as const)('a request lost before the effect is unknown, and nothing that was already there proves it (%s)', async (operation, prepare) => {
    const s = await t.start();
    const body = await prepare(s);
    await lose('drop-before', operation);
    const [result] = await Promise.all([finish(s, body), t.loseAnswer(s)]);
    expect(result).toMatchObject({ status: 'stopped', effect: 'unknown', stoppedAt: { step: 'proof', reason: 'unknown_outcome', acted: true } });
    expect(await finish(s, body)).toEqual(result);
    expect((await t.market.counts())[operation]).toBe(0);
    s.rest();
    expect(await s.verify(body.key as string)).toMatchObject({ status: 'stopped', effect: 'unknown' });
  });

  it('a purchase during the withdrawal', async () => {
    const s = await t.start();
    await t.market.control('POST', '/faults', { kind: 'purchase-during-withdraw' });
    const { id } = await t.listing('Keychron');
    const [result] = await Promise.all([s.operate('withdraw', id), t.loseAnswer(s)]);
    expect(result).toMatchObject({ effect: 'unknown', stoppedAt: { reason: 'unknown_outcome', acted: true } });
    expect(await t.withdrawn()).toEqual([]);
  });

  it('what is already as approved is not submitted again', async () => {
    const s = await t.start();
    const canon = await t.listing('Canon');
    expect(await s.operate('edit', canon.id, valuesOf(canon), {}, { photoCount: canon.photoIds.length })).toMatchObject({ status: 'done', effect: 'already_satisfied' });
    s.rest();
    expect(await s.operate('withdraw', canon.id)).toMatchObject({ effect: 'done' });
    s.rest();
    expect(await s.operate('withdraw', canon.id)).toMatchObject({ status: 'done', effect: 'already_satisfied' });
    expect(await t.market.counts()).toMatchObject({ edit: 0, withdraw: 1 });
  });

  it('an answer is only for the last message that was read', async () => {
    const s = await t.start();
    const { id, body } = await answering(s);
    expect((await t.receive(s, 'Afinal já não quero')).id).toBe(id);
    expect(await finish(s, body)).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'forbidden' } });
    expect(await sent()).toBe(0);
  });
});
