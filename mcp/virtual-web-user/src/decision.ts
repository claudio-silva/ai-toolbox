import type { Verdict } from './classify.ts';
import type { DomNode, Page, PageNode } from './page/model.ts';
import { contextOf, sameContext } from './page/target.ts';
import { activatedBy } from './page/native.ts';

/**
 * What a step decided to act on and why. It is made when the target is found and again, from a new reading, when
 * the pointer is already there: the button is only pressed if both are the same.
 */
export interface Decision {
  page: Page;
  node: PageNode;
  verdict: Verdict;
  /** Whatever else must not change meanwhile, such as what is written in the action log. */
  also?: unknown;
}

/** Attributes that say what an element does. Those about its appearance may change when the pointer arrives. */
const MEANING = ['id', 'name', 'value', 'type', 'for', 'form', 'formaction', 'formmethod', 'formtarget', 'href', 'target'];

/** Data attributes count when they carry an identifier, which in practice has a digit; `data-state="open"` does not. */
function meaningOf(dom: DomNode | null): Record<string, string | undefined> {
  if (!dom) return {};
  const data = Object.entries(dom.attributes).filter(([name, value]) => name.startsWith('data-') && /\d/.test(value));
  return { ...Object.fromEntries(MEANING.map((name) => [name, dom.attributes[name]])), ...Object.fromEntries(data) };
}

const partsOf = ({ page, node }: Decision) => [node.dom, node.dom && activatedBy(page, node.dom)] as const;
const withoutHash = (url: string) => url.split('#', 1)[0];

export function sameDecision(first: Decision, now: Decision): boolean {
  if (first.page.document !== now.page.document || withoutHash(first.page.url) !== withoutHash(now.page.url)) return false;
  if (first.node.id !== now.node.id || !sameContext(contextOf(first.node), contextOf(now.node))) return false;
  const [before, after] = [partsOf(first), partsOf(now)];
  const keepsMeaning = before.every((dom, index) => {
    const current = after[index]!;
    return dom?.id === current?.id && Object.entries(meaningOf(dom)).every(([name, value]) => current?.attributes[name] === value);
  });
  return keepsMeaning && JSON.stringify([first.verdict, first.also]) === JSON.stringify([now.verdict, now.also]);
}
