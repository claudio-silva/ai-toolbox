import jpeg from 'jpeg-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ConfigInput } from '../src/config.ts';
import { SimulatedInputSource, SimulatedNotice } from '../src/user/simulated.ts';
import { withBrowser } from './support/harness.ts';
import { servePages, type Pages } from './support/pages.ts';
import { ACCOUNT, CLIENT, configFor, SITE } from './support/setup.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const t = withBrowser();

const page = (html: string, script = '') => `<!doctype html><title>Demo</title><main>${html}</main><script>${script}</script>`;
/** Every way in which a page can lead somewhere, in the place of `@`. */
const WAYS: Record<string, string> = {
  link: page('<a href="@">Go</a>'),
  'link to another window': page('<a href="@" target="_blank">Go</a>'),
  form: page('<form method="post" action="@"><button>Go</button></form>'),
  'form by script': page('<form id="f" method="post" action="@"></form><button>Go</button>', 'document.querySelector("button").onclick = () => f.submit()'),
  'form to another window': page('<form id="f" method="post" action="@" target="_blank"></form><button>Go</button>', 'document.querySelector("button").onclick = () => f.submit()'),
  script: page('<button>Go</button>', 'document.querySelector("button").onclick = () => { location.href = "@" }'),
  'link changed at the last moment': page('<a href="/form">Go</a>', 'document.querySelector("a").onmousedown = (e) => { e.target.href = "@" }'),
  window: page('<button>Go</button>', 'document.querySelector("button").onclick = () => { open("@") }'),
  'empty window': page('<button>Go</button>', 'document.querySelector("button").onclick = () => { open("about:blank").location = "@" }'),
  'link that redirects': page('<a href="/redirect">Go</a>'),
  refresh: page('<button>Go</button><meta http-equiv="refresh" content="0;url=@">'),
  frame: page('<button>Go</button><iframe src="@"></iframe>'),
  'frame of another site': page('<button>Go</button><iframe src="http://localhost:PORT/way/frame"></iframe>'),
  requests: page('<button>Go</button><img src="@">', 'fetch("@"); navigator.sendBeacon("@", "x"); new Worker(URL.createObjectURL(new Blob([`fetch("@")`])))'),
};

let web: Pages;
let strict: Pages;
beforeAll(async () => {
  strict = await servePages(() => page('<h1>Strict</h1>'));
  const away = `http://127.0.0.1:${strict.port}/reached`;
  web = await servePages((path, body) => {
    const way = path.startsWith('/way/') && WAYS[decodeURIComponent(path.slice(5))];
    if (way) return way.replaceAll('@', away).replaceAll('PORT', String(web.port));
    if (path === '/redirect') return { location: away };
    if (path === '/form') return page('<form method="post" action="/sent"><label>Name <input name="name"></label><label>Password <input type="password" name="password"></label><button>Send</button></form><a href="/next" target="_blank">Next</a><button id="b">Window</button>', 'b.onclick = () => { open("/window") }');
    if (path === '/sent') return page(`<h1>${body === 'name=Ana+Silva&password=s3cret-value' ? 'Received' : 'Wrong'}</h1>`);
    // Its addresses start somewhere else, and its links open in another window without stating it.
    if (path === '/a/based') return `<!doctype html><title>Demo</title><base href="/" target="_blank"><main><a href="next">Next</a></main>`;
    if (path === '/worker') return page('Waiting', 'navigator.serviceWorker.register("/worker.js").then(() => navigator.serviceWorker.ready).then(({ active }) => { active.postMessage(1); document.querySelector("main").textContent = "Ready" })');
    if (path === '/worker.js') return `self.oninstall = () => self.skipWaiting(); self.onactivate = (event) => event.waitUntil(clients.claim()); setInterval(() => { fetch('/tick'); fetch('${away}', { method: 'POST', mode: 'no-cors' }).catch(() => {}); }, 50)`;
    if (path === '/framed') return `<!doctype html><title>Demo</title><body style="margin: 0; background: #0f0"><iframe style="margin: 40px; width: 300px; height: 200px" src="http://localhost:${web.port}/red"></iframe>`;
    if (path === '/red') return '<!doctype html><body style="background: #f00">4111 1111 1111 1111';
    if (path === '/deep' || path === '/deeper') return page('', `let e = document.body; for (let i = 0; i < ${path === '/deep' ? 300 : 5000}; i += 1) e = e.appendChild(document.createElement('div'))`);
    if (path === '/wall') return page('<h1>Just a moment</h1>', 'window._cf_chl_opt = {}');
    return page(`<h1>Page ${path}</h1>`);
  });
});
afterAll(() => {
  web.close();
  strict.close();
});

