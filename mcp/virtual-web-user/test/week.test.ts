import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { simulate } from './support/week.ts';

it('a day of work with everything that can go wrong leaves a log that respects the limits', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'virtual-web-user-day-'));
  try {
    // The day on which the clocks change. `simulate` compares every line with the independent reading of the limits.
    const lines = await simulate({ from: '2026-10-25', days: 1, seed: 7, dataDir });
    const kinds = new Set(lines.map(({ kind }) => kind));
    for (const kind of ['service_start', 'session_start', 'action', 'action_result', 'session_end', 'refusal', 'manual_start', 'manual_end'] as const) expect(kinds).toContain(kind);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 90_000);
