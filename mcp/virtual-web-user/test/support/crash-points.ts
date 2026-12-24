import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from 'vitest';
import type { EffectState } from '../../src/store.ts';
import type { Moment } from './crash-child.ts';
import { crash } from './crash.ts';
import type { withBrowser } from './harness.ts';
import { VALUES } from './listing.ts';
import { ACCOUNT, CLIENT, secretsFor } from './setup.ts';

/** The process dies at a point of an effect: how many listings the site has then, and what the client is told. */
export async function dieAt(t: ReturnType<typeof withBrowser>, moment: Moment, sent: number, effect: EffectState): Promise<void> {
  const { s, body, repeat } = await crash(t, moment);
  if (sent > 0) while ((await t.market.counts()).publish === 0) await delay(20);
  const answer = await repeat();
  expect(answer.effect).toBe(effect);
  if (effect === 'unknown') expect(answer).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'unknown_outcome', acted: true } });
  else {
    expect(answer).toMatchObject({ status: 'done', object: expect.any(String) });
    expect(answer.stoppedAt).toBeUndefined();
  }
  expect(await repeat()).toEqual(answer);
  expect((await t.market.counts()).publish).toBe(sent);
  if (effect === 'unknown') {
    // The proof needs nothing of the process that died, and never repeats the effect.
    s.rest();
    expect(await s.verify('before-the-crash')).toMatchObject(sent > 0 ? { status: 'done', effect: 'done', object: expect.any(String) } : { status: 'stopped', effect: 'unknown' });
    // Neither another key nor another publication today gets past what may have happened.
    expect(await s.service.runs.run(CLIENT, { ...body, key: 'after-the-crash', epoch: s.epoch })).toMatchObject({ effect: 'not_started', stoppedAt: { reason: 'forbidden' } });
    expect(s.service.status(CLIENT).accounts[ACCOUNT]).toMatchObject({ writes: { publish: 2 } });
    expect((await t.market.counts()).publish).toBe(sent);
  }
  const write = s.log('action').find((line) => line.write);
  expect(write === undefined).toBe(moment === 'line-break');
  if (write) expect(s.log('action_result').filter(({ action }) => action === write.seq)).toHaveLength(1);
  expect(s.log('session_end')).toHaveLength(effect === 'unknown' ? 2 : 1);

  // The gap has an explanation, written before anything else.
  expect(s.log().map(({ seq }) => seq)).toEqual(s.log().map((_, index) => index + 1));
  const from = s.log().findIndex((line) => line.kind === 'action_result' && line.recovered);
  if (from >= 0) {
    expect(s.log().slice(from - 1, from + 3)).toMatchObject([
      // The first line break may already have sent something, so the intention comes before it.
      { ...(moment === 'line-break' ? { kind: 'presumed_write' } : { kind: 'action', type: 'click' }), write: { kind: 'publish', object: 'u12', authorization: 'auth-1' }, epoch: 1 },
      { kind: 'action_result', outcome: 'unknown', recovered: true, epoch: 1 },
      { kind: 'session_end', reason: 'crash', recovered: true, epoch: 1 },
      { kind: 'service_start', epoch: 2 },
    ]);
  }

  // Nothing secret was left behind, nor what was typed in the action log.
  const written = readdirSync(s.dataDir).filter((name) => /^(actions|state)/.test(name)).map((name) => readFileSync(join(s.dataDir, name), 'latin1'));
  const { key, authorizationSecret } = secretsFor([CLIENT])[CLIENT]!;
  for (const secret of [key, authorizationSecret, body.authorization]) expect(written.some((text) => text.includes(secret))).toBe(false);
  for (const value of [VALUES.title, VALUES.description, VALUES.category]) expect(readFileSync(s.journalPath, 'utf8')).not.toContain(value);
}