const general = (origins: '*' | string[], more: object = {}) => ({ general: { origins, pauseMs: [0, 0], ...more }, origins: [], entries: {} }) as unknown as ConfigInput['sites'][string];
/** An installation with only the general policy, or with a strict site as well. */
function installation(web_: ConfigInput['sites'][string], withStrict = false): { config: Partial<ConfigInput> } {
  const base = configFor(t.market, '/unused', { endpoint: 'http://127.0.0.1:1' });
  const guarded = { ...base.sites[SITE]!, origins: [`http://127.0.0.1:${strict.port}`], entries: { home: '/' }, operations: undefined };
  return {
    config: {
      sites: { web: web_, ...(withStrict && { [SITE]: guarded }) },
      accounts: { web: { site: 'web' }, ...(withStrict && { [ACCOUNT]: { site: SITE } }) },
      clients: { [CLIENT]: { accounts: ['web', ...(withStrict ? [ACCOUNT] : [])], modes: ['read', 'write'], manual: true } },
    },
  };
}
const local = (path: string) => `http://127.0.0.1:${web.port}${path}`;
/** The addresses of every open tab. */
async function tabs(): Promise<string[]> {
  const { targetInfos } = await t.browser.send<{ targetInfos: { type: string; url: string }[] }>('Target.getTargets');
  return targetInfos.filter(({ type }) => type === 'page').map(({ url }) => url);
}
const only = {} as Record<string, unknown>;
/** What an agent that knows nothing about the installation sends. */
const plain = (steps: unknown[], extra = only) => ({ steps, ...extra });

describe('with the general policy', () => {
  it('an agent fills and sends a form without any configuration, and a password is written but never read', async () => {
    const s = await t.start(installation(general('*')));
    const ask = (body: object) => s.service.runs.run(CLIENT, body);
    const result = await ask(plain([{ open: local('/form') }, { fill: { Name: 'Ana Silva', Password: 's3cret-value' } }, { look: true }, { click: 'button:Send', expect: { visible: 'heading:Received' } }]));
    expect(result).toMatchObject({ status: 'done', done: 4 });
    expect(JSON.stringify(result)).not.toContain('s3cret-value');
    expect(JSON.stringify(s.log())).not.toMatch(/s3cret|Ana Silva/);
    expect(await ask(plain([{ open: 'file:///etc/passwd' }]))).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'forbidden', acted: false } });
    // The client cannot widen or replace the policy.
    await expect(ask({ steps: [{ open: local('/form') }], policy: 'general' })).rejects.toThrow(/policy/i);
  });

  it('a link to another window opens in this one, and a window opened by a script is closed without ending the session', async () => {
    const s = await t.start(installation(general('*')));
    const { session } = await s.service.runs.openSession(CLIENT, {});
    const ask = (steps: unknown[]) => s.service.runs.run(CLIENT, { session, steps });
    expect(await ask([{ open: local('/form') }, { click: 'button:Window' }])).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'left_site', detail: expect.stringContaining('/window') } });
    expect(await ask([{ click: 'link:Next', expect: { visible: 'heading:Page /next' } }])).toMatchObject({ status: 'done' });
    expect((await tabs()).filter((url) => url.endsWith('/window'))).toEqual([]);
    expect(await ask([{ open: local('/a/based') }, { click: 'link:Next', expect: { visible: 'heading:Page /next' } }])).toMatchObject({ status: 'done' });
  });

  it('a picture does not show what is in a frame of another site, which is never read', async () => {
    const s = await t.start(installation(general('*')));
    const { data } = await s.service.runs.run(CLIENT, plain([{ open: local('/framed') }, { shot: true }]));
    const { width, height, data: pixels } = jpeg.decode(Buffer.from((data!['2'] as { jpeg: string }).jpeg, 'base64'));
    const isRed = (index: number) => pixels[index]! > 200 && pixels[index + 1]! < 60;
    const isGreen = (index: number) => pixels[index + 1]! > 200 && pixels[index]! < 60;
    const count = (is: (index: number) => boolean) => Array.from({ length: width * height }, (_, index) => index * 4).filter(is).length;
    // The page around it is there, and nothing of the frame.
    expect(count(isGreen)).toBeGreaterThan(1000);
    expect(count(isRed)).toBe(0);
  });

  it('a page that asks for proof of a person ends the session, and only that one', async () => {
    const s = await t.start(installation(general('*')));
    expect(await s.service.runs.run(CLIENT, plain([{ open: local('/wall') }]))).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'challenge' } });
    expect(await s.service.runs.run(CLIENT, plain([{ open: local('/next') }]))).toMatchObject({ status: 'done' });
  });

  it('a page that is too large to be read says so, and the next one is read', async () => {
    const s = await t.start(installation(general('*')));
    expect(await s.service.runs.run(CLIENT, plain([{ open: local('/deep') }, { look: true }]))).toMatchObject({ stoppedAt: { reason: 'unsupported', detail: expect.stringContaining('too large') } });
    expect(await s.service.runs.run(CLIENT, plain([{ open: local('/deeper') }, { look: true }]))).toMatchObject({ stoppedAt: { reason: 'session_expired', detail: expect.stringContaining('too large') } });
    expect(await s.service.runs.run(CLIENT, plain([{ open: local('/next') }, { look: true }]))).toMatchObject({ status: 'done' });
  });

  it('nothing leads to a site that is not in the list, which can still be a part of a page', async () => {
    t.wire.fenced = true;
    const s = await t.start(installation(general([`http://127.0.0.1:${web.port}`])));
    strict.hits.length = 0;
    expect(await s.service.runs.run(CLIENT, plain([{ open: local('/way/script') }, { click: 'button:Go' }]))).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'left_site', detail: expect.stringContaining('not in the list') } });
    expect(strict.hits).toEqual([]);
    expect(await s.service.runs.run(CLIENT, plain([{ open: local('/way/frame') }]))).toMatchObject({ status: 'done' });
    expect(strict.hits).toEqual(['GET /reached']);
  });
});

