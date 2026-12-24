import { ancestors, isDisabled, isNativeSelect, isPresented, nativeOptions, textOf, valueOf, type Page, type PageNode } from './model.ts';
import { ACTIONABLE, CHECKABLE, EDITABLE } from './roles.ts';
import type { References } from './target.ts';
import { CHARACTERS_PER_TOKEN, normalize, quoted, shownUrl } from './text.ts';

export interface OutlineOptions {
  scope?: PageNode | undefined;
  onlyInteractive?: boolean | undefined;
  /** Only what helps to choose another target after an error: controls that are not links, titles and alerts. */
  brief?: boolean | undefined;
  maxTokens?: number | undefined;
}

export const DEFAULT_MAX_TOKENS = 1500;
const LONG_LIST = 8;
const LIST_HEAD = 3;

/** Structure worth a line even without a label. */
const LANDMARKS = new Set(['main', 'dialog', 'alertdialog', 'alert', 'status', 'article', 'form', 'table', 'row', 'list', 'listbox', 'tablist', 'radiogroup', 'Iframe']);
/** Structure worth a line only when it has a label. */
const NAMED = new Set(['region', 'navigation', 'complementary', 'group', 'search', 'figure', 'toolbar', 'menu', 'tree', 'grid', 'feed', 'tabpanel', 'img']);
/** Each one is about something or someone else. */
const ROWS = new Set(['article', 'listitem', 'row', 'option', 'link']);
/** Structure that carries its label in its content. */
const SELF_LABELLED = new Set(['heading', 'button', 'link', 'tab', 'menuitem', 'option', 'cell', 'columnheader', 'rowheader', 'gridcell']);

function flags(node: PageNode): string {
  const { states } = node;
  const list = [
    isDisabled(node) && 'disabled',
    states.readonly === true && 'read-only',
    CHECKABLE.has(node.role) && (valueOf(node) === 'true' ? 'ligado' : 'desligado'),
    node.role === 'option' && (states.selected === true || node.dom?.selected) && 'escolhido',
    states.expanded === true && 'expanded',
    node.dom?.secret && 'oculto',
  ].filter(Boolean);
  return list.length > 0 ? ` (${list.join(', ')})` : '';
}

/**
 * A compact text view of the page, or of one element: titles, visible text and controls.
 * Whatever the page wrote comes between quotes, and nothing else does.
 */
