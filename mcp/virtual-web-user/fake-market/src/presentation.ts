import { html, raw } from 'hono/html';
import { z } from 'zod';
import { createRandom, hashSeed, type Random } from './random.ts';

export type Html = ReturnType<typeof html>;

export const presentationSchema = z.strictObject({
  /** A number generates different class names, ids, and wrappers; `null` is the original markup. */
  variant: z.int().nullable(),
  duplicateLabels: z.boolean(),
  movingElement: z.boolean(),
  overlay: z.boolean(),
  cookieBanner: z.boolean(),
  /** The listing form, the seller's listings, and the message form are drawn by React, with controlled fields. */
  singlePage: z.boolean(),
  /** The seller's listings are read and drawn again at this interval, and a removal acts on a position of the list. */
  redrawMs: z.int().min(50).nullable(),
  /** What was typed in a listing form is kept in the browser and put back when the form is opened again. */
  restoreDrafts: z.boolean(),
  /** The buttons that change something are links with the address of a page. */
  linkButtons: z.boolean(),
  /** Every field of the edit form is saved as soon as it changes. */
  autosave: z.boolean(),
  /**
   * What the removal dialog shows and does: `named` shows the title and the reference; `title` shows the title
   * alone; `neighbour` shows and removes the listing below; `swapped` shows the right one and removes the one below.
   */
  dialog: z.enum(['named', 'title', 'neighbour', 'swapped']),
});
export type Presentation = z.output<typeof presentationSchema>;
export const presentationPatch = presentationSchema.partial();

export const DEFAULT_PRESENTATION: Presentation = {
  variant: null,
  duplicateLabels: false,
  movingElement: false,
  overlay: false,
  cookieBanner: true,
  singlePage: false,
  redrawMs: null,
  restoreDrafts: false,
  linkButtons: false,
  autosave: false,
  dialog: 'named',
};

/** Per-response rendering context. */
export interface Render {
  presentation: Presentation;
  /** Class name for a logical style name. */
  cls(...names: string[]): string;
  /** Element id for a logical name. */
  id(name: string): string;
  /** An element with a styled class, nested in extra generic wrappers when a variant is active. */
  box(name: string, content: Html | Html[], attributes?: Html): Html;
}

export function className(variant: number | null, name: string): string {
  return variant === null ? name : `x${hashSeed(variant, name).toString(36)}`;
}

export function createRender(presentation: Presentation, path: string): Render {
  const { variant } = presentation;
  const random: Random = createRandom('render', variant ?? 0, path);
  const cls = (...names: string[]) => names.map((name) => className(variant, name)).join(' ');
  return {
    presentation,
    cls,
    id: (name) => (variant === null ? name : `i${hashSeed(variant, 'id', name).toString(36)}`),
    box(name, content, attributes = raw('')) {
      let element = html`<div class="${cls(name)}" ${attributes}>${content}</div>`;
      if (variant === null) return element;
      const depth = Math.floor(random() * 3);
      for (let i = 0; i < depth; i += 1) {
        const tag = random() < 0.5 ? 'div' : 'span';
        element = html`${raw(`<${tag} class="${cls('passthrough')} ${className(variant, `w${Math.floor(random() * 1e6)}`)}">`)}${element}${raw(`</${tag}>`)}`;
      }
      return element;
    },
  };
}
