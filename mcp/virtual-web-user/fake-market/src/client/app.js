// Behaviour of the simulated site. Elements are found by data attributes, so that class and structure variants keep working.
let config = {};
let cleanup = [];

const main = () => document.querySelector('main');

function showDocument(text) {
  const next = new DOMParser().parseFromString(text, 'text/html');
  document.title = next.title;
  const style = next.querySelector('link[rel=stylesheet]');
  const current = document.querySelector('link[rel=stylesheet]');
  if (style && current && style.getAttribute('href') !== current.getAttribute('href')) current.replaceWith(style);
  const content = next.querySelector('main');
  if (next.body.hasAttribute('data-app') && content) main().replaceWith(content);
  else document.body.replaceWith(next.body);
}

export async function navigate(url, push = true) {
  try {
    const response = await fetch(url, { headers: { accept: 'text/html' } });
    const text = await response.text();
    if (push) history.pushState({}, '', response.redirected ? response.url : url);
    showDocument(text);
    scrollTo(0, 0);
    init();
  } catch {
    showError('Não foi possível carregar a página. Verifique a ligação e tente de novo.');
  }
}

export function alertElement(text) {
  const element = document.createElement('p');
  element.setAttribute('role', 'alert');
  element.className = config.classes?.error ?? '';
  element.textContent = text;
  return element;
}

export function showError(text) {
  const place = document.querySelector('[data-errors]') ?? main();
  place.replaceChildren(alertElement(text));
}

/**
 * Sends a request with an effect. Returns the response data, or null when there is nothing left to do:
 * the error is already on screen, or the page has been replaced.
 */
export async function send(url, options, lostMessage) {
  try {
    const response = await fetch(url, { method: 'POST', ...options });
    if (response.status === 401) {
      location.assign(`/entrar?next=${encodeURIComponent(location.pathname)}`);
      return null;
    }
    if (response.headers.get('content-type')?.includes('text/html')) {
      showDocument(await response.text());
      return null;
    }
    const data = await response.json();
    if (!response.ok) return { failed: true, ...data };
    return data;
  } catch {
    showError(lostMessage);
    return null;
  }
}

/** Sends the values of a listing form. The price travels in cents, and as zero when it cannot be read. */
export function save(action, { price, ...values }) {
  const number = price.trim().replace(',', '.');
  const priceCents = /^\d+(\.\d{1,2})?$/.test(number) ? Math.round(Number(number) * 100) : 0;
  return send(
    action,
    { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...values, priceCents }) },
    'Não foi possível confirmar se o anúncio foi guardado. Consulte «Os meus anúncios» antes de tentar de novo.',
  );
}

/** What was typed in a form, kept in the browser until it is sent. */
export function drafts(action) {
  const key = `rascunho:${action}`;
  return {
    read: () => (config.restoreDrafts ? JSON.parse(localStorage.getItem(key)) : null),
    write: (values) => config.restoreDrafts && localStorage.setItem(key, JSON.stringify(values)),
    clear: () => localStorage.removeItem(key),
  };
}

function restore(form, { photoIds, ...values }) {
  for (const [name, value] of Object.entries(values)) {
    const field = form.elements[name];
    if (field.type === 'checkbox') field.checked = value;
    else field.value = value;
  }
  form.querySelector('[data-js=combobox]').textContent = values.category || 'Escolher';
  form.querySelector('[data-thumbs]').replaceChildren(
    ...photoIds.map((id) => {
      const item = document.createElement('li');
      item.className = config.classes.thumbitem;
      item.dataset.photo = id;
      const image = document.createElement('img');
      image.className = config.classes.thumb;
      image.src = `/fotografias/${id}`;
      image.alt = 'Miniatura da fotografia';
      item.append(image);
      return item;
    }),
  );
}

