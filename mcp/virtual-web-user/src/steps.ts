import { z } from 'zod';
import { RequestError } from './errors.ts';
import type { Condition } from './page/condition.ts';
import { isAriaRole } from './page/roles.ts';
import { parseSelector, type Selector, type Target } from './page/target.ts';
import type { Point } from './protocol.ts';

export interface Field<T> {
  /** As written by the client; it names the field in the path of the step. */
  label: string;
  target: Target;
  value: T;
}

interface Common {
  expect: Condition | null;
  timeoutMs: number;
  /** Skips the step when its target does not exist. */
  optional: boolean;
}

/** One step of a batch, already validated. */
export type Step = Common &
  (
    /** `to` is an entry point or an address; `link`, a link of the page, whose address is opened. */
    | { verb: 'open'; to: string | null; link: Target | null }
    | { verb: 'click'; target: Target }
    | { verb: 'fill'; fields: Field<string>[] }
    | { verb: 'choose'; fields: Field<string>[] }
    | { verb: 'check'; fields: Field<boolean>[] }
    | { verb: 'upload'; to: Target; files: string[] }
    | { verb: 'move'; to: Target | Point }
    | { verb: 'hover'; target: Target; forMs: number }
    | { verb: 'drag'; from: Target; to: Target | Point }
    | { verb: 'scroll'; to: 'page' | 'end' | Target }
    | { verb: 'wait'; condition: Condition }
    | { verb: 'back' }
    | { verb: 'look'; scope: Target | null; onlyInteractive: boolean; maxTokens: number | undefined; as: string | null }
    | { verb: 'messages'; as: string | null }
    | { verb: 'find'; target: Target; as: string | null }
    | { verb: 'shot'; target: Target | null; as: string | null }
    | { verb: 'expect'; condition: Condition }
    | { verb: 'if'; condition: Condition; branch: Step[] }
  );
export type Verb = Step['verb'];
export type StepOf<V extends Verb> = Extract<Step, { verb: V }>;

const DEFAULT_TIMEOUT_MS = 10_000;
/** Slower than the others: the site has to receive the files. */
const UPLOAD_TIMEOUT_MS = 60_000;
const MAX_STEPS = 100;

const label = z.string().trim().min(1).max(500);
const selectorObject: z.ZodType<Selector> = z.lazy(() =>
  z
    .strictObject({ role: z.string().refine(isAriaRole, 'unknown ARIA role').optional(), name: label.optional(), text: label.optional(), css: label.optional(), within: target.optional() })
    .refine((s) => s.role ?? s.name ?? s.text ?? s.css, 'needs role, name, text or css'),
);
const selector = z.union([label.transform(parseSelector), selectorObject]);
const target: z.ZodType<Target> = z.union([selector.transform((one) => [one]), z.array(selector).min(1).max(20)]);
const labelled = label.transform((text) => [parseSelector(text)] as Target);

const condition: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.strictObject({ visible: target }),
    z.strictObject({ gone: target }),
    z.strictObject({ url: label }),
    z.strictObject({ value: record(z.string().max(20_000)).transform((fields) => fields.map(({ target: t, value }) => ({ target: t, value }))) }),
    z.strictObject({
      count: z
        .strictObject({ target, min: z.int().nonnegative().optional(), max: z.int().nonnegative().optional() })
        .refine(({ min, max }) => min !== undefined || max !== undefined, 'needs min or max'),
    }),
    z.strictObject({ any: z.array(condition).min(1).max(20) }),
    z.strictObject({ all: z.array(condition).min(1).max(20) }),
  ]),
);

/** `{ "Title": "...", "Price": "45" }`: fields are handled in this order. */
function record<T extends z.ZodType>(value: T) {
  return z.record(label, value).transform((fields, context) => {
    const entries = Object.entries(fields) as [string, z.output<T>][];
    if (entries.length === 0) context.addIssue('needs at least one field');
    return entries.map(([key, item]): Field<z.output<T>> => ({ label: key, target: labelled.parse(key), value: item }));
  });
}

const fraction = z.number().min(0).max(1);
const point = z.strictObject({ x: fraction, y: fraction });
const as = z.string().regex(/^[\w.-]{1,40}$/).optional();
const later = (what: string) => z.undefined({ error: `${what} belongs to the second iteration` }).optional();

