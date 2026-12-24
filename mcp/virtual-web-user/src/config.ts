import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { conflicts, generalSchema, sharingDomain } from './general.ts';
import { isAriaRole } from './page/roles.ts';

/** As Windows, or most routers, write it. */
export const macAddress = z
  .string()
  .regex(/^[\da-f]{2}([:-][\da-f]{2}){5}$/i, 'must be a MAC address such as 02:00:00:00:00:01')
  .transform((value) => value.toLowerCase().replaceAll('-', ':'));

const id = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/i);
const mode = z.enum(['read', 'write', 'withdraw']);
/** A path in which `*` matches any text and `{object}` one path segment. */
const pathPattern = z.string().regex(/^(\/|\*$)/);
const objectPattern = pathPattern.refine((value) => value.includes('{object}'), 'must contain {object}');
const role = z.string().refine(isAriaRole, 'must be an ARIA role');
const target = z.string().min(1).refine((value) => !value.includes('{object}'), 'only what an edit, a withdrawal, or a message presses can have {object}');
/** The same, where `{object}` stands for the authorized object. */
const objectTarget = z.string().min(1);
/** Where the browser itself sends a press, or `script` when only a script of the page can tell. */
const destination = z.union([z.literal('script'), pathPattern.refine((value) => value !== '*', 'must identify the address')]);
/** Hidden fields sent with a press, by their `name`: the field whose approved value each one repeats, a text with the authorized `{object}`, or the statement that nobody checks it. */
const hidden = z.record(z.string(), z.union([z.string().min(1), z.strictObject({ unverified: z.literal(true) })])).default({});
export type Hidden = z.output<typeof hidden>;
const range = z.tuple([z.int().nonnegative(), z.int().nonnegative()]).refine(([min, max]) => min <= max, 'must be ordered');

const localTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/)
  .transform((value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3)));

const writeLimits = z.strictObject({
  perDay: z.int().positive().optional(),
  /** Replaces `perDay` during the first days of an account. */
  perDayNewAccount: z.int().positive().optional(),
  perHour: z.int().positive().optional(),
  /** At most one for the same object in this many hours. */
  objectIntervalHours: z.number().positive().optional(),
  /** Also spends the limits of these kinds. */
  countsAs: z.array(id).optional(),
  /** The write answers something received at a known instant, and may not follow it sooner than this. */
  minReplyDelayMs: z.int().positive().optional(),
});
export type WriteLimits = z.output<typeof writeLimits> & { countsAs: string[] };

const WRITES: Record<string, z.output<typeof writeLimits>> = {
  publish: { perDay: 3, perDayNewAccount: 1 },
  edit: { perDay: 4 },
  price: { objectIntervalHours: 48, countsAs: ['edit'] },
  message: { perHour: 6, perDay: 20, minReplyDelayMs: 120_000 },
  withdraw: { countsAs: ['edit'] },
};
/** Each field replaces only its own default, so that to set one limit never removes another. */
function withDefaultLimits(given: Record<string, z.output<typeof writeLimits>>): Record<string, WriteLimits> {
  const kinds = [...new Set([...Object.keys(WRITES), ...Object.keys(given)])];
  return Object.fromEntries(kinds.map((kind) => [kind, { countsAs: [], ...WRITES[kind], ...given[kind] }]));
}

