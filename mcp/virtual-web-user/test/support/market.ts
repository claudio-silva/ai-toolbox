import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAIN = process.env.FAKE_MARKET ?? fileURLToPath(new URL('../../fake-market/src/main.ts', import.meta.url));

export interface Market {
  url: string;
  /** Value of the `Cookie` header of a signed-in seller. */
  cookie: { name: string; value: string };
  control: <T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown) => Promise<T>;
  counts: () => Promise<Record<string, number>>;
  signIn: () => Promise<void>;
  close: () => void;
}

/** Runs the simulated marketplace in another process: the service only knows it as a website. */
export async function startMarket(): Promise<Market> {
  const child = spawn(process.execPath, [MAIN, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout.on('data', (data: Buffer) => {
      const found = /listening on (http:\/\/\S+)/.exec(String(data));
      if (found) resolve(found[1]!);
    });
    child.once('exit', (code) => reject(new Error(`the simulated marketplace ended with code ${code}`)));
  });
  const control = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(`${url}/__control${path}`, { method, ...(body !== undefined && { body: JSON.stringify(body) }) });
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
    return (await response.json()) as T;
  };
  const market: Market = {
    url,
    cookie: { name: '', value: '' },
    control,
    counts: async () => (await control<{ counts: Record<string, number> }>('GET', '/effects')).counts,
    signIn: async () => {
      const response = await fetch(`${url}/entrar`, {
        method: 'POST',
        redirect: 'manual',
        body: new URLSearchParams({ email: 'vendedor@exemplo.pt', password: 'segredo-de-teste' }),
      });
      const [name = '', value = ''] = response.headers.get('set-cookie')!.split(';')[0]!.split('=');
      market.cookie = { name, value };
    },
    close: () => child.kill(),
  };
  return market;
}
