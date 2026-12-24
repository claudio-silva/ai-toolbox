import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { macAddress } from './config.ts';
import type { NetworkProbe } from './sessions.ts';

/**
 * Whether this machine reaches the internet through the router of the home, from what Windows reports. Nothing leaves
 * the local network, so a VPN or another connection in the router itself is not noticed.
 */

const routesSchema = z.array(z.object({ destination: z.string(), nextHop: z.string(), interface: z.string(), mac: z.string().nullable(), /** Of the route and its interface together: Windows uses the lowest one for each destination. */ metric: z.number() }));
export type Route = z.output<typeof routesSchema>[number];

/** Parts of the address space so large that only a default route, or a VPN that divides it, has them. */
function isWide({ destination }: Route): boolean {
  const size = Number(destination.split('/')[1]);
  return destination !== '224.0.0.0/4' && size < (destination.includes(':') ? 7 : 8);
}

/** The router that has the default route and every other wide one that Windows uses, or null. A VPN, or an exit node, has no router with a MAC address. */
export function routerOf(routes: readonly Route[]): string | null {
  const wide = routes.filter(isWide).filter(({ destination, metric }, _, all) => all.every((other) => other.destination !== destination || other.metric >= metric));
  const [router, ...others] = new Set(wide.map(({ mac }) => macAddress.safeParse(mac).data ?? null));
  return wide.some(({ destination }) => destination.endsWith('/0')) && others.length === 0 && router !== '00:00:00:00:00:00' ? (router ?? null) : null;
}

/** The ping only renews what Windows knows about each router. */
const SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$routes = @(Get-NetRoute -PolicyStore ActiveStore | Where-Object { [int]($_.DestinationPrefix -split '/')[1] -lt 8 } | ForEach-Object {
  $scope = if ($_.NextHop -like 'fe80:*') { '%' + $_.InterfaceIndex } else { '' }
  try { [void](New-Object Net.NetworkInformation.Ping).Send($_.NextHop + $scope, 500) } catch {}
  $near = @(Get-NetNeighbor -InterfaceIndex $_.InterfaceIndex -IPAddress $_.NextHop -ErrorAction SilentlyContinue | Where-Object { $_.State -notin 'Unreachable', 'Incomplete' })
  $metric = [int]$_.RouteMetric + [int](Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily $_.AddressFamily).InterfaceMetric
  @{ metric = $metric; destination = $_.DestinationPrefix; nextHop = $_.NextHop; interface = [string]$_.InterfaceAlias; mac = $(if ($near.Count) { [string]$near[0].LinkLayerAddress } else { $null }) }
})
ConvertTo-Json -Compress -InputObject $routes
`;

const run = promisify(execFile);
const system = (...path: string[]) => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', ...path);

export async function readRoutes(signal?: AbortSignal): Promise<Route[]> {
  if (process.platform !== 'win32') throw new Error('the router can only be identified on Windows, which strict sites need');
  const { stdout } = await run(system('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], { signal, windowsHide: true });
  return routesSchema.parse(JSON.parse(stdout)).filter(isWide);
}

const KEEP_MS = 3 * 60_000;

/** The answer is kept for some minutes, while the table of routes is the same. */
export function homeProbe(): NetworkProbe {
  let known: { router: string; table: string; at: number } | null = null;
  return async (signal) => {
    const { stdout: table } = await run(system('route.exe'), ['print'], { signal, windowsHide: true });
    if (known?.table === table && performance.now() - known.at < KEEP_MS) return { router: known.router };
    known = null;
    const router = routerOf(await readRoutes(signal));
    if (router === null) return null;
    known = { router, table, at: performance.now() };
    return { router };
  };
}
