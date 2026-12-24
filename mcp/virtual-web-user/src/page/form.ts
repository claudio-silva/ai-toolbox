import { descendants, nodeFor, textOf, valueOf, type DomNode, type Page, type PageNode } from './model.ts';
import { formOf, isEditingHost } from './native.ts';
import { CHECKABLE, EDITABLE } from './roles.ts';
import { oneLine, sameText } from './text.ts';

/** What a control of the page holds, with an identity that survives being drawn again. */
export interface FieldState {
  id: number;
  /** For messages. It never contains the value. */
  label: string;
  value: string;
  /** The number of its form, or 0. */
  form: number;
  /** The `name` of a control that people do not see, which only scripts change. */
  hidden: string | null;
}
export type FormState = ReadonlyMap<string, FieldState>;

const NOT_FIELDS = new Set(['submit', 'image', 'reset', 'button']);

/**
 * Everything on the page that a form could send, by its identity: the form, the kind of control, its name and its
 * position among those with the same one. The node is not part of it, because sites replace nodes at any moment.
 */
export function formState(page: Page): FormState {
  const forms = new Map<DomNode, number>();
  for (const dom of page.dom.values()) if (dom.tag === 'FORM') forms.set(dom, forms.size + 1);
  const seen = new Map<string, number>();
  const state = new Map<string, FieldState>();
  const note = (dom: DomNode, kind: string, value: string, label: string, hidden: string | null = null) => {
    const element = formOf(page, dom);
    const form = element ? forms.get(element)! : 0;
    // The label of some controls is their own value.
    const identity = JSON.stringify([form, kind, dom.attributes.name || (sameText(label, value) ? '' : label) || dom.attributes.id || '']);
    const position = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, position);
    state.set(`${identity}${position}`, { id: dom.id, label: oneLine(label || dom.attributes.name || kind, 60), value: dom.secret ? (dom.secret.filled ? 'filled' : '') : value.replaceAll('\r\n', '\n'), form, hidden });
  };
  for (const dom of page.dom.values()) {
    const node = page.byId.get(dom.id);
    const label = node?.name ?? '';
    const type = dom.attributes.type?.toLowerCase() ?? '';
    if (dom.tag === 'INPUT') {
      if (type === 'checkbox') note(dom, type, String(dom.checked), label);
      else if (type === 'radio') note(dom, `radio ${dom.attributes.value ?? ''}`, String(dom.checked), label);
      else if (type === 'hidden') note(dom, type, dom.value ?? dom.attributes.value ?? '', '', dom.attributes.name ?? dom.attributes.id ?? '');
      else if (type !== 'file' && !NOT_FIELDS.has(type)) note(dom, 'text', dom.value ?? dom.attributes.value ?? '', label);
    } else if (dom.tag === 'TEXTAREA') note(dom, 'text', dom.value ?? '', label);
    else if (dom.tag === 'SELECT') {
      const chosen = [...optionsOf(dom)].filter((option) => option.selected);
      note(dom, 'select', chosen.map((option) => option.attributes.value ?? contentOf(option)).join('\n'), label);
    } else if (isEditingHost(dom)) note(dom, 'text', textOf(node ?? nodeFor(page, dom.id)!), label);
    else if (node) {
      const value = widgetValue(node);
      if (value !== null) note(dom, `widget ${node.role}`, value, label);
    }
  }
  return state;
}

function* optionsOf(dom: DomNode): Generator<DomNode> {
  for (const child of dom.children) {
    if (child.tag === 'OPTION') yield child;
    yield* optionsOf(child);
  }
}

const contentOf = (dom: DomNode): string => (dom.text + dom.children.map(contentOf).join('')).trim();

/** What a control made by the site holds, as far as its ARIA states tell; null when it holds nothing. */
function widgetValue(node: PageNode): string | null {
  if (CHECKABLE.has(node.role)) return valueOf(node);
  if (node.states.pressed !== undefined) return String(node.states.pressed);
  if (node.role === 'listbox') return [...descendants(node)].filter(({ role, states }) => role === 'option' && states.selected === true).map(({ name }) => name).join('\n');
  if (EDITABLE.has(node.role) || node.role === 'slider' || node.states.hasPopup === 'listbox') return valueOf(node);
  return null;
}

/** The form of an element, as a number that only depends on its position; 0 when it is in none. */
export function formNumber(page: Page, dom: DomNode | null): number {
  const form = dom && formOf(page, dom);
  return form ? [...page.dom.values()].filter(({ tag }) => tag === 'FORM').indexOf(form) + 1 : 0;
}
