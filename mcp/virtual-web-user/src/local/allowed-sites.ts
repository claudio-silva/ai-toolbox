import { join } from 'node:path';
import { z } from 'zod';
import { originPattern, type AllowedSites } from '../general.ts';
import { firstIssue } from '../steps.ts';
import { readJson, stateDir, writePrivate } from './state.ts';

/**
 * The sites that the service of this machine may open. Its owner allows them for a purpose and until a date; without
 * an entry in force, there is none. The file is read again for every address, so any change applies at once.
 */

/** Exact, so that what was allowed can be read in the list: no `*`, and no path that would seem to be a restriction. */
const origin = z.string().transform((value, context) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  // `new URL` turns other characters into `*`, which the policy would take for any name, so the result is what counts.
  if (url && /^https?:$/.test(url.protocol) && !url.origin.includes('*') && !value.includes('*') && url.href === `${url.origin}/` && originPattern.safeParse(url.origin).success) return url.origin;
  context.addIssue(`${JSON.stringify(value)} must be one exact origin, such as https://example.com or http://localhost:3000, without a path and without *`);
  return z.NEVER;
});

/** A date includes the whole of that day, in the time zone of the machine. */
const until = z.union([z.iso.date(), z.iso.datetime({ offset: true })], 'must be a date such as 2027-01-31, or an instant such as 2027-01-31T18:00:00Z');
const endOf = (value: string): number => {
  if (value.includes('T')) return Date.parse(value);
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  return new Date(year, month - 1, day + 1).getTime();
};

const name = z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/i, 'the name must have only letters, digits, and . _ -');
const entry = z.strictObject({ purpose: z.string().trim().min(1, 'the purpose cannot be empty'), origins: z.array(origin).min(1, 'at least one origin is needed'), until });
const fileSchema = z.record(name, entry);
export type Entry = z.output<typeof entry>;

export const allowedSitesPath = (): string => join(stateDir(), 'allowed-sites.json');

/** Throws when any part of the file is not valid: nothing in it can then be trusted to be what the owner meant. */
export function readEntries(): Record<string, Entry> {
  const parsed = fileSchema.safeParse(readJson(allowedSitesPath()) ?? {});
  if (!parsed.success) throw new Error(`${allowedSitesPath()} is not valid: ${firstIssue(parsed.error)}`);
  return parsed.data;
}

export const isOver = ({ until: end }: Entry): boolean => Date.now() >= endOf(end);

export function allowedSites(): AllowedSites {
  try {
    const all = Object.entries(readEntries()).map(([project, value]) => ({ name: project, ...value }));
    return { sites: all.filter((site) => !isOver(site)), ended: all.filter(isOver), problem: null };
  } catch (error) {
    return { sites: [], ended: [], problem: (error as Error).message };
  }
}

/** Replaces the whole entry with that name, if there is one. */
export function allow(project: string, value: { purpose: string | undefined; origins: string[] | undefined; until: string | undefined }): Entry {
  const missing = Object.entries({ '--purpose': value.purpose, '--origin': value.origins, '--until': value.until }).flatMap(([option, given]) => (given === undefined ? [option] : []));
  if (missing.length > 0) throw new Error(`allow needs ${missing.join(', ')}`);
  const parsed = fileSchema.safeParse({ [project]: value });
  if (!parsed.success) throw new Error(firstIssue(parsed.error));
  const added = parsed.data[project]!;
  if (isOver(added)) throw new Error(`${added.until} has already passed`);
  writePrivate(allowedSitesPath(), { ...readEntries(), [project]: added });
  return added;
}

export function disallow(project: string): void {
  const entries = readEntries();
  if (!Object.hasOwn(entries, project)) throw new Error(`there is no entry named ${project}`);
  const { [project]: _, ...others } = entries;
  writePrivate(allowedSitesPath(), others);
}
