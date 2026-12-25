import type { AxNode, DocumentSnapshot, RawPage, Rect, Viewport } from '../protocol.ts';
import { addressIn, isEditingHost, labelsOf } from './native.ts';
import { CHECKABLE, EDITABLE, fromChrome } from './roles.ts';
import { normalize } from './text.ts';

/** The document of an element: the page, or a frame inside it. */
export interface DocumentInfo {
  url: string;
  /** What its relative addresses start from. */
  base: string;
  /** Where its links and forms open when they do not state it. */
  target: string | undefined;
}

export interface DomNode {
  id: number;
  document: DocumentInfo;
  /** Upper-case tag name, or `#text`. */
  tag: string;
  attributes: Record<string, string>;
  parent: DomNode | null;
  children: DomNode[];
  text: string;
  /** Position in the document, or null when nothing is laid out. */
  box: Rect | null;
  visible: boolean;
  scrollable: boolean;
  /** Live value of an input or textarea; the `value` attribute may be the initial one. */
  value: string | null;
  checked: boolean;
  selected: boolean;
  /** How much of it shows, from 0 to 1, with everything around it. */
  opacity: number;
  /** Its CSS `display`, or null when nothing is laid out. */
  display: string | null;
  /** Line breaks inside its text are shown as such, and not as spaces. */
  keepsBreaks: boolean;
  /** A password, a code or a card: what it holds is removed while the model is built, so nothing can use or show it. */
  secret: { filled: boolean } | null;
}

export interface PageNode {
  /** Chrome's backend node id: stable while the element exists. */
  id: number;
  role: string;
  name: string;
  axValue: string | null;
  states: Record<string, unknown>;
  parent: PageNode | null;
  children: PageNode[];
  dom: DomNode | null;
}

/** The page at one moment: the accessibility tree joined with the live values and positions of the DOM. */
export interface Page {
  url: string;
  title: string;
  document: string;
  root: PageNode;
  /** In document order. */
  nodes: PageNode[];
  byId: Map<number, PageNode>;
  dom: Map<number, DomNode>;
  css: Map<string, number[]>;
  viewport: Viewport;
  /** Frames of other origins that people see. What is in them is not known, so an absence is not certain. */
  unread: PageNode[];
  /** Everything in sight that comes from another document and was not read, whatever its size or origin. A picture would show it. */
  opaque: number[];
}

/** Below this, an element is taken as invisible. */
const MIN_OPACITY = 0.05;

