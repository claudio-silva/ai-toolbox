import { StopError } from '../errors.ts';
import { ancestors, descendants, hasText, isPresented, nodeFor, textOf, valueOf, type Page, type PageNode } from './model.ts';
import { isAriaRole, TEXTUAL } from './roles.ts';
import { quoted, sameText, similarity } from './text.ts';

/** One way of pointing at an element. */
export interface Selector {
  role?: string | undefined;
  name?: string | undefined;
  text?: string | undefined;
  css?: string | undefined;
  ref?: string | undefined;
  within?: Target | undefined;
}
/** Alternatives. */
export type Target = readonly Selector[];

export function parseSelector(input: string): Selector {
  const text = input.trim();
  if (/^@e\d+$/.test(text)) return { ref: text };
  const colon = text.indexOf(':');
  const prefix = text.slice(0, Math.max(0, colon));
  const rest = text.slice(colon + 1).trim();
  if (prefix === 'css') return { css: rest };
  if (prefix === 'text') return { text: rest };
  if (isAriaRole(prefix)) return { role: prefix === 'image' ? 'img' : prefix, name: rest };
  // A bare role, as in `{ "gone": "alert" }`. A label that is also a role name needs the object form.
  if (isAriaRole(text)) return { role: text };
  return { name: text };
}

/** Selectors used by a target, to be evaluated together with the page they refer to. */
export function cssOf(target: Target): string[] {
  return target.flatMap((s) => [...(s.css === undefined ? [] : [s.css]), ...(s.within ? cssOf(s.within) : [])]);
}

export function describeTarget(target: Target): string {
  return target
    .map((s) => {
      const own = s.ref ?? (s.css !== undefined ? `css:${s.css}` : [s.role, s.name ?? (s.text === undefined ? undefined : `text:${s.text}`)].filter(Boolean).join(':'));
      return s.within ? `${own} in ${describeTarget(s.within)}` : own;
    })
    .join(' | ');
}

/**
 * Numbered references to elements that were shown to the client. Numbers are never reused, not even by another
 * session, so an old reference can only be unknown or refer to the element it was created for.
 */
export class References {
  private readonly allocate: () => number;
  private readonly entries = new Map<string, { document: string; id: number; mark: string }>();
  private readonly known = new Map<string, string>();

  constructor(allocate: () => number) {
    this.allocate = allocate;
  }

  of(page: Page, node: PageNode): string {
    const mark = fingerprint(node);
    const key = JSON.stringify([page.document, node.id, mark]);
    let ref = this.known.get(key);
    if (!ref) {
      ref = `@e${this.allocate()}`;
      this.known.set(key, ref);
      this.entries.set(ref, { document: page.document, id: node.id, mark });
    }
    return ref;
  }

  resolve(page: Page, ref: string): PageNode {
    const entry = this.entries.get(ref);
    const node = entry && entry.document === page.document ? page.byId.get(entry.id) : undefined;
    if (!node || fingerprint(node) !== entry?.mark) throw new StopError('stale_ref', `${ref} no longer exists on this page; read it again`);
    return node;
  }
}

const ROWS = new Set(['article', 'listitem', 'row', 'option']);

export interface Context {
  role: string;
  /** Empty in a combobox, where it may be the value. */
  name: string;
  row: string | null;
  /** The headings and links of the row, with their addresses. */
  marks: string[];
}

/**
 * What identifies an element besides its node: its label and the headings and links of its row. Some sites
 * reuse the node of a removed row for the next one.
 */
export function contextOf(node: PageNode): Context {
  const row = ROWS.has(node.role) ? node : [...ancestors(node)].find((a) => ROWS.has(a.role));
  const marks = row ? [...descendants(row)].filter((d) => d.role === 'heading' || d.role === 'link').map((d) => `${d.name}|${String(d.states.url ?? '')}`) : [];
  return { role: node.role, name: node.role === 'combobox' ? '' : node.name, row: row?.name ?? null, marks };
}

/** A row may show more actions when the pointer arrives, but nothing that identified it may be missing. */
export function sameContext(before: Context, now: Context): boolean {
  return before.role === now.role && before.name === now.name && before.row === now.row && before.marks.every((mark) => now.marks.includes(mark));
}

const fingerprint = (node: PageNode) => JSON.stringify(contextOf(node));

/** Every element that matches a target and is shown or can be scrolled to, without repetitions. */
export function findAll(page: Page, target: Target, references: References): PageNode[] {
  const found = new Map<number, PageNode>();
  for (const selector of target) {
    if (selector.ref !== undefined) {
      const node = references.resolve(page, selector.ref);
      if (isPresented(node)) found.set(node.id, node);
      continue;
    }
    let scope: Iterable<PageNode> = page.nodes;
    let container: PageNode | null = null;
    if (selector.within) {
      const containers = findAll(page, selector.within, references);
      if (containers.length > 1) throw ambiguous(page, selector.within, containers, references);
      if (containers.length === 0) continue;
      container = containers[0]!;
      scope = descendants(container);
    }
    for (const node of candidates(page, selector, scope, container)) if (isPresented(node)) found.set(node.id, node);
  }
  return [...found.values()];
}

