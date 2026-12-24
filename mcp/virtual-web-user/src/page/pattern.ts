const escape = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

function compile(pattern: string, object?: string): RegExp {
  const source = pattern
    .split(/(\*|\{object\})/)
    .map((part) => (part === '*' ? '.*' : part === '{object}' ? (object === undefined ? '(?<object>[^/]+)' : escape(object)) : escape(part)))
    .join('');
  return new RegExp(`^${source}$`, 's');
}

/** A path as the site will read it, so that an encoded address does not escape a rule. */
function pathOf(url: string): string {
  const { pathname } = new URL(url);
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

export function pathMatches(pattern: string, url: string): boolean {
  return compile(pattern).test(pathOf(url));
}

/** The identifier in the place of `{object}`, or null when the address does not follow the pattern. */
export function objectIn(pattern: string, url: string): string | null {
  return compile(pattern).exec(pathOf(url))?.groups?.object ?? null;
}

/** Whether a link may be followed: what comes after `?` only matches a pattern that also has it. */
export function addressMatches(pattern: string, url: string, object?: string): boolean {
  const { search } = new URL(url);
  return (pattern.includes('?') || search === '') && compile(pattern, object).test(pathOf(url) + search);
}

/** The `url` condition: a pattern that starts with `/` applies to the path and query, any other to the whole address. */
export function urlMatches(pattern: string, url: string): boolean {
  const { pathname, search } = new URL(url);
  return compile(pattern.replaceAll('{object}', '*')).test(pattern.startsWith('/') ? pathname + search : url);
}
