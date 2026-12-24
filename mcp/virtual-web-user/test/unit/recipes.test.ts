import { describe, expect, it } from 'vitest';
import { expand, parseRecipe } from '../../src/recipes.ts';

const base = { version: 1, site: 'trocai', mode: 'write' };
const withSteps = (steps: unknown[], params: Record<string, unknown> = { title: { type: 'text' }, listing: { type: 'id' } }) => ({ ...base, params, steps });
const title = { param: 'title' };
/** One of each kind of value, in the places where a recipe may have it. */
const FILTER = {
  ...base,
  mode: 'read',
  params: { words: { type: 'text', maxLength: 80 }, state: { type: 'text' }, max: { type: 'decimal' }, near: { type: 'boolean' }, files: { type: 'files' }, listing: { type: 'id' } },
  steps: [
    { open: '/anuncios/{{listing}}' },
    { fill: { Pesquisar: { param: 'words' }, 'Preço máximo': { param: 'max' } } },
    { choose: { Estado: { param: 'state' } } },
    { check: { 'Perto de mim': { param: 'near' } } },
    { upload: { to: 'button:Escolher', files: { param: 'files' } } },
    { find: { role: 'heading', name: { param: 'words' } } },
  ],
};
const GOOD = { words: 'A', state: 'B', max: '1,50', near: true, files: ['1.png'], listing: 'a1' };
const uses = [{ expect: { visible: { css: 'a[href="/x/{{listing}}"]', text: title } } }];

/** Everything that means something in some part of the language of the steps. */
const HOSTILE = [
  'css:button',
  'text:Publicar',
  'button:Publicar',
  '@e1',
  '*',
  '/mensagens/*',
  '{object}',
  '{{listing}}',
  '{{title}}',
  '{ "param": "listing" }',
  '"] button, a[href="',
  '" }, { "click": "button:Destacar anúncio',
  "'); alert(1); ('",
  '\\"\\',
  'page',
  'alertdialog',
  '__proto__',
  'feed',
  '$&$1',
];

describe('values are only data', () => {
  const replace = (node: unknown, from: string, to: string): unknown => {
    if (node === from) return to;
    if (Array.isArray(node)) return node.map((item) => replace(item, from, to));
    return typeof node === 'object' && node !== null ? Object.fromEntries(Object.entries(node).map(([key, value]) => [key, replace(value, from, to)])) : node;
  };

  it.each(['words', 'state', 'files'] as const)('%s', (param) => {
    const recipe = parseRecipe(FILTER);
    const give = (value: string) => expand(recipe, { ...GOOD, [param]: param === 'files' ? [value] : value }).steps;
    const neutral = give('neutral');
    for (const hostile of HOSTILE) {
      const steps = give(hostile);
      expect(JSON.stringify(steps)).toContain(JSON.stringify(hostile));
      // Exactly the same steps, with another text in the same places.
      expect(replace(steps, hostile, 'neutral')).toEqual(neutral);
    }
  });

  it('identifiers and prices do not accept them', () => {
    const recipe = parseRecipe(FILTER);
    for (const hostile of [...HOSTILE.filter((text) => /[^\w-]/.test(text)), '', '../x', 'a b', 'a\n', 'á']) {
      expect(() => expand(recipe, { ...GOOD, listing: hostile }), hostile).toThrow(/params\.listing/);
      expect(() => expand(recipe, { ...GOOD, max: hostile }), hostile).toThrow(/params\.max/);
    }
  });
});

describe('parameters are checked', () => {
  const recipe = parseRecipe(FILTER);

  it.each([
    ['one missing', { words: undefined }, /params\.words/],
    ['one too many', { sale: 'x' }, /sale/],
    ['a text that is too long', { words: 'x'.repeat(81) }, /params\.words/],
    ['two lines where only one fits', { words: 'a\nb' }, /params\.words/],
    ['a number', { max: 45 }, /params\.max/],
    ['a text for a yes or no', { near: 'true' }, /params\.near/],
    ['a marker as a value', { words: { param: 'state' } }, /params\.words/],
  ])('%s', (_, change, message) => {
    expect(() => expand(recipe, { ...GOOD, ...change })).toThrow(message);
  });

  it('only one of the options', () => {
    const { params, steps } = { params: { state: { type: 'text', options: ['Novo', 'Usado'] } }, steps: [{ choose: { Estado: { param: 'state' } } }] };
    const chosen = parseRecipe(withSteps(steps, params));
    expect(expand(chosen, { state: 'Novo' }).steps).toHaveLength(1);
    expect(() => expand(chosen, { state: 'Outro' })).toThrow(/params\.state/);
  });
});

describe('a recipe that could mix values with syntax is not accepted', () => {
  it.each([
    ['a whole target', [{ click: title }]],
    ['a target in a condition', [{ expect: { gone: title } }]],
    ['a target in a list', [{ click: [title] }]],
    ['a container', [{ click: { name: 'Editar', within: title } }]],
    ['a selector', [{ click: { css: title } }]],
    ['an address', [{ open: title }]],
    ['a pattern', [{ expect: { url: title } }]],
    ['an identifier in the name of a field', [{ fill: { 'css:input[name="{{listing}}"]': 'x' } }]],
    ['a step', [title]],
    ['a text inside an address', [{ expect: { url: '/x/{{title}}' } }]],
    ['a text inside a selector', [{ click: 'css:a[title="{{title}}"]' }]],
    ['an identifier inside a label', [{ click: 'button:{{listing}}' }]],
    ['an identifier as a whole target', [{ click: '{{listing}}' }]],
    ['an identifier as a whole entry', [{ open: '{{listing}}' }]],
    ['an identifier outside a CSS string', [{ click: 'css:{{listing}}' }]],
    ['an identifier after a CSS string', [{ click: 'css:a[x="1"]{{listing}}' }]],
    ['a marker that does not close', [{ expect: { url: '/x/{{listing' } }]],
    ['an unknown parameter', [{ fill: { X: { param: 'other' } } }]],
    ['an inherited name', [{ fill: { X: { param: 'constructor' } } }]],
    ['a value of the wrong type', [{ check: { X: title } }]],
  ])('%s', (_, steps) => {
    expect(() => parseRecipe(withSteps([...uses, ...steps]))).toThrow();
    expect(() => parseRecipe(withSteps(uses))).not.toThrow();
  });

  it.each([
    ['a parameter that nothing uses', withSteps([{ open: 'home' }])],
    ['no version', { ...withSteps(uses), version: undefined }],
    ['an unknown verb', withSteps([...uses, { evaluate: 'x' }])],
    ['an effect', withSteps([...uses, { click: 'button:X', effect: 'publish' }])],
    ['a text longer than a label', withSteps(uses, { title: { type: 'text', maxLength: 501 }, listing: { type: 'id' } })],
    ['a withdrawal', { ...withSteps(uses), mode: 'withdraw' }],
  ])('%s', (_, recipe) => {
    expect(() => parseRecipe(recipe)).toThrow();
  });
});
