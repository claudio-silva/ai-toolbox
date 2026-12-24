import { randomBytes } from 'node:crypto';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { assertListenHost, configSchema, connectionSchema, macAddress, type Config, type ConfigInput, type Secrets } from '../config.ts';
import { originPattern, type General } from '../general.ts';
import { firstIssue } from '../steps.ts';
import { VERSION } from '../version.ts';
import { allowedSites } from './allowed-sites.ts';
import { findChrome, hasDisplay } from './find-chrome.ts';
import { keysFor, makePrivate, readJson, stateDir } from './state.ts';

/** The only client of the service that local agents share. */
export const LOCAL = 'local';

const name = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/i, 'must have only letters, digits, and . _ -');
const generalSite = z.strictObject({ policy: z.literal('general').default('general'), origins: z.union([z.literal('*'), z.array(originPattern).min(1)]), except: z.array(originPattern).default([]), maxMinutes: z.number().positive().max(600).optional() });
type GeneralSite = z.output<typeof generalSite>;
/** Its declarations are the ones of the configuration of the service, which checks every one of them and refuses what it does not know. */
const strictSite = z.looseObject({ policy: z.literal('strict'), createdAt: z.iso.date().optional(), general: z.undefined('a strict site cannot have the general policy as well').optional() });
type StrictSite = z.output<typeof strictSite>;
const isStrictSite = (value: unknown): boolean => typeof value === 'object' && value !== null && 'policy' in value && value.policy === 'strict';
/** What the owner of an installation writes. It is translated to the configuration of the service, which has much more. */
const fileSchema = z.strictObject({
  listen: z.strictObject({ host: z.string().default('127.0.0.1'), port: z.int().min(0).max(65_535).default(4720), names: z.array(z.string()).default([]) }).prefault({}),
  dataDir: z.string().optional(),
  input: z.enum(['cdp', 'windows']).default('cdp'),
  chrome: z.strictObject({ executable: z.string().optional(), connection: connectionSchema.optional(), headless: z.boolean().optional(), flags: z.array(z.string()).default([]) }).prefault({}),
  /** What only applies to strict sites, which nobody has tried on a real one: they are refused until the owner enables them here. */
  strict: z.strictObject({ enabled: z.boolean().default(false), homeRouter: macAddress.optional(), limits: z.record(z.string(), z.unknown()).optional() }).prefault({}),
  sites: z.record(name, z.unknown().transform((value, context): GeneralSite | StrictSite => {
    const parsed = (isStrictSite(value) ? strictSite : generalSite).safeParse(value);
    if (parsed.success) return parsed.data;
    context.addIssue(firstIssue(parsed.error));
    return z.NEVER;
  })).refine((sites) => Object.keys(sites).length > 0, 'needs at least one site'),
  clients: z.record(name, z.strictObject({ sites: z.array(name).min(1).optional(), uploadDir: z.string().optional(), manual: z.boolean().default(false) })).refine((clients) => Object.keys(clients).length > 0, 'needs at least one client'),
});
type InstallationFile = z.output<typeof fileSchema>;
type SiteInput = (Pick<General, 'origins' | 'except'> & { policy: 'general'; maxMinutes?: number | undefined }) | StrictSite;

export interface Installation {
  config: Config;
  /** Creates the keys that are missing. Two services that start together must not both do it. */
  secrets: () => Secrets;
  keysPath: string;
  /** The secrets with which the applications of clients sign authorizations, or null when no client has a strict site. */
  authorizationSecretsPath: string | null;
}

/** For the agents of this machine, with a Chrome profile of its own, and only the sites that its owner has allowed at the moment. */
export function localInstallation(port = 0): Installation {
  const folder = makePrivate(stateDir());
  const { sites: _, ...file } = fileSchema.parse({ listen: { port }, sites: { web: { origins: '*' } }, clients: { [LOCAL]: { manual: true } } });
  return install({ ...file, sites: { web: { policy: 'general', origins: allowedSites, except: [] } } }, folder, folder);
}

export function installationFrom(path: string, port?: number): Installation {
  const content = readJson(path);
  if (content === null) throw new Error(`${path} does not exist`);
  const parsed = fileSchema.safeParse(content);
  if (!parsed.success) throw new Error(`${path} is not valid: ${firstIssue(parsed.error)}`);
  const file = port === undefined ? parsed.data : { ...parsed.data, listen: { ...parsed.data.listen, port } };
  assertListenHost(file.listen.host);
  const base = dirname(resolve(path));
  // The owner chose the folder, which may have other things, so only what the service puts in it is closed to other users.
  return install(file, file.dataDir === undefined ? makePrivate(join(stateDir(), 'serve')) : resolve(base, file.dataDir), base);
}

/** Whatever is missing for a strict site refuses the whole file. */
function checkStrict(sites: readonly { site: string; isReal: boolean }[], { enabled, homeRouter, limits }: InstallationFile['strict'], input: InstallationFile['input'], clients: InstallationFile['clients']): void {
  const [first] = sites;
  if (!first) {
    if (limits ?? homeRouter) throw new Error('"strict" has settings, and no site has the strict policy');
    return;
  }
  if (!enabled) throw new Error(`the site ${first.site} has the strict policy, which has never been tried on a real site. Only the owner of the installation can enable it, with "strict": { "enabled": true }; otherwise, remove the site, or keep every agent away from it with "except"`);
  const open = Object.entries(clients).find(([, { sites: own }]) => own === undefined);
  if (open) throw new Error(`the client ${open[0]} needs an explicit list of sites, because the site ${first.site} has the strict policy`);
  const real = sites.find(({ isReal }) => isReal);
  if (!real) return;
  if (input !== 'windows') throw new Error(`the site ${real.site} has the strict policy, which needs "input": "windows"`);
  if (homeRouter === undefined) throw new Error(`the site ${real.site} has the strict policy, which needs strict.homeRouter; the command home-router prints it`);
}

