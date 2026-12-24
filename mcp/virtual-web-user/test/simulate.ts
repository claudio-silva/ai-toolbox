/**
 * Writes the action logs of simulated weeks, for the independent verifier.
 *
 *     node test/simulate.ts --out <folder> [--days 7]
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { simulate } from './support/week.ts';

/** A winter week, and the week in which the clocks change (25 October 2026). */
const WEEKS = [
  { from: '2026-12-07', seed: 1 },
  { from: '2026-10-21', seed: 2 },
];
const { values } = parseArgs({
  args: process.argv.slice(2).filter((argument) => argument !== '--'),
  options: { out: { type: 'string', default: join(tmpdir(), 'virtual-web-user-weeks') }, days: { type: 'string', default: '7' }, week: { type: 'string' } },
});
const out = resolve(values.out);
const folderOf = (from: string) => join(out, from);

if (values.week === undefined) {
  for (const { from } of WEEKS) if (existsSync(folderOf(from))) throw new Error(`${folderOf(from)} already exists; choose another folder with --out`);
  mkdirSync(out, { recursive: true });
  // One process for each week, because each one has a clock and a connection of its own.
  const codes = await Promise.all(
    WEEKS.map(
      (_, index) =>
        new Promise<number | null>((done) => {
          spawn(process.execPath, [fileURLToPath(import.meta.url), '--out', out, '--days', values.days, '--week', String(index)], { stdio: 'inherit' }).once('exit', done);
        }),
    ),
  );
  process.exitCode = codes.every((code) => code === 0) ? 0 : 1;
} else {
  const { from, seed } = WEEKS[Number(values.week)]!;
  const lines = await simulate({ from, seed, days: Number(values.days), dataDir: folderOf(from), report: (text) => console.log(text) });
  const kinds = Object.entries(Object.groupBy(lines, ({ kind }) => kind)).map(([kind, some]) => `${kind} ${some.length}`);
  console.log(`${join(folderOf(from), 'actions.jsonl')}: ${lines.length} lines (${kinds.join(', ')})`);
}