function buildDom(document: DocumentSnapshot, strings: string[], into: Map<number, DomNode>, around: number): void {
  const { nodes, layout } = document;
  const string = (index: number | undefined) => (index === undefined || index < 0 ? '' : (strings[index] ?? ''));
  const info: DocumentInfo = { url: string(document.documentURL), base: string(document.baseURL), target: undefined };
  const built: DomNode[] = nodes.backendNodeId.map((id, index) => {
    const pairs = nodes.attributes[index] ?? [];
    const attributes: Record<string, string> = {};
    for (let i = 0; i + 1 < pairs.length; i += 2) attributes[string(pairs[i]).toLowerCase()] = string(pairs[i + 1]);
    return {
      id,
      document: info,
      tag: string(nodes.nodeName[index]).toUpperCase(),
      attributes,
      parent: null,
      children: [],
      text: nodes.nodeType[index] === 3 ? string(nodes.nodeValue[index]) : '',
      box: null,
      visible: false,
      scrollable: false,
      value: null,
      checked: false,
      selected: false,
      opacity: 1,
      display: null,
      keepsBreaks: false,
      secret: null,
    };
  });
  info.target = built.find(({ tag, attributes }) => tag === 'BASE' && attributes.target !== undefined)?.attributes.target;
  for (const [index, node] of built.entries()) {
    const parent = built[nodes.parentIndex[index] ?? -1];
    if (parent) {
      node.parent = parent;
      parent.children.push(node);
    }
    into.set(node.id, node);
  }
  for (const { index, value } of [nodes.inputValue, nodes.textValue]) {
    for (const [i, at] of index.entries()) built[at]!.value = string(value[i]);
  }
  for (const at of nodes.inputChecked.index) built[at]!.checked = true;
  for (const at of nodes.optionSelected.index) built[at]!.selected = true;
  for (const [i, at] of layout.nodeIndex.entries()) {
    const node = built[at];
    const [x = 0, y = 0, width = 0, height = 0] = layout.bounds[i] ?? [];
    // An element may have several boxes; the first one with an area is enough to know that it is shown.
    if (!node || node.box) continue;
    const [visibility, overflow, opacity, display = '', collapsing = ''] = (layout.styles[i] ?? []).map(string);
    if (opacity) node.opacity = Number(opacity);
    node.display = display;
    node.keepsBreaks = ['preserve', 'preserve-breaks', 'break-spaces'].includes(collapsing);
    node.visible = visibility === undefined || visibility === '' || visibility === 'visible';
    if (width > 0 && height > 0) node.box = { x, y, width, height };
    const scroll = layout.scrollRects?.[i]?.[3] ?? 0;
    const client = layout.clientRects?.[i]?.[3] ?? 0;
    node.scrollable = (overflow === 'auto' || overflow === 'scroll') && scroll > client + 1;
  }
  // A parent always comes before its children.
  for (const node of built) node.opacity *= node.parent?.opacity ?? around;
}

/**
 * Names of such fields, without accents, in the most common languages of the European Union. They only help: a field
 * that its site declares as secret is recognised without them, and one under any other name is not.
 */
const SECRET_WORDS = new RegExp(
  `(^|[^a-z])(${[
    'password|passwd|pwd|passcode|passphrase|pin|otp|totp|cvc2?|cvv2?|csc|(security|verification) code|card number',
    'palavra[ -]?(passe|chave)|senha|codigo de (seguranca|verificacao|confirmacao|acesso)|(numero do )?cartao de credito|numero do cartao',
    'contrasena|clave de acceso|codigo de (seguridad|verificacion|confirmacion|acceso)|numero de (la )?tarjeta|tarjeta de credito',
    'mot de passe|code (secret|de (securite|verification|confirmation))|cryptogramme( visuel)?|numero de (la )?carte|carte de credit',
    'passwort|kennwort|(sicherheits|bestatigungs|verifizierungs)code|prufnummer|kartennummer|kreditkartennummer',
    "parola d'ordine|codice (di (sicurezza|verifica|conferma)|segreto)|numero (della )?carta|carta di credito",
    'wachtwoord|(beveiligings|verificatie)code|(krediet)?kaartnummer',
    'has[lł]o|kod (weryfikacyjny|bezpieczenstwa)|numer karty',
    'parola(?! chiave)|cod de (securitate|verificare)|numarul cardului',
    'heslo|(bezpecnostni|bezpecnostny|overovaci) kod|cislo karty',
    'jelszo|(biztonsagi|ellenorzo) kod|kartyaszam',
    'losenord|sakerhetskod|verifieringskod|kortnummer|adgangskode|sikkerhedskode|salasana|turvakoodi',
    'lozinka|zaporka|geslo|slaptazodis|parole|parool|κωδικος( προσβασης)?|парола',
  ].join('|')})([^a-z]|$)`,
);

/** Whether a field asks for something that only the user may know or write. */
function isSecret({ tag, attributes }: DomNode, label: string): boolean {
  if (tag === 'INPUT' && attributes.type?.toLowerCase() === 'password') return true;
  if (/(^|\s)(current-password|new-password|one-time-code|cc-\S+)(\s|$)/i.test(attributes.autocomplete ?? '')) return true;
  // `userPassword`, `user_password` and `user-password` are all the same name.
  const names = [attributes.name, attributes.id, attributes['aria-label'], attributes.placeholder, label].map((name) => normalize((name ?? '').replace(/([a-z])([A-Z])/g, '$1 $2')).replaceAll('_', ' '));
  return names.some((name) => SECRET_WORDS.test(name));
}

