import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { z } from 'zod';
import { assertListenHost, assertSecrets, configSchema, secretsSchema } from './config.ts';
import { listen } from './server.ts';
import { Service } from './service.ts';
import { firstIssue } from './steps.ts';

/** The original error of a file is never shown: it quotes the content, which may be a key. */
function load<T extends z.ZodType>(what: string, path: string, schema: T, describe: (error: z.ZodError) => string): z.output<T> {
  let content: unknown;
  try {
    content = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    // oxlint-disable-next-line preserve-caught-error -- the cause has the content of the file
    throw new Error(error instanceof SyntaxError ? `the ${what} file is not valid JSON` : `the ${what} file cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  }
  const parsed = schema.safeParse(content);
  if (!parsed.success) throw new Error(`the ${what} file is not valid: ${describe(parsed.error)}`);
  return parsed.data;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    // pnpm forwards a literal `--` to the script.
    args: process.argv.slice(2).filter((argument) => argument !== '--'),
    options: { config: { type: 'string' }, secrets: { type: 'string' } },
  });
  if (!values.config || !values.secrets) throw new Error('usage: main.ts --config <file> --secrets <file>');
  const config = load('configuration', values.config, configSchema, firstIssue);
  // Not even the names in it: a key may be in the wrong place.
  const secrets = load('secrets', values.secrets, secretsSchema, () => 'it needs, for each client, "key" and "authorizationSecret" with at least 32 characters, and nothing else');
  assertListenHost(config.listen.host);
  assertSecrets(config, secrets);

  const service = await Service.start({ config, secrets });
  const server = await listen(service).catch(async (error: unknown) => {
    await service.stop();
    throw error;
  });
  console.log(`virtual-web-user listening on ${server.url} (epoch ${service.sessions.epoch})`);

  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void server.close().then(() => service.stop());
    });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'the service did not start');
  process.exitCode = 1;
}
