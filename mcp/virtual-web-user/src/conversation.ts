import type { Identified, Operations } from './config.ts';
import { StopError } from './errors.ts';
import { isInside, linesOf, textOf, type Page, type PageNode } from './page/model.ts';
import { cssOf, findAll, findOne, mayBeUnread, parseSelector, UNREAD, type References, type Target } from './page/target.ts';
import { collapse, sameText, withoutReferences } from './page/text.ts';

type Declaration = NonNullable<Operations['message']>;

/** A message of a page, as the declaration of the site finds it. */
export interface MessageNode {
  /** What the authorization of an answer calls `lastMessage`. */
  id: string;
  isOwn: boolean;
  text: PageNode;
}

/** What a reading returns. Everything in it was written by the site or by other people. */
export interface Conversation {
  object: string;
  /** How many messages that the page shows, all before these, were left out. */
  omitted: number;
  /** In the order of the page. `cut` marks a text that continues. */
  messages: { id: string; own: boolean; text: string; cut: boolean }[];
}

const MAX_MESSAGES = 100;
const MAX_TEXT = 4000;
/** The longest identifier that an authorization can have. */
const MAX_ID = 200;

const targetOf = (target: string): Target => [parseSelector(target)];

/** Every message that the page shows. The operation and the reading share this, so an identifier means the same in both. */
export function messagesIn(page: Page, { item, id, own, text }: Declaration, references: References): MessageNode[] {
  const all = (target: string) => {
    if (mayBeUnread(page, targetOf(target), references)) throw new StopError('unsupported', UNREAD);
    return findAll(page, targetOf(target), references);
  };
  const mine = all(own);
  const messages = all(item).map((node): MessageNode => {
    const key = node.dom?.attributes[id];
    if (!key) throw new StopError('unsupported', 'a message of the conversation has no identifier');
    return { id: key, isOwn: mine.includes(node), text: findOne(page, targetOf(text), references, (inner) => isInside(inner, node)) };
  });
  if (new Set(messages.map((message) => message.id)).size !== messages.length) throw new StopError('ambiguous', 'there are repeated messages in the conversation');
  return messages;
}

export function showsAccount(page: Page, { at, is }: Operations['account'], references: References): boolean {
  return sameText(textOf(findOne(page, targetOf(at), references)), is);
}

/** The selectors that `showsAccount` and `readConversation` need in the reading of the page. */
export const conversationCss = ({ at }: Operations['account'], { object, item, own, text }: Declaration): string[] => [at, object.at, item, own, text].flatMap((target) => cssOf(targetOf(target)));

export function readConversation(page: Page, declared: Declaration, references: References): Conversation {
  const object = objectShown(page, declared.object, references);
  const all = messagesIn(page, declared, references);
  // It may still be loading. An empty answer would look like a conversation without messages.
  if (all.length === 0) throw new StopError('expect_failed', 'the page shows no messages');
  const last = all.slice(-MAX_MESSAGES);
  const messages = last.map(({ id, isOwn, text }) => {
    if (id.length > MAX_ID) throw new StopError('unsupported', 'the identifier of a message is too long for an authorization');
    const whole = linesOf(text).split('\n').map((line) => withoutReferences(line.replace(/\s+/gu, ' ').trim())).join('\n').trim();
    const cut = whole.length > MAX_TEXT;
    // Never half of a character.
    return { id, own: isOwn, text: cut ? whole.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, '') : whole, cut };
  });
  return { object, omitted: all.length - last.length, messages };
}

/** The identifier in the place of `{object}`. */
function objectShown(page: Page, { at, is }: Identified, references: References): string {
  const shown = collapse(textOf(findOne(page, targetOf(at), references)));
  const [before = '', after = ''] = is.split('{object}');
  const object = shown.slice(before.length, shown.length - after.length);
  if (object === '' || before + object + after !== shown) throw new StopError('expect_failed', 'the page does not identify the conversation');
  return object;
}
