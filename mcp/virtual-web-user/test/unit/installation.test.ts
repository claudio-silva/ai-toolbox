import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installationFrom } from '../../src/local/installation.ts';
import { siteConfig } from '../support/setup.ts';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
  vi.stubEnv('XDG_STATE_HOME', join(folder, 'state'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true });
});

const { simulated: _, ...declarations } = siteConfig();
const market = { ...declarations, policy: 'strict', origins: ['https://market.example'], createdAt: '2026-01-15' };
/** A strict site with everything that it needs. */
const complete = {
  dataDir: 'data',
  input: 'windows',
  chrome: { executable: process.execPath, headless: false } as object,
  strict: { enabled: true, homeRouter: '02-00-00-00-00-0A' } as object | undefined,
  sites: { market, docs: { origins: ['https://docs.example'] } } as Record<string, object>,
  clients: { seller: { sites: ['market'] }, reader: { sites: ['docs'] } } as Record<string, object>,
};
const install = (change: Partial<typeof complete> = {}) => {
  const path = join(folder, 'serve.json');
  writeFileSync(path, JSON.stringify({ ...complete, ...change }));
  return installationFrom(path);
};
const withMarket = (change: object) => ({ sites: { ...complete.sites, market: { ...market, ...change } } });

describe('a strict site in the file of an installation', () => {
  it('has its declarations, away from the general sites, and a secret that is not the key of the client', () => {
    const { config, secrets, authorizationSecretsPath } = install({ strict: { ...complete.strict, limits: { sessions: { totalPerDay: 3 } } } });
    expect(config.sites.market).toMatchObject({ simulated: false, origins: ['https://market.example'], operations: { version: 'trocai-1' } });
    expect(config.sites.docs!.general!.strict).toEqual(['https://market.example']);
    expect(config).toMatchObject({ homeRouter: '02:00:00:00:00:0a', accounts: { market: { createdAt: '2026-01-15' } }, policy: { sessions: { totalPerDay: 3, perAccountPerDay: 6 } }, chrome: { flags: [] } });
    expect(config.clients).toMatchObject({ seller: { modes: ['read', 'write', 'withdraw'] }, reader: { modes: ['read', 'write'] } });
    const { seller } = secrets();
    expect(JSON.parse(readFileSync(authorizationSecretsPath!, 'utf8'))).toEqual({ seller: seller!.authorizationSecret });
    expect(seller!.authorizationSecret).not.toBe(seller!.key);
    // An application goes on signing after a restart.
    expect(install().secrets().seller).toEqual(seller);
  });

  it.each<[string, Partial<typeof complete>, string]>([
    ['is not enabled', { strict: undefined }, 'never been tried'],
    ['is enabled with something else', { strict: { enabled: 'yes' } }, 'strict.enabled'],
    ['has no router', { strict: { enabled: true } }, 'homeRouter'],
    ['has the input of the protocol', { input: 'cdp' }, '"input": "windows"'],
    ['is given to a client that does not name it', { clients: { seller: {} } }, 'explicit list'],
    ['has no origin', withMarket({ origins: [] }), 'needs at least one'],
    ['has a declaration that does not exist', withMarket({ rule: [] }), 'rule'],
    ['has a wrong declaration', withMarket({ operations: { ...market.operations, version: undefined } }), 'version'],
    ['also has the general policy', withMarket({ general: { origins: '*' } }), 'general policy'],
    ['is said to be simulated and is not', withMarket({ simulated: true }), 'public address'],
    ['has its policy misspelt', withMarket({ policy: 'Strict' }), 'policy'],
    ['has a limit that does not exist', { strict: { ...complete.strict, limits: { sessionsPerDay: 100 } } }, 'sessionsPerDay'],
    ['is in the list of a general one', { sites: { market, docs: { origins: ['https://market.example'] } } }, 'strict site'],
    ['is under the domain of a general one', { sites: { market: { ...market, origins: ['https://pt.market.example'] }, docs: { origins: ['https://market.example'] } } }, 'same domain'],
    ['has siblings in the list of a general one', { sites: { market: { ...market, origins: ['https://pt.market.example'] }, docs: { origins: ['https://docs.example', 'https://*.market.example'] } } }, 'same domain'],
    ['has a general one under it', { sites: { market, docs: { origins: ['https://help.market.example'] } } }, 'same domain'],
    ['is next to a general one without a list', { sites: { market, docs: { origins: '*' } } }, 'explicit list'],
    ['has a Chrome with other options', { chrome: { ...complete.chrome, flags: ['--lang=pt'] } }, 'chrome.flags'],
  ])('is refused when it %s', (_name, change, message) => {
    expect(() => install(change)).toThrow(message);
    expect(existsSync(join(folder, 'data', 'keys.json'))).toBe(false);
  });
});

const uploading = (uploadDir: string) => () => install({ clients: { ...complete.clients, reader: { sites: ['docs'], uploadDir } } });
it('agents cannot upload what the service keeps, such as the secrets, whatever the path is called', () => {
  mkdirSync(join(folder, 'data', 'data'), { recursive: true });
  symlinkSync(join(folder, 'data'), join(folder, 'link'));
  for (const path of ['.', 'data', 'data/data', 'link', 'link/data', 'link/..']) expect(uploading(path), path).toThrow('uploadDir');
  for (const path of ['photos', 'data-photos', 'data/uploads/reader']) expect(uploading(path), path).not.toThrow();
});
