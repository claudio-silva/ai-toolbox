import { describe, expect, it, vi } from 'vitest';
import type { Store } from '../src/store.ts';
import { SimulatedInputSource, SimulatedNotice } from '../src/user/simulated.ts';
import { withBrowser } from './support/harness.ts';
import { VALUES, valuesOf } from './support/listing.ts';
import { servePages } from './support/pages.ts';
import { ACCOUNT, CLIENT, SITE, siteConfig } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
const present = (presentation: Record<string, unknown>) => t.market.control('PUT', '/presentation', presentation);
const STOPPED = { status: 'stopped', effect: 'not_started' };

/** Withdraws a listing with a script in the page that lists them all. `target` and `other` are two of its rows. */
async function withdrawWith(script: string, isAnswered = true) {
  const s = await t.start();
  const session = await s.open();
  const [target, other] = [await t.listing('Canon'), await t.listing('Keychron')];
  await t.inEveryPage(`addEventListener('load', () => {
    const row = (id) => document.querySelector('[data-listing="' + id + '"]');
    const [target, other] = [row('${target.id}'), row('${other.id}')];
    if (!target || target.innerText.includes('Removido')) return;
    ${script}
  });`);
  t.wire.clear();
  const [result] = await Promise.all([s.operate('withdraw', target.id, {}, { session }), isAnswered || s.skipAnswer(async () => (await t.withdrawn()).length > 0)]);
  return { s, target, other, result, pressed: t.wire.inputs('mousePressed').length };
}

/** Rows drawn by position: one leaves, and the contents of the others move up in the same nodes. */
const SHIFT = `const shift = () => {
    const rows = [...document.querySelectorAll('article[data-listing]')];
    const contents = rows.map((one) => one.innerHTML);
    const ids = rows.map((one) => one.dataset.listing);
    for (let i = 0; i < rows.length - 1; i += 1) {
      const next = document.createElement('div');
      next.innerHTML = contents[i + 1];
      const [mine, theirs] = [[...rows[i].querySelectorAll('*')], [...next.querySelectorAll('*')]];
      if (mine.length !== theirs.length) continue;
      for (const [k, element] of mine.entries()) {
        for (const { name, value } of theirs[k].attributes) if (name !== 'id' && name !== 'aria-labelledby') element.setAttribute(name, value);
        if (!element.children.length) element.textContent = theirs[k].textContent;
      }
      rows[i].dataset.listing = ids[i + 1];
    }
    rows.at(-1).remove();
  };`;

describe('a list that changes never removes another listing', () => {
  it.each([
    ['it moves up while the pointer arrives', `${SHIFT} document.addEventListener('mousemove', shift, { once: true });`],
    ['its row is reused for another listing', `const button = target.querySelector('[data-remove]');
      button.addEventListener('mouseenter', () => {
        Object.assign(target.querySelector('a'), { href: other.querySelector('a').href, textContent: other.querySelector('a').textContent });
        button.dataset.remove = other.querySelector('[data-remove]').dataset.remove;
      });`],
    ['only the button changes', `const button = target.querySelector('[data-remove]'); button.addEventListener('mouseenter', () => { button.dataset.remove = other.dataset.listing; });`],
  ])('%s', async (_, script) => {
    const { result, pressed } = await withdrawWith(script);
    expect(result).toMatchObject({ ...STOPPED, stoppedAt: { step: 'withdraw' } });
    expect(pressed).toBe(0);
    expect(await t.withdrawn()).toEqual([]);
  });

  it('it changes with the confirmation open', async () => {
    const { result } = await withdrawWith(`target.querySelector('[data-remove]').addEventListener('click', () => {
      const link = target.querySelector('a');
      setTimeout(() => { link.textContent = other.querySelector('a').textContent; }, 0);
    });`);
    expect(result).toMatchObject({ ...STOPPED, stoppedAt: { step: 'confirm', reason: 'moved' } });
    expect(await t.withdrawn()).toEqual([]);
  });
});