/** The limits of strict sites. The defaults are deliberately low; changing them is a decision of the user. */
export const policySchema = z
  .strictObject({
    timeZone: z.string().default(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
    window: z.strictObject({ start: localTime, end: localTime }).prefault({ start: '09:00', end: '24:00' }),
    sessions: z
      .strictObject({
        perAccountPerDay: z.int().positive().default(6),
        totalPerDay: z.int().positive().default(12),
        maxMinutes: z.number().positive().default(25),
        gapMinutes: z.number().nonnegative().default(20),
      })
      .prefault({}),
    withdrawal: z
      .strictObject({
        maxMinutes: z.number().positive().default(5),
        maxPages: z.int().positive().default(10),
        perSalePerAccount: z.int().positive().default(3),
      })
      .prefault({}),
    pace: z
      .strictObject({
        minMs: z.int().positive().default(2000),
        pauseMs: range.default([5000, 18_000]),
        maxPages: z.int().positive().default(30),
      })
      .prefault({}),
    newAccountDays: z.int().nonnegative().default(7),
    writes: z.record(id, writeLimits).prefault({}).transform(withDefaultLimits),
    challenges: z
      .strictObject({
        pauseHours: z.number().positive().default(24),
        suspendAfter: z.int().positive().default(2),
        withinDays: z.number().positive().default(7),
      })
      .prefault({}),
    startJitterMs: z.strictObject({ routine: range.default([5000, 90_000]), withdraw: range.default([1000, 10_000]) }).prefault({}),
    /** How long to wait for the answer about the router, after which it counts as unknown. */
    networkMs: z.strictObject({ routine: z.int().positive().default(15_000), withdraw: z.int().positive().default(10_000) }).prefault({}),
    leaseMs: z.int().positive().default(120_000),
    queueMs: z.int().positive().default(1_800_000),
    /** The user counts as away after this long without touching the mouse or the keyboard, and only then do sessions start. */
    userQuietMs: z.int().nonnegative().default(300_000),
    preemptMs: z.int().positive().max(60_000).default(60_000),
    /** Sessions end this long before a limit, so that nothing is still running when it is reached. */
    marginMs: z.int().positive().default(2000),
  })
  .superRefine((policy, context) => {
    if (policy.window.start >= policy.window.end) context.addIssue('the activity window must start before it ends');
    if (policy.pace.pauseMs[0] < policy.pace.minMs) context.addIssue('pace.pauseMs cannot be shorter than pace.minMs');
    for (const [kind, limits] of Object.entries(policy.writes)) {
      for (const other of limits.countsAs) if (!policy.writes[other]) context.addIssue(`writes.${kind}.countsAs: unknown kind ${other}`);
      const limited = [limits, ...limits.countsAs.map((other) => policy.writes[other])].some((l) => l && (l.perDay ?? l.perHour ?? l.objectIntervalHours));
      if (!limited) context.addIssue(`writes.${kind} has no limit`);
    }
  });
export type Policy = z.output<typeof policySchema>;

const rule = z
  .strictObject({
    page: pathPattern.default('*'),
    role,
    /** Compared like a target; `*` matches any text, for labels with a number or a title. */
    name: z.union([target, z.array(target).min(1)]),
    /** What a free step may do with this control: use it to navigate and to read, or nothing. Without a rule, nothing. */
    class: z.enum(['navigation', 'forbidden']),
    /** The click loads another page. */
    opensPage: z.boolean().default(false),
    /** The form that the button submits, always with `get`. Without it, the rule does not allow a submission. */
    submits: pathPattern.refine((value) => value !== '*', 'must identify the form').optional(),
  })
  .refine((value) => value.class === 'forbidden' || value.role !== 'link', 'a link is followed with open, to an address in navigable');
export type Rule = z.output<typeof rule>;

/** An element whose whole text has a known form; `{object}` is the identifier in it. */
const identified = z.strictObject({ at: target, is: z.string().refine((value) => value.split('{object}').length === 2, 'must contain {object} once').default('{object}') });
export type Identified = z.output<typeof identified>;

/** One field of a form that a person fills in. */
const field = z.strictObject({
  at: target,
  /** How its value is written and compared: with `decimal`, `45` and `45,00` are the same amount. */
  as: z.enum(['text', 'decimal', 'choice', 'check']).default('text'),
  /** What it holds in a new form; by default nothing, or not checked. */
  empty: z.string().optional(),
  /** The kind of write in the policy whose limits a change of this field also spends. Every amount needs one, and a price is always an amount. */
  spends: id.optional(),
});
export type FieldConfig = z.output<typeof field>;

const form = z
  .strictObject({
    /** Every field that people see. Any other field in the form refuses the operation. */
    fields: z.record(id, field).refine((fields) => Object.keys(fields).length > 0, 'needs at least one field'),
    hidden,
    submit: z.strictObject({ button: objectTarget, to: destination }),
    /** A statement of whoever writes the declaration: nothing is saved before the form is submitted. Another form is not supported. */
    savesOnlyWhenSubmitted: z.literal(true),
  })
  .refine((value) => Object.values(value.hidden).every((source) => typeof source !== 'string' || source.includes('{object}') || Object.hasOwn(value.fields, source)), 'hidden refers to an unknown field');
export type FormConfig = z.output<typeof form>;

/** Where a listing shows a field, and what it shows for one that is a check box. */
const shown = z.union([target, z.strictObject({ at: target, checked: z.string().min(1), unchecked: z.string().min(1) })]);

/** A button outside the forms that people fill in, and what is sent when it is pressed. */
const pressed = { button: objectTarget, to: destination, hidden: hidden.refine((value) => Object.values(value).every((source) => typeof source !== 'string' || source.includes('{object}')), 'a withdrawal has no fields to repeat') };

/** Whether something in a declared press ties it to the authorized object, when its destination can be seen. */
const isTied = ({ button, to, hidden: sent }: { button: string; to: string; hidden: Hidden }) => to === 'script' || [button, to, ...Object.values(sent)].some((part) => typeof part === 'string' && part.includes('{object}'));

/**
 * How this site publishes, edits, withdraws, and answers. It belongs to whoever installs the service, and no request
 * can change it. An operation that is not completely described here does not exist.
 */
const operations = z
  .strictObject({
    /** Changes with the content. An authorization is only valid for the version that was approved. */
    version: z.string().min(1).max(80),
    /** Where every page shows the signed-in account, and what it shows. */
    account: z.strictObject({ at: target, is: z.string().min(1) }),
    /** Buttons that only close something that covers the page. They are used when they are there. */
    dismiss: z.array(target).default([]),
    /** The page with all the listings of the account, one in each row. */
    listings: z
      .strictObject({
        entry: id,
        row: target,
        /** The link of each row to its listing. */
        link: objectPattern,
        /** Inside the row. */
        status: target,
        active: z.string().min(1),
        withdrawn: z.string().min(1),
        /** How many rows the page says that it has; the first number in the text. */
        count: target,
      })
      .optional(),
    /** The page of a listing as it is published, which never shows what is still being typed. `fields` has the same names as the forms. */
    view: z.strictObject({ object: identified, fields: z.record(id, shown), photo: target }).optional(),
    publish: z.strictObject({ entry: id, form, photos: z.strictObject({ button: target, thumbnail: target }), landing: pathPattern }).optional(),
    edit: z
      .strictObject({
        /** In the page of the listing; it leads to the form, and submits nothing. */
        open: objectTarget,
        page: objectPattern,
        object: identified,
        form,
        thumbnail: target,
        landing: pathPattern,
      })
      .optional(),
    withdraw: z
      .strictObject({
        /** Inside the row. */
        ...pressed,
        /** Without it, the first button withdraws. A dialog that does not identify the listing is not supported. */
        confirm: z.strictObject({ dialog: target, object: identified, ...pressed }).optional(),
      })
      .optional(),
    message: z
      .strictObject({
        entry: id,
        link: objectPattern,
        object: identified,
        /** Every message of the conversation, in order, and the attribute that identifies each one. */
        item: target,
        id: z.string().min(1),
        /** Which of them the account sent, and where each one has its text. */
        own: target,
        text: target,
        form: form.refine(({ fields }) => Object.keys(fields).join() === 'text', 'the only field of a message is text'),
      })
      .optional(),
  })
  .superRefine(({ listings, view, publish, edit, withdraw, message }, context) => {
    for (const [name, press] of Object.entries({
      edit: edit && { ...edit.form.submit, hidden: edit.form.hidden },
      withdraw,
      'withdraw.confirm': withdraw?.confirm,
      message: message && { ...message.form.submit, hidden: message.form.hidden },
    })) {
      if (press && !isTied(press)) context.addIssue(`${name}: nothing ties the destination to the authorized object; use {object} in to, hidden, or button`);
    }
    // The object of a publication does not exist on the site yet.
    if (publish && JSON.stringify(publish.form).includes('{object}')) context.addIssue('publish: the form cannot have {object}');
    if ((publish ?? edit ?? withdraw) && !listings) context.addIssue('publish, edit and withdraw need listings');
    for (const [name, operation] of Object.entries({ publish, edit })) {
      if (!operation) continue;
      const [filled, viewed] = [Object.keys(operation.form.fields), Object.keys(view?.fields ?? {})].map((names) => names.toSorted().join());
      if (filled !== viewed) context.addIssue(`${name} needs a view with the same fields as its form, to prove what was saved`);
      for (const [key, { as }] of Object.entries(operation.form.fields)) {
        if ((as === 'check') !== (typeof view?.fields[key] === 'object')) context.addIssue(`view.fields.${key}: checked and unchecked are for check boxes, and only for them`);
      }
    }
  });
export type Operations = z.output<typeof operations>;
export const OPERATIONS = ['publish', 'edit', 'withdraw', 'message'] as const;
export type OperationName = (typeof OPERATIONS)[number];

const challenge = z
  .strictObject({
    type: z.enum(['captcha', '2fa', 'identity', 'block', 'login', 'unexpected']),
    page: pathPattern.optional(),
    visible: target.optional(),
  })
  .refine((value) => value.page !== undefined || value.visible !== undefined, 'needs page or visible');

const site = z
  .strictObject({
    /** Only simulated sites accept input through CDP. */
    simulated: z.boolean().default(false),
    /** The general policy, in the place of everything below, which describes a site with the strict one. */
    general: generalSchema.optional(),
    origins: z.array(z.url().transform((value) => new URL(value).origin)),
    excludedPaths: z.array(pathPattern).default([]),
    /** Origins of frames that never have anything to do with the work, such as advertising. Any other frame that is not read makes an absence uncertain. */
    ignoredFrames: z.array(z.url().transform((value) => new URL(value).origin)).default([]),
    /** Without a fragment, because going to one may not load the page again, and what it shows would prove nothing. */
    entries: z.record(id, z.string().startsWith('/').refine((value) => !value.includes('#'), 'an entry cannot have a fragment')),
    /** Addresses that a link may lead to; one with a query needs a pattern with `?`. A link is always followed by its address. */
    navigable: z.array(pathPattern).default([]),
    rules: z.array(rule).default([]),
    challenges: z.array(challenge).default([]),
    operations: operations.optional(),
    /** Occasional pointer movement while the service waits or reads; off unless configured. */
    readingMotion: z
      .strictObject({
        everyMs: range.default([4000, 15_000]),
        /** Length of a movement, as a fraction of the visible area. */
        amplitude: z.tuple([z.number().positive().max(1), z.number().positive().max(1)]).default([0.05, 0.3]),
      })
      .optional(),
  })
  .superRefine((value, context) => {
    if (value.general) {
      const { general: _, simulated, ...strict } = value;
      if (simulated || Object.values(strict).some((part) => part !== undefined && Object.keys(part).length > 0)) context.addIssue('a site with the general policy has nothing else');
    } else if (value.origins.length === 0) context.addIssue('origins: a site needs at least one');
    if (value.simulated) {
      for (const origin of value.origins) {
        if (!isPrivateHost(new URL(origin).hostname)) context.addIssue(`a simulated site cannot be at a public address (${origin})`);
      }
    }
    const { listings, publish, message } = value.operations ?? {};
    for (const entry of [listings?.entry, publish?.entry, message?.entry]) {
      if (entry !== undefined && !value.entries[entry]) context.addIssue(`operations refer to the unknown entry ${entry}`);
    }
  });
export type SiteConfig = z.output<typeof site>;

/** How the service reaches the Chrome that it starts. */
export const connectionSchema = z.enum(['port', 'pipe']);

export const configSchema = z
  .strictObject({
    /** Identifies this configuration in version control and in `GET /status`. */
    version: z.string(),
    node: id,
    listen: z.strictObject({ host: z.string().default('127.0.0.1'), port: z.int().min(0).max(65_535).default(0), /** Other values of `Host` that are accepted, such as the name given by a proxy, with its port unless it is the same. */ names: z.array(z.string().regex(/^[\w.-]+(:\d+)?$/)).default([]) }).prefault({}),
    dataDir: z.string(),
    /** How long a request waits for an execution before answering `running`. */
    waitMs: z.int().positive().default(45_000),
    /** Shown on the screen while the service is stopped because of the user. */
    userNotice: z.string().min(1).default('The automation stopped because the mouse or the keyboard was used. It continues by itself after {minutes} minutes without activity.'),
    /** Shown when the service can no longer notice the user, and so does nothing until somebody says that it can go on. */
    watchNotice: z.string().min(1).default('The automation stopped because the use of the mouse and the keyboard can no longer be detected. It continues only when you allow it.'),
    settle: z.strictObject({ quietMs: z.int().positive().default(300), maxMs: z.int().positive().default(8000) }).prefault({}),
    chrome: z.union([
      z.strictObject({
        executable: z.string(),
        profileDir: z.string(),
        /** With a port, any program of the machine can control Chrome; with a pipe, only the service, but Chrome reports to the pages that it is automated. */
        connection: connectionSchema.default('port'),
        /** Extra command-line options, such as `--headless=new`; only when every site is simulated. */
        testFlags: z.array(z.string()).default([]),
        /** Extra command-line options; only when no site is strict. */
        flags: z.array(z.string()).default([]),
      }),
      z.strictObject({ endpoint: z.url() }),
    ]),
    /** Where the input comes from: the DevTools Protocol, or the mouse and the keyboard of Windows, which the user shares and strict sites need. */
    input: z.enum(['cdp', 'windows']).default('cdp'),
    policy: policySchema.prefault({}),
    /** The MAC address of the router through which sessions of real strict sites are allowed. */
    homeRouter: macAddress.optional(),
    sites: z.record(id, site),
    accounts: z.record(id, z.strictObject({ site: id, createdAt: z.iso.date().optional() })),
    clients: z.record(
      id,
      z.strictObject({
        accounts: z.array(id),
        modes: z.array(mode).min(1),
        /** 1 is the most urgent. Withdrawals always come first. */
        maxPriority: z.int().min(1).max(9).default(3),
        uploadDir: z.string().optional(),
        /** May hand the browser over to the user and take it back. */
        manual: z.boolean().default(false),
      }),
    ),
  })
  .superRefine((config, context) => {
    const simulated = Object.values(config.sites).every((s) => s.simulated);
    const strict = Object.values(config.sites).filter((s) => !s.general);
    if ('flags' in config.chrome && config.chrome.flags.some((flag) => /^--?remote-debugging-(port|pipe)(=|$)/.test(flag))) {
      context.addIssue('chrome.flags cannot choose how Chrome is controlled: remove --remote-debugging-port and --remote-debugging-pipe, and set chrome.connection to "port" or "pipe"');
    }
    if ('flags' in config.chrome && config.chrome.flags.length > 0 && strict.some((s) => !s.simulated)) context.addIssue('chrome.flags are not allowed with strict sites');
    for (const [name, { general }] of Object.entries(config.sites)) {
      if (!general) continue;
      if (general.origins === '*' && (strict.length > 0 || !isLoopback(config.listen.host))) {
        context.addIssue(`${name}: next to strict sites, or listening beyond this machine, the general policy needs an explicit list of origins`);
      }
      for (const pattern of conflicts(general, strict.flatMap(({ origins }) => origins))) context.addIssue(`${name}: ${pattern} is a strict site, which the general policy cannot reach`);
      for (const pattern of sharingDomain(general, strict.flatMap(({ simulated: isSimulated, origins }) => (isSimulated ? [] : origins)))) context.addIssue(`${name}: ${pattern} is in the same domain as a strict site, and may share its sign-in, so the general policy cannot reach it`);
    }
    if ('testFlags' in config.chrome && config.chrome.testFlags.length > 0 && !simulated) {
      context.addIssue('chrome.testFlags are only allowed when every site is simulated');
    }
    if ('endpoint' in config.chrome && !isLoopback(new URL(config.chrome.endpoint).hostname)) {
      context.addIssue('chrome.endpoint must be a loopback address');
    }
    // The service does not know which account is signed in, and the cookies of a site belong to a single one.
    const owners = new Map<string, string>();
    for (const [name, account] of Object.entries(config.accounts)) {
      const value = config.sites[account.site];
      if (!value) context.addIssue(`account ${name} refers to the unknown site ${account.site}`);
      const other = owners.get(account.site);
      if (other !== undefined) context.addIssue(`accounts ${other} and ${name} are on the same site ${account.site}: only one is supported, because the service does not check which one is signed in`);
      owners.set(account.site, name);
    }
    const origins = new Map<string, string>();
    for (const [name, value] of Object.entries(config.sites)) {
      for (const origin of new Set(value.origins)) {
        if (origins.has(origin)) context.addIssue(`sites ${origins.get(origin)} and ${name} have the origin ${origin} in common, and so the same signed-in account`);
        origins.set(origin, name);
      }
    }
    for (const [name, client] of Object.entries(config.clients)) {
      for (const account of client.accounts) if (!config.accounts[account]) context.addIssue(`client ${name} refers to the unknown account ${account}`);
    }
    for (const [name, value] of Object.entries(config.sites)) {
      for (const operation of ['publish', 'edit'] as const) {
        for (const [key, { as, spends }] of Object.entries(value.operations?.[operation]?.form.fields ?? {})) {
          if (as === 'decimal' && spends === undefined) context.addIssue(`${name}: ${operation}.${key} is an amount, and needs spends to have limits`);
          if (spends !== undefined && !config.policy.writes[spends]) context.addIssue(`${name}: the policy has no limits for ${spends}, which ${operation}.${key} spends`);
        }
      }
    }
  })
  .transform((config) => {
    const strict = Object.values(config.sites).flatMap(({ general, origins }) => (general ? [] : origins));
    const sites = Object.entries(config.sites).map(([name, value]) => [name, value.general ? { ...value, general: { ...value.general, strict } } : value] as const);
    return { ...config, sites: Object.fromEntries(sites) };
  });
export type Config = z.output<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;

const secret = z.string().min(32);
/** Kept in a separate file, so that the configuration can be versioned. */
export const secretsSchema = z.record(id, z.strictObject({ key: secret, authorizationSecret: secret }));
export type Secrets = z.output<typeof secretsSchema>;

/** Every client needs its own keys: with a repeated one, a client would have the rights of another. The messages never have a key. */
export function assertSecrets(config: Config, secrets: Secrets): void {
  const owners = new Map<string, string>();
  for (const client of Object.keys(config.clients)) {
    const own = secrets[client];
    if (!own) throw new Error(`there is no key for the client ${client}`);
    for (const value of [own.key, own.authorizationSecret]) {
      if (owners.has(value)) throw new Error(`the clients ${owners.get(value)} and ${client} have a key in common, or the same key for two purposes`);
      owners.set(value, client);
    }
  }
}

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');
const tailscale = new BlockList();
tailscale.addSubnet('100.64.0.0', 10, 'ipv4');
tailscale.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

function inList(list: BlockList, host: string): boolean {
  const address = host.replace(/^\[|\]$/g, '');
  const version = isIP(address);
  return version !== 0 && list.check(address, version === 6 ? 'ipv6' : 'ipv4');
}

export function isLoopback(host: string): boolean {
  return host === 'localhost' || inList(loopback, host);
}

/** Names under `localhost` always mean this machine (RFC 6761). */
function isPrivateHost(host: string): boolean {
  return isLoopback(host) || host.endsWith('.localhost') || inList(tailscale, host) || host.endsWith('.ts.net');
}

export const isListenHost = (host: string): boolean => isLoopback(host) || inList(tailscale, host);

export function assertListenHost(host: string): void {
  if (!isListenHost(host)) {
    throw new Error(`refusing to listen on "${host}": only localhost, a loopback address or a Tailscale address is accepted`);
  }
}
