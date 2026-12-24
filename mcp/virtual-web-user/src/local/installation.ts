import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { assertListenHost, configSchema, connectionSchema, type Config, type ConfigInput, type Secrets } from '../config.ts';
import { originPattern } from '../general.ts';
import { firstIssue } from '../steps.ts';
import { VERSION } from '../version.ts';
import { findChrome, hasDisplay } from './find-chrome.ts';
import { keysFor, makePrivate, readJson, stateDir } from './state.ts';

/** The only client of the service that local agents share. */
export const LOCAL = 'local';

const name = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/i, 'must have only letters, digits, and . _ -');
/** What the owner of an installation writes. It is translated to the configuration of the service, which has much more. */
const fileSchema = z.strictObject({
  listen: z.strictObject({ host: z.string().default('127.0.0.1'), port: z.int().min(0).max(65_535).default(4720), names: z.array(z.string()).default([]) }).prefault({}),
  dataDir: z.string().optional(),
  input: z.enum(['cdp', 'windows']).default('cdp'),
  chrome: z.strictObject({ executable: z.string().optional(), connection: connectionSchema.optional(), headless: z.boolean().optional(), flags: z.array(z.string()).default([]) }).prefault({}),
  sites: z.record(name, z.strictObject({ policy: z.literal('general').default('general'), origins: z.union([z.literal('*'), z.array(originPattern).min(1)]), except: z.array(originPattern).default([]), maxMinutes: z.number().positive().max(600).optional() })).refine((sites) => Object.keys(sites).length > 0, 'needs at least one site'),
  clients: z.record(name, z.strictObject({ sites: z.array(name).min(1).optional(), uploadDir: z.string().optional(), manual: z.boolean().default(false) })).refine((clients) => Object.keys(clients).length > 0, 'needs at least one client'),
});
type InstallationFile = z.output<typeof fileSchema>;

export interface Installation {
  config: Config;
  /** Creates the keys that are missing. Two services that start together must not both do it. */
  secrets: () => Secrets;
  keysPath: string;
}

/** Without any configuration: any site, with a Chrome profile of its own, for the agents of this machine. */
export function localInstallation(port = 0): Installation {
  const folder = makePrivate(stateDir());
  const file = fileSchema.parse({ listen: { port }, sites: { web: { origins: '*' } }, clients: { [LOCAL]: { manual: true } } });
  return install(file, folder, folder);
}

export function installationFrom(path: string, port?: number): Installation {
  const content = readJson(path);
  if (content === null) throw new Error(`${path} does not exist`);
  refuseStrict(content);
  const parsed = fileSchema.safeParse(content);
  if (!parsed.success) throw new Error(`${path} is not valid: ${firstIssue(parsed.error)}`);
  const file = port === undefined ? parsed.data : { ...parsed.data, listen: { ...parsed.data.listen, port } };
  assertListenHost(file.listen.host);
  const base = dirname(resolve(path));
  // The owner chose the folder, which may have other things, so only what the service puts in it is closed to other users.
  return install(file, file.dataDir === undefined ? makePrivate(join(stateDir(), 'serve')) : resolve(base, file.dataDir), base);
}

/** The strict policy has not been tried on any real site, and the configuration file has no place for its declarations, so this version does not offer it. */
function refuseStrict(content: unknown): void {
  const sites = z.looseObject({ sites: z.record(z.string(), z.looseObject({ policy: z.unknown().optional() })) }).safeParse(content);
  const strict = sites.success ? Object.entries(sites.data.sites).find(([, { policy }]) => policy === 'strict') : undefined;
  if (strict) throw new Error(`the site ${strict[0]} has the strict policy, which this version does not support yet; remove the site, or keep every agent away from it with "except"`);
}

/** For the service of this machine, which has no configuration file. */
function chosenConnection(): 'port' | 'pipe' {
  const { VIRTUAL_WEB_USER_CONNECTION: chosen } = process.env;
  if (!chosen || chosen === '$VIRTUAL_WEB_USER_CONNECTION') return 'port';
  const parsed = connectionSchema.safeParse(chosen);
  if (!parsed.success) throw new Error(`VIRTUAL_WEB_USER_CONNECTION must be "port" or "pipe", and not ${JSON.stringify(chosen)}`);
  return parsed.data;
}

function install({ listen, input: inputKind, chrome, sites, clients }: InstallationFile, folder: string, base: string): Installation {
  for (const own of ['data', 'chrome-profile', 'uploads']) makePrivate(join(folder, own));
  const headless = chrome.headless ?? !hasDisplay();
  if (inputKind === 'windows' && headless) throw new Error('the input of Windows needs a Chrome with a window, and "headless" is true');
  const uploads = (client: string, chosen: string | undefined) => {
    const path = chosen === undefined ? join(folder, 'uploads', client) : resolve(base, chosen);
    mkdirSync(path, { recursive: true });
    return path;
  };
  for (const [client, { sites: own = [] }] of Object.entries(clients)) {
    const unknown = own.find((site) => !Object.hasOwn(sites, site));
    if (unknown !== undefined) throw new Error(`the client ${client} refers to the unknown site ${unknown}`);
  }
  const input: ConfigInput = {
    version: VERSION,
    node: 'local',
    listen,
    dataDir: join(folder, 'data'),
    input: inputKind,
    chrome: {
      executable: chrome.executable ?? findChrome(),
      profileDir: join(folder, 'chrome-profile'),
      connection: chrome.connection ?? chosenConnection(),
      flags: ['--no-first-run', '--no-default-browser-check', ...(headless ? ['--headless=new', '--window-size=1280,900'] : []), ...chrome.flags],
    },
    // The general policy does not check the connection.
    homeOperator: 'not-checked',
    sites: Object.fromEntries(Object.entries(sites).map(([site, { origins, except, maxMinutes }]) => [site, { general: { origins, except, ...(maxMinutes !== undefined && { maxMinutes }) }, origins: [], entries: {} }])),
    // The service thinks of a site as an account that is signed in; here they are the same.
    accounts: Object.fromEntries(Object.keys(sites).map((site) => [site, { site }])),
    clients: Object.fromEntries(Object.entries(clients).map(([client, own]) => [client, { accounts: own.sites ?? Object.keys(sites), modes: ['read', 'write'], uploadDir: uploads(client, own.uploadDir), manual: own.manual }])),
  };
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) throw new Error(`the configuration is not valid: ${firstIssue(parsed.error)}`);
  const keysPath = join(folder, 'keys.json');
  const secrets = () => {
    const keys = keysFor(keysPath, Object.keys(clients));
    // Nobody can sign authorizations: with the general policy there are none.
    return Object.fromEntries(Object.keys(clients).map((client) => [client, { key: keys[client]!, authorizationSecret: randomBytes(32).toString('hex') }]));
  };
  return { config: parsed.data, secrets, keysPath };
}