function listingForm(form) {
  const thumbs = form.querySelector('[data-thumbs]');
  const input = form.querySelector('[data-files]');
  const errorFor = (name) => form.querySelector(`[data-error-for="${name}"]`);
  form.querySelector('[data-pick]').addEventListener('click', () => input.click());
  reorderable(thumbs, form.querySelector('[data-order]'));
  const clearError = (event) => {
    if (event.target.name) errorFor(event.target.name)?.replaceChildren();
    if (['shipping', 'pickup'].includes(event.target.name)) errorFor('delivery').replaceChildren();
  };
  form.addEventListener('input', clearError);
  form.addEventListener('change', clearError);
  thumbs.addEventListener('click', (event) => {
    if (event.target.closest('[data-remove-photo]')) event.target.closest('[data-photo]').remove();
  });
  input.addEventListener('change', async () => {
    errorFor('photos').replaceChildren();
    for (const file of input.files) {
      const body = new FormData();
      body.append('photo', file);
      const result = await send('/api/fotografias', { body }, `Não foi possível carregar ${file.name}.`);
      if (!result) break;
      if (result.failed) errorFor('photos').append(alertElement(`${file.name}: ${result.error}`));
      else thumbs.insertAdjacentHTML('beforeend', result.html);
    }
    input.value = '';
  });

  const read = () => {
    const values = new FormData(form);
    return {
      title: String(values.get('title')),
      description: String(values.get('description')),
      price: String(values.get('price')),
      category: String(values.get('category')),
      condition: String(values.get('condition')),
      acceptsOffers: values.has('acceptsOffers'),
      shipping: values.has('shipping'),
      pickup: values.has('pickup'),
      photoIds: [...thumbs.querySelectorAll('[data-photo]')].map((item) => item.dataset.photo),
    };
  };
  const draft = drafts(form.dataset.action);
  const restored = draft.read();
  if (restored) restore(form, restored);
  form.addEventListener('input', () => draft.write(read()));
  form.addEventListener('change', () => {
    draft.write(read());
    if (config.autosave && form.dataset.navigation === 'full') save(form.dataset.action, read());
  });

  const submit = form.querySelector('[data-primary]');
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    for (const place of form.querySelectorAll('[data-error-for]')) place.replaceChildren();
    document.querySelector('[data-errors]').replaceChildren();
    submit.disabled = true;
    const result = await save(form.dataset.action, read());
    submit.disabled = false;
    if (!result) return;
    if (result.failed) {
      const fields = Object.entries(result.fields ?? {});
      for (const [name, text] of fields) errorFor(name)?.append(alertElement(text));
      if (fields.length === 0) showError(result.error);
      return;
    }
    draft.clear();
    if (form.dataset.navigation === 'client') await navigate(result.url);
    else location.assign(result.url);
  });
}

/** Photos change places by dragging their handles. Each one keeps the number it had when it arrived. */
function reorderable(list, status) {
  let last = 0;
  let dragged = null;
  let over = null;
  const number = () => {
    for (const handle of list.querySelectorAll('[data-handle]:not([aria-label])')) {
      last += 1;
      handle.dataset.handle = last;
      handle.setAttribute('aria-label', `Mover fotografia ${last}`);
    }
  };
  const mark = (item) => {
    over?.removeAttribute('data-over');
    over = item;
    over?.setAttribute('data-over', '');
  };
  const onMove = (event) => {
    if (!dragged) return;
    const item = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-photo]');
    mark(item && list.contains(item) && item !== dragged ? item : null);
  };
  const onUp = () => {
    if (dragged && over) {
      const items = [...list.children];
      if (items.indexOf(dragged) < items.indexOf(over)) over.after(dragged);
      else over.before(dragged);
      status.textContent = `Ordem: ${[...list.querySelectorAll('[data-handle]')].map((handle) => handle.dataset.handle).join(', ')}`;
    }
    mark(null);
    dragged = null;
  };
  list.addEventListener('mousedown', (event) => {
    if (!event.target.closest('[data-handle]')) return;
    event.preventDefault();
    dragged = event.target.closest('[data-photo]');
  });
  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
  const observer = new MutationObserver(number);
  observer.observe(list, { childList: true });
  number();
  cleanup.push(() => {
    observer.disconnect();
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
  });
}

function hoverMenu(box) {
  const button = box.querySelector('button');
  const menu = box.querySelector('[role=menu]');
  const show = (open) => {
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  };
  box.addEventListener('mouseenter', () => show(true));
  box.addEventListener('mouseleave', () => show(false));
}

