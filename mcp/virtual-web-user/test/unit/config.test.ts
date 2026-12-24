import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CdpInput, type InputChannel } from '../../src/chrome/cdp-input.ts';
import { assertListenHost, configSchema, policySchema, type ConfigInput } from '../../src/config.ts';

const example = JSON.parse(readFileSync(new URL('../../examples/fake-market.json', import.meta.url), 'utf8')) as ConfigInput;
const site = example.sites.trocai!;
const real = { ...site, simulated: false, origins: ['https://marketplace.example'] };
/** The example with another declaration. */
const withOperations = (change: (operations: NonNullable<typeof site.operations>) => void): ConfigInput => {
  const config = structuredClone(example);
  change(config.sites.trocai!.operations!);
  return config;
};
const problems = (config: unknown) => configSchema.safeParse(config).error?.issues.map(({ message }) => message).join('; ') ?? null;

describe('configuration', () => {
  it('the example is valid', () => {
    expect(problems(example)).toBeNull();
  });

  it.each(['0.0.0.0', '::', '[::]', '', '192.168.1.10', '8.8.8.8', 'example.com', '::ffff:0.0.0.0'])('refuses to listen on "%s"', (host) => {
    expect(() => assertListenHost(host)).toThrow(/refusing to listen/);
  });

  it.each(['127.0.0.1', '::1', 'localhost', '100.101.102.103', 'fd7a:115c:a1e0::1'])('accepts %s', (host) => {
    expect(() => assertListenHost(host)).not.toThrow();
  });

  it.each([
    ['a simulated site at a public address', { ...example, sites: { trocai: { ...real, simulated: true } } }, 'public address'],
    ['test options with a real site', { ...example, chrome: { executable: 'x', profileDir: 'y', testFlags: ['--headless=new'] }, sites: { trocai: real } }, 'testFlags'],
    ['a debugging port among the options of Chrome', { ...example, chrome: { executable: 'x', profileDir: 'y', flags: ['--remote-debugging-port=9222'] } }, 'chrome.connection'],
    ['a Chrome in another machine', { ...example, chrome: { endpoint: 'http://100.64.0.1:9222' } }, 'loopback'],
    ['an unknown field', { ...example, sites: { trocai: { ...site, captchas: 'solve' } } }, 'captchas'],
    ['an account of an unknown site', { ...example, accounts: { 'trocai-main': { site: 'other' } } }, 'unknown site'],
    ['two accounts on the same site', { ...example, accounts: { ...example.accounts, 'trocai-second': { site: 'trocai' } } }, 'on the same site trocai'],
    ['two sites with an origin in common', { ...example, sites: { trocai: site, again: site } }, 'in common'],
    ['a client with an unknown account', { ...example, clients: { demo: { accounts: ['other'], modes: ['read'] } } }, 'unknown account'],
    ['a link that free steps could click', { ...example, sites: { trocai: { ...site, rules: [{ role: 'link', name: 'Remover', class: 'navigation' }] } } }, 'link'],
    ['a box without the text that shows its state', { ...example, sites: { trocai: { ...site, operations: { ...site.operations!, view: { ...site.operations!.view!, fields: { ...site.operations!.view!.fields, pickup: 'css:p' } } } } } }, 'pickup'],
    ['a confirmation that does not identify the listing', { ...example, sites: { trocai: { ...site, operations: { ...site.operations!, withdraw: { button: 'button:Remover', confirm: { dialog: 'dialog:Remover?', button: 'button:Sim' } } } } } }, 'expected'],
    ['an amount without limits of its own', withOperations(({ edit }) => { delete edit!.form.fields.price!.spends; }), 'edit.price is an amount'],
    ['a destination that does not say which object it is for', withOperations(({ message }) => { message!.form.submit.to = '/api/mensagens'; }), 'nothing ties the destination'],
    ['an entry that may not load the page again', { ...example, sites: { trocai: { ...site, entries: { ...site.entries, 'my-listings': '/os-meus-anuncios#lista' } } } }, 'fragment'],
    ['a form that may save by itself', { ...example, sites: { trocai: { ...site, operations: { ...site.operations!, edit: { ...site.operations!.edit!, form: { ...site.operations!.edit!.form, savesOnlyWhenSubmitted: false } } } } } }, 'expected true'],
    ['a field that spends a kind without limits', withOperations(({ edit }) => { edit!.form.fields.price!.spends = 'promotion'; }), 'no limits for promotion'],
    ['a kind of write without limits', { ...example, policy: { writes: { accept: {} } } }, 'has no limit'],
  ])('refuses %s', (_, config, message) => {
    expect(problems(config)).toContain(message);
  });

  it('the limits keep their defaults unless changed', () => {
    expect(policySchema.parse({})).toMatchObject({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      window: { start: 540, end: 1440 },
      sessions: { perAccountPerDay: 6, totalPerDay: 12, maxMinutes: 25, gapMinutes: 20 },
      withdrawal: { maxMinutes: 5, maxPages: 10, perSalePerAccount: 3 },
      pace: { minMs: 2000, pauseMs: [5000, 18_000], maxPages: 30 },
    });
  });

  it('a limit of a kind of write leaves the others of that kind, and the other kinds, as they were', () => {
    const { writes } = policySchema.parse({ writes: { publish: { perDay: 2 }, message: { perDay: 10 }, price: { objectIntervalHours: 72 } } });
    expect(writes).toEqual({
      publish: { perDay: 2, perDayNewAccount: 1, countsAs: [] },
      edit: { perDay: 4, countsAs: [] },
      price: { objectIntervalHours: 72, countsAs: ['edit'] },
      message: { perDay: 10, perHour: 6, minReplyDelayMs: 120_000, countsAs: [] },
      withdraw: { countsAs: ['edit'] },
    });
  });

  it('input through CDP only accepts simulated sites', () => {
    const input = new CdpInput({} as InputChannel);
    expect([input.accepts({ simulated: true }), input.accepts({ simulated: false })]).toEqual([true, false]);
  });
});