const HOLDS_TEXT = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const NO_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'hidden']);

/** Removes what the secret fields hold, and everything inside them, from both trees. */
function hideSecrets(dom: Map<number, DomNode>, byId: Map<number, PageNode>, secrets: Set<number>): void {
  const contentOf = (at: DomNode): string => at.text + at.children.map(contentOf).join('');
  const drop = (at: DomNode) => {
    for (const child of at.children) {
      drop(child);
      dom.delete(child.id);
      byId.delete(child.id);
    }
    at.children = [];
  };
  // Deleting while iterating is fine: what is deleted always comes later, and is skipped.
  for (const element of dom.values()) {
    const node = byId.get(element.id);
    const holds = (HOLDS_TEXT.has(element.tag) && !NO_TEXT.has(element.attributes.type?.toLowerCase() ?? '')) || isEditingHost(element) || (node && EDITABLE.has(node.role));
    if (!holds || (!secrets.has(element.id) && !isSecret(element, node?.name ?? ''))) continue;
    secrets.add(element.id);
    const { value: initial, ...attributes } = element.attributes;
    element.secret = { filled: [element.value ?? initial ?? '', element.tag === 'SELECT' ? '' : contentOf(element), node?.axValue ?? ''].some((content) => content.trim() !== '') };
    element.value = null;
    element.attributes = attributes;
    drop(element);
    if (node) {
      node.axValue = null;
      node.children = [];
    }
  }
}

/** Elements that show another document. */
const EMBEDS = new Set(['IFRAME', 'FRAME', 'FENCEDFRAME', 'OBJECT', 'EMBED']);

/** Elements that draw something without having text. */
const PICTURES = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO']);

/**
 * Sites often make a native control transparent and draw their own in the same place, or in its label. That control
 * is what a person uses, so it counts as visible when something of the drawing can be seen. One without any drawing is
 * as invisible as any other element.
 */
function isDrawn(page: Pick<Page, 'dom'>, control: DomNode): boolean {
  const shows = (at: DomNode): boolean => (at.visible && at.box !== null && (PICTURES.has(at.tag) || at.text.trim() !== '')) || at.children.some(shows);
  if (labelsOf(page, control).some(shows)) return true;
  const { x, y, width, height } = control.box!;
  return [...page.dom.values()].some((at) => {
    if (!at.box || !at.visible || (at.text.trim() === '' && !PICTURES.has(at.tag))) return false;
    const common = Math.max(0, Math.min(x + width, at.box.x + at.box.width) - Math.max(x, at.box.x)) * Math.max(0, Math.min(y + height, at.box.y + at.box.height) - Math.max(y, at.box.y));
    return common >= 0.25 * Math.min(width * height, at.box.width * at.box.height);
  });
}

function hideTransparent(dom: Map<number, DomNode>): void {
  const veiled = [...dom.values()].filter((at) => at.visible && at.opacity < MIN_OPACITY);
  for (const at of veiled) at.visible = false;
  const isNative = ({ tag, attributes }: DomNode) => tag === 'SELECT' || (tag === 'INPUT' && ['checkbox', 'radio', 'file'].includes(attributes.type?.toLowerCase() ?? ''));
  const drawn = veiled.filter((at) => at.box && isNative(at) && isDrawn({ dom }, at));
  for (const at of drawn) at.visible = true;
}

function originOf(address: string): string | null {
  return URL.canParse(address) ? new URL(address).origin : null;
}

