import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Pages {
  port: number;
  /** Method and address of every request received, without the icons that Chrome asks for by itself. */
  hits: string[];
  close: () => void;
}

/** A small site: an answer is the HTML of the page, or the code of a `.js`, or where to go instead. */
export async function servePages(answer: (path: string, body: string) => string | { location: string }): Promise<Pages> {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    void bodyOf(request).then((body) => {
      const path = request.url!;
      if (path !== '/favicon.ico') hits.push(`${request.method} ${path}`);
      const page = answer(path, body);
      if (typeof page !== 'string') return response.writeHead(302, page).end();
      return response.writeHead(200, { 'content-type': `text/${path.endsWith('.js') ? 'javascript' : 'html'}; charset=utf-8`, 'access-control-allow-origin': '*' }).end(page);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => {
    server.close();
    server.closeAllConnections();
  };
  return { port: (server.address() as AddressInfo).port, hits, close };
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request) body += String(chunk);
  return body;
}
