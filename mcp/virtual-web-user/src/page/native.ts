import type { DomNode, Page } from './model.ts';

/** Types of `input` that act instead of holding a value. */
const BUTTON_TYPES = new Set(['submit', 'image', 'reset', 'button', 'file']);

/** What a click submits, as the browser would without the help of any script. */
export interface Submission {
  /** Path and query to which the form is sent. */
  action: string;
  method: string;
  /** The page says where the form is sent, or how. Otherwise it is only the default of the browser, which scripts usually replace. */
  isExplicit: boolean;
  opensTab: boolean;
}

/**
 * The address that the browser uses for one written in an attribute. Every address of a page is resolved here, because
 * its document may start from another place than its own address. One that is not valid stays as it is.
 */
export function addressIn({ document }: DomNode, address: string): string {
  return URL.canParse(address, document.base) ? new URL(address, document.base).href : address;
}

/** Where a link leads, and in which window. */
export function linkIn(control: DomNode): { address: string; target: string | undefined } | null {
  const { href, target = control.document.target } = control.attributes;
  return ['A', 'AREA'].includes(control.tag) && href !== undefined ? { address: addressIn(control, href), target } : null;
}

const typeOf = (dom: DomNode) => dom.attributes.type?.toLowerCase() ?? '';

function isSubmitButton(dom: DomNode): boolean {
  // A button without a type, or with an unknown one, submits its form.
  if (dom.tag === 'BUTTON') return !['button', 'reset'].includes(typeOf(dom));
  return dom.tag === 'INPUT' && ['submit', 'image'].includes(typeOf(dom));
}

/** An ordinary control that holds a value: using it only prepares the form. */
function isField(dom: DomNode): boolean {
  if (dom.tag === 'INPUT') return !BUTTON_TYPES.has(typeOf(dom)) && typeOf(dom) !== 'hidden';
  return dom.tag === 'TEXTAREA' || dom.tag === 'SELECT' || isEditingHost(dom);
}

const declares = (dom: DomNode) => dom.attributes.contenteditable !== undefined && dom.attributes.contenteditable.toLowerCase() !== 'inherit';

/** Whether text can be edited here, which `contenteditable="false"` denies even inside an editor. */
export function isEditable(dom: DomNode): boolean {
  for (let at: DomNode | null = dom; at; at = at.parent) if (declares(at)) return at.attributes.contenteditable!.toLowerCase() !== 'false';
  return false;
}

export function isEditingHost(dom: DomNode): boolean {
  return declares(dom) && isEditable(dom);
}

function rootOf(dom: DomNode): DomNode {
  let root = dom;
  while (root.parent) root = root.parent;
  return root;
}

type WithDom = Pick<Page, 'dom'>;

export function byAttributeId(page: WithDom, from: DomNode, id: string): DomNode | null {
  const root = rootOf(from);
  for (const dom of page.dom.values()) if (dom.attributes.id === id && rootOf(dom) === root) return dom;
  return null;
}

function* inside(dom: DomNode): Generator<DomNode> {
  for (const child of dom.children) {
    yield child;
    yield* inside(child);
  }
}

const isLabelable = (dom: DomNode) => ['BUTTON', 'SELECT', 'TEXTAREA', 'METER', 'OUTPUT', 'PROGRESS'].includes(dom.tag) || (dom.tag === 'INPUT' && typeOf(dom) !== 'hidden');

export function controlOf(page: WithDom, label: DomNode): DomNode | null {
  const { for: id } = label.attributes;
  const control = id === undefined ? [...inside(label)].find(isLabelable) : byAttributeId(page, label, id);
  return control && isLabelable(control) ? control : null;
}

/** The labels of a control: those around it and those that refer to it. */
export function labelsOf(page: WithDom, control: DomNode): DomNode[] {
  return [...page.dom.values()].filter((dom) => dom.tag === 'LABEL' && controlOf(page, dom) === control);
}

/** The element whose native behaviour a click on `dom` triggers: itself, one around it, or the control of a label. */
export function activatedBy(page: Page, dom: DomNode): DomNode | null {
  for (let at: DomNode | null = dom; at; at = at.parent) {
    if (at.tag === 'LABEL') {
      const control = controlOf(page, at);
      if (control) return control;
    }
    if (['BUTTON', 'SUMMARY'].includes(at.tag) || (at.tag === 'INPUT' && typeOf(at) !== 'hidden') || isField(at)) return at;
    if ((at.tag === 'A' || at.tag === 'AREA') && at.attributes.href !== undefined) return at;
  }
  return null;
}

export function formOf(page: Page, dom: DomNode): DomNode | null {
  const { form: id } = dom.attributes;
  if (id !== undefined) {
    const form = byAttributeId(page, dom, id);
    return form?.tag === 'FORM' ? form : null;
  }
  for (let at = dom.parent; at; at = at.parent) if (at.tag === 'FORM') return at;
  return null;
}

/** What pressing a control submits, or null when it is not a submit button of a form. */
export function submissionOf(page: Page, control: DomNode): Submission | null {
  const form = isSubmitButton(control) ? formOf(page, control) : null;
  if (!form) return null;
  const { attributes: own } = control;
  const address = own.formaction ?? form.attributes.action ?? '';
  const method = (own.formmethod ?? form.attributes.method ?? 'get').toLowerCase();
  return {
    // Without an address of its own, a form is sent to the document where it is, whatever its base.
    action: address === '' ? control.document.url : addressIn(control, address),
    method,
    isExplicit: address !== '' || method === 'post',
    opensTab: opensTab(own.formtarget ?? form.attributes.target ?? control.document.target),
  };
}

export function opensTab(target: string | undefined): boolean {
  return !['', '_self', '_top', '_parent'].includes(target?.toLowerCase() ?? '');
}
