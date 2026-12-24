import { beforeEach, describe, expect, it, vi } from 'vitest';
import { withBrowser } from './support/harness.ts';
import { VALUES, valuesOf } from './support/listing.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe.each([
  ['several pages', { variant: 21 }],
  ['a single page that is drawn again', { singlePage: true, redrawMs: 400, variant: 12 }],
])('the four operations in a site of %s', (_, presentation) => {
  const t = withBrowser();
  beforeEach(async () => void (await t.market.control('PUT', '/presentation', { ...presentation, cookieBanner: true })));

  it('publish, and withdraw what was published', async () => {
    const s = await t.start();
    const before = (await t.listings()).map(({ id }) => id);
    const result = await s.operate('publish', 'u12', VALUES);
    expect(result).toMatchObject({ status: 'done', effect: 'done', object: expect.stringMatching(/^a\d+$/) });
    const created = (await t.listings()).filter(({ id }) => !before.includes(id));
    const { shipping, pickup, offers: _offers, price: _price, ...texts } = VALUES;
    expect(created).toMatchObject([{ id: result.object, ...texts, priceCents: 4500, shipping: shipping === 'true', pickup: pickup === 'true', acceptsOffers: false }]);
    expect(created[0]!.photoIds).toHaveLength(2);
    // Another listing with the same title: only the identifier tells them apart.
    await t.market.control('POST', '/listings', { title: VALUES.title });
    s.rest();
    expect(await s.operate('withdraw', result.object!, {}, { sale: 'sale-1' })).toMatchObject({ status: 'done', effect: 'done' });
    expect(await t.withdrawn()).toEqual([result.object]);
    expect(s.log('session_start').at(-1)).toMatchObject({ mode: 'withdraw', sale: 'sale-1', object: result.object });
    expect(s.log('action').flatMap(({ write }) => write ?? [])).toMatchObject([{ kind: 'publish', object: 'u12' }, { kind: 'withdraw', object: result.object }]);
  });

  it('edit', async () => {
    const s = await t.start();
    const canon = await t.listing('Canon');
    const values = valuesOf(canon, { title: `${canon.title}, com tampa`, price: '70' });
    expect(await s.operate('edit', canon.id, values, {}, { photoCount: canon.photoIds.length })).toMatchObject({ status: 'done', effect: 'done' });
    expect(await t.listing('Canon')).toEqual({ ...canon, title: values.title, priceCents: 7000, updatedAt: expect.anything() });
    expect(s.log('action').flatMap(({ write }) => write ?? [])).toMatchObject([{ kind: 'edit', object: canon.id, fields: ['price', 'title'] }]);
  });

  it('message', async () => {
    const s = await t.start();
    const { id, approval } = await t.receive(s, 'Ainda está disponível?');
    const text = 'Olá, Rita!\nSim, está disponível.';
    expect(await s.operate('message', id, { text }, {}, approval)).toMatchObject({ status: 'done', effect: 'done' });
    expect(await t.conversation(id)).toMatchObject([{ from: 'buyer' }, { from: 'seller', text }]);
  });
});
