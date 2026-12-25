/** Comparison form of a label: case, accents and spacing do not matter; everything else does. */
export function normalize(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/** Comparison form of a content: only spacing does not matter. */
export const collapse = (text: string): string => text.normalize('NFC').replace(/\s+/gu, ' ').trim();

export function sameText(a: string, b: string): boolean {
  return normalize(a) === normalize(b);
}

/** An amount as its number of cents, or null when the text is not one or could be read in two ways, like `1.234`. */
export function centsOf(text: string): number | null {
  const amount = text.replace(/[\s\u00a0\u202f€]/gu, '');
  const parts = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(amount) ?? /^(\d{1,3}(?:\.\d{3})+),(\d{1,2})$/.exec(amount);
  return parts ? Number(parts[1]!.replaceAll('.', '')) * 100 + Number((parts[2] ?? '').padEnd(2, '0')) : null;
}

/** One line, for outlines and messages. */
export function oneLine(text: string, max = 160): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * References of the service look like `@e12`; the page cannot write one, whatever its text is. Characters that nobody
 * sees are removed, and those that look like the ones that matter are replaced by them first.
 */
export function withoutReferences(text: string): string {
  return text
    .replace(/[\p{Cf}\p{Cc}]/gu, '')
    .replace(/[\uff20\ufe6b]/gu, '@')
    .replace(/[\uff02\u201c\u201d]/gu, "'")
    .replace(/@(?=\s*\p{L}\s*\p{Nd})/gu, '@\\');
}

/** Any text of the page, in one line and always between quotes, which nothing of the service has. */
export function quoted(text: string, max = 160): string {
  return JSON.stringify(withoutReferences(oneLine(text, max)));
}

const SECRET_PARAMETER = /token|secret|session|^sid$|auth|code|passw|signature|^sig$|mail|phone|nonce|jwt|ticket|^user|(^|[_-])(api)?key$/i;
const MAX_PARAMETER = 40;
const isRevealing = (name: string, value: string) => SECRET_PARAMETER.test(name) || value.length > MAX_PARAMETER || value.includes('@');

/** The same without quotes, for what has a place of its own. */
export const cleaned = (text: string, max = 160): string => withoutReferences(oneLine(text, max));

/** An address as it leaves the service: without the parameters that may be private, and never very long. */
export function shownUrl(address: string, max = 200): string {
  if (!URL.canParse(address)) return cleaned(address, max);
  const url = new URL(address);
  const masked = (parameters: URLSearchParams) => [...parameters].map(([name, value]) => `${encodeURIComponent(name).slice(0, MAX_PARAMETER)}=${isRevealing(name, value) ? '…' : encodeURIComponent(value)}`).join('&');
  const path = url.pathname.split('/').map((part) => (part.length > 80 ? '…' : part)).join('/');
  const hash = url.hash.slice(1);
  const fragment = /[=&]/.test(hash) ? masked(new URLSearchParams(hash)) : hash.length > MAX_PARAMETER ? '…' : hash;
  const origin = url.origin === 'null' ? url.protocol : url.origin;
  return cleaned(`${origin}${path}${url.search ? `?${masked(url.searchParams)}` : ''}${fragment ? `#${fragment}` : ''}`, max);
}

/** A conservative estimate: Portuguese text and outlines take between three and four characters per token. */
export const CHARACTERS_PER_TOKEN = 3;
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARACTERS_PER_TOKEN);
}

const pairs = (text: string) => new Set(Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2)));

/** How close a label is to the one wanted, from 0 to 1. Only for suggestions, never to act. */
export function similarity(a: string, b: string): number {
  const [x, y] = [normalize(a), normalize(b)];
  if (!x || !y) return 0;
  if (x.includes(y) || y.includes(x)) return 0.5 + 0.5 * (Math.min(x.length, y.length) / Math.max(x.length, y.length));
  const [p, q] = [pairs(x), pairs(y)];
  const shared = [...p].filter((pair) => q.has(pair)).length;
  return p.size + q.size === 0 ? 0 : (2 * shared) / (p.size + q.size);
}