function buildTree(raw: AxNode[], dom: Map<number, DomNode>): PageNode | null {
  const byAxId = new Map(raw.map((node) => [node.nodeId, node]));
  const visit = (node: AxNode, parent: PageNode | null): PageNode | null => {
    let current = parent;
    let created: PageNode | null = null;
    // Ignored nodes have no meaning of their own; their children belong to the closest node that has.
    if (!node.ignored || !parent) {
      const role = fromChrome(String(node.role?.value ?? 'generic'));
      created = {
        id: node.backendDOMNodeId ?? 0,
        role,
        name: String(node.name?.value ?? ''),
        axValue: node.value?.value === undefined ? null : String(node.value.value),
        states: Object.fromEntries((node.properties ?? []).map(({ name, value }) => [name, value.value])),
        parent,
        children: [],
        dom: dom.get(node.backendDOMNodeId ?? 0) ?? null,
      };
      parent?.children.push(created);
      current = created;
    }
    for (const id of node.childIds ?? []) {
      const child = byAxId.get(id);
      if (child) visit(child, current);
    }
    return created;
  };
  const [root] = raw;
  return root ? visit(root, null) : null;
}

/**
 * `ignoredFrames` are origins whose frames do not matter, such as those of advertising. `secrets` are the elements of
 * this document that were secret in an earlier reading, to which those of this one are added.
 */
export function buildPage(raw: RawPage, ignoredFrames: readonly string[] = [], secrets: Set<number> = new Set()): Page {
  const dom = new Map<number, DomNode>();
  const { documents, strings } = raw.snapshot;
  for (const document of documents) {
    const frame = raw.frames.find(({ frameId }) => frameId === strings[document.frameId]);
    // The others belong to other origins, and nothing of them goes any further.
    if (frame) buildDom(document, strings, dom, frame.owner === null ? 1 : (dom.get(frame.owner)?.opacity ?? 1));
  }
  hideTransparent(dom);
  const byId = new Map<number, PageNode>();
  const index = (node: PageNode) => {
    // Inline text boxes share the id of their text.
    if (!byId.has(node.id)) byId.set(node.id, node);
    for (const child of node.children) index(child);
  };
  let root: PageNode | null = null;
  for (const frame of raw.frames) {
    const tree = buildTree(frame.ax, dom);
    if (!tree) continue;
    const owner = frame.owner === null ? undefined : byId.get(frame.owner);
    if (owner) {
      tree.parent = owner;
      owner.children.push(tree);
    } else root ??= tree;
    index(tree);
  }
  root ??= { id: 0, role: 'document', name: '', axValue: null, states: {}, parent: null, children: [], dom: null };
  hideSecrets(dom, byId, secrets);
  const page: Page = {
    url: raw.url,
    title: raw.title,
    document: raw.document,
    root,
    nodes: [...descendants(root)],
    byId,
    dom,
    css: raw.css,
    viewport: raw.viewport,
    unread: [],
    opaque: [],
  };
  const read = new Set(raw.frames.map(({ owner }) => owner));
  for (const at of dom.values()) {
    // An `object` that could not show its document shows its own content instead, which was read.
    if (EMBEDS.has(at.tag) && !read.has(at.id) && at.visible && at.box && !at.children.some(({ box }) => box)) page.opaque.push(at.id);
    if (!['IFRAME', 'FRAME'].includes(at.tag) || read.has(at.id) || !at.visible || !at.box) continue;
    // Nothing that a person uses fits in less than this.
    if (at.box.width < 10 || at.box.height < 10 || ignoredFrames.includes(originOf(addressIn(at, at.attributes.src ?? '')) ?? '')) continue;
    page.unread.push(nodeFor(page, at.id)!);
  }
  return page;
}

/** Elements without accessibility information, found by CSS, still need a place in the tree to be classified. */
export function nodeFor(page: Page, id: number): PageNode | null {
  const known = page.byId.get(id);
  if (known) return known;
  const dom = page.dom.get(id);
  if (!dom) return null;
  let parent: PageNode | null = null;
  for (let current = dom.parent; current && !parent; current = current.parent) parent = page.byId.get(current.id) ?? null;
  return { id, role: 'generic', name: '', axValue: null, states: {}, parent: parent ?? page.root, children: [], dom };
}

