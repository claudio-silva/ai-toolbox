import { parseArgs } from 'node:util';
import { isMainThread } from 'node:worker_threads';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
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
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    // pnpm forwards a literal `--` to the script.
    args: process.argv.slice(2).filter((argument) => argument !== '--'),
    allowPositionals: true,
    options: { config: { type: 'string' }, port: { type: 'string' }, 'idle-minutes': { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' } },
  });
  const [command, ...rest] = positionals;
  if (values.version) return console.log(VERSION);
  if (values.help || command === undefined) return console.log(HELP);
  if (rest.length > 0) throw new Error(`unexpected argument: ${rest[0]}`);
  if (command !== 'serve' && (values.config ?? values.port ?? values['idle-minutes']) !== undefined) throw new Error(`${command} takes no options`);
  if (command === 'mcp') return startStdio();
  if (command === 'serve') return runService({ configPath: values.config, port: numberIn('--port', values.port), idleMinutes: numberIn('--idle-minutes', values['idle-minutes']) });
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
