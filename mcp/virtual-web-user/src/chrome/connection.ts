import type { Readable, Writable } from 'node:stream';
import { ALLOWED_METHODS, type Method } from './methods.ts';

export type Params = Record<string, unknown>;
type Listener = (method: string, params: Params) => void;

interface Pending {
  method: string;
  resolve: (result: never) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Carries whole messages, in both directions. */
interface Transport {
  send(message: string): void;
  close(): void;
}

/** The browser stopped answering, or is gone. */
export class ConnectionLost extends Error {}
/** The connection is there, but one command took too long. */
export class NoAnswer extends ConnectionLost {}

/** Chrome refused a command, for instance because an element no longer exists. */
export class CommandFailed extends Error {}

/** A minimal client of the Chrome DevTools Protocol, limited to a closed list of methods. */
export class Connection {
  private readonly transport: Transport;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Map<string, Listener>();
  private readonly timeoutMs: number;
  private lastId = 0;
  closed = false;

  private constructor(transport: Transport, timeoutMs: number) {
    this.transport = transport;
    this.timeoutMs = timeoutMs;
  }

  static async open(url: string, timeoutMs = 15_000): Promise<Connection> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new ConnectionLost('could not connect to Chrome')), { once: true });
    });
    const connection = new Connection(socket, timeoutMs);
    socket.addEventListener('message', ({ data }) => connection.receive(String(data)));
    socket.addEventListener('close', () => connection.fail());
    socket.addEventListener('error', () => connection.fail());
    return connection;
  }

  /** Over the pipes of a Chrome that the service started, where each message ends with a null character. */
  static over(input: Writable, output: Readable, timeoutMs = 15_000): Connection {
    const transport = {
      send: (message: string) => void input.write(`${message}\0`),
      close: () => {
        input.destroy();
        output.destroy();
      },
    };
    const connection = new Connection(transport, timeoutMs);
    let parts: Buffer[] = [];
    output.on('data', (chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, start)) {
        const message = Buffer.concat([...parts, chunk.subarray(start, end)]).toString('utf8');
        parts = [];
        start = end + 1;
        connection.receive(message);
      }
      parts.push(chunk.subarray(start));
    });
    for (const stream of [input, output]) for (const event of ['close', 'error']) stream.on(event, () => connection.fail());
    return connection;
  }

  send<T = Params>(method: Method, params: Params = {}, sessionId = '', timeoutMs = this.timeoutMs): Promise<T> {
    if (!ALLOWED_METHODS.has(method)) return Promise.reject(new Error(`CDP method not allowed: ${method}`));
    if (this.closed) return Promise.reject(new ConnectionLost('the connection to Chrome is closed'));
    this.lastId += 1;
    const id = this.lastId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NoAnswer(`Chrome did not answer ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.transport.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  }

  /** Receives the events of a session; the empty string is the browser itself. */
  listen(sessionId: string, listener: Listener): void {
    this.listeners.set(sessionId, listener);
  }

  close(): void {
    this.fail();
    this.transport.close();
  }

  private receive(data: string): void {
    const message = JSON.parse(data) as { id?: number; result?: never; error?: { message: string }; method?: string; params?: Params; sessionId?: string };
    if (message.id === undefined) {
      this.listeners.get(message.sessionId ?? '')?.(message.method ?? '', message.params ?? {});
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new CommandFailed(`${pending.method}: ${message.error.message}`));
    else pending.resolve(message.result!);
  }

  private fail(): void {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer, method } of this.pending.values()) {
      clearTimeout(timer);
      reject(new ConnectionLost(`the connection to Chrome was lost during ${method}`));
    }
    this.pending.clear();
    for (const listener of this.listeners.values()) listener('closed', {});
  }
}
