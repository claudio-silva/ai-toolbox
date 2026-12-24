import { parseArgs } from 'node:util';
import { createFakeMarket } from './index.ts';

const { values } = parseArgs({
  // pnpm forwards a literal `--` to the script.
  args: process.argv.slice(2).filter((argument) => argument !== '--'),
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '0' },
    seed: { type: 'string', default: '1' },
    delay: { type: 'string', default: '0' },
  },
});

const integer = (name: 'port' | 'seed' | 'delay') => {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} must be a non-negative integer`);
  return value;
};

const market = await createFakeMarket({ host: values.host, port: integer('port'), seed: integer('seed'), delayMs: integer('delay') });
console.log(`fake-market listening on ${market.url} (control: ${market.url}/__control/state)`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void market.close());