describe('next to a strict site', () => {
  it('a real one, whose connection nothing verifies, does not stop the work in the others', async () => {
    t.wire.fenced = true;
    const { config } = installation(general([`http://127.0.0.1:${web.port}`]), true);
    Object.assign(config.sites![SITE]!, { simulated: false, origins: ['https://market.example'] });
    const s = await t.start({ config, options: { machine: { source: new SimulatedInputSource(), notice: new SimulatedNotice() } } });
    const request = { site: 'web', mode: 'write', epoch: s.epoch, steps: [{ open: local('/next') }] };
    expect(await s.service.runs.run(CLIENT, request)).toMatchObject({ status: 'done' });
    expect(s.log('session_start')).toMatchObject([{ site: 'web', network: { router: 'not-checked' } }]);
  });

  it('no way leads the general policy to it', async () => {
    t.wire.fenced = true;
    const s = await t.start(installation(general([`http://127.0.0.1:${web.port}`, 'http://localhost:*']), true));
    const { session } = await s.service.runs.openSession(CLIENT, { site: 'web' });
    const ask = (steps: unknown[]) => s.service.runs.run(CLIENT, { session, steps });
    strict.hits.length = 0;
    for (const name of ['127.0.0.1', 'localhost', '[::1]', 'x.localhost']) {
      expect(await ask([{ open: `http://${name}:${strict.port}/reached` }]), name).toMatchObject({ status: 'stopped', stoppedAt: { reason: 'forbidden' } });
    }
    for (const way of Object.keys(WAYS)) {
      const opened = await ask([{ open: local(`/way/${encodeURIComponent(way)}`) }]);
      const clicked = opened.status === 'done' ? await ask([{ click: way.startsWith('link') ? 'link:Go' : 'button:Go' }, { wait: { url: '/way/*' } }]) : opened;
      const staysInPage = ['frame', 'frame of another site', 'requests'].includes(way);
      expect([way, clicked.status, clicked.stoppedAt?.reason ?? null]).toEqual([way, staysInPage ? 'done' : 'stopped', staysInPage ? null : expect.stringMatching(/^(left_site|forbidden)$/)]);
    }
    expect(strict.hits).toEqual([]);

    // The strict one is reached with its own policy, by the same client and in the same browser. A page of the general
    // one that changed its own address would otherwise pass for a page of the user, and could go there by itself.
    await ask([{ open: local('/next') }]);
    await s.service.runs.closeSession(CLIENT, session);
    await t.inPage('history.pushState(null, "", "/moved")');
    expect(await tabs()).toContain(local('/moved'));
    expect(await s.run([{ open: 'home' }])).toMatchObject({ status: 'done' });
    expect(strict.hits).toEqual(['GET /']);
    expect(await tabs()).not.toContain(local('/moved'));
  });

  it('a service worker of the general site never reaches it, not even one that starts again during its session', async () => {
    t.wire.fenced = true;
    const s = await t.start(installation(general([`http://127.0.0.1:${web.port}`]), true));
    const { session } = await s.service.runs.openSession(CLIENT, { site: 'web' });
    strict.hits.length = 0;
    expect(await s.service.runs.run(CLIENT, { session, steps: [{ open: local('/worker') }, { wait: { visible: 'text:Ready' } }] })).toMatchObject({ status: 'done' });
    await s.service.runs.closeSession(CLIENT, session);
    expect(await s.run([{ open: 'home' }], { session: await s.open() })).toMatchObject({ status: 'done' });
    /** It asks its own site as often as the strict one. */
    const works = async () => {
      web.hits.length = 0;
      await expect.poll(() => web.hits.filter((hit) => hit === 'GET /tick').length, { timeout: 10_000 }).toBeGreaterThan(5);
    };
    await works();
    const { targetInfos } = await t.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
    const { targetId } = targetInfos.find(({ type, url }) => type === 'service_worker' && url === local('/worker.js'))!;
    await t.browser.send('Target.closeTarget', { targetId });
    // The user opens the site, which sends it a message and so starts it again.
    await t.browser.send('Target.createTarget', { url: local('/worker') });
    await works();
    expect(strict.hits).toEqual(['GET /']);
  });
});
