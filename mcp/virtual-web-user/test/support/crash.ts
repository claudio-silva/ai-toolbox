import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { signAuthorization, type Authorization } from '../../src/authorization.ts';
import type { CrashPlan, Moment } from './crash-child.ts';
import type { withBrowser } from './harness.ts';
import { VALUES } from './listing.ts';
import { ACCOUNT, addPhotos, CLIENT, configFor, digestsOf, secretsFor, SITE, START } from './setup.ts';

const CHILD = fileURLToPath(new URL('./crash-child.ts', import.meta.url));

const PUBLICATION: Approved = { operation: 'publish', object: 'u12', values: VALUES };
type Approved = Pick<Authorization, 'operation' | 'object' | 'values' | 'photoCount'>;

/** Publishes, or does something else, in another process, which dies on the way, and starts the service again on what it left. */
export async function crash(t: ReturnType<typeof withBrowser>, moment: Moment, { restart = '2026-12-23T11:20:00Z', approved = PUBLICATION }: { restart?: string; approved?: Approved } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'virtual-web-user-test-'));
  addPhotos(dataDir);
  const secrets = secretsFor([CLIENT]);
  const { operation, object, values } = approved;
  const photos = operation === 'publish' ? ['1.png', '2.png'] : null;
  const authorization = { id: 'auth-1', client: CLIENT, site: SITE, account: ACCOUNT, declaration: 'trocai-1', ...approved, ...(photos && { photos: digestsOf(photos) }), version: 'v1', expiresAt: '2026-12-24T11:00:00Z' };
  const body = { site: SITE, operation, object, values, ...(photos && { photos }), key: 'before-the-crash', authorization: signAuthorization(authorization, secrets[CLIENT]!.authorizationSecret) };
  const plan: CrashPlan = { moment, config: configFor(t.market, dataDir, { endpoint: t.browser.endpoint }), secrets, start: START, client: CLIENT, body };
  const file = join(dataDir, 'plan.json');
  writeFileSync(file, JSON.stringify(plan));
  const child = spawn(process.execPath, [CHILD, file], { stdio: ['ignore', 'inherit', 'inherit'] });
  const signal = await new Promise((resolve) => child.once('exit', (_, by) => resolve(by)));
  expect(signal).toBe('SIGKILL');
  writeFileSync(file, '');

  const s = await t.start({ dataDir, start: restart });
  return { s, body, repeat: () => s.service.runs.run(CLIENT, { ...body, epoch: s.epoch }) };
}
