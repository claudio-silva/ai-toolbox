import type { Rule, SiteConfig } from './config.ts';
import type { StopReason } from './errors.ts';
import { reaches, whyNot } from './general.ts';
import type { ActionType, Mode } from './journal.ts';
import { ancestors, nodeFor, type Page, type PageNode } from './page/model.ts';
import { activatedBy, submissionOf, type Submission } from './page/native.ts';
import { addressMatches, pathMatches } from './page/pattern.ts';
import { ACTIONABLE } from './page/roles.ts';
import { called } from './page/target.ts';
import { normalize } from './page/text.ts';

/** What using a control leads to, as far as the browser tells. */
export interface Verdict {
  /** The click loads another page. */
  opensPage: boolean;
  /** What is submitted, when the click reaches a submit button. */
  submits: Submission | null;
  /** The address of a link. Only with the general policy, since strict sites do not click on links. */
  href?: string;
  /** A link that would open another window, which is followed in this one. */
  newWindow?: boolean;
}

export interface Denial {
  reason: StopReason;
  criterion: string;
  detail: string;
}

/** Elements that take the click even when the target is something inside them. */
const TAKES_CLICKS = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'option', 'checkbox', 'switch', 'radio', 'combobox', 'LabelText', 'DisclosureTriangle']);

/**
 * Whether a free step may use an element of a strict site; `classifyGeneral` decides it for the others. Free steps read and navigate, so the configuration of the site has to allow each control in each page, and there is
 * no class by default. Every element that would react to the click has to be allowed: the browser reacts to what an
 * element is and not to its ARIA role, so the control that a click activates also counts, such as the one of a label
 * or the button around a text.
 *
 * `inherited` is for an option without rules, when it is reached through a control that is allowed.
 */
export function classify(site: SiteConfig, type: ActionType, page: Page, node: PageNode, inherited = false): Verdict | Denial {
  const label = called(node);
  const forbidden = findProhibition(site, page, node);
  if (forbidden) return forbidden;
  if (type === 'upload') return { reason: 'forbidden', criterion: 'class', detail: 'only a declared operation uploads files' };
  const { chain, activated, control } = reactingTo(page, node);
  if (chain.some((element) => element.role === 'link') || control?.tag === 'A' || control?.tag === 'AREA') {
    return { reason: 'forbidden', criterion: 'class', detail: `${label} is a link, which is followed with open and never with a click` };
  }
  const submits = control && submissionOf(page, control);
  const verdict: Verdict = { opensPage: false, submits };
  let isAllowed = false;
  for (const element of chain) {
    // A label only passes the click on, to a control that is judged below.
    if (element.role === 'LabelText' && activated && activated.id !== element.id) continue;
    const rules = rulesFor(site, page, element);
    const isActivated = element.id === activated?.id;
    if (rules.length === 0 && !(inherited && element === node && element.role === 'option' && !control)) {
      if (element === node && chain.length > 1 && !ACTIONABLE.has(element.role) && !isActivated) continue;
      return { reason: 'unclassified', criterion: 'class', detail: `${called(element)} is not allowed on this page by the configuration of the site` };
    }
    if (isActivated && submits && !rules.some((rule) => allowsSubmission(site, rule, submits))) {
      return { reason: 'unclassified', criterion: 'class', detail: `${label} submits a form, and the configuration of the site does not provide for it` };
    }
    isAllowed = true;
    verdict.opensPage ||= rules.some((rule) => rule.opensPage);
  }
  if (!isAllowed) return { reason: 'unclassified', criterion: 'class', detail: `${label} is not allowed on this page by the configuration of the site` };
  return verdict;
}

const READINGS: ReadonlySet<string> = new Set(['look', 'find', 'shot', 'wait', 'expect', 'scroll']);

/** Whether a session may have this free step: one that exists to withdraw a listing can only read besides that. */
export function refuseMode(mode: Mode, verb: string): Denial | null {
  if (mode !== 'withdraw' || READINGS.has(verb)) return null;
  return { reason: 'forbidden', criterion: 'mode', detail: `${verb} is not allowed in a withdrawal session, which only has the operation withdraw` };
}

/** Whether a free step may go to an address. */
export function refuseAddress(site: SiteConfig, url: string): Denial | null {
  if (site.general) {
    const denied = whyNot(site.general, url);
    return denied === null ? null : { reason: 'forbidden', criterion: 'policy', detail: denied };
  }
  if (!ownsAddress(site, url)) return { reason: 'forbidden', criterion: 'site-border', detail: 'the address is outside the site' };
  const { pathname, search } = new URL(url);
  if (Object.values(site.entries).includes(pathname + search)) return null;
  if (site.navigable.some((pattern) => addressMatches(pattern, url))) return null;
  return { reason: 'unclassified', criterion: 'class', detail: 'the address is not among the navigable ones in the configuration of the site' };
}

/** A prohibition, which prevails over any permission and also holds inside declared operations. */
export function findProhibition(site: SiteConfig, page: Page, node: PageNode): Denial | null {
  const denied = reactingTo(page, node).chain.find((element) => site.rules.some((rule) => rule.class === 'forbidden' && applies(rule, page, element)));
  return denied ? { reason: 'forbidden', criterion: 'class', detail: `${called(denied)} is a forbidden action on this site` } : null;
}

/** An element and everything else that reacts when it is clicked. */
function reactingTo(page: Page, node: PageNode) {
  const control = node.dom && activatedBy(page, node.dom);
  const chain = [node, ...[...ancestors(node)].filter((a) => TAKES_CLICKS.has(a.role))];
  const activated = control && nodeFor(page, control.id);
  if (activated && !chain.some(({ id }) => id === activated.id)) chain.push(activated);
  return { chain, activated, control };
}

function allowsSubmission(site: SiteConfig, { submits }: Rule, { action, method, opensTab }: Submission): boolean {
  return submits !== undefined && method === 'get' && !opensTab && ownsAddress(site, action) && pathMatches(submits, action);
}

export function ownsAddress(site: SiteConfig, url: string): boolean {
  if (site.general) return reaches(site.general, url);
  if (!URL.canParse(url)) return false;
  return site.origins.includes(new URL(url).origin) && !site.excludedPaths.some((pattern) => pathMatches(pattern, url));
}

const rulesFor = (site: SiteConfig, page: Page, node: PageNode) => site.rules.filter((rule) => rule.class === 'navigation' && applies(rule, page, node));

function applies(rule: Rule, page: Page, node: PageNode): boolean {
  return rule.role === node.role && pathMatches(rule.page, page.url) && [rule.name].flat().some((name) => labelMatches(name, node.name));
}

function labelMatches(pattern: string, label: string): boolean {
  const [first = '', ...rest] = normalize(pattern).split('*');
  const text = normalize(label);
  if (rest.length === 0) return text === first;
  if (!text.startsWith(first)) return false;
  let at = first.length;
  const last = rest.pop()!;
  for (const part of rest) {
    const next = text.indexOf(part, at);
    if (next < 0) return false;
    at = next + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}
