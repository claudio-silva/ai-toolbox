import { describe, expect, it } from 'vitest';
import { configSchema } from '../../src/config.ts';
import { generalSchema, reaches, wallIn } from '../../src/general.ts';
import type { DomNode } from '../../src/page/model.ts';
import { configFor, type siteConfig } from '../support/setup.ts';

const general = (value: object) => generalSchema.parse(value);

/** What the configuration keeps the general policy away from, or why it is refused. */
const problems = (web: object, { host = '127.0.0.1', strict = true } = {}) => {
  const config = configFor({ url: 'http://127.0.0.1:4000' }, '/unused', { endpoint: 'http://127.0.0.1:1' });
  const site = { general: web, origins: [], entries: {} } as unknown as ReturnType<typeof siteConfig>;
  const sites = { ...(strict && config.sites), web: site };
  const parsed = configSchema.safeParse({ ...config, listen: { host }, sites, ...(!strict && { accounts: {}, clients: {} }) });
  return parsed.success ? parsed.data.sites.web!.general!.strict : parsed.error.issues.map(({ message }) => message).join('; ');
};

const frame = (src: string, box = { x: 0, y: 0, width: 400, height: 580 }) =>
  ({ tag: 'IFRAME', document: { base: 'https://example.com/' }, attributes: { src }, box, visible: true, text: '' }) as unknown as DomNode;
const found = (node: DomNode) => wallIn({ url: 'https://example.com/', dom: new Map([[1, node]]) });

describe('where the general policy can go', () => {
  it.each([
    ['https://example.com', ['https://example.com/a?b#c', 'https://example.com:443/', 'https://EXAMPLE.com./'], ['http://example.com/', 'https://example.com:8443/', 'https://www.example.com/', 'https://example.com.evil.test/', 'https://example.com@evil.test/']],
    ['https://*.example.com', ['https://a.example.com/', 'https://a.b.example.com/'], ['https://example.com/', 'https://badexample.com/']],
    ['http://localhost:*', ['http://localhost/', 'http://localhost:5173/'], ['https://localhost/', 'http://127.0.0.1:5173/']],
    ['*://example.com:*', ['http://example.com:81/', 'https://example.com/'], ['ftp://example.com/']],
  ])('%s', (pattern, inside, outside) => {
    const policy = general({ origins: [pattern] });
    expect(inside.filter((address) => !reaches(policy, address))).toEqual([]);
    expect(outside.filter((address) => reaches(policy, address))).toEqual([]);
  });

  it('is only the web, even when any site is allowed', () => {
    const policy = general({ origins: '*', except: ['https://*.example.com'] });
    expect(['https://example.org/', 'http://192.0.2.1:8080/'].filter((address) => !reaches(policy, address))).toEqual([]);
    expect(['file:///etc/passwd', 'chrome://settings', 'data:text/html,x', 'javascript:1', 'about:blank', 'https://a.example.com/'].filter((address) => reaches(policy, address))).toEqual([]);
  });

  it('is never this machine by another of its names, when one of them is excluded', () => {
    const policy = general({ origins: '*', except: ['http://127.0.0.1:4000', 'http://*.localhost:5000'] });
    const others = ['http://localhost:4000/', 'http://x.localhost:4000/', 'http://[::1]:4000/', 'http://0.0.0.0:4000/', 'http://[::ffff:127.0.0.1]:4000/', 'http://127.0.0.1:5000/'];
    expect(others.filter((address) => reaches(policy, address))).toEqual([]);
    expect(['http://localhost:4001/', 'http://192.0.2.1:4000/'].filter((address) => !reaches(policy, address))).toEqual([]);
  });

  it('is never a strict site, by any of its names', () => {
    const policy = general({ origins: '*', strict: ['https://www.market.example', 'http://127.0.0.1:4000'] });
    const names = ['https://www.market.example/', 'https://market.example/', 'http://market.example:8080/', 'https://m.market.example/', 'https://market.example./', 'https://MARKET.example/'];
    const local = ['http://127.0.0.1:4000/', 'http://localhost:4000/', 'http://x.localhost:4000/', 'http://[::1]:4000/', 'http://0.0.0.0:4000/', 'http://127.1:4000/', 'http://2130706433:4000/', 'http://[::ffff:127.0.0.1]:4000/', 'https://localhost:4000/'];
    expect([...names, ...local].filter((address) => reaches(policy, address))).toEqual([]);
    expect(['https://supermarket.example/', 'http://localhost:4001/'].filter((address) => !reaches(policy, address))).toEqual([]);
  });
});

describe('a configuration', () => {
  it('needs an explicit list next to a strict site, or beyond this machine, and the list cannot name a strict site', () => {
    expect(problems({ origins: '*' }, { strict: false })).toEqual([]);
    expect(problems({ origins: '*' }, { strict: false, host: '100.64.0.1' })).toContain('explicit list');
    expect(problems({ origins: '*' })).toContain('explicit list');
    expect(problems({ origins: ['http://127.0.0.1:4000'] })).toContain('strict site');
    // What the policy keeps away from comes from the strict sites, and not from who wrote the general one.
    expect(problems({ origins: ['https://example.com'], strict: [] })).toEqual(['http://127.0.0.1:4000']);
  });
});

describe('a page that asks for proof of a person', () => {
  it('is recognised when something has to be solved, and not by a box next to a form or a frame out of sight', () => {
    expect(found(frame('https://www.google.com/recaptcha/api2/bframe?k=1'))).toBe('captcha');
    expect(found(frame('https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html#frame=challenge&id=1'))).toBe('captcha');
    expect(found(frame('https://geo.captcha-delivery.com/captcha/?cid=1'))).toBe('captcha');
    expect(found(frame('https://www.google.com/recaptcha/api2/bframe?k=1', { x: 0, y: -10_000, width: 400, height: 580 }))).toBeNull();
    expect(found(frame('https://www.google.com/recaptcha/api2/anchor?k=1', { x: 0, y: 0, width: 304, height: 78 }))).toBeNull();
  });
});
