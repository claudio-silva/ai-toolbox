import { isIPv4, isIPv6 } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { Instance, type InstanceOptions } from './context.ts';
import { createControl, type Control } from './control.ts';
import { createApp } from './server.ts';

export type { Delay } from './context.ts';
export { INJECTION, type Control } from './control.ts';
export type { FaultInput, FaultKind, Action } from './faults.ts';
export type { Presentation } from './presentation.ts';
export { CATEGORIES, CONDITIONS, SELLER } from './store.ts';
export type { Conversation, Effect, EffectType, Listing, Order } from './store.ts';

export interface FakeMarketOptions extends Partial<InstanceOptions> {
  /** IP address or `localhost`. Unspecified addresses (`0.0.0.0`, `::`) are refused. */
  host?: string;
  /** 0, the default, picks a free port. */
  port?: number;
}

export interface FakeMarket {
  url: string;
  port: number;
  control: Control;
  close(): Promise<void>;
}

export function assertListenHost(host: string): void {
  if (host === 'localhost') return;
  if (isIPv4(host) && host !== '0.0.0.0') return;
  if (isIPv6(host) && !host.includes('%')) {
    const canonical = new URL(`http://[${host}]`).hostname;
    if (canonical !== '[::]' && canonical !== '[::ffff:0:0]') return;
  }
  throw new Error(`refusing to listen on "${host}": use an explicit IP address other than 0.0.0.0 and ::`);
}

export async function createFakeMarket(options: FakeMarketOptions = {}): Promise<FakeMarket> {
  const { host = '127.0.0.1', port = 0, ...rest } = options;
  assertListenHost(host);
  const instance = new Instance({ seed: 1, delayMs: 0, empty: false, feedSize: 120, presentation: {}, ...rest });
  const control = createControl(instance);
  const app = createApp(instance, control);
  const server = await new Promise<Server>((resolve, reject) => {
    const created = serve({ fetch: app.fetch, hostname: host, port }, () => resolve(created)) as Server;
    created.once('error', reject);
  });
  instance.port = (server.address() as AddressInfo).port;
  let closed: Promise<void> | undefined;
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${instance.port}`,
    port: instance.port,
    control,
    close: () =>
      (closed ??= new Promise<void>((resolve, reject) => {
        instance.closing.abort();
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      })),
  };
}
