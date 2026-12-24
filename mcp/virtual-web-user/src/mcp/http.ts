import { createMcpHandler } from '@modelcontextprotocol/server';
import type { Extend } from '../server.ts';
import { createAdapter } from './adapter.ts';

/**
 * MCP over Streamable HTTP, at `/mcp` of the same server. A tool call becomes a request to the HTTP API with the key
 * that the client sent, inside this process, so that nothing about rights or limits is decided twice.
 */
export const mountMcp: Extend = (app) => {
  app.all('/mcp', (c) => {
    const headers = { host: c.req.header('host')!, authorization: c.req.header('authorization')! };
    const send = async (method: string, path: string, body?: object) => app.request(new URL(path, c.req.url), { method, headers, signal: c.req.raw.signal, ...(body && { body: JSON.stringify(body) }) });
    return createMcpHandler(() => createAdapter({ send })).fetch(c.req.raw);
  });
};
