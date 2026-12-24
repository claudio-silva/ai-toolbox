import { StopError } from '../errors.ts';
import { valueOf, type Page } from './model.ts';
import { urlMatches } from './pattern.ts';
import { CHECKABLE, EDITABLE } from './roles.ts';
import { cssOf, describeTarget, findAll, findOne, mayBeUnread, UNREAD, type References, type Target } from './target.ts';
import { quoted, shownUrl } from './text.ts';

/** What `expect` and `wait` accept. */
export type Condition =
  | { visible: Target }
  | { gone: Target }
  | { url: string }
  | { value: readonly { target: Target; value: string }[] }
  | { count: { target: Target; min?: number | undefined; max?: number | undefined } }
  | { any: readonly Condition[] }
  | { all: readonly Condition[] };

export interface Evaluation {
  ok: boolean;
  /** What was found, for the message of a failed check. */
  observed: string;
  /** Nobody can tell whether it is true, because of a zone that is not read or of a secret field. */
  unknown?: boolean;
}

export function cssInCondition(condition: Condition): string[] {
  if ('visible' in condition) return cssOf(condition.visible);
  if ('gone' in condition) return cssOf(condition.gone);
  if ('count' in condition) return cssOf(condition.count.target);
  if ('value' in condition) return condition.value.flatMap((v) => cssOf(v.target));
  if ('any' in condition) return condition.any.flatMap(cssInCondition);
  if ('all' in condition) return condition.all.flatMap(cssInCondition);
  return [];
}

/** Evaluates a condition, with all its parts, against a single reading of the page. */
export function evaluate(page: Page, condition: Condition, references: References): Evaluation {
  if ('visible' in condition) {
    const ok = findAll(page, condition.visible, references).length > 0;
    const unknown = !ok && mayBeUnread(page, condition.visible, references);
    return { ok, unknown, observed: `${describeTarget(condition.visible)}: ${ok ? 'visible' : unknown ? UNREAD : 'absent'}` };
  }
  if ('gone' in condition) {
    const isAbsent = findAll(page, condition.gone, references).length === 0;
    const unknown = isAbsent && mayBeUnread(page, condition.gone, references);
    return { ok: isAbsent && !unknown, unknown, observed: `${describeTarget(condition.gone)}: ${unknown ? UNREAD : isAbsent ? 'absent' : 'still visible'}` };
  }
  if ('url' in condition) return { ok: urlMatches(condition.url, page.url), observed: `url: ${shownUrl(page.url)}, expected ${condition.url}` };
  if ('count' in condition) {
    const { target, min, max } = condition.count;
    const count = findAll(page, target, references).length;
    const expected = [min === undefined ? '' : `>= ${min}`, max === undefined ? '' : `<= ${max}`].filter(Boolean).join(' and ');
    const isPartial = mayBeUnread(page, target, references);
    // More of them could only change the answer in these cases.
    const unknown = isPartial && count <= (max ?? Infinity) && (max !== undefined || count < (min ?? 0));
    return { ok: !unknown && count >= (min ?? 0) && count <= (max ?? Infinity), unknown, observed: `count ${describeTarget(target)}: ${count}, expected ${expected}${unknown ? `; ${UNREAD}` : ''}` };
  }
  if ('value' in condition) {
    let unknown = false;
    const failed = condition.value.flatMap(({ target, value }) => {
      if (mayBeUnread(page, target, references) && findAll(page, target, references).length === 0) {
        unknown = true;
        return [`${describeTarget(target)}: ${UNREAD}`];
      }
      try {
        const node = findOne(page, target, references, isControl);
        if (node.dom?.secret) {
          unknown = true;
          return [`${describeTarget(target)}: the content of this field is not read`];
        }
        const actual = valueOf(node);
        return actual === value ? [] : [`${describeTarget(target)}: ${quoted(actual, 80)}, expected ${quoted(value, 80)}`];
      } catch (error) {
        if (error instanceof StopError && error.reason === 'not_found') return [`${describeTarget(target)}: absent`];
        throw error;
      }
    });
    return { ok: failed.length === 0, unknown, observed: failed.join('; ') };
  }
  const parts = ('all' in condition ? condition.all : condition.any).map((part) => evaluate(page, part, references));
  const ok = 'all' in condition ? parts.every((part) => part.ok) : parts.some((part) => part.ok);
  // With `all`, one part that is certainly false is enough.
  const unknown = !ok && ('all' in condition ? parts.every((part) => part.ok || part.unknown) : parts.some((part) => part.unknown));
  return { ok, unknown, observed: parts.filter((part) => !part.ok).map((part) => part.observed).join('; ') };
}

function isControl(node: { role: string }): boolean {
  return EDITABLE.has(node.role) || CHECKABLE.has(node.role) || node.role === 'listbox' || node.role === 'slider';
}
