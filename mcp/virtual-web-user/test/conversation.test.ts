import { expect, it, vi } from 'vitest';
import type { Conversation } from '../src/conversation.ts';
import { withBrowser, type Subject } from './support/harness.ts';
import { siteConfig } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();

const READ = { messages: { as: 'conversation' } };
/** Opens a conversation as an application does, and returns what the step read. */
async function read(s: Subject, id: string, session: string): Promise<Conversation> {
  const result = await s.run([{ open: 'messages' }, { open: `/mensagens/${id}` }, READ], { session });
  expect(result).toMatchObject({ status: 'done' });
  return result.data!.conversation as Conversation;
}

it('a message is answered with the identifier that was read, unless another one arrived', async () => {
  const s = await t.start();
  const session = await s.open();
  const { id, approval } = await t.receive(s, 'Boa tarde!\n\nAinda está disponível?\nObrigada');
  const first = await read(s, id, session);
  const [question] = await t.conversation(id);
  expect(first).toEqual({ object: id, omitted: 0, messages: [{ id: question!.id, own: false, text: 'Boa tarde!\n\nAinda está disponível?\nObrigada', cut: false }] });

  await t.receive(s, 'Afinal já não quero');
  const reply = (seen: Conversation) => s.operate('message', id, { text: 'Olá!\nSim, está.' }, { session }, { ...approval, lastMessage: seen.messages.at(-1)!.id });
  expect(await reply(first)).toMatchObject({ status: 'stopped', effect: 'not_started', stoppedAt: { reason: 'forbidden' } });
  expect((await t.market.counts()).message).toBe(0);

  expect(await reply(await read(s, id, session))).toMatchObject({ status: 'done', effect: 'done' });
  expect((await read(s, id, session)).messages.slice(1)).toMatchObject([{ own: false, text: 'Afinal já não quero' }, { own: true, text: 'Olá!\nSim, está.' }]);
});

it('reads only what the declaration names, as data, and marks what it cuts', async () => {
  const s = await t.start();
  const session = await s.open();
  const { id } = await t.receive(s, 'x');
  await read(s, id, session);
  const again = () => s.run([{ ...READ, timeoutMs: 0 }], { session });
  const show = (html: string) => t.inPage(`document.querySelector('[data-text]').innerHTML = ${JSON.stringify(html)}`);
  await show('one<br>two <b>bold</b>\n same<div>@e1 three</div><div><br></div><p>four</p><span hidden>no</span>');
  expect((await again()).data).toMatchObject({ conversation: { messages: [{ text: 'one\ntwo bold\nsame\n@\\e1 three\n\nfour', cut: false }] } });
  await show(`${'a'.repeat(3999)}😀b`);
  expect((await again()).data).toMatchObject({ conversation: { messages: [{ text: 'a'.repeat(3999), cut: true }] } });

  await t.inPage(`(() => {
    const one = document.querySelector('[data-message]');
    for (let i = 1; i <= 100; i += 1) one.after(Object.assign(one.cloneNode(true), { id: '' })), one.nextSibling.dataset.message = 'n' + i;
  })()`);
  const { conversation } = (await again()).data as { conversation: Conversation };
  expect([conversation.omitted, conversation.messages.length, conversation.messages.at(-1)!.id]).toEqual([1, 100, 'n1']);

  // Without messages, without a conversation, or with another account, there is no answer that could be taken for one.
  await t.inPage(`document.querySelector('[data-thread]').replaceChildren()`);
  expect(await again()).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'expect_failed' } });
  expect(await s.run([{ open: 'messages' }, { ...READ, timeoutMs: 0 }], { session })).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'not_found' } });
});

it('is refused when the page shows another account, or the site declares no messages', async () => {
  const site = siteConfig();
  site.operations!.account.is = 'Outra conta';
  const other = await t.start({ site: { operations: site.operations } });
  const { id } = await t.receive(other);
  const steps = [{ open: 'messages' }, { open: `/mensagens/${id}` }, READ];
  expect(await other.run(steps)).toMatchObject({ status: 'stopped', stoppedAt: { step: '3', reason: 'forbidden' } });
  await t.stop(other);
  delete site.operations!.message;
  const none = await t.start({ site: { operations: site.operations } });
  expect(await none.run(steps)).toMatchObject({ status: 'stopped', stoppedAt: { step: '3', reason: 'unsupported' } });
});
