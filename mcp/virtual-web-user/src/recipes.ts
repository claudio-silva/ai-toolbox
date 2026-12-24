import { z } from 'zod';
import type { Config } from './config.ts';
import { RequestError } from './errors.ts';
import { firstIssue, parseSteps, type Step } from './steps.ts';
import type { Store } from './store.ts';

const recipeName = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,79}$/i, 'must have only letters, digits, ".", "_" and "-"');
const paramName = z.string().regex(/^[a-z][\w-]{0,39}$/i, 'must start with a letter');
const line = z.string().regex(/^[^\r\n]*$/, 'must be a single line');

const param = z.discriminatedUnion('type', [
  z
    .strictObject({ type: z.literal('text'), maxLength: z.int().positive().max(20_000).default(200), multiline: z.boolean().default(false), options: z.array(line.min(1)).min(1).optional() })
    .refine(({ options, multiline }) => !(options && multiline), 'options are single lines'),
  z.strictObject({ type: z.literal('decimal') }),
  z.strictObject({ type: z.literal('id') }),
  z.strictObject({ type: z.literal('boolean') }),
  /** Names of files in the client's folder. */
  z.strictObject({ type: z.literal('files'), max: z.int().positive().max(50).default(20) }),
]);
type Param = z.output<typeof param>;

const recipeSchema = z.strictObject({
    /** Grows with every change of the content. */
    version: z.int().positive(),
    description: z.string().max(200).optional(),
    site: z.string().min(1),
    mode: z.enum(['read', 'write']),
    params: z.record(paramName, param).default({}),
    steps: z.array(z.unknown()).min(1),
  });
export type Recipe = z.output<typeof recipeSchema>;
type Values = Record<string, unknown>;

/** Steps ready to run. They are those of an ordinary batch, and go through everything that a batch goes through. */
export interface Expanded {
  recipe: Recipe;
  steps: readonly Step[];
}

function schemaOf(definition: Param): z.ZodType {
  switch (definition.type) {
    case 'text':
      if (definition.options) return z.enum(definition.options);
      return (definition.multiline ? z.string() : line).min(1).max(definition.maxLength);
    case 'decimal':
      return z.string().regex(/^\d{1,9}([.,]\d{1,2})?$/, 'must be a number in a string, such as "45" or "45,50"');
    case 'id':
      // None of these characters means anything in an address, in a pattern or in a CSS string.
      return z.string().regex(/^[\w-]{1,100}$/, 'must have only letters, digits, "_" and "-"');
    case 'boolean':
      return z.boolean();
    case 'files':
      return z.array(z.string().min(1).max(300)).min(1).max(definition.max);
  }
}

/** The longest value of each type, so that a recipe that is accepted does not fail later because of a length. */
function sampleOf(definition: Param): unknown {
  switch (definition.type) {
    case 'text':
      return definition.options?.toSorted((a, b) => b.length - a.length)[0] ?? 'x'.repeat(definition.maxLength);
    case 'decimal':
      return '123456789,50';
    case 'id':
      return 'x'.repeat(100);
    case 'boolean':
      return true;
    case 'files':
      return Array.from({ length: definition.max }, () => 'x.jpg');
  }
}

/** Objects whose keys are labels and whose values are only ever written or compared. */
const FIELDS = new Set(['fill', 'choose', 'check', 'value']);
/** Properties that are compared with the page, or name a file, without any syntax. */
const LITERALS = new Set(['name', 'text', 'files']);

/**
 * Puts the values in their places. A value is never read as part of the language of the steps:
 * - `{ "param": "title" }` is replaced whole, and only where the language has plain data;
 * - `{{listing}}`, inside an address or a CSS string of the recipe, only takes identifiers, which have no special characters.
 * Values are not looked at again after being inserted, so they cannot refer to other parameters.
 */
