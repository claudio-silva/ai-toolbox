import { describe, expect, it, vi } from 'vitest';
import { Connection } from '../src/chrome/connection.ts';
import { ALLOWED_METHODS } from '../src/chrome/methods.ts';
import { SimulatedInputSource, SimulatedNotice } from '../src/user/simulated.ts';
import { withBrowser } from './support/harness.ts';
import { VALUES } from './support/listing.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();

describe('what is sent to Chrome', () => {
  it('every method belongs to the closed list, and none runs code in the page or watches the network', async () => {
    // From the connection to the end, with every kind of step.
    const s = await t.start({ site: { readingMotion: { everyMs: [500, 1000], amplitude: [0.05, 0.2] } } });
    expect(await s.operate('publish', 'u12', VALUES)).toMatchObject({ status: 'done', effect: 'done' });
    // Enter submits forms by itself, so it is only pressed for the line breaks of a text, with Shift.
    const breaks = VALUES.description.split('\n').length - 1;
    expect(t.wire.sent.filter(({ params }) => params.key === 'Enter' && params.type === 'keyDown')).toHaveLength(breaks);
    s.rest();
    const other = await s.run([{ open: 'home' }, { scroll: 'page' }, { open: 'my-listings' }, { find: 'link:Canon' }, { back: true }, { hover: 'link:Mensagens' }, { move: { x: 0.5, y: 0.5 } }, { shot: true }], { mode: 'read' });
    expect(other).toMatchObject({ status: 'done' });

    const methods = new Set(t.wire.sent.map(({ method }) => method));
    expect(methods.size).toBeGreaterThan(20);
    expect([...methods].filter((method) => !ALLOWED_METHODS.has(method))).toEqual([]);
    expect([...methods].filter((method) => /^(Runtime|Network|Fetch|Debugger|Emulation)\./.test(method))).toEqual([]);
  });

  it('the connection refuses any other method, whoever asks', async () => {
    const { webSocketDebuggerUrl } = (await (await fetch(`${t.browser.endpoint}/json/version`)).json()) as { webSocketDebuggerUrl: string };
    const connection = await Connection.open(webSocketDebuggerUrl);
    t.wire.clear();
    for (const method of ['Runtime.evaluate', 'Runtime.enable', 'Network.enable', 'Page.addScriptToEvaluateOnNewDocument']) {
      await expect(connection.send(method as 'Page.enable')).rejects.toThrow(/not allowed/);
    }
    connection.close();
    expect(t.wire.sent).toEqual([]);
  });

  it('a real site gets nothing from this kind of input', async () => {
    const s = await t.start({
      site: { simulated: false },
      options: { machine: { source: new SimulatedInputSource(), notice: new SimulatedNotice() }, probe: () => Promise.resolve({ operator: 'simulated', ip: '127.0.0.1' }) },
    });
    t.wire.clear();
    expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'stopped', stoppedAt: { step: null, reason: 'forbidden', acted: false } });
    expect(s.log('refusal').at(-1)).toMatchObject({ criterion: 'input-driver' });
    expect([t.wire.sent, s.log('session_start')]).toEqual([[], []]);
  });

  it('a real site cannot even be configured without a way to notice the user', async () => {
    await expect(t.start({ site: { simulated: false } })).rejects.toThrow(/a way to notice the user/);
  });

  it('a session does not start through another operator', async () => {
    const s = await t.start({ options: { probe: () => Promise.resolve({ operator: 'mobile', ip: '10.0.0.1' }) } });
    t.wire.clear();
    expect(await s.run([{ open: 'home' }])).toMatchObject({ stoppedAt: { step: null, reason: 'forbidden' } });
    expect([t.wire.sent, s.log('refusal').at(-1)!.criterion]).toEqual([[], 'network']);
  });

  it('a CSS selector that is not valid is said to be so at once', async () => {
    const s = await t.start();
    const result = await s.run([{ open: 'home' }, { find: 'css:a[[' }]);
    expect(result).toMatchObject({ stoppedAt: { step: '2', reason: 'unsupported', detail: expect.stringContaining('a[[') } });
  });
});
