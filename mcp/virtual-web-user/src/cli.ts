import { parseArgs } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { readRoutes, routerOf } from './home-router.ts';
import { allow, disallow, isOver, readEntries, type Entry } from './local/allowed-sites.ts';
import { chromeInUse, connect, findLocal, remoteAddress, stopLocal } from './local/connect.ts';
import { runService } from './local/run-service.ts';
import { createAdapter } from './mcp/adapter.ts';
import { VERSION } from './version.ts';

const HELP = `virtual-web-user ${VERSION}: a real Chrome for AI agents, driven like a person would.

  mcp      MCP server over stdio, for an agent. Uses the service at VIRTUAL_WEB_USER_URL with
           VIRTUAL_WEB_USER_KEY or, without them, the one of this machine, which it starts if needed.
  serve    Runs a service in the foreground: the HTTP API, and MCP over Streamable HTTP at /mcp.
             --config <file>       sites, clients, and address; without it, the service of this machine
             --port <number>       instead of the one in the configuration
             --idle-minutes <n>    ends after this long without use
  pause    Gives the browser to you: nothing runs until you resume. To sign in, or to solve a challenge.
  resume   Gives the browser back to the agents.
  status   What the service is doing.
  stop     Ends the service of this machine, and its Chrome.

The service of this machine opens only the sites that you allow, for a purpose and for a time:

  allow <name>      Adds an entry, or replaces the one with that name. Every option is needed.
             --purpose <text>      what the project or plan needs them for
             --origin <origin>     such as https://example.com; repeat it for each one
             --until <date>        the last day, such as 2027-01-31
  disallow <name>   Removes an entry.
  allowed           Lists the entries.

For strict sites, on Windows:

  home-router       Prints the router to record in strict.homeRouter. Run it at home, without a VPN.
`;

/** Those that each command takes. */
const OPTIONS: Record<string, readonly string[]> = { serve: ['config', 'port', 'idle-minutes'], allow: ['purpose', 'origin', 'until'] };

function described(entries: Record<string, Entry>): string {
  const lines = Object.entries(entries).map(([name, entry]) => `${name}: ${entry.purpose}\n  ${entry.origins.join(' ')}\n  ${isOver(entry) ? 'ended' : 'until'} ${entry.until}`);
  return lines.join('\n') || 'No site is allowed.';
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    // pnpm forwards a literal `--` to the script.
    args: process.argv.slice(2).filter((argument) => argument !== '--'),
    allowPositionals: true,
    options: { config: { type: 'string' }, port: { type: 'string' }, 'idle-minutes': { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' }, purpose: { type: 'string' }, origin: { type: 'string', multiple: true }, until: { type: 'string' } },
  });
  const [command, ...rest] = positionals;
  if (values.version) return console.log(VERSION);
  if (values.help || command === undefined) return console.log(HELP);
  const own = OPTIONS[command] ?? [];
  const foreign = Object.keys(values).find((option) => !own.includes(option));
  if (foreign !== undefined) throw new Error(`${command} does not take --${foreign}`);
  const [project, ...extra] = command === 'allow' || command === 'disallow' ? rest : [undefined, ...rest];
  if (extra.length > 0) throw new Error(`unexpected argument: ${extra[0]}`);
  if (command === 'mcp') return startStdio();
  if (command === 'serve') return runService({ configPath: values.config, port: numberIn('--port', values.port), idleMinutes: numberIn('--idle-minutes', values['idle-minutes']) });
  if (command === 'allow' || command === 'disallow' || command === 'allowed') {
    if (remoteAddress()) throw new Error(`${command} only applies to the service of this machine, and VIRTUAL_WEB_USER_URL is set`);
    if (command === 'allowed') return console.log(described(readEntries()));
    if (project === undefined) throw new Error(`${command} needs the name of the project or plan`);
    if (command === 'disallow') {
      disallow(project);
      return console.log(`${project} no longer allows any site.`);
    }
    return console.log(described({ [project]: allow(project, { purpose: values.purpose, origins: values.origin, until: values.until }) }));
  }
  if (command === 'home-router') {
    const routes = await readRoutes();
    const router = routerOf(routes);
    if (router === null) throw new Error(`The connection does not go through a single router that can be identified. Turn off any VPN or exit node. The routes are:\n${routes.map(({ destination, nextHop, interface: by, mac, metric }) => `  ${destination} by ${by}, to ${nextHop} (${mac ?? 'no MAC address'}, metric ${metric})`).join('\n')}`);
    return console.log(`"homeRouter": "${router}"`);
  }
  if (command === 'stop') {
    if (remoteAddress()) throw new Error('stop only applies to the service of this machine, and VIRTUAL_WEB_USER_URL is set');
    const wasRunning = (await findLocal()) !== null;
    const outcome = await stopLocal(true);
    if (outcome === 'refused') throw new Error('The service of this machine refused to stop.');
    if (outcome === 'running') throw new Error('The service of this machine was asked to stop, but has not ended yet.');
    const chrome = chromeInUse();
    const service = wasRunning ? 'The service of this machine has ended' : 'The service of this machine was not running';
    if (chrome) throw new Error(`${service}, but a Chrome is still using its profile (process ${chrome}). Close that Chrome before the service is used again.`);
    return console.log(wasRunning && chrome === null ? 'The service of this machine and its Chrome have ended.' : `${service}.`);
  }
  if (command === 'status' && !remoteAddress() && !(await findLocal())) return console.log('The service of this machine is not running; it starts when an agent needs it.');
  if (command === 'status' || command === 'pause' || command === 'resume') return control(command);
  throw new Error(`unknown command: ${command}`);
}

function startStdio(): void {
  // An agent only sees that the server failed, so a wrong configuration is reported where it can be read: in every answer.
  const send = connect();
  serveStdio(() => createAdapter({ send, command: `node ${JSON.stringify(process.argv[1])}` }));
}

async function control(command: 'status' | 'pause' | 'resume'): Promise<void> {
  const send = connect();
  const ask = async (method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) => {
    const response = await send(method, path, body);
    const answer = (await response.json()) as { epoch: number; headless?: boolean; error?: string; detail?: string };
    if (!response.ok) throw new Error(answer.error ?? answer.detail ?? 'refused');
    return answer;
  };
  if (command === 'status') return console.log(JSON.stringify(await ask('GET', '/status'), null, 2));
  if (command === 'pause') {
    const { headless } = await ask('POST', '/manual', { reason: 'other' });
    console.log(headless ? 'Paused, but this Chrome has no window, because the service started without a display.' : 'The browser is yours. Run resume when you finish.');
    return;
  }
  const { epoch } = await ask('GET', '/status');
  await ask('DELETE', '/manual', { epoch });
  console.log('The agents have the browser again.');
}

function numberIn(option: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error(`${option} needs a number`);
  return Number(value);
}

// The same file also runs in the threads of the input of Windows.
if (isMainThread) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