function siteOf(value: SiteInput): ConfigInput['sites'][string] {
  if (value.policy === 'general') {
    const { origins, except, maxMinutes } = value;
    return { general: { origins, except, ...(maxMinutes !== undefined && { maxMinutes }) }, origins: [], entries: {} };
  }
  const { policy: _, createdAt: __, general: ___, ...declarations } = value;
  return declarations as unknown as ConfigInput['sites'][string];
}

const contains = (outer: string, inner: string): boolean => {
  const path = relative(outer, inner);
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};
/**
 * An agent may upload any file of its folder to a site and read it there, so the folder may not give it what the service
 * keeps, such as the secrets. Inside the data folder, only the place of the uploads is acceptable.
 */
function checkUploads(client: string, uploadDir: string, folder: string): void {
  const [uploads, data] = [realpathSync.native(uploadDir), realpathSync.native(folder)];
  if (contains(uploads, data) || (contains(data, uploads) && !contains(join(data, 'uploads'), uploads))) throw new Error(`clients.${client}.uploadDir (${uploadDir}) cannot contain the data folder of the service (${folder}) or be inside it, because the client could upload the keys and the secrets`);
}

/** For the service of this machine, which has no configuration file. */
function chosenConnection(): 'port' | 'pipe' {
  const { VIRTUAL_WEB_USER_CONNECTION: chosen } = process.env;
  if (!chosen || chosen === '$VIRTUAL_WEB_USER_CONNECTION') return 'port';
  const parsed = connectionSchema.safeParse(chosen);
  if (!parsed.success) throw new Error(`VIRTUAL_WEB_USER_CONNECTION must be "port" or "pipe", and not ${JSON.stringify(chosen)}`);
  return parsed.data;
}

function install({ listen, input: inputKind, chrome, strict, sites, clients }: Omit<InstallationFile, 'sites'> & { sites: Record<string, SiteInput> }, folder: string, base: string): Installation {
  const strictSites = Object.entries(sites).flatMap(([site, value]) => (value.policy === 'strict' ? [{ site, isReal: value.simulated !== true }] : []));
  checkStrict(strictSites, strict, inputKind, clients);
  const isStrictClient = (client: string) => strictSites.some(({ site }) => clients[client]!.sites?.includes(site));
  for (const own of ['data', 'chrome-profile', 'uploads']) makePrivate(join(folder, own));
  const headless = chrome.headless ?? !hasDisplay();
  if (inputKind === 'windows' && headless) throw new Error('the input of Windows needs a Chrome with a window, and "headless" is true');
  const uploads = (client: string, chosen: string | undefined) => {
    const path = chosen === undefined ? join(folder, 'uploads', client) : resolve(base, chosen);
    mkdirSync(path, { recursive: true });
    checkUploads(client, path, folder);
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
      // With a real strict site, Chrome starts without any option that is not needed, and the configuration refuses those of the owner.
      flags: [...(strictSites.some(({ isReal }) => isReal) ? [] : ['--no-first-run', '--no-default-browser-check', ...(headless ? ['--headless=new', '--window-size=1280,900'] : [])]), ...chrome.flags],
    },
    ...(strict.homeRouter !== undefined && { homeRouter: strict.homeRouter }),
    ...(strict.limits && { policy: strict.limits as ConfigInput['policy'] }),
    sites: Object.fromEntries(Object.entries(sites).map(([site, value]) => [site, siteOf(value)])),
    // The service thinks of a site as an account that is signed in; here they are the same.
    accounts: Object.fromEntries(Object.entries(sites).map(([site, value]) => [site, { site, ...(value.policy === 'strict' && value.createdAt !== undefined && { createdAt: value.createdAt }) }])),
    clients: Object.fromEntries(Object.entries(clients).map(([client, own]) => [client, { accounts: own.sites ?? Object.keys(sites), modes: ['read', 'write', ...(isStrictClient(client) ? ['withdraw' as const] : [])], uploadDir: uploads(client, own.uploadDir), manual: own.manual }])),
  };
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) throw new Error(`the configuration is not valid: ${firstIssue(parsed.error)}`);
  const keysPath = join(folder, 'keys.json');
  const signing = Object.keys(clients).filter(isStrictClient);
  const signingPath = join(folder, 'authorization-secrets.json');
  const secrets = () => {
    const keys = keysFor(keysPath, Object.keys(clients));
    // Apart from the keys, because an agent has its key and must not be able to authorize itself.
    const signed = signing.length > 0 ? keysFor(signingPath, signing) : {};
    // For the others nobody can sign: with the general policy there are no authorizations.
    return Object.fromEntries(Object.keys(clients).map((client) => [client, { key: keys[client]!, authorizationSecret: isStrictClient(client) ? signed[client]! : randomBytes(32).toString('hex') }]));
  };
  return { config: parsed.data, secrets, keysPath, authorizationSecretsPath: signing.length > 0 ? signingPath : null };
}
