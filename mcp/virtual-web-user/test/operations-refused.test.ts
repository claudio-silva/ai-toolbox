import { describe, expect, it, vi } from 'vitest';
import type { Overrides } from './support/setup.ts';
import { withBrowser } from './support/harness.ts';
import { VALUES, valuesOf } from './support/listing.ts';
import { digestsOf, siteConfig } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const REFUSED = { status: 'stopped', effect: 'not_started', stoppedAt: { reason: 'forbidden' } };

describe('an operation needs an exact authorization', () => {
  it('another value, object, account, client, operation, version, moment or photo', async () => {
    const s = await t.start();
    const { shipping: _, ...incomplete } = VALUES;
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ['another price', { values: { ...VALUES, price: '54' } }, {}],
      ['a value missing', { values: incomplete }, { values: incomplete }],
      ['a value that is not a number', { values: { ...VALUES, price: 'grátis' } }, { values: { ...VALUES, price: 'grátis' } }],
      ['another object', {}, { object: 'u13' }],
      ['another account', {}, { account: 'somebody' }],
      ['another client', {}, { client: 'somebody' }],
      ['another operation', {}, { operation: 'withdraw' }],
      ['another version of the declaration', {}, { declaration: 'trocai-0' }],
      ['one that expired', {}, { expiresAt: '2026-12-23T10:59:00.000Z' }],
      ['other photos', { photos: ['1.png', '3.png'] }, {}],
      ['the photos in another order', { photos: ['2.png', '1.png'] }, {}],
      ['photos that nobody approved', {}, { photos: undefined }],
    ];
    for (const [name, extra, approval] of cases) expect(await s.operate('publish', 'u12', VALUES, extra, approval), name).toMatchObject({ ...REFUSED, stoppedAt: { reason: 'forbidden', acted: false } });
    const token = s.authorize('publish', 'u12', VALUES, { photos: digestsOf(['1.png', '2.png']) });
    const forged = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(await s.operate('publish', 'u12', VALUES, { authorization: forged })).toMatchObject(REFUSED);
    expect(s.log('refusal')).toHaveLength(cases.length + 1);
    expect(s.log('session_start')).toEqual([]);
  });

  it('a client cannot do with steps what needs an operation', async () => {
    const s = await t.start();
    const session = await s.open();
    await s.run([{ open: 'new-listing' }], { session });
    for (const target of ['button:Publicar', 'css:form [data-primary]', { role: 'button', name: 'Publicar', within: 'main' }]) {
      expect(await s.run([{ click: target }], { session })).toMatchObject({ stoppedAt: { reason: 'unclassified', acted: false } });
    }
    expect(await s.run([{ upload: { to: 'button:Carregar fotografias', files: ['1.png'] } }], { session })).toMatchObject({ stoppedAt: { acted: false } });
    await expect(s.run([{ click: 'button:Publicar', effect: 'publish' }], { session })).rejects.toThrow(/effect/);
    expect(t.wire.inputs('mousePressed')).toEqual([]);
  });
});

/** Opens the form of an edit with a script in the page, and tries to save. */
async function editWith(script: string, changes: Partial<typeof VALUES> = {}, overrides: Overrides = {}) {
  const s = await t.start(overrides);
  const session = await s.open();
  const canon = await t.listing('Canon');
  // The site shows the form without loading another document.
  await t.inEveryPage(`const waiting = setInterval(() => {
    if (!location.pathname.endsWith('/editar') || !document.querySelector('[name=price]')) return;
    clearInterval(waiting);
    const field = (name) => document.querySelector('[name=' + name + ']');
    const save = document.querySelector('form [data-primary]');
    ${script}
  }, 5);`);
  const result = await s.operate('edit', canon.id, valuesOf(canon, { title: 'Canon, com tampa', ...changes }), { session }, { photoCount: canon.photoIds.length });
  return { s, canon, result, saved: (await t.market.counts()).edit };
}

describe('the whole form is compared with what was approved, before pressing', () => {
  it.each([
    ['a field that is not declared', `field('condition').insertAdjacentHTML('afterend', '<label>Marca <input name="brand"></label>')`, 'Marca'],
    ['one outside the form, which a script may read', `document.querySelector('main').insertAdjacentHTML('beforeend', '<label>Destaque <input type="checkbox" checked></label>')`, 'Destaque'],
    ['a hidden one that does not follow its list', `save.onmouseenter = () => { field('category').value = 'Livros'; }`, 'category'],
    ['a declared one that another field changes', `field('price').addEventListener('blur', () => { field('title').value = 'Outro'; })`, 'title'],
    ['a box that changes while the pointer arrives', `save.onmouseenter = () => { field('pickup').checked = !field('pickup').checked; }`, 'pickup'],
    ['a photo that disappeared', `save.onmouseenter = () => document.querySelector('[data-photo]').remove()`, 'photos'],
  ])('%s', async (_, script, label) => {
    const { result, saved } = await editWith(script, { price: '71' });
    expect(result).toMatchObject(REFUSED);
    expect(result.stoppedAt!.detail).toContain(label);
    expect(saved).toBe(0);
  });

  it('a field that writes a number in its own way is still the same', async () => {
    const { result } = await editWith(`field('price').addEventListener('blur', ({ target }) => { target.value = target.value.replace(/^(\\d+)$/, '$1,00'); })`, { price: '71' });
    expect(result).toMatchObject({ status: 'done', effect: 'done' });
    expect(await t.listing('Canon')).toMatchObject({ priceCents: 7100 });
  });

  it('a value that the site limits is known when it is filled in', async () => {
    const { result, saved } = await editWith(`field('price').addEventListener('blur', ({ target }) => { target.value = '10'; })`, { price: '71' });
    expect(result).toMatchObject({ effect: 'not_started', stoppedAt: { step: 'fields.price', reason: 'expect_failed' } });
    expect(saved).toBe(0);
  });

  it('a form that is sent to another site', async () => {
    const other = await editWith(`save.form.action = 'http://localhost:1/recolha'; save.type = 'submit'`);
    expect(other.result).toMatchObject(REFUSED);
    expect(other.saved).toBe(0);
  });
});