function* candidates(page: Page, selector: Selector, scope: Iterable<PageNode>, container: PageNode | null): Generator<PageNode> {
  if (selector.css !== undefined) {
    const found = page.css.get(selector.css);
    // An absent answer would look like an absent element.
    if (!found) throw new Error('a CSS selector was not evaluated in this reading');
    for (const id of found) {
      const node = nodeFor(page, id);
      if (node && (!container || node === container || [...ancestors(node)].includes(container)) && matches(node, selector)) yield node;
    }
    return;
  }
  for (const node of scope) {
    if (selector.text !== undefined && selector.role === undefined && selector.name === undefined) {
      // The innermost element with that text, and not everything that contains it.
      if (hasText(node, selector.text) && node.role !== 'StaticText' && !node.children.some((c) => c.role !== 'StaticText' && hasText(c, selector.text!))) yield node;
      continue;
    }
    if (selector.role === undefined && TEXTUAL.has(node.role)) continue;
    if (matches(node, selector)) yield node;
  }
}

function matches(node: PageNode, selector: Selector): boolean {
  if (selector.role !== undefined && node.role !== selector.role) return false;
  if (selector.name !== undefined && !sameText(node.name, selector.name)) return false;
  if (selector.text !== undefined && !hasText(node, selector.text)) return false;
  return true;
}

/** Whether the page has a zone that is not read where the target could be, so that not finding it proves nothing. */
export function mayBeUnread(page: Page, target: Target, references: References): boolean {
  if (page.unread.length === 0) return false;
  return target.some(({ ref, within }) => {
    if (ref !== undefined) return false;
    if (!within) return true;
    const [container] = findAll(page, within, references);
    return container ? page.unread.some((zone) => zone === container || [...ancestors(zone)].includes(container)) : mayBeUnread(page, within, references);
  });
}

export const UNREAD = 'the page has an area from another origin, which is not read';

/** The only element that matches, or the reason why there is not exactly one. */
export function findOne(page: Page, target: Target, references: References, accepts: (node: PageNode) => boolean = () => true): PageNode {
  const all = findAll(page, target, references);
  const found = all.filter(accepts);
  if (found.length > 1) throw ambiguous(page, target, found, references);
  if (found[0]) return found[0];
  if (all.length > 0) throw new StopError('unsupported', { detail: `${describeTarget(target)} is not an element that this step accepts`, candidates: all.slice(0, 5).map((n) => describe(page, n, references)) });
  const suggestions = suggest(page, target, references);
  if (mayBeUnread(page, target, references)) throw new StopError('unsupported', { detail: `${describeTarget(target)} was not found, but ${UNREAD}`, suggestions });
  throw new StopError('not_found', { detail: `${describeTarget(target)} does not exist on the page`, suggestions });
}

function ambiguous(page: Page, target: Target, found: PageNode[], references: References): StopError {
  return new StopError('ambiguous', {
    detail: `${describeTarget(target)} corresponde a ${found.length} elementos`,
    candidates: found.slice(0, 8).map((node) => describe(page, node, references)),
  });
}

/** `button "Editar"`, for messages. */
export function called(node: PageNode): string {
  const label = node.name || textOf(node);
  return label ? `${node.role} ${quoted(label, 80)}` : node.role;
}

/** `@e5 button "Editar", in article "Behringer UMC202HD"`. */
export function describe(page: Page, node: PageNode, references: References): string {
  const row = [...ancestors(node)].find((a) => a.name && (ROWS.has(a.role) || a.role === 'region' || a.role === 'dialog' || a.role === 'complementary'));
  return `${references.of(page, node)} ${called(node)}${row ? `, in ${row.role} ${quoted(row.name, 60)}` : ''}`;
}

function suggest(page: Page, target: Target, references: References): string[] {
  const wanted = target.map((s) => s.name ?? s.text).filter((label) => label !== undefined);
  const scored = page.nodes
    .filter((node) => node.name && !TEXTUAL.has(node.role) && isPresented(node))
    .map((node) => ({ node, score: Math.max(0, ...wanted.map((label) => similarity(node.name, label))) }))
    .filter(({ score }) => score >= 0.4);
  return scored
    .toSorted((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ node }) => describe(page, node, references));
}

/** Exact and partial matches, for the `find` step. Partial matches are never used to act. */
export function search(page: Page, target: Target, references: References, limit = 20): string[] {
  const exact = findAll(page, target, references);
  const partial = target.flatMap((selector) => {
    const label = selector.name ?? selector.text;
    if (label === undefined || selector.css !== undefined) return [];
    // The same place as the exact ones, which has already been confirmed to be only one.
    const container = selector.within && findAll(page, selector.within, references)[0];
    if (selector.within && !container) return [];
    return [...(container ? descendants(container) : page.nodes)].filter(
      (node) =>
        !exact.includes(node) &&
        node.name &&
        !TEXTUAL.has(node.role) &&
        (selector.role === undefined || node.role === selector.role) &&
        similarity(node.name, label) >= 0.5 &&
        isPresented(node),
    );
  });
  const line = (node: PageNode, note: string) => {
    const value = node.name && valueOf(node) !== node.name && valueOf(node) ? ` = ${quoted(valueOf(node), 60)}` : '';
    return `${describe(page, node, references)}${value}${note}`;
  };
  const lines = [...exact.map((node) => line(node, '')), ...[...new Set(partial)].map((node) => line(node, ' (partial)'))].slice(0, limit);
  return exact.length === 0 && mayBeUnread(page, target, references) ? [...lines, UNREAD] : lines;
}