export function* descendants(node: PageNode): Generator<PageNode> {
  for (const child of node.children) {
    if (child.role === 'InlineTextBox') continue;
    yield child;
    yield* descendants(child);
  }
}

export const isInside = (node: PageNode, container: PageNode): boolean => node === container || [...ancestors(node)].includes(container);

export function* ancestors(node: PageNode): Generator<PageNode> {
  for (let current = node.parent; current; current = current.parent) yield current;
}

/** Shown to a person who scrolls to it. Being outside the visible area does not count as hidden. */
export function isPresented(node: PageNode): boolean {
  const { dom } = node;
  if (dom?.box && dom.visible) return dom.box.x + dom.box.width > 0 && dom.box.y + dom.box.height > 0;
  return node.children.some(isPresented);
}

function renderedText(dom: DomNode, separator: string): string {
  if (dom.tag === '#TEXT') return dom.box && dom.visible ? dom.text : '';
  return dom.children.map((child) => renderedText(child, separator)).join(separator);
}

export function textOf(node: PageNode): string {
  if (node.dom) return renderedText(node.dom, ' ').replace(/\s+/gu, ' ').trim();
  return node.name;
}

/** What starts and ends a line. */
const BLOCKS = new Set(['block', 'flow-root', 'flex', 'grid', 'list-item', 'table', 'table-row']);

/** The visible text of an element, with the line breaks that a person sees, except those of lines that are too long. */
export function linesOf(node: PageNode): string {
  if (!node.dom) return node.name;
  let text = '';
  const newLine = () => {
    if (text !== '' && !text.endsWith('\n')) text += '\n';
  };
  const visit = (at: DomNode) => {
    if (at.tag === '#TEXT') {
      if (!at.box || !at.visible) return;
      const shown = at.keepsBreaks ? at.text.replace(/\r\n?/g, '\n') : at.text.replace(/\s+/gu, ' ');
      // Spaces that start a line are not shown.
      text += text.endsWith('\n') && !at.keepsBreaks ? shown.trimStart() : shown;
      return;
    }
    if (at.tag === 'BR') {
      if (at.display !== null) text += '\n';
      return;
    }
    const isBlock = at !== node.dom && BLOCKS.has(at.display ?? '');
    if (isBlock) newLine();
    for (const child of at.children) visit(child);
    if (isBlock) newLine();
  };
  visit(node.dom);
  return text;
}

/** Whether the visible text of an element is exactly this one. Inline and block children are not told apart, so both readings count. */
export function hasText(node: PageNode, text: string): boolean {
  if (!node.dom) return normalize(node.name) === normalize(text);
  return ['', ' '].some((separator) => normalize(renderedText(node.dom!, separator)) === normalize(text));
}

export function isNativeSelect(node: PageNode): boolean {
  return node.dom?.tag === 'SELECT';
}

/** The options of a native list, which exist in the tree even while it is closed. */
export function nativeOptions(node: PageNode): PageNode[] {
  return [...descendants(node)].filter((child) => child.role === 'option');
}

/** What a control holds now, as the user would read it. */
export function valueOf(node: PageNode): string {
  if (node.dom?.secret) return '';
  if (CHECKABLE.has(node.role)) return String(node.states.checked === true || node.states.checked === 'true');
  if (isNativeSelect(node)) return nativeOptions(node).find((option) => option.dom?.selected)?.name ?? '';
  if (node.dom?.value !== null && node.dom?.value !== undefined) return node.dom.value;
  if (EDITABLE.has(node.role) && node.axValue !== null) return node.axValue;
  return textOf(node);
}

export function isDisabled(node: PageNode): boolean {
  return node.states.disabled === true;
}

export function linkUrl(node: PageNode): string | null {
  return node.role === 'link' && typeof node.states.url === 'string' ? node.states.url : null;
}