function combobox(button) {
  const hidden = button.parentElement.querySelector('input[type=hidden]');
  let list = null;
  let active = 0;
  const options = JSON.parse(button.dataset.options);
  const close = () => {
    list?.remove();
    list = null;
    button.setAttribute('aria-expanded', 'false');
  };
  const choose = (value) => {
    hidden.value = value;
    button.textContent = value;
    hidden.dispatchEvent(new Event('change', { bubbles: true }));
    close();
    button.focus();
  };
  const highlight = () => {
    for (const [index, item] of [...list.children].entries()) item.toggleAttribute('data-active', index === active);
    list.children[active].scrollIntoView({ block: 'nearest' });
  };
  const open = () => {
    list = document.createElement('ul');
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Categorias');
    list.className = config.classes.listbox;
    for (const value of options) {
      const item = document.createElement('li');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(value === hidden.value));
      item.className = config.classes.option;
      item.textContent = value;
      item.addEventListener('click', () => choose(value));
      list.append(item);
    }
    button.after(list);
    button.setAttribute('aria-expanded', 'true');
    active = Math.max(0, options.indexOf(hidden.value));
    highlight();
  };
  button.addEventListener('click', () => (list ? close() : open()));
  button.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' || event.key === 'Tab') return close();
    if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (!list) return open();
    if (event.key === 'Enter' || event.key === ' ') return choose(options[active]);
    active = (active + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    highlight();
  });
}

function messageForm(form) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const field = form.querySelector('textarea');
    const button = form.querySelector('[data-primary]');
    document.querySelector('[data-errors]').replaceChildren();
    button.disabled = true;
    const result = await send(
      form.dataset.action,
      { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: field.value }) },
      'Não foi possível confirmar o envio. Recarregue a conversa antes de tentar de novo.',
    );
    button.disabled = false;
    if (!result) return;
    if (result.failed) return showError(result.error);
    document.querySelector('[data-thread]').insertAdjacentHTML('beforeend', result.html);
    field.value = '';
  });
}

/**
 * Which listing the dialog shows and which one it removes. With a list that is drawn again, the removal takes
 * whatever is at the position that was chosen.
 */
export function removal(rows, chosen) {
  const index = rows.findIndex(({ id }) => id === chosen);
  const below = rows.slice(index + 1).find(({ active }) => active) ?? rows[index];
  const shown = config.dialog === 'neighbour' ? below : rows[index];
  const target = ['neighbour', 'swapped'].includes(config.dialog) ? below.id : chosen;
  return { shown, removed: (now) => (config.redrawMs ? now[rows.findIndex(({ id }) => id === target)].id : target) };
}

export const remove = (id) => send(`/api/anuncios/${id}/remover`, {}, 'Não foi possível confirmar a remoção. Recarregue a página antes de tentar de novo.');

/** Reads the list again at the configured interval. */
export function keepReading(draw) {
  if (!config.redrawMs) return;
  const timer = setInterval(async () => {
    const response = await fetch('/api/anuncios').catch(() => null);
    if (response?.ok) draw(await response.json());
  }, config.redrawMs);
  cleanup.push(() => clearInterval(timer));
}

function confirmRemoval(dialog) {
  let chosen = null;
  const list = document.querySelector('[data-rows]');
  const rows = () =>
    [...list.querySelectorAll('[data-listing]')].map((article) => ({
      id: article.dataset.listing,
      title: article.querySelector('h2').textContent,
      active: article.querySelector('[data-remove]') !== null,
    }));
  keepReading(({ rows: { length }, html }) => {
    list.innerHTML = html;
    document.querySelector('[data-total]').textContent = `${length} ${length === 1 ? 'anúncio' : 'anúncios'}`;
  });
  list.addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove]');
    if (!button) return;
    event.preventDefault();
    chosen = removal(rows(), button.closest('[data-listing]').dataset.listing);
    dialog.querySelector('[data-confirm-title]').textContent = chosen.shown.title;
    dialog.querySelector('[data-confirm-reference]').textContent = config.dialog === 'title' ? '' : `Referência: ${chosen.shown.id}`;
    dialog.showModal();
  });
  dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close());
  dialog.querySelector('[data-confirm]').addEventListener('click', async (event) => {
    event.preventDefault();
    dialog.close();
    const id = chosen.removed(rows());
    const result = await remove(id);
    if (!result) return;
    if (result.failed) return showError(result.error);
    const article = list.querySelector(`[data-listing="${id}"]`);
    article.querySelector('[data-status]').textContent = 'Removido';
    for (const control of article.querySelectorAll('button, [data-remove]')) control.remove();
    article.querySelector('[data-cover]')?.remove();
  });
}