const verbs = {
  open: z.union([
    label.transform((to) => (/^(link:|@e\d+$)/.test(to) ? { verb: 'open' as const, to: null, link: [parseSelector(to)] as Target } : { verb: 'open' as const, to, link: null })),
    target.transform((link) => ({ verb: 'open' as const, to: null, link })),
  ]),
  click: target.transform((t) => ({ verb: 'click' as const, target: t })),
  fill: record(z.union([z.string().max(20_000), z.number().transform(String)])).transform((fields) => ({ verb: 'fill' as const, fields })),
  choose: record(label).transform((fields) => ({ verb: 'choose' as const, fields })),
  check: record(z.boolean()).transform((fields) => ({ verb: 'check' as const, fields })),
  upload: z.strictObject({ to: target, files: z.array(z.string().min(1).max(300)).min(1).max(50) }).transform((v) => ({ verb: 'upload' as const, ...v })),
  move: z.union([point, target]).transform((to) => ({ verb: 'move' as const, to })),
  hover: target.transform((t) => ({ verb: 'hover' as const, target: t, forMs: 0 })),
  drag: z.strictObject({ from: target, to: z.union([point, target]) }).transform((v) => ({ verb: 'drag' as const, ...v })),
  scroll: z.union([z.enum(['page', 'end']), z.strictObject({ to: target }).transform((v) => v.to)]).transform((to) => ({ verb: 'scroll' as const, to })),
  wait: condition.transform((c) => ({ verb: 'wait' as const, condition: c })),
  back: z.literal(true).transform(() => ({ verb: 'back' as const })),
  look: z
    .union([
      z.literal(true).transform(() => ({})),
      z.strictObject({ scope: target, only: z.literal('interactive'), maxTokens: z.int().min(100).max(10_000), as, diff: later('diff') }).partial(),
    ])
    .transform((v: { scope?: Target | undefined; only?: 'interactive' | undefined; maxTokens?: number | undefined; as?: string | undefined }) => ({
      verb: 'look' as const,
      scope: v.scope ?? null,
      onlyInteractive: v.only !== undefined,
      maxTokens: v.maxTokens,
      as: v.as ?? null,
    })),
  messages: z.union([z.literal(true).transform(() => ({ as: undefined })), z.strictObject({ as })]).transform((v) => ({ verb: 'messages' as const, as: v.as ?? null })),
  find: z
    .union([z.strictObject({ target, as }), target.transform((t) => ({ target: t, as: undefined }))])
    .transform((v) => ({ verb: 'find' as const, target: v.target, as: v.as ?? null })),
  shot: z
    .union([
      z.union([z.literal(true), z.literal('window')]).transform(() => ({})),
      z.strictObject({ target, as, marks: later('marks') }).partial(),
    ])
    .transform((v: { target?: Target | undefined; as?: string | undefined }) => ({ verb: 'shot' as const, target: v.target ?? null, as: v.as ?? null })),
};
type SimpleVerb = keyof typeof verbs;

/** Steps whose target may be missing without consequences. */
const OPTIONAL: ReadonlySet<string> = new Set(['click', 'fill', 'choose', 'check', 'upload', 'move', 'hover', 'drag', 'scroll']);
const MODIFIERS = new Set(['expect', 'timeoutMs', 'optional', 'then', 'for']);

function parseStep(raw: unknown, path: string): Step {
  const fail = (message: string): never => {
    throw new RequestError(400, `step ${path}: ${message}`);
  };
  const read = <T extends z.ZodType>(schema: T, value: unknown, where: string): z.output<T> => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : fail(`${where}: ${firstIssue(parsed.error)}`);
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('must be an object');
  const step = raw as Record<string, unknown>;
  const keys = Object.keys(step);
  const actions = keys.filter((key) => !MODIFIERS.has(key));
  if (actions.length > 1) fail(`one verb per step, found ${actions.join(', ')}`);
  const verb = actions[0] ?? (keys.includes('expect') ? 'expect' : fail('has no verb'));
  if (verb === 'extract' || verb === 'collect') fail(`${verb} belongs to the second iteration`);
  const allow = (modifier: string, verbsAllowed: readonly string[]) => {
    if (keys.includes(modifier) && !verbsAllowed.includes(verb)) fail(`${modifier} does not apply to ${verb}`);
  };
  allow('then', ['if']);
  allow('for', ['hover']);
  allow('optional', [...OPTIONAL]);

  const common: Common = {
    expect: verb === 'expect' || step.expect === undefined ? null : read(condition, step.expect, 'expect'),
    timeoutMs: read(z.int().min(0).max(600_000).default(verb === 'upload' ? UPLOAD_TIMEOUT_MS : DEFAULT_TIMEOUT_MS), step.timeoutMs, 'timeoutMs'),
    optional: read(z.boolean().default(false), step.optional, 'optional'),
  };
  if (verb === 'expect') return { ...common, verb, condition: read(condition, step.expect, 'expect') };
  if (verb === 'if') {
    const inside = Array.isArray(step.then) && step.then.length > 0 ? step.then : fail('if needs a list of steps in then');
    return { ...common, verb, condition: read(condition, step.if, 'if'), branch: inside.map((inner, index) => parseStep(inner, `${path}.then.${index + 1}`)) };
  }
  if (!Object.hasOwn(verbs, verb)) return fail(`unknown verb ${verb}`);
  const parsed = { ...common, ...read(verbs[verb as SimpleVerb], step[verb], verb) } as Step;
  if (parsed.verb === 'hover') parsed.forMs = read(z.int().min(0).max(30_000).default(600), step.for, 'for');
  return parsed;
}

/** Validates a whole batch. What it returns shares nothing with the request, and never changes afterwards. */
export function parseSteps(raw: unknown): readonly Step[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new RequestError(400, 'steps must be a list with at least one step');
  const steps = raw.map((step, index) => parseStep(step, String(index + 1)));
  if (steps.flatMap(flatten).length > MAX_STEPS) throw new RequestError(400, `at most ${MAX_STEPS} steps`);
  return steps;
}

const flatten = (step: Step): Step[] => [step, ...(step.verb === 'if' ? step.branch.flatMap(flatten) : [])];

/** The first message of a validation, with the path of the wrong value. */
export function firstIssue(error: z.ZodError): string {
  // Inside a union, the most useful alternative is the one that got further.
  const deepest = (issues: readonly z.core.$ZodIssue[]): z.core.$ZodIssue[] =>
    issues.flatMap((issue) =>
      issue.code === 'invalid_union' ? issue.errors.flatMap((inner) => deepest(inner).map((i) => ({ ...i, path: [...issue.path, ...i.path] }))) : [issue],
    );
  const [first] = deepest(error.issues).toSorted((a, b) => b.path.length - a.path.length);
  const path = first?.path.join('.');
  return `${path ? `${path}: ` : ''}${first?.message ?? 'invalid'}`;
}