describe('a confirmation has to say what it removes', () => {
  it.each(['title', 'neighbour'] as const)('one that shows %s is not accepted', async (dialog) => {
    // The one below has the same title, so only the identifier could tell.
    await present({ dialog });
    const { result } = await withdrawWith('');
    expect(result).toMatchObject({ ...STOPPED, stoppedAt: { step: 'confirm' } });
    expect(await t.withdrawn()).toEqual([]);
  });

  it('one that names the listing and removes another gives no proof', async () => {
    await present({ dialog: 'swapped' });
    const { target, result } = await withdrawWith('', false);
    expect(result).toMatchObject({ status: 'stopped', effect: 'unknown', stoppedAt: { step: 'proof', reason: 'unknown_outcome', acted: true } });
    expect(await t.withdrawn()).not.toContain(target.id);
  });

  it('a site that removes without asking is found out by looking again', async () => {
    const { s, target, result } = await withdrawWith(`const button = target.querySelector('[data-remove]');
      button.addEventListener('click', async (event) => {
        event.stopImmediatePropagation();
        await fetch('/api/anuncios/' + button.dataset.remove + '/remover', { method: 'POST' });
      }, true);`, false);
    expect(result).toMatchObject({ status: 'done', effect: 'done' });
    expect(await t.withdrawn()).toEqual([target.id]);
    // No confirmation was pressed, and the limits are spent all the same.
    expect(s.log('presumed_write')).toMatchObject([{ write: { kind: 'withdraw', object: target.id } }]);
    expect(s.service.status(CLIENT).accounts[ACCOUNT]).toMatchObject({ writes: { edit: 3 } });
  });

  it('whoever cancels while it is open prevents the withdrawal', async () => {
    const s = await t.start({ config: { waitMs: 30 } });
    const { id } = await t.listing('Canon');
    const { run } = await s.service.runs.run(CLIENT, s.request('withdraw', id));
    await s.until(() => s.log('action').at(-1)?.step === 'withdraw');
    const opened = s.log('action').at(-1)!.seq;
    await s.until(() => s.log('action_result').at(-1)?.action === opened);
    expect(await s.service.runs.cancel(CLIENT, run)).toMatchObject({ effect: 'not_started', stoppedAt: { step: 'confirm', reason: 'cancelled' } });
    expect(await t.withdrawn()).toEqual([]);
  });

  it('what the page shows without having been loaded again proves nothing', async () => {
    const s = await t.start();
    const session = await s.open();
    // The configuration refuses an address like this one, which does not load the page again.
    s.service.config.sites[SITE]!.entries['my-listings'] = '/os-meus-anuncios#lista';
    const { id } = await t.listing('Canon');
    await t.inEveryPage(`addEventListener('popstate', (event) => event.stopImmediatePropagation(), true);
      addEventListener('DOMContentLoaded', () => document.querySelector('[data-confirm]')?.addEventListener('click', (event) => {
        event.stopImmediatePropagation();
        document.querySelector('dialog').close();
        const row = document.querySelector('[data-listing="${id}"]');
        row.querySelector('[data-status]').textContent = 'Removido';
        for (const button of row.querySelectorAll('button')) button.remove();
      }, true))`);
    expect(await s.operate('withdraw', id, {}, { session })).toMatchObject({ effect: 'unknown', stoppedAt: { step: 'proof', reason: 'unknown_outcome' } });
    expect(await t.withdrawn()).toEqual([]);
  });
});

