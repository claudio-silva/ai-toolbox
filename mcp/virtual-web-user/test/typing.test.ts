import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { ConfigInput } from '../src/config.ts';
import { withBrowser } from './support/harness.ts';
import { servePages, type Pages } from './support/pages.ts';
import { CLIENT } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();
let web: Pages;
beforeAll(async () => {
  web = await servePages(
    () => `<!doctype html><title>Demo</title><main>
      <form><label>Title <input name="title"></label><label>Description <textarea></textarea></label></form>
      <form><label>As <select><option>Me<option>Team</select></label><label>Reply <textarea class="chat"></textarea></label></form>
      <div class="chat" contenteditable role="textbox" aria-label="Chat" style="white-space: pre-wrap"></div>
      <div contenteditable role="textbox" aria-multiline="false" aria-label="Subject">.</div>
      <form><label>Eager <textarea class="eager"></textarea></label></form></main>
      <script>
        window.sent = [];
        window.breaks = [];
        document.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter') return;
          breaks.push(event.shiftKey);
          const field = event.target;
          if (!(field.matches('.chat') && !event.shiftKey) && !field.matches('.eager')) return;
          event.preventDefault();
          sent.push(field.value ?? field.innerText);
          if ('value' in field) field.value = ''; else field.textContent = '';
        });
      </script>`,
  );
});
afterAll(() => web.close());

it('a line break never sends a message', async () => {
  t.wire.fenced = true;
  const url = `http://127.0.0.1:${web.port}`;
  const s = await t.start({
    config: {
      sites: { web: { general: { origins: [url], pauseMs: [0, 0] }, origins: [], entries: {} } } as unknown as ConfigInput['sites'],
      accounts: { web: { site: 'web' } },
      clients: { [CLIENT]: { accounts: ['web'], modes: ['write'] } },
    },
  });
  const { session } = await s.service.runs.openSession(CLIENT, {});
  const run = (steps: unknown[]) => s.run(steps, { session });
  const text = 'Olá, 45 € 👨‍👩‍👧\r\ncafe\u0301 👍\n\nfim';
  const held = text.replace('\r', '');
  expect(await run([{ open: `${url}/` }, { fill: { Description: text } }])).toMatchObject({ status: 'done' });
  expect(await t.inPage(`[document.querySelector('textarea').value, breaks.splice(0)]`)).toEqual([held, [true, true, true]]);

  // `Enter` alone would send in these two.
  expect(await run([{ fill: { Reply: text, Chat: text } }])).toMatchObject({ status: 'done' });
  expect(await t.inPage(`[document.querySelector('textarea.chat').value, breaks.splice(0), sent]`)).toEqual([held, Array.from({ length: 6 }, () => true), []]);

  expect(await run([{ fill: { Subject: 'a\nb' } }])).toMatchObject({ stoppedAt: { reason: 'unsupported', acted: false } });
  expect(await run([{ fill: { Eager: 'one\ntwo' } }])).toMatchObject({ stoppedAt: { reason: 'expect_failed', acted: true, detail: expect.stringContaining('line break') } });
  expect(await t.inPage('sent')).toEqual(['one']);
});