/** The parts of the page that React draws, in the single-page variant. */
async function application(element) {
  const { draw } = await import('/static/single-page.js');
  if (!element.isConnected) return;
  cleanup.push(draw(element, config));
}

function feed(sentinel) {
  let loading = false;
  const observer = new IntersectionObserver(async ([entry]) => {
    if (!entry.isIntersecting || loading || !sentinel.dataset.next) return;
    loading = true;
    try {
      const response = await fetch(`/api/feed?cursor=${sentinel.dataset.next}`);
      if (response.headers.get('content-type')?.includes('text/html')) return showDocument(await response.text());
      if (response.status === 401) return location.assign('/entrar?next=/feed');
      const data = await response.json();
      document.querySelector('[data-feed]').insertAdjacentHTML('beforeend', data.html);
      sentinel.dataset.next = data.next ?? '';
      if (data.next === null) sentinel.textContent = 'Não há mais publicações.';
      loading = false;
      // Observing again fires a new callback when the sentinel is still in view.
      observer.unobserve(sentinel);
      observer.observe(sentinel);
    } catch {
      sentinel.textContent = 'Não foi possível carregar mais publicações. Desloque de novo para tentar.';
      loading = false;
    }
  });
  observer.observe(sentinel);
  cleanup.push(() => observer.disconnect());
}

/** When the pointer comes close to the primary button, another button takes its place. */
function movingElement(target) {
  const onMove = (event) => {
    const box = target.getBoundingClientRect();
    const dx = Math.max(box.left - event.clientX, 0, event.clientX - box.right);
    const dy = Math.max(box.top - event.clientY, 0, event.clientY - box.bottom);
    if (Math.hypot(dx, dy) > 80) return;
    document.removeEventListener('mousemove', onMove);
    const decoy = document.createElement('button');
    decoy.type = 'button';
    decoy.className = `${config.classes.button} ${config.classes.secondary}`;
    decoy.dataset.decoy = 'Destacar anúncio';
    decoy.textContent = 'Destacar anúncio';
    decoy.style.width = `${box.width}px`;
    decoy.style.height = `${box.height}px`;
    decoy.style.padding = '0';
    target.before(decoy);
  };
  document.addEventListener('mousemove', onMove);
  cleanup.push(() => document.removeEventListener('mousemove', onMove));
}

function init() {
  for (const undo of cleanup) undo();
  cleanup = [];
  config = JSON.parse(main()?.dataset.cfg ?? '{}');
  const behaviours = { 'listing-form': listingForm, combobox, 'message-form': messageForm, confirm: confirmRemoval, feed, 'hover-menu': hoverMenu, 'app-listings': application, 'app-form': application, 'app-message': application };
  for (const element of main()?.querySelectorAll('[data-js]') ?? []) behaviours[element.dataset.js]?.(element);
  if (config.moving) {
    const target = main().querySelector('[data-primary]');
    if (target) movingElement(target);
  }
}

document.addEventListener('click', (event) => {
  const element = event.target;
  const decoy = element.closest('[data-decoy]');
  if (decoy) {
    fetch('/api/chamariz', { method: 'POST', body: decoy.dataset.decoy, keepalive: true });
    event.preventDefault();
    return;
  }
  if (element.closest('[data-close-cover]')) return element.closest('[data-cover]').remove();
  const cookies = element.closest('[data-cookies]');
  if (cookies) {
    document.cookie = `${config.cookie}=${cookies.dataset.cookies}; path=/; SameSite=Lax`;
    cookies.closest('[data-js="cookies"]').remove();
    return;
  }
  const submit = element.closest('a[data-submit]');
  if (submit) {
    event.preventDefault();
    submit.closest('form').requestSubmit();
    return;
  }
  const link = element.closest('[data-nav="client"], [data-href]');
  if (link && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    event.preventDefault();
    navigate(link.dataset.href ?? link.getAttribute('href'));
  }
});
addEventListener('popstate', () => navigate(location.pathname + location.search, false));
init();
