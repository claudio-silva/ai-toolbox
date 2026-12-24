import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigInput, Secrets } from '../../src/config.ts';
import type { ServiceOptions } from '../../src/service.ts';

export const SITE = 'trocai';
export const ACCOUNT = 'trocai-main';
export const CLIENT = 'demo';
/** A Wednesday, inside the activity window. */
export const START = '2026-12-23T11:00:00Z';

const example = JSON.parse(readFileSync(new URL('../../examples/fake-market.json', import.meta.url), 'utf8')) as ConfigInput;

type SiteInput = ConfigInput['sites'][string];

/** Free steps may also use the forms, in the trials that are about the steps themselves. */
export const FORMS: Partial<SiteInput> = {
  rules: [
    ...example.sites.trocai!.rules!,
    ...['textbox', 'combobox', 'checkbox', 'spinbutton'].map((role) => ({ role: role as 'textbox', name: '*', class: 'navigation' as const })),
    { page: '/anuncios/*', role: 'button', name: ['Mover fotografia *', 'Carregar fotografias'], class: 'navigation' },
  ],
};
export interface Overrides {
  config?: Partial<ConfigInput>;
  site?: Partial<SiteInput>;
  options?: Partial<ServiceOptions>;
  seed?: number;
  start?: string;
  /** Reuses the data of a previous service. */
  dataDir?: string;
}

export const secretsFor = (clients: string[]): Secrets =>
  Object.fromEntries(clients.map((client) => [client, { key: `key-of-${client}-`.padEnd(40, 'k'), authorizationSecret: `secret-of-${client}-`.padEnd(40, 's') }]));

/** The example site, for a test that changes a part of it. */
export const siteConfig = (): SiteInput => structuredClone(example.sites.trocai!);

export function configFor(market: { url: string }, dataDir: string, chrome: ConfigInput['chrome'], { config = {}, site = {} }: Overrides = {}): ConfigInput {
  const base = example.sites.trocai!;
  return {
    ...example,
    listen: {},
    dataDir,
    chrome,
    // Short times where they are real, and the default limits everywhere else.
    settle: { quietMs: 60, maxMs: 3000 },
    policy: { timeZone: 'Europe/Lisbon', startJitterMs: { routine: [0, 0], withdraw: [0, 0] } },
    sites: { [SITE]: { ...base, origins: [market.url], ...site } },
    clients: { [CLIENT]: { ...example.clients.demo!, uploadDir: join(dataDir, 'photos') } },
    ...config,
  };
}

/** The marketplace under another name, which for the service and for the cookies of the browser is another site. */
export const fairUrl = (market: { url: string }, host = 'localhost'): string => market.url.replace('127.0.0.1', host);
export const FAIR = 'feira';
export const FAIR_CLIENT = 'second';

/** A second client, with an account in a second site: an account needs a site of its own. */
export function withFair(market: { url: string }, dataDir = '/unused'): Pick<ConfigInput, 'sites' | 'accounts' | 'clients'> {
  const { sites, accounts, clients } = configFor(market, dataDir, { endpoint: 'http://127.0.0.1:1' });
  return {
    sites: { ...sites, [FAIR]: { ...sites[SITE]!, origins: [fairUrl(market)] } },
    accounts: { ...accounts, 'feira-main': { site: FAIR } },
    clients: { ...clients, [FAIR_CLIENT]: { accounts: ['feira-main'], modes: ['read', 'withdraw'] } },
  };
}

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
/** Photos with different contents: what follows the end of a PNG is ignored. */
export const PHOTOS: Record<string, Buffer> = Object.fromEntries(['1.png', '2.png', '3.png'].map((name) => [name, Buffer.concat([pixel, Buffer.from(name)])]));
export const digestsOf = (names: string[]): string[] => names.map((name) => createHash('sha256').update(PHOTOS[name]!).digest('hex'));

/** Fills the folder from which the client uploads. */
export function addPhotos(dataDir: string): void {
  mkdirSync(join(dataDir, 'photos'), { recursive: true });
  for (const [name, bytes] of Object.entries(PHOTOS)) writeFileSync(join(dataDir, 'photos', name), bytes);
}
