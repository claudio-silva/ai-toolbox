// oxlint-disable react/refs -- elements are created without JSX, which the rule mistakes for reads during drawing
// The same forms and list drawn by React: every field is controlled, so the page holds the values and writes them back.
import { alertElement, drafts, keepReading, navigate, removal, remove, save, send, showError } from './app.js';
import { createRoot, React } from './react.js';

const { createElement: h, useEffect, useRef, useState } = React;
let classes = {};
let config = {};
const cls = (...names) => names.map((name) => classes[name]).join(' ');

const EMPTY = { title: '', description: '', price: '', category: '', condition: '', acceptsOffers: false, shipping: false, pickup: false, photoIds: [] };

/** A button, or a link that the page uses as one. */
function Trigger({ href, names, onClick, children, submit, ...rest }) {
  const press = (event) => {
    event.preventDefault();
    if (submit) event.currentTarget.closest('form').requestSubmit();
    else onClick();
  };
  if (config.linkButtons) return h('a', { href, className: cls(...names), onClick: press, ...rest }, children);
  return h('button', { type: submit ? 'submit' : 'button', className: cls(...names), onClick: submit ? undefined : press, ...rest }, children);
}

function Category({ value, options, onChoose }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const choose = (option) => {
    onChoose(option);
    setOpen(false);
  };
  const show = () => {
    setActive(Math.max(0, options.indexOf(value)));
    setOpen(true);
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape' || event.key === 'Tab') return setOpen(false);
    if (!['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (!open) return show();
    if (event.key === 'Enter' || event.key === ' ') return choose(options[active]);
    setActive((active + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
  };
  return h(
    'div',
    { className: cls('field') },
    h('span', { className: cls('label'), id: 'app-category' }, 'Categoria'),
    h(
      'button',
      { type: 'button', className: cls('input'), role: 'combobox', 'aria-expanded': open, 'aria-haspopup': 'listbox', 'aria-labelledby': 'app-category', onClick: () => (open ? setOpen(false) : show()), onKeyDown },
      value || 'Escolher',
    ),
    open &&
      h(
        'ul',
        { role: 'listbox', 'aria-label': 'Categorias', className: cls('listbox') },
        options.map((option, index) =>
          h('li', { key: option, role: 'option', 'aria-selected': option === value, 'data-active': index === active ? '' : undefined, className: cls('option'), onClick: () => choose(option) }, option),
        ),
      ),
  );
}

function ListingForm({ action, submit, values: saved, categories, conditions, delivery }) {
  const draft = drafts(action);
  const [values, setValues] = useState(() => draft.read() ?? pick(saved ?? EMPTY));
  const [errors, setErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const files = useRef(null);
  const form = useRef(null);
  const latestRef = useRef(values);
  const change = (patch) => {
    latestRef.current = { ...latestRef.current, ...patch };
    setValues(latestRef.current);
    draft.write(latestRef.current);
  };
  const autosave = () => config.autosave && saved && save(action, latestRef.current);
  const error = (name) => errors[name] && h('p', { role: 'alert', className: cls('error') }, errors[name]);
  const text = (name, label, tag, extra) =>
    h(
      'div',
      { className: cls('field') },
      h('label', { className: cls('label'), htmlFor: `app-${name}` }, label),
      h(tag, { className: cls('input'), id: `app-${name}`, name, value: values[name], onChange: (event) => change({ [name]: event.target.value }), onBlur: () => values[name] !== saved?.[name] && autosave(), ...extra }),
      error(name),
    );
  const box = (name, label) =>
    h('label', {}, h('input', { type: 'checkbox', name, checked: values[name], onChange: (event) => (change({ [name]: event.target.checked }), autosave()) }), ` ${label}`);
  const upload = async (event) => {
    const input = event.target;
    for (const file of input.files) {
      const body = new FormData();
      body.append('photo', file);
      const result = await send('/api/fotografias', { body }, `Não foi possível carregar ${file.name}.`);
      if (!result) break;
      if (result.failed) setErrors({ photos: `${file.name}: ${result.error}` });
      else change({ photoIds: [...latestRef.current.photoIds, result.id] });
    }
    input.value = '';
  };
  const onSubmit = async (event) => {
    event.preventDefault();
    setErrors({});
    setBusy(true);
    const result = await save(action, latestRef.current);
    setBusy(false);
    if (!result) return;
    if (result.failed) {
      setErrors(result.fields ?? {});
      if (Object.keys(result.fields ?? {}).length === 0) showError(result.error);
      return;
    }
    draft.clear();
    await navigate(result.url);
  };
  return h(
    'form',
    { noValidate: true, onSubmit, ref: form },
    h('div', { 'data-errors': '' }),
    h(
      'div',
      { className: cls('field') },
      h('span', { className: cls('label') }, 'Fotografias'),
      h('button', { type: 'button', className: cls('button', 'secondary'), onClick: () => files.current.click() }, 'Carregar fotografias'),
      h('input', { type: 'file', ref: files, multiple: true, hidden: true, accept: 'image/*', 'aria-label': 'Ficheiros de fotografia', onChange: upload }),
      h(
        'ul',
        { className: cls('thumbs'), 'aria-label': 'Fotografias carregadas' },
        values.photoIds.map((id) =>
          h(
            'li',
            { key: id, className: cls('thumbitem'), 'data-photo': id },
            h('img', { className: cls('thumb'), src: `/fotografias/${id}`, alt: 'Miniatura da fotografia' }),
            h('button', { type: 'button', className: cls('button', 'secondary'), onClick: () => change({ photoIds: values.photoIds.filter((other) => other !== id) }) }, 'Retirar fotografia'),
          ),
        ),
      ),
      error('photos'),
    ),
    text('title', 'Título', 'input', { maxLength: 80 }),
    text('description', 'Descrição', 'textarea', { rows: 6 }),
    text('price', 'Preço (€)', 'input', { inputMode: 'decimal' }),
    h(Category, { value: values.category, options: categories, onChoose: (category) => (change({ category }), autosave()) }),
    error('category'),
    h(
      'div',
      { className: cls('field') },
      h('label', { className: cls('label'), htmlFor: 'app-condition' }, 'Estado'),
      h(
        'select',
        { className: cls('input'), id: 'app-condition', name: 'condition', value: values.condition, onChange: (event) => (change({ condition: event.target.value }), autosave()) },
        h('option', { value: '' }, 'Escolher'),
        conditions.map((condition) => h('option', { key: condition }, condition)),
      ),
      error('condition'),
    ),
    h('fieldset', { className: cls('checks') }, h('legend', {}, 'Venda e entrega'), box('acceptsOffers', 'Aceito propostas'), box('shipping', delivery.shipping), box('pickup', delivery.pickup)),
    error('delivery'),
    h('div', { className: cls('actions') }, h(Trigger, { submit: true, href: '/os-meus-anuncios', names: ['button'], disabled: busy }, submit)),
  );
}

const pick = (values) => Object.fromEntries(Object.keys(EMPTY).map((name) => [name, values[name]]));

function Listings({ rows: first }) {
  const [rows, setRows] = useState(first);
  const [chosen, setChosen] = useState(null);
  const latestRef = useRef(rows);
  useEffect(() => {
    latestRef.current = rows;
  }, [rows]);
  const dialog = useRef(null);
  useEffect(() => keepReading((data) => setRows(data.rows)), []);
  const choose = (row) => {
    setChosen(removal(rows, row.id));
    dialog.current.showModal();
  };
  const confirm = async () => {
    dialog.current.close();
    const id = chosen.removed(latestRef.current);
    const result = await remove(id);
    if (!result) return;
    if (result.failed) return showError(result.error);
    setRows((now) => now.map((row) => (row.id === id ? { ...row, status: 'Removido', active: false } : row)));
  };
  return h(
    React.Fragment,
    {},
    h('p', { 'data-total': '' }, `${rows.length} ${rows.length === 1 ? 'anúncio' : 'anúncios'}`),
    h('div', { 'data-errors': '' }),
    // The position is the key: when the list changes, an element that stays in place shows another listing.
    rows.map((row, index) =>
      h(
        'article',
        { key: index, 'aria-labelledby': `app-t${index}`, 'data-listing': row.id },
        h(
          'div',
          { className: cls('row') },
          h('img', { className: cls('thumb'), src: `/fotografias/${row.photo}`, alt: '' }),
          h(
            'div',
            { className: cls('grow') },
            h('h2', { id: `app-t${index}` }, h('a', { href: `/anuncios/${row.id}`, 'data-nav': 'client' }, row.title)),
            h('p', {}, h('span', { className: cls('price') }, row.price), ' ', h('span', { className: cls('badge'), 'data-status': '' }, row.status)),
          ),
          row.active &&
            h(
              'div',
              { className: cls('actions') },
              h('button', { type: 'button', className: cls('button', 'secondary'), 'data-href': `/anuncios/${row.id}/editar` }, 'Editar'),
              h(Trigger, { href: `/anuncios/${row.id}`, names: ['button', 'danger'], 'data-remove': '', onClick: () => choose(row) }, 'Remover'),
            ),
        ),
      ),
    ),
    rows.length === 0 && h('p', {}, 'Ainda não tem anúncios.'),
    h(
      'dialog',
      { ref: dialog, className: cls('dialog'), 'aria-labelledby': 'app-confirm' },
      h('h2', { id: 'app-confirm' }, 'Remover anúncio?'),
      h('p', {}, 'O anúncio «', h('span', { 'data-confirm-title': '' }, chosen?.shown.title), '» deixa de estar visível.'),
      h('p', { className: cls('muted'), 'data-confirm-reference': '' }, chosen && config.dialog !== 'title' ? `Referência: ${chosen.shown.id}` : ''),
      h(
        'div',
        { className: cls('actions') },
        h('button', { type: 'button', className: cls('button', 'secondary'), onClick: () => dialog.current.close() }, 'Cancelar'),
        h(Trigger, { href: '/os-meus-anuncios', names: ['button', 'danger'], 'data-confirm': '', onClick: confirm }, 'Confirmar remoção'),
      ),
    ),
  );
}

function MessageForm({ action, page }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const onSubmit = async (event) => {
    event.preventDefault();
    setBusy(true);
    const result = await send(action, { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }, 'Não foi possível confirmar o envio. Recarregue a conversa antes de tentar de novo.');
    setBusy(false);
    if (!result) return;
    if (result.failed) return document.querySelector('[data-errors]').replaceChildren(alertElement(result.error));
    document.querySelector('[data-thread]').insertAdjacentHTML('beforeend', result.html);
    setText('');
  };
  return h(
    'form',
    { onSubmit },
    h('div', { className: cls('field') }, h('label', { className: cls('label'), htmlFor: 'app-message' }, 'Mensagem'), h('textarea', { className: cls('input'), id: 'app-message', name: 'text', rows: 3, value: text, onChange: (event) => setText(event.target.value) })),
    h('div', { className: cls('actions') }, h(Trigger, { submit: true, href: page, names: ['button'], disabled: busy }, 'Enviar')),
  );
}

const PARTS = { 'app-form': ListingForm, 'app-listings': Listings, 'app-message': MessageForm };

/** Draws one part of the page and returns the function that takes it away. */
export function draw(element, settings) {
  config = settings;
  classes = settings.classes;
  const root = createRoot(element);
  root.render(h(PARTS[element.dataset.js], JSON.parse(element.dataset.props)));
  return () => root.unmount();
}
