import { z } from 'zod';
import type { Denial, Verdict } from './classify.ts';
import type { StopReason } from './errors.ts';
import type { ChallengeType, Mode } from './journal.ts';
import { isLocalHost } from './hosts.ts';
import { linkUrl, type DomNode, type Page, type PageNode } from './page/model.ts';
import { activatedBy, addressIn, linkIn, opensTab, submissionOf } from './page/native.ts';
import { called } from './page/target.ts';
import { shownUrl } from './page/text.ts';

/**
 * The general policy: every step is free, and the agent guarantees the result with `expect`. What it still limits is
 * where the browser goes, the pace, and the duration of a session. It belongs to the configuration of a site, so no
 * request, recipe, or tool can choose it or change it.
 */

const PATTERN = /^(\*|https?):\/\/(\*\.)?([^/:*?#@\s]+|\[[\da-f:.]+\])(?::(\d{1,5}|\*))?$/i;

/** `https://example.com`, `https://*.example.com`, `*://localhost:*`. Without a port, only the usual one of the scheme. */
export const originPattern = z
  .string()
  .refine((value) => parsePattern(value) !== null, 'must be an origin such as https://example.com, https://*.example.com, or http://localhost:*');

/** Sites that somebody allowed for a purpose and for a time. */
export interface AllowedSite {
  name: string;
  purpose: string;
  /** Exact origins. */
  origins: string[];
  until: string;
}
export interface AllowedSites {
  /** Those in force now. */
  sites: AllowedSite[];
  ended: AllowedSite[];
  /** Why none could be read. */
  problem: string | null;
}

export const generalSchema = z.strictObject({
  /**
   * `*` is any site. An explicit list is required next to strict sites, or when listening beyond this machine. A
   * function gives the sites allowed at the moment, and is asked about every address, so that an end applies at once.
   */
  origins: z.union([z.literal('*'), z.array(originPattern).min(1), z.custom<() => AllowedSites>((value) => typeof value === 'function')]),
  except: z.array(originPattern).default([]),
  /** Filled in by the configuration with the origins of every strict site, which this policy never reaches. */
  strict: z.array(z.string()).default([]),
  /** Filled in by the service with the port that controls its own Chrome, which would show the tabs of every agent. */
  debuggingPort: z.int().nullable().default(null),
  maxMinutes: z.number().positive().max(600).default(60),
  /** Between two actions. */
  pauseMs: z.tuple([z.int().nonnegative(), z.int().nonnegative()]).refine(([min, max]) => min <= max, 'must be ordered').default([250, 1200]),
  /** How long an open session survives without being used. */
  leaseMs: z.int().positive().default(300_000),
});
export type General = z.output<typeof generalSchema>;

interface OriginPattern {
  scheme: string;
  subdomains: boolean;
  host: string;
  port: string;
}

function parsePattern(value: string): OriginPattern | null {
  const [, scheme, wildcard, host, port = ''] = PATTERN.exec(value) ?? [];
  if (scheme === undefined || host === undefined || !URL.canParse(`http://${host}`)) return null;
  return { scheme: scheme.toLowerCase(), subdomains: wildcard !== undefined, host: hostOf(new URL(`http://${host}`)), port };
}

/** A name with a final dot is the same name. */
const hostOf = (url: URL) => url.hostname.replace(/\.+$/, '');
const usualPort = (url: URL) => (url.protocol === 'https:' ? '443' : '80');
const portOf = (url: URL) => url.port || usualPort(url);

/** Whether the scheme and the port are the ones of a pattern. */
function fits(pattern: string, url: URL): boolean {
  const { scheme, port } = parsePattern(pattern)!;
  return (scheme === '*' || `${scheme}:` === url.protocol) && (port === '*' || Number(port || usualPort(url)) === Number(portOf(url)));
}

function matches(pattern: string, url: URL): boolean {
  const { subdomains, host } = parsePattern(pattern)!;
  return fits(pattern, url) && (subdomains ? hostOf(url).endsWith(`.${host}`) : hostOf(url) === host);
}

/** An excluded origin has no other way in: on this machine, all of its names are the same one. */
function isExcluded({ except }: General, url: URL): boolean {
  return except.some((pattern) => matches(pattern, url) || (isLocalHost(parsePattern(pattern)!.host) && isLocalHost(url.hostname) && fits(pattern, url)));
}

/**
 * Whether an address belongs to a strict site, by any of its names: with or without `www`, under it, with another
 * scheme or port, or, on this machine, by any of the names of the machine.
 */
export function isStrict(strict: readonly string[], url: URL): boolean {
  return strict.some((origin) => {
    const site = new URL(origin);
    if (isLocalHost(site.hostname)) return isLocalHost(url.hostname) && portOf(site) === portOf(url);
    const base = hostOf(site).replace(/^www\./, '');
    return hostOf(url) === base || hostOf(url).endsWith(`.${base}`);
  });
}

/** Chrome only answers there to the names of this machine. */
const controlsChrome = ({ debuggingPort }: General, url: URL): boolean => debuggingPort !== null && Number(portOf(url)) === debuggingPort && isLocalHost(url.hostname);

function webAddress(address: string): URL | null {
  const url = URL.canParse(address) ? new URL(address) : null;
  return url && /^https?:$/.test(url.protocol) ? url : null;
}

/** The origin in whose name a page acts, also when a site made its address, or null when the address alone does not tell. */
export const webOrigin = (address: string): string | null => webAddress(address.replace(/^blob:/, ''))?.origin ?? null;

export interface OutOfReach {
  reason: Extract<StopReason, 'forbidden' | 'site_not_allowed'>;
  detail: string;
}

const forbidden = (detail: string): OutOfReach => ({ reason: 'forbidden', detail });

/** Why an address is out of reach, or null when it can be used. */
export function whyNot(general: General, address: string): OutOfReach | null {
  const url = webAddress(address);
  if (!url) return forbidden('only http and https addresses can be opened');
  if (isStrict(general.strict, url)) return forbidden(`${url.origin} belongs to a site with the strict policy, which the general policy never reaches`);
  if (controlsChrome(general, url)) return forbidden(`${url.origin} controls the browser itself`);
  if (isExcluded(general, url)) return forbidden(`${url.origin} is excluded by the configuration of the service`);
  const { origins } = general;
  if (origins === '*') return null;
  const includes = (patterns: readonly string[]) => patterns.some((pattern) => matches(pattern, url));
  if (typeof origins !== 'function') return includes(origins) ? null : forbidden(`${url.origin} is not in the list of sites allowed by the configuration of the service`);
  const { sites, ended, problem } = origins();
  if (sites.some((site) => includes(site.origins))) return null;
  const last = ended.find((site) => includes(site.origins));
  const why = problem ?? (last ? `it was allowed for ${last.name}, until ${last.until}` : 'it is not in the list of allowed sites');
  return { reason: 'site_not_allowed', detail: `the user has not allowed ${url.origin}: ${why}` };
}

/** Why no address at all can be reached, or null when some can. */
export function whyNothing({ origins }: General): string | null {
  if (typeof origins !== 'function') return null;
  const { sites, problem } = origins();
  return sites.length > 0 ? null : (problem ?? 'the user has not allowed any site, or the time of all of them has ended');
}

export const reaches = (general: General, address: string): boolean => whyNot(general, address) === null;

/** Whether an address was allowed until a time that has passed, as far as the list still tells. */
export function hasEnded({ origins }: General, address: string): boolean {
  const url = webAddress(address);
  return url !== null && typeof origins === 'function' && origins().ended.some((site) => site.origins.some((pattern) => matches(pattern, url)));
}

/** The patterns that would name a strict site, which is a mistake of whoever wrote them. */
export function conflicts({ origins }: General, strict: readonly string[]): string[] {
  return !Array.isArray(origins) ? [] : origins.filter((pattern) => strict.some((origin) => matches(pattern, new URL(origin)) && !parsePattern(pattern)!.subdomains));
}

const isUnder = (host: string, other: string) => host === other || host.endsWith(`.${other}`);
/**
 * The patterns above or under the domain of a strict site, whose pages may share its sign-in. A pattern with `*` is
 * above a site if it covers its siblings. A sibling that is named exactly is not found, since only the
 * public suffix list tells it from a site of somebody else.
 */
export function sharingDomain({ origins }: General, strict: readonly string[]): string[] {
  const bases = strict.map((origin) => hostOf(new URL(origin)).replace(/^www\./, ''));
  return !Array.isArray(origins) ? [] : origins.filter((pattern) => bases.some((base) => {
    const host = parsePattern(pattern)!.host.replace(/^www\./, '');
    return isUnder(base, host) || isUnder(host, base);
  }));
}

/** Whether anything has to be stopped before it leaves the browser. */
export const needsFence = ({ origins, except, strict }: General): boolean => origins !== '*' || except.length > 0 || strict.length > 0;

/**
 * Whether a request of the browser must not leave it. An excluded origin receives nothing at all; one that is only
 * missing from the list cannot be the page, but an allowed page may still use what it needs from it.
 */
export function stops(general: General, address: string, isPage: boolean): boolean {
  const url = webAddress(address);
  if (!url) return false;
  if (isPage) return !reaches(general, address);
  return isStrict(general.strict, url) || controlsChrome(general, url) || isExcluded(general, url);
}

/** What `open` was asked for: a whole address, one without its scheme, or one relative to the page. */
export function addressFrom(to: string, current: string): string | null {
  const text = to.trim();
  if (/^https?:\/\//i.test(text)) return URL.canParse(text) ? new URL(text).href : null;
  if (/^[/?#.]/.test(text)) return webAddress(current) && URL.canParse(text, current) ? new URL(text, current).href : null;
  const [, host] = /^(\[[\da-f:.]+\]|localhost|[^\s/:?#@]+\.[^\s/:?#@]+)(?::\d+)?(?:[/?#]|$)/i.exec(text) ?? [];
  if (host === undefined) return null;
  const address = `${URL.canParse(`http://${host}`) && isLocalHost(new URL(`http://${host}`).hostname) ? 'http' : 'https'}://${text}`;
  return URL.canParse(address) ? new URL(address).href : null;
}

/** What acting on an element may do. Only the address to which it leads can refuse it, and the mode of the session. */
export function classifyGeneral(general: General, mode: Mode, page: Page, node: PageNode): Verdict | Denial {
  const label = called(node);
  const control = node.dom && activatedBy(page, node.dom);
  const link = linkOf(node, control);
  if (link !== null && !link.address.startsWith('javascript:')) {
    const { address, target } = link;
    // With an invalid base, the browser does not follow even the relative ones.
    if (!URL.canParse(address)) return { reason: 'unsupported', criterion: 'policy', detail: `${label} has an address that is not valid` };
    if (!/^https?:/.test(address)) return { reason: 'unsupported', criterion: 'policy', detail: `${label} opens another program (${address.split(':', 1)[0]}:)` };
    const denied = whyNot(general, address);
    if (denied !== null) return { reason: denied.reason, criterion: 'policy', detail: `${label} leads out: ${denied.detail}` };
    const stays = address.includes('#') && address.split('#', 1)[0] === (control?.document.url ?? page.url).split('#', 1)[0];
    return { opensPage: !stays, submits: null, href: address, newWindow: opensTab(target) };
  }
  if (mode === 'read') return { reason: 'forbidden', criterion: 'mode', detail: `${label} is not a link, and a session in read mode only follows links` };
  const submits = control && submissionOf(page, control);
  if (submits) {
    if (submits.opensTab) return { reason: 'unsupported', criterion: 'policy', detail: `${label} sends a form to another window` };
    const denied = whyNot(general, submits.action);
    if (denied !== null && /^https?:/.test(submits.action)) return { reason: denied.reason, criterion: 'policy', detail: `${label} sends a form out: ${denied.detail}` };
  }
  return { opensPage: false, submits };
}

function linkOf(node: PageNode, control: DomNode | null): { address: string; target: string | undefined } | null {
  if (control) return linkIn(control);
  const own = linkUrl(node);
  return own === null ? null : { address: own, target: undefined };
}

/** Parts of a request that a client can leave out when the only thing it can use is one site with this policy. */
export function withDefaults(sites: Record<string, { general?: General | undefined }>, available: readonly string[], epoch: number, body: unknown): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body) || ['session', 'operation', 'verify'].some((name) => name in body)) return body;
  const request = body as Record<string, unknown>;
  const site = request.site ?? (available.length === 1 && !('recipe' in request) ? available[0] : undefined);
  if (typeof site !== 'string' || !Object.hasOwn(sites, site) || !sites[site]!.general) return body;
  return { site, mode: 'write', epoch, ...request };
}

/** Marks of the pages that some protection services put in the place of the site. */
const WALL_IDS = new Set(['challenge-form', 'challenge-running', 'challenge-stage', 'cf-challenge-running', 'px-captcha']);
/** Frames that only show when somebody has to solve something. The usual box next to a form is not one of them. */
const WALL_FRAMES = [/\/recaptcha\/(api2|enterprise)\/bframe/, /hcaptcha\.com\/.*[#?&]frame=challenge/, /^https:\/\/([\w-]+\.)*captcha-delivery\.com\//, /^https:\/\/([\w-]+\.)*(arkoselabs|funcaptcha)\.com\//];

/** A page that asks for proof that somebody is there. It is never solved or avoided: the work stops, and the user decides. */
export function wallIn(page: Pick<Page, 'url' | 'dom'>): ChallengeType | null {
  if (/[?&]__cf_chl_/.test(page.url)) return 'captcha';
  for (const element of page.dom.values()) {
    const { attributes, tag, box, visible, text } = element;
    if (WALL_IDS.has(attributes.id ?? '') || text.includes('window._cf_chl_opt')) return 'captcha';
    const isShown = visible && box !== null && box.width >= 150 && box.height >= 100 && box.x + box.width > 0 && box.y + box.height > 0;
    if (tag === 'IFRAME' && isShown && WALL_FRAMES.some((pattern) => pattern.test(addressIn(element, attributes.src ?? '')))) return 'captcha';
  }
  return null;
}

/** An address for a message, without what identifies somebody in it. */
export const shown = (address: string): string => shownUrl(address);
