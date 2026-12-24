// Records every mouse, keyboard, wheel, focus, and paste event and sends it to the server in order.
const TYPES = [
  'mousemove', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu',
  'keydown', 'keyup', 'wheel', 'focus', 'blur', 'paste',
];
let queue = [];
let scheduled = false;
let sending = Promise.resolve();
let count = 0;

function describe(target) {
  if (!(target instanceof Element)) return target === window ? 'window' : 'document';
  const label = target.getAttribute('aria-label') ?? target.labels?.[0]?.textContent ?? target.textContent ?? '';
  return `${target.tagName.toLowerCase()}:${label.trim().slice(0, 40)}`;
}

function flush() {
  scheduled = false;
  const batch = queue;
  queue = [];
  sending = sending.then(() =>
    fetch('/instrumentada/eventos', { method: 'POST', body: JSON.stringify({ events: batch }), keepalive: true }),
  ).catch(() => {});
}

function record(event) {
  queue.push({
    type: event.type,
    time: performance.timeOrigin + event.timeStamp,
    isTrusted: event.isTrusted,
    x: event.clientX ?? null,
    y: event.clientY ?? null,
    screenX: event.screenX ?? null,
    screenY: event.screenY ?? null,
    code: event.code ?? null,
    key: event.key ?? null,
    button: event.button ?? null,
    deltaX: event.deltaX ?? null,
    deltaY: event.deltaY ?? null,
    target: describe(event.target),
  });
  count += 1;
  document.querySelector('[data-count]').textContent = String(count);
  if (!scheduled) {
    scheduled = true;
    setTimeout(flush, 30);
  }
}

for (const type of TYPES) addEventListener(type, record, { capture: true, passive: true });
addEventListener('pagehide', flush);

fetch('/instrumentada/eventos', {
  method: 'POST',
  body: JSON.stringify({
    environment: {
      webdriver: navigator.webdriver,
      userAgent: navigator.userAgent,
      languages: [...navigator.languages],
      viewport: [innerWidth, innerHeight],
      screen: [screen.width, screen.height],
    },
  }),
});

document.addEventListener('click', (event) => {
  const cookies = event.target.closest('[data-cookies]');
  if (!cookies) return;
  const config = JSON.parse(document.querySelector('main').dataset.cfg);
  document.cookie = `${config.cookie}=${cookies.dataset.cookies}; path=/; SameSite=Lax`;
  cookies.closest('[data-js="cookies"]').remove();
});
