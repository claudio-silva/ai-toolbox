/** An MCP server over stdio. The address and the key of the client come in `VIRTUAL_WEB_USER_URL` and `VIRTUAL_WEB_USER_KEY`. */
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createAdapter } from './adapter.ts';

const { VIRTUAL_WEB_USER_URL: url, VIRTUAL_WEB_USER_KEY: key } = process.env;
if (!url || !key) throw new Error('VIRTUAL_WEB_USER_URL and VIRTUAL_WEB_USER_KEY are required');
serveStdio(() => createAdapter({ url, key }));