export function outline(page: Page, references: References, options: OutlineOptions = {}): string {
  const { scope = page.root, brief = false, onlyInteractive = brief, maxTokens = DEFAULT_MAX_TOKENS } = options;
  const lines: string[] = [];

  const visit = (node: PageNode, depth: number, said: string) => {
    if (node.role === 'InlineTextBox' || node.role === 'LineBreak' || node.role === 'ListMarker' || !isPresented(node)) return;
    const put = (text: string) => lines.push(`${'  '.repeat(depth)}${text}`);
    const { role } = node;
    const inside = (nextDepth: number, label: string) => {
      for (const child of node.children) visit(child, nextDepth, label);
    };

    if (brief && role === 'link') return;
    if (ACTIONABLE.has(role) && role !== 'LabelText' && role !== 'listbox') {
      const value = valueOf(node);
      const shown = (EDITABLE.has(role) || role === 'slider') && !node.dom?.secret ? ` = ${quoted(value, 120)}` : '';
      put(`${references.of(page, node)} ${role} ${quoted(node.name || textOf(node), 100)}${node.states.required === true ? '*' : ''}${shown}${flags(node)}`);
      if (isNativeSelect(node) && node === scope) for (const option of nativeOptions(node)) lines.push(`${'  '.repeat(depth + 1)}option ${quoted(option.name, 100)}${flags(option)}`);
      return;
    }
    if (role === 'StaticText' || role === 'paragraph' || role === 'LabelText' || role === 'Legend') {
      if (node.children.some(containsControl)) return inside(depth, said);
      const text = textOf(node);
      if (!onlyInteractive && text && normalize(text) !== normalize(said) && !labelsControl(node, text)) put(quoted(text, 300));
      return;
    }
    if (role === 'heading') {
      if (!onlyInteractive || (brief && ![...ancestors(node)].some((a) => ROWS.has(a.role)))) put(`heading ${quoted(node.name || textOf(node))}`);
      for (const child of node.children) if (child.role !== 'StaticText') visit(child, depth + 1, node.name);
      return;
    }
    if (role === 'list' || role === 'listbox' || role === 'feed' || role === 'table') {
      const items = node.children.filter(isPresented);
      if (items.length > LONG_LIST && node !== scope) {
        put(`${role}${node.name ? ` ${quoted(node.name)}` : ''} (${items.length} items, ${references.of(page, node)} to expand)`);
        for (const child of items.slice(0, LIST_HEAD)) visit(child, depth + 1, node.name);
        return;
      }
    }
    if (role === 'alert' || role === 'status') {
      const text = textOf(node);
      if (text) put(`${references.of(page, node)} ${role}: ${quoted(text, 300)}`);
      for (const child of node.children) if (containsControl(child)) visit(child, depth + 1, text);
      return;
    }
    const own = (LANDMARKS.has(role) || (NAMED.has(role) && node.name !== '')) && !(role === 'img' && onlyInteractive);
    if (!own || (onlyInteractive && !containsControl(node))) return inside(depth, said);
    // The name of a row is usually its own heading.
    const isPrivate = brief && ROWS.has(role);
    const named = node.name && !isPrivate && !SELF_LABELLED.has(role) && !firstHeadingIs(node, node.name) ? ` ${quoted(node.name, 100)}` : '';
    put(`${role}${named}${page.unread.includes(node) ? ' (from another origin, not read)' : ''}`);
    inside(depth + 1, node.name);
  };

  if (scope === page.root) for (const child of scope.children) visit(child, 0, '');
  else visit(scope, 0, '');

  const budget = maxTokens * CHARACTERS_PER_TOKEN;
  const header = `${quoted(page.title, Math.min(100, Math.floor(budget * 0.2)))}  ${shownUrl(page.url, Math.min(200, Math.floor(budget * 0.35)))}`;
  const sizes = lines.map((line) => line.length + 1);
  let left = budget - header.length;
  const all = sizes.reduce((a, b) => a + b, 0) <= left;
  // The notice of what is missing also counts.
  if (!all) left -= 50;
  const kept = all ? lines : lines.slice(0, sizes.findIndex((_, i) => sizes.slice(0, i + 1).reduce((a, b) => a + b, 0) > left));
  if (!all) kept.push(`… ${lines.length - kept.length} more lines; use scope or maxTokens`);
  return [header, ...kept].join('\n');
}

function containsControl(node: PageNode): boolean {
  return (ACTIONABLE.has(node.role) && node.role !== 'LabelText') || node.children.some(containsControl);
}

/** A label is already printed with its control. */
function labelsControl(node: PageNode, text: string): boolean {
  if (node.role === 'LabelText' || node.parent?.role === 'LabelText' || node.role === 'Legend' || node.parent?.role === 'Legend') return true;
  const siblings = (node.parent?.role === 'generic' ? [node, node.parent] : [node]).flatMap((n) => n.parent?.children ?? []);
  return siblings.some((other) => other !== node && ACTIONABLE.has(other.role) && normalize(other.name) === normalize(text));
}

function firstHeadingIs(node: PageNode, name: string): boolean {
  const search = (current: PageNode): PageNode | undefined => {
    if (current.role === 'heading') return current;
    for (const child of current.children) {
      const found = search(child);
      if (found) return found;
    }
    return undefined;
  };
  return normalize(search(node)?.name ?? '') === normalize(name);
}

const plain = (line: string) => line.trim().replace(/^@e\d+ /, '');
const bodyOf = (text: string) => text.split('\n').slice(1).filter((line) => !line.startsWith('… '));

/** Lines that appeared or disappeared between two outlines, ignoring references and indentation. */
export function changes(before: string, after: string, limit = 12): string {
  const [old, current] = [bodyOf(before), bodyOf(after)];
  const [oldSet, currentSet] = [new Set(old.map(plain)), new Set(current.map(plain))];
  const lines = [
    ...current.filter((line) => !oldSet.has(plain(line))).map((line) => `+ ${line.trim()}`),
    ...old.filter((line) => !currentSet.has(plain(line))).map((line) => `- ${plain(line)}`),
  ];
  return [...lines.slice(0, limit), ...(lines.length > limit ? [`… ${lines.length - limit} more`] : [])].join('\n');
}