describe('the page shows for what object the effect is', () => {
  it('a message for another conversation', async () => {
    const { operations } = siteConfig();
    operations!.message!.form.submit.to = '/api/mensagens/{object}';
    const s = await t.start({ site: { operations } });
    const session = await s.open();
    const { id, approval } = await t.receive(s);
    const send = async (to: string) => {
      await t.inEveryPage(`addEventListener('DOMContentLoaded', () => {
        const form = document.querySelector('form[data-js=message-form]');
        if (form) Object.assign(form, { method: 'post', action: '/api/mensagens/${to}' });
      })`);
      return s.operate('message', id, { text: 'Rua das Flores, 7' }, { session }, approval);
    };
    expect(await send('outra')).toMatchObject({ ...REFUSED, stoppedAt: { step: 'submit' } });
    expect((await t.market.counts()).message).toBe(0);
    expect(await send(id)).toMatchObject({ status: 'done', effect: 'done' });
  });

  it.each([
    ['the form of the confirmation', `/api/anuncios/{object}/remover`, ''],
    ['a hidden field', '/api/remover', '<input type="hidden" name="id" value="OTHER">'],
  ])('a withdrawal of another listing, in %s', async (_, to, fields) => {
    const { operations } = siteConfig();
    Object.assign(operations!.withdraw!.confirm!, { to, ...(fields && { hidden: { id: '{object}' } }) });
    const s = await t.start({ site: { operations } });
    const session = await s.open();
    const [{ id }, other] = [await t.listing('Canon'), await t.listing('Keychron')];
    await t.inEveryPage(`addEventListener('DOMContentLoaded', () => {
      const button = document.querySelector('[data-confirm]');
      if (!button) return;
      const form = Object.assign(document.createElement('form'), { method: 'post', action: '${to}'.replace('{object}', '${other.id}') });
      form.innerHTML = '${fields.replace('OTHER', other.id)}<button>Confirmar remoção</button>';
      button.replaceWith(form);
    })`);
    expect(await s.operate('withdraw', id, {}, { session })).toMatchObject({ ...REFUSED, stoppedAt: { step: 'confirm' } });
    expect(await t.withdrawn()).toEqual([]);
  });
});

describe('what the page is, and what was there before', () => {
  it('a form that does not open empty', async () => {
    await t.market.control('PUT', '/presentation', { restoreDrafts: true });
    const s = await t.start();
    const session = await s.open();
    await t.inEveryPage(`if (location.pathname === '/anuncios/novo') addEventListener('load', () => { document.querySelector('[name=pickup]').checked = true; })`);
    expect(await s.operate('publish', 'u12', VALUES, { session })).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'unsupported', detail: expect.stringContaining('pickup') } });
    expect((await t.market.counts()).publish).toBe(0);
  });

  it('another account, and a list that is not complete', async () => {
    const s = await t.start();
    const session = await s.open();
    const { id } = await t.listing('Canon');
    await t.inEveryPage(`if (location.pathname === '/os-meus-anuncios') addEventListener('DOMContentLoaded', () => document.querySelector('article').remove())`);
    expect(await s.operate('withdraw', id, {}, { session })).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'unsupported', acted: true } });
    await t.inEveryPage(`addEventListener('DOMContentLoaded', () => { document.querySelector('[data-account]').textContent = 'Outra pessoa'; })`);
    expect(await s.operate('withdraw', id, {}, { session })).toMatchObject(REFUSED);
    expect(await t.withdrawn()).toEqual([]);
  });

  it('a site without a declaration has no operations', async () => {
    const { operations: _, ...site } = siteConfig();
    const s = await t.start({ config: { sites: { trocai: { ...site, origins: [t.market.url] } } } });
    expect(await s.operate('withdraw', 'a1001')).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'unclassified' } });
  });

  it('two buttons with the same label, and a layer over the button', async () => {
    const s = await t.start();
    await t.market.control('PUT', '/presentation', { duplicateLabels: true });
    expect(await s.operate('publish', 'u12', VALUES)).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'ambiguous' } });
    await t.market.control('PUT', '/presentation', { duplicateLabels: false, overlay: true });
    s.rest();
    expect(await s.operate('withdraw', (await t.listing('Canon')).id)).toMatchObject({ effect: 'not_started', stoppedAt: { step: 'withdraw', reason: 'covered' } });
    expect(await t.market.counts()).toMatchObject({ publish: 0, withdraw: 0 });
  });
});

describe('limits', () => {
  it('a second price within 48 hours, and a price that changed by other means', async () => {
    const s = await t.start();
    const canon = await t.listing('Canon');
    const edit = async (price: string) => {
      s.rest();
      return s.operate('edit', canon.id, valuesOf(await t.listing('Canon'), { price }), {}, { photoCount: canon.photoIds.length });
    };
    expect(await edit('71')).toMatchObject({ status: 'done' });
    expect(await edit('62')).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'limit_reached' } });
    expect(await t.listing('Canon')).toMatchObject({ priceCents: 7100 });
    // The user, or another client, changes it back: the page already shows the approved price, and there is nothing to do.
    expect(await edit('71')).toMatchObject({ status: 'done', effect: 'already_satisfied' });
    expect((await t.market.counts()).edit).toBe(1);
  });
});
