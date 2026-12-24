import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALLOWED_METHODS } from '../../src/chrome/methods.ts';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .map((name) => {
    const text = readFileSync(join(SRC, name), 'utf8');
    // Types disappear when the program runs, so they give access to nothing.
    const imports = [...text.matchAll(/^(?:import|export) (?!type )(?:[^;]*? from )?'([^']+)';/gms)].map(([, from]) => from!);
    return { name: name.replaceAll('\\', '/'), text, imports };
  });
const local = (name: string, from: string) => relative(SRC, resolve(SRC, name, '..', from)).replaceAll('\\', '/');
const using = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ name }) => name);

/** Another program, which only knows the address of the service. */
const isAdapter = (name: string) => name.startsWith('mcp/');
/** What joins the two for a user: commands, the installation, and the service of this machine. */
const isProgram = (name: string) => name === 'cli.ts' || name.startsWith('local/');

describe('there is a single way to Chrome', () => {
  it('only the gate uses the modules that talk to Chrome', () => {
    const outside = sources.filter(({ name }) => !name.startsWith('chrome/'));
    const users = outside.filter(({ name, imports }) => imports.some((from) => from.startsWith('.') && local(name, from).startsWith('chrome/')));
    expect(users.map(({ name }) => name)).toEqual(['gate.ts']);
  });

  it('nothing else opens connections, starts programs or loads code by other means', () => {
    expect(using(/\bnew WebSocket\b|\bWebSocket\(/)).toEqual(['chrome/connection.ts']);
    expect(using(/\bfetch\(/)).toEqual(['chrome/launch.ts', 'local/connect.ts', 'mcp/adapter.ts', 'mcp/http.ts']);
    expect(sources.filter(({ imports }) => imports.includes('node:child_process')).map(({ name }) => name)).toEqual(['home-router.ts', 'chrome/launch.ts', 'local/connect.ts']);
    // `chrome/launch.ts` only listens for a moment, to find a free port for Chrome.
    expect(using(/node:(net|http|https|http2|tls|dgram|worker_threads|vm|module)'/)).toEqual(['cli.ts', 'config.ts', 'hosts.ts', 'server.ts', 'chrome/launch.ts', 'windows/koffi.ts', 'windows/machine.ts', 'windows/thread.ts', 'windows/watch-thread.ts']);
    // The process that ends Chrome after the service is a program of its own, written there.
    expect(using(/\bimport\(|\brequire\(['"`]|\bcreateRequire\b|\beval\(|\bnew Function\(/)).toEqual(['chrome/launch.ts', 'windows/koffi.ts']);
    // The input of Windows runs in two more threads, and loads the one package that is not in the program.
    const windows = sources.filter(({ name }) => name === 'cli.ts' || name.startsWith('windows/'));
    expect(windows.flatMap(({ text }) => text.match(/node:(net|http|https|http2|tls|dgram|worker_threads|vm|module)'/g) ?? []).toSorted()).toEqual(["node:module'", ...Array.from({ length: 4 }, () => "node:worker_threads'")]);
    expect(windows.flatMap(({ text }) => text.match(/\bimport\((?!'koffi'\)\.default)|\bcreateRequire\(.*$/gm) ?? [])).toEqual(["createRequire(PROGRAM)('koffi') as typeof import('koffi').default;"]);
    // What this file is allowed above is only this.
    const { text } = sources.find(({ name }) => name === 'chrome/launch.ts')!;
    expect(text.match(/^.*node:(net|http|https|http2|tls|dgram|worker_threads|vm|module)'.*$/gm)).toEqual(["import { createServer, type AddressInfo } from 'node:net';"]);
    expect(text.match(/\bimport\(|\brequire\([^)]*\)|\bcreateRequire\b|\beval\(|\bnew Function\(/g)).toEqual(["require('node:child_process')"]);
  });

  it('only the service uses the input of Windows', () => {
    const users = sources.filter(({ name, imports }) => !name.startsWith('windows/') && imports.some((from) => from.startsWith('.') && local(name, from).startsWith('windows/')));
    expect(users.map(({ name }) => name)).toEqual(['service.ts']);
  });

  it('the closed list of methods has none of the domains that pages can notice', () => {
    expect([...ALLOWED_METHODS].filter((method) => /^(Runtime|Network|Debugger|Emulation|Storage)\./.test(method))).toEqual([]);
    // It can stop a request, and never change it or read its answer.
    expect([...ALLOWED_METHODS].filter((method) => method.startsWith('Fetch.')).toSorted()).toEqual(['Fetch.continueRequest', 'Fetch.disable', 'Fetch.enable', 'Fetch.failRequest']);
    expect(using(/'Fetch\./)).toEqual(['chrome/fence.ts', 'chrome/methods.ts']);
  });

  it('the adapter for agents is apart from the service', () => {
    const reach = (name: string): string[] => sources.find((source) => source.name === name)!.imports.filter((from) => from.startsWith('.')).map((from) => local(name, from));
    const adapter = new Set(['mcp/adapter.ts', 'mcp/main.ts']);
    for (const name of adapter) for (const next of reach(name)) adapter.add(next);
    expect([...adapter].toSorted()).toEqual(['config.ts', 'errors.ts', 'general.ts', 'hosts.ts', 'mcp/adapter.ts', 'mcp/main.ts', 'page/model.ts', 'page/native.ts', 'page/roles.ts', 'page/target.ts', 'page/text.ts', 'version.ts']);
    expect(sources.filter(({ name }) => !isAdapter(name) && !isProgram(name) && reach(name).some((next) => isAdapter(next) || isProgram(next)))).toEqual([]);
  });

  it('the service depends on nothing else of the repository', () => {
    const packages = new Set(sources.filter(({ name }) => !isAdapter(name) && !isProgram(name)).flatMap(({ imports }) => imports.filter((from) => !from.startsWith('.') && !from.startsWith('node:'))));
    expect([...packages].toSorted()).toEqual(['@hono/node-server', 'hono', 'hono/body-limit', 'jpeg-js', 'zod']);
    const leaving = sources.flatMap(({ name, imports }) => imports.filter((from) => from.startsWith('.') && local(name, from).startsWith('..')));
    expect(leaving).toEqual([]);
    expect(using(/marketplace/i)).toEqual([]);
  });
});
