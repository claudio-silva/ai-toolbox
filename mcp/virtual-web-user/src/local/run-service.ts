import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mountMcp } from '../mcp/http.ts';
import { listen, type Extend } from '../server.ts';
import { Service } from '../service.ts';
import { VERSION } from '../version.ts';
import { installationFrom, LOCAL, localInstallation } from './installation.ts';
import { proofOf } from './proof.ts';
import { stateDir, writePrivate } from './state.ts';

/** How local agents find the service: its address, and whether it is still the one that wrote this. */
export interface Announcement {
  url: string;
  pid: number;
  version: string;
}
export const announcementPath = (): string => join(stateDir(), 'service.json');

export interface ServeOptions {
  /** Without it, the service is the one that the agents of this machine share. */
  configPath?: string | undefined;
  port?: number | undefined;
  /** Ends when nobody used it for this long. */
  idleMinutes?: number | undefined;
}

/** Runs until a signal, a request to stop, or a long time without use. */
export async function runService({ configPath, port, idleMinutes }: ServeOptions): Promise<void> {
  // Files of the service, such as its log of actions, are only for the user. Windows has no such thing.
  process.umask(0o077);
  const over = Promise.withResolvers<void>();
  // Before anything has started, so that nothing is left behind.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => over.resolve());
  const { config, secrets, keysPath, authorizationSecretsPath } = configPath === undefined ? localInstallation(port) : installationFrom(configPath, port);
  const service = await Service.start({ config, secrets });
  let usedAt = Date.now();
  const isIdle = () => service.sessions.active === null && service.sessions.waiting.length === 0 && service.sessions.manual === null;

  const extend: Extend = (app) => {
    app.use(async (_, next) => {
      usedAt = Date.now();
      await next();
      usedAt = Date.now();
    });
    mountMcp(app);
    if (configPath !== undefined) return;
    // A newer version takes the place of this one, but only when no agent is using it.
    app.post('/stop', async (c) => {
      const { force } = (await c.req.json()) as { force?: boolean };
      if (c.get('client') !== LOCAL || (!force && !isIdle())) return c.json({ error: 'the service is in use' }, 409);
      setTimeout(over.resolve, 50);
      return c.json({ status: 'stopping' });
    });
  };
  const prove = configPath === undefined ? (nonce: string, port_: number) => proofOf(service.secrets[LOCAL]!.key, port_, nonce) : undefined;
  const server = await listen(service, extend, prove).catch(async (error: unknown) => {
    await service.stop();
    throw error;
  });
  if (configPath === undefined) writePrivate(announcementPath(), { url: server.url, pid: process.pid, version: VERSION } satisfies Announcement);
  console.log(`virtual-web-user ${VERSION} is listening on ${server.url}, and for MCP on ${server.url}/mcp`);
  console.log(`The keys of the clients are in ${keysPath}`);
  if (authorizationSecretsPath !== null) console.log(`The secrets that sign authorizations are in ${authorizationSecretsPath}`);

  // Without a step in progress nothing else would notice that the time of a site has ended.
  const watch = setInterval(() => service.gate.enforce(), 1000);
  if (idleMinutes !== undefined) void untilUnused(() => isIdle() && Date.now() - usedAt > idleMinutes * 60_000).then(over.resolve);
  await over.promise;
  clearInterval(watch);
  if (configPath === undefined) rmSync(announcementPath(), { force: true });
  await server.close();
  await service.stop();
}

async function untilUnused(isUnused: () => boolean): Promise<void> {
  while (!isUnused()) await delay(5000, undefined, { ref: false });
}