function insert(steps: readonly unknown[], params: Recipe['params'], values: Values): { steps: unknown[]; used: Set<string> } {
  const used = new Set<string>();
  const take = (name: string, path: string): unknown => {
    if (!Object.hasOwn(params, name)) throw new RequestError(400, `${path}: unknown parameter ${name}`);
    used.add(name);
    return values[name];
  };
  const text = (template: string, key: string, path: string): string => {
    if (!/\{\{|\}\}/.test(template)) return template;
    const isCss = key === 'css' || /^\s*css:/.test(template);
    const isAddress = (key === 'url' || key === 'open') && template.startsWith('/');
    if (!isCss && !isAddress) throw new RequestError(400, `${path}: {{ }} is only for addresses that start with "/" and for CSS; use { "param": "..." }`);
    const pieces = template.split(/\{\{([\w-]+)\}\}/);
    let result = '';
    for (const [index, piece] of pieces.entries()) {
      if (index % 2 === 0) {
        if (/\{\{|\}\}/.test(piece)) throw new RequestError(400, `${path}: malformed {{ }}`);
        result += piece;
        continue;
      }
      if (isCss && (result.includes('\\') || result.split('"').length % 2 === 1)) throw new RequestError(400, `${path}: in CSS, {{${piece}}} must be inside double quotes`);
      const value = take(piece, path);
      if (params[piece]!.type !== 'id') throw new RequestError(400, `${path}: {{${piece}}} must be a parameter of type id`);
      result += value as string;
    }
    return result;
  };
  const visit = (node: unknown, key: string, parent: string, path: string): unknown => {
    if (typeof node === 'string') return text(node, key, path);
    if (Array.isArray(node)) return node.map((item, index) => visit(item, key, parent, `${path}.${index + 1}`));
    if (typeof node !== 'object' || node === null) return node;
    const entries = Object.entries(node);
    if (entries.length === 1 && entries[0]![0] === 'param' && typeof entries[0]![1] === 'string') {
      if (!FIELDS.has(parent) && !LITERALS.has(key)) throw new RequestError(400, `${path}: a parameter cannot be used here; in a target, use { "role": ..., "name": { "param": ... } }`);
      return take(entries[0]![1], path);
    }
    return Object.fromEntries(
      entries.map(([name, value]) => {
        if (/\{\{|\}\}/.test(name)) throw new RequestError(400, `${path}: {{ }} cannot be used in the name of a field; use { "role": ..., "name": { "param": ... } }`);
        return [name, visit(value, name, key, `${path}.${name}`)];
      }),
    );
  };
  return { steps: steps.map((step, index) => visit(step, '', '', `steps.${index + 1}`)), used };
}

/** Checks a definition before it is stored, with sample values in the place of the parameters. */
export function parseRecipe(body: unknown): Recipe {
  const parsed = recipeSchema.safeParse(body);
  if (!parsed.success) throw new RequestError(400, firstIssue(parsed.error));
  const recipe = parsed.data;
  const samples = Object.fromEntries(Object.entries(recipe.params).map(([name, definition]) => [name, sampleOf(definition)]));
  const { steps, used } = insert(recipe.steps, recipe.params, samples);
  parseSteps(steps);
  const unused = Object.keys(recipe.params).filter((name) => !used.has(name));
  if (unused.length > 0) throw new RequestError(400, `parameters that no step uses: ${unused.join(', ')}`);
  return recipe;
}

export function expand(recipe: Recipe, params: unknown): Expanded {
  const shape = Object.fromEntries(Object.entries(recipe.params).map(([name, definition]) => [name, schemaOf(definition)]));
  const parsed = z.strictObject({ params: z.strictObject(shape) }).safeParse({ params });
  if (!parsed.success) throw new RequestError(400, firstIssue(parsed.error));
  const values: Values = parsed.data.params;
  const { steps } = insert(recipe.steps, recipe.params, values);
  return { recipe, steps: parseSteps(steps) };
}

/** The recipes that each client registered. They belong to the client, which keeps them in its own repository. */
export class Recipes {
  private readonly config: Config;
  private readonly store: Store;

  constructor(config: Config, store: Store) {
    this.config = config;
    this.store = store;
  }

  /** Registers a recipe, or a later version of it. Repeating the same one changes nothing. */
  put(client: string, name: string, body: unknown): { name: string; version: number } {
    const id = recipeName.safeParse(name);
    if (!id.success) throw new RequestError(400, `name: ${firstIssue(id.error)}`);
    const recipe = parseRecipe(body);
    const { accounts, modes } = this.config.clients[client]!;
    if (!accounts.some((account) => this.config.accounts[account]!.site === recipe.site)) throw new RequestError(400, `site: this client has no account on ${recipe.site}`);
    if (!modes.includes(recipe.mode)) throw new RequestError(400, `mode: this client cannot use ${recipe.mode}`);
    const definition = JSON.stringify(recipe);
    const current = this.store.findRecipe(client, name);
    if (current !== undefined && current !== definition) {
      const { version } = JSON.parse(current) as Recipe;
      if (recipe.version <= version) throw new RequestError(409, `version ${version} has another content; a change needs a higher version`);
    }
    this.store.putRecipe(client, name, definition);
    return { name, version: recipe.version };
  }

  get(client: string, name: string): Recipe {
    const definition = this.store.findRecipe(client, name);
    if (definition === undefined) throw new RequestError(404, `unknown recipe ${name}`);
    return JSON.parse(definition) as Recipe;
  }

  /** What is needed to use each one, without its steps. */
  list(client: string) {
    return this.store.listRecipes(client).map(({ name, definition }) => {
      const { steps: _, ...rest } = JSON.parse(definition) as Recipe;
      return { name, ...rest };
    });
  }

  /** The steps of a recipe with these values. With `version`, only if that is still the current one. */
  expand(client: string, name: string, version: number | undefined, params: unknown): Expanded {
    const recipe = this.get(client, name);
    if (version !== undefined && version !== recipe.version) throw new RequestError(409, `the current version of ${name} is ${recipe.version}`);
    return expand(recipe, params);
  }
}