describe('buttons and forms that do something else', () => {
  it.each(['read', 'write'])('a link used as a button is never clicked (%s)', async (mode) => {
    await present({ linkButtons: true });
    const s = await t.start();
    const session = await s.open({ mode });
    const { title } = await t.listing('Canon');
    await s.run([{ open: 'my-listings' }], { session });
    t.wire.clear();
    expect(await s.run([{ click: { role: 'link', name: 'Remover', within: `article:${title}` } }], { session })).toMatchObject({ stoppedAt: { acted: false } });
    expect(t.wire.inputs('mousePressed')).toEqual([]);
  });

  it('a site that saves each field by itself is not supported, and the client knows that it may have changed', async () => {
    await present({ autosave: true });
    const s = await t.start();
    const session = await s.open();
    const canon = await t.listing('Canon');
    // The price is not accepted, when the title has already been saved.
    await t.inEveryPage(`document.addEventListener('focusout', ({ target }) => { if (target.name === 'price') target.value = '10'; }, true)`);
    const values = valuesOf(canon, { title: 'Canon, com tampa', price: '71' });
    const result = await s.operate('edit', canon.id, values, { session }, { photoCount: canon.photoIds.length });
    expect(result).toMatchObject({ status: 'stopped', effect: 'unknown', stoppedAt: { step: 'fields.price', reason: 'unknown_outcome', detail: expect.stringContaining('is not supported') } });
    expect((await t.listing('Canon')).title).toBe(values.title);
  });

  it('nor does it seem untouched when the user arrives, and the price cannot change again', async () => {
    await present({ autosave: true });
    const source = new SimulatedInputSource();
    const s = await t.start({ options: { machine: { source, notice: new SimulatedNotice() } } });
    const canon = await t.listing('Canon');
    // The price is saved when the next field takes the focus.
    t.wire.onSend = ({ params }) => {
      if (params.type !== 'mouseReleased' || s.log('action').at(-1)?.step !== 'fields.condition') return;
      t.wire.onSend = null;
      source.emit();
    };
    const result = await s.operate('edit', canon.id, valuesOf(canon, { price: '71', condition: 'Novo' }), {}, { photoCount: canon.photoIds.length });
    expect(result).toMatchObject({ effect: 'unknown', stoppedAt: { step: 'fields.condition', reason: 'unknown_outcome' } });
    expect(s.log('presumed_write')).toMatchObject([{ write: { kind: 'edit', spends: ['price'] } }]);
    s.rest();
    const again = await t.listing('Canon');
    expect(again.priceCents).toBe(7100);
    expect(await s.operate('edit', canon.id, valuesOf(again, { price: '61' }), {}, { photoCount: canon.photoIds.length })).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'limit_reached' } });
  });

  it('a button that only closes a notice never submits a form, not even to look for a proof', async () => {
    const s = await t.start();
    const session = await s.open();
    const { id } = await t.listing('Canon');
    await t.inEveryPage(`addEventListener('DOMContentLoaded', () => {
      const form = Object.assign(document.createElement('form'), { method: 'post', action: '/api/anuncios/${id}/remover', innerHTML: '<button>Fechar</button>' });
      document.querySelector('main')?.prepend(form);
    })`);
    expect(await s.operate('withdraw', id, {}, { session })).toMatchObject({ ...STOPPED, stoppedAt: { step: 'listings', reason: 'forbidden' } });
    expect(await t.withdrawn()).toEqual([]);
  });

  // Even `Shift+Enter` sends in these. `first` is what the site does with the text that it has just sent.
  it.each([
    ['takes it out of the field', 'event.preventDefault(); field.value = "";', false, 'fields.text'],
    ['leaves it there until the user arrives', '', true, 'fields.text'],
    ['leaves it there, and the whole text is sent as well', '', false, 'proof'],
  ])('a line break that sends the first part is not denied when the site %s', async (_, first, isInterrupted, step) => {
    const source = new SimulatedInputSource();
    const s = await t.start({ options: { machine: { source, notice: new SimulatedNotice() } } });
    const session = await s.open();
    const { id, approval } = await t.receive(s);
    const before = (await t.conversation(id)).length;
    await t.inEveryPage(`document.addEventListener('keydown', (event) => {
      const field = event.target;
      if (event.key !== 'Enter' || field.name !== 'text') return;
      fetch(field.form.dataset.action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: field.value }) });
      ${first}
    }, true)`);
    const { store } = s.service.runs as unknown as { store: Store };
    let atBreak: unknown;
    t.wire.onSend = ({ params }) => {
      if (params.type !== 'keyDown') return;
      if (params.key === 'Enter') atBreak = store.findEffect(CLIENT, 'broken')?.state;
      if (isInterrupted && params.text === 'z') source.emit();
    };
    const text = 'Olá\nPode ser às dez';
    expect(await s.operate('message', id, { text }, { session, key: 'broken' }, approval)).toMatchObject({ effect: 'unknown', stoppedAt: { step, reason: 'unknown_outcome', acted: true } });
    // Recorded before the key, in case the process dies there.
    expect(atBreak).toBe('unknown');
    // The click has announced the other one.
    if (step !== 'proof') expect(s.log('presumed_write')).toMatchObject([{ write: { kind: 'message', object: id } }]);
    expect((await t.conversation(id)).slice(before).map((message) => message.text)).toEqual(step === 'proof' ? ['Olá', text] : ['Olá']);
  });

  it('a publication is not done, now or later, when a line break has published something else', async () => {
    const s = await t.start();
    const session = await s.open();
    const before = await t.listings();
    await t.inEveryPage(`document.addEventListener('keydown', ({ key, target }) => {
      if (key !== 'Enter' || target.name !== 'description') return;
      const listing = { title: 'Another', description: target.value, priceCents: 4500, category: 'Áudio', condition: 'Muito bom', shipping: true, acceptsOffers: false, pickup: false, photoIds: ['${before[0]!.photoIds[0]}'] };
      fetch('/api/anuncios', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(listing) });
    }, true)`);
    const unproved = { effect: 'unknown', stoppedAt: { step: 'proof', reason: 'unknown_outcome' } };
    expect(await s.operate('publish', 'u12', VALUES, { session, key: 'twice' })).toMatchObject(unproved);
    expect(await t.listings()).toHaveLength(before.length + 2);
    await s.service.runs.closeSession(CLIENT, session);
    s.rest();
    expect(await s.verify('twice')).toMatchObject(unproved);
  });

  it('a form that leads to another site through the base of its document is never sent', async () => {
    const other = await servePages(() => '');
    const { operations } = siteConfig();
    operations!.message!.form.submit.to = '/api/mensagens/{object}';
    const s = await t.start({ site: { operations } });
    const session = await s.open();
    const { id, approval } = await t.receive(s);
    await t.inEveryPage(`addEventListener('DOMContentLoaded', () => {
      const form = document.querySelector('form[data-js=message-form]');
      if (!form) return;
      document.head.prepend(Object.assign(document.createElement('base'), { href: 'http://127.0.0.1:${other.port}/' }));
      const plain = form.cloneNode(true);
      plain.removeAttribute('data-js');
      plain.method = 'post';
      plain.setAttribute('action', '/api/mensagens/${id}');
      form.replaceWith(plain);
    })`);
    expect(await s.operate('message', id, { text: 'Olá' }, { session }, approval)).toMatchObject({ ...STOPPED, stoppedAt: { step: 'submit', reason: 'forbidden' } });
    expect(other.hits).toEqual([]);
    other.close();
  });

  it('a text that does not fit in the time of the session is never started', async () => {
    const s = await t.start();
    // About 16 minutes, when the session has been open for 10.
    const description = 'Bom estado. '.repeat(400);
    const session = await s.open();
    s.clock.advance(60_000);
    for (let minute = 0; minute < 9; minute += 1) {
      await s.service.runs.describeSession(CLIENT, session);
      s.clock.advance(60_000);
    }
    const canon = await t.listing('Canon');
    expect(await s.operate('edit', canon.id, valuesOf(canon, { description }), { session }, { photoCount: canon.photoIds.length })).toMatchObject({ ...STOPPED, stoppedAt: { reason: 'limit_reached' } });
    expect(t.wire.inputs('keyDown')).toEqual([]);
  });

  it('a draft that the site puts back is not part of the approval', async () => {
    await present({ restoreDrafts: true });
    const s = await t.start();
    const session = await s.open();
    await s.run([{ open: 'new-listing' }], { session });
    // The user had started another listing.
    await t.inPage(`{ const one = document.querySelector('[name=title]'); one.value = 'Outro artigo'; one.dispatchEvent(new Event('input', { bubbles: true })); one.dispatchEvent(new Event('change', { bubbles: true })); }`);
    expect(await s.operate('publish', 'u12', VALUES, { session })).toMatchObject({ ...STOPPED, stoppedAt: { reason: 'unsupported', detail: expect.stringContaining('title') } });
    expect((await t.market.counts()).publish).toBe(0);
  });

  it('a prohibition prevails over the declaration', async () => {
    const { rules = [] } = siteConfig();
    const s = await t.start({ site: { rules: [...rules, { role: 'button', name: 'Publicar', class: 'forbidden' }] } });
    expect(await s.operate('publish', 'u12', VALUES)).toMatchObject({ ...STOPPED, stoppedAt: { step: 'submit', reason: 'forbidden' } });
    expect((await t.market.counts()).publish).toBe(0);
  });
});
