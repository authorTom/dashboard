/**
 * Dashboard client.
 *
 * The board is rendered once per data change. Search only toggles the `hidden`
 * attribute on already-rendered tiles, so typing never rebuilds the DOM, and a
 * small index of lowercased search text is kept alongside each tile element.
 */

const $ = (selector, root = document) => root.querySelector(selector);

const board = $('#board');
const searchInput = $('#search');
const emptyState = $('#empty');
const noResults = $('#no-results');
const noResultsTerm = $('#no-results-term');
const loadError = $('#load-error');
const adminBar = $('#admin-bar');
const adminToggle = $('#admin-toggle');
const toastEl = $('#toast');

const loginDialog = $('#login-dialog');
const linkDialog = $('#link-dialog');
const categoryDialog = $('#category-dialog');
const confirmDialog = $('#confirm-dialog');

/** categories/links mirror the server; `authed` drives every edit affordance. */
const state = { categories: [], links: [], authed: false };
let selectedCategory = null;
const categoryNav = $('#category-nav');

/** Visitors have no use for an empty category; admins need it as a drop target. */
function visibleCategories() {
  if (state.authed) return state.categories;
  const used = new Set(state.links.map((l) => l.categoryId));
  return state.categories.filter((c) => used.has(c.id));
}

const linksIn = (categoryId) => state.links.filter((l) => l.categoryId === categoryId);

function renderNavigation() {
  const categories = visibleCategories();
  if (!categories.some((c) => c.id === selectedCategory)) selectedCategory = null;

  const items = [{ id: '', name: 'All services', count: state.links.length }];
  // With a single category the filter would only repeat "All services".
  if (categories.length > 1) {
    for (const c of categories) items.push({ ...c, count: linksIn(c.id).length });
  }

  categoryNav.replaceChildren(...items.map((item) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'nav-item';
    button.dataset.categoryId = item.id;
    button.innerHTML = `<span>${escapeHtml(item.name)}</span><span class="nav-item__count">${item.count}</span>`;
    return button;
  }));
  markSelectedCategory();
}

function markSelectedCategory() {
  for (const item of categoryNav.children) {
    item.setAttribute('aria-pressed', String((item.dataset.categoryId || null) === selectedCategory));
  }
}

function selectCategory(id) {
  selectedCategory = id;
  markSelectedCategory();
  applySearch();
  scrollTo(0, 0);
}

categoryNav.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  selectCategory(button.dataset.categoryId || null);
  // Bring a half-visible filter fully into the scrolling strip.
  button.scrollIntoView({ block: 'nearest', inline: 'center' });
});

const VIEW_KEY = 'dashboard:view';
function applyView(view) {
  const list = view === 'list';
  board.classList.toggle('board--list', list);
  $('#view-grid').setAttribute('aria-pressed', String(!list));
  $('#view-list').setAttribute('aria-pressed', String(list));
}
applyView(localStorage.getItem(VIEW_KEY));
for (const view of ['grid', 'list']) {
  $(`#view-${view}`).addEventListener('click', () => {
    applyView(view);
    localStorage.setItem(VIEW_KEY, view);
  });
}
$('#clear-search').addEventListener('click', () => {
  searchInput.value = '';
  applySearch();
  searchInput.focus();
});

/** tile element -> lowercased "title description url" for search. */
const searchIndex = new Map();

// ------------------------------------------------------------------- helpers

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    // Empty or non-JSON body — fall through to the status check.
  }

  if (!res.ok) {
    // The server restarted or the session expired. Without this the UI keeps
    // showing admin controls that fail on every click, with no way back other
    // than a manual reload.
    if (res.status === 401 && !path.startsWith('/auth/')) handleSessionLoss();

    const error = new Error(payload?.error ?? `Request failed (${res.status})`);
    error.status = res.status;
    throw error;
  }
  return payload;
}

function handleSessionLoss() {
  if (!state.authed) return;
  state.authed = false;
  render();
  for (const open of document.querySelectorAll('dialog[open]')) open.close();
  openDialog(loginDialog);
  showError(loginDialog, 'Your session expired. Sign in again to carry on editing.');
}

let toastTimer;
function toast(message, variant) {
  toastEl.textContent = message;
  toastEl.className = variant === 'error' ? 'toast toast--error' : 'toast';
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3200);
}

function hostOf(url) {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return url;
  }
}

// --------------------------------------------------------------------- theme

// Defined in theme.js, which runs before first paint.
$('#theme-toggle').addEventListener('click', () => window.toggleTheme());

// ------------------------------------------------------------------ rendering

const EDIT_ICON = `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="m13.5 3.5 3 3L7 16H4v-3z"/></svg>`;

function iconMarkup(link) {
  let inner;
  if (link.icon?.type === 'file') {
    inner = `<img src="/icons/${encodeURIComponent(link.icon.value)}" alt="" decoding="async" draggable="false">`;
  } else {
    inner = escapeHtml(link.icon?.value ?? '?');
  }
  return `<span class="tile__art"><span class="tile__icon">${inner}</span></span>`;
}

function escapeHtml(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

// ---------------------------------------------------------------- icon looks

/**
 * Icons arrive in every shape: app icons, bare logos, photos, 16px favicons.
 * Each is sampled once to decide how to present it and which colour its panel
 * takes. The answer is remembered, so later visits paint correctly at once.
 *
 *   kind   fill  - covers the whole icon shape (app icons, photos)
 *          plate - sits inside it, on a plate of colour `plate`
 *   hue, chroma   - OKLCH colour of the surrounding panel
 */
const LOOKS_KEY = 'dashboard:icon-looks:1';
const looks = new Map(readLooks());

function readLooks() {
  try {
    return Object.entries(JSON.parse(localStorage.getItem(LOOKS_KEY)) ?? {});
  } catch {
    return [];
  }
}

/** Saves what is in use and forgets icons that no longer exist. */
function saveLooks() {
  const used = new Set(state.links.map((l) => l.icon?.value));
  const kept = [...looks].filter(([key]) => used.has(key));
  try {
    localStorage.setItem(LOOKS_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or blocked: they are simply worked out again next time.
  }
}

/** sRGB bytes to OKLab. */
function toOklab(r, g, b) {
  const [lr, lg, lb] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

const SAMPLE = 40;
const NEUTRAL_HUE = 170; // Greys lean the same way as the interface.

/** `draw` paints the icon across a SAMPLE-sized square canvas. */
function analyse(draw, { small = false } = {}) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SAMPLE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  draw(ctx);
  const { data } = ctx.getImageData(0, 0, SAMPLE, SAMPLE);

  // The strongest hue, not the average: averaging a logo gives mud.
  const bins = Array.from({ length: 18 }, () => ({ weight: 0, a: 0, b: 0 }));
  let covered = 0;
  let lightness = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255;
    if (alpha < 0.5) continue;
    const [L, a, b] = toOklab(data[i], data[i + 1], data[i + 2]);
    covered += 1;
    lightness += L;
    const chroma = Math.hypot(a, b);
    if (chroma < 0.04) continue;
    const bin = bins[Math.floor(((Math.atan2(b, a) / Math.PI + 1) / 2) * 17.999)];
    bin.weight += chroma;
    bin.a += a * chroma;
    bin.b += b * chroma;
  }
  const top = bins.reduce((x, y) => (y.weight > x.weight ? y : x));
  const coloured = covered > 0 && top.weight / covered > 0.006;
  const a = coloured ? top.a / top.weight : 0;
  const b = coloured ? top.b / top.weight : 0;

  const at = (x, y) => (y * SAMPLE + x) * 4;
  const solid = (points) => points.every(([x, y]) => data[at(x, y) + 3] > 200);
  const [lo, mid, hi] = [1, SAMPLE / 2, SAMPLE - 2];
  const squareCorners = solid([[lo, lo], [hi, lo], [lo, hi], [hi, hi]]);
  const reachesEdges = solid([[mid, lo], [mid, hi], [lo, mid], [hi, mid]]);

  let kind = 'plate';
  // A pale logo needs a dark plate, anything else reads best on white.
  let plate = covered && lightness / covered > 0.82 ? '#26292b' : '#ffffff';
  if (reachesEdges && !small) {
    kind = 'fill';
  } else if (squareCorners) {
    // Tiny opaque favicon: extend its own background rather than enlarge it.
    const i = at(lo, lo);
    plate = `rgb(${data[i]} ${data[i + 1]} ${data[i + 2]})`;
  }
  return {
    kind,
    plate,
    hue: coloured ? Math.round((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 : NEUTRAL_HUE,
    chroma: Number(Math.min(Math.hypot(a, b), 0.19).toFixed(3)),
  };
}

/** Lettermark colours: hues far enough apart to tell neighbours apart. */
const LETTER_HUES = [18, 42, 70, 135, 160, 195, 235, 262, 295, 345];

function letterLook(title) {
  let hash = 7;
  for (const char of title) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return { kind: 'letter', hue: LETTER_HUES[hash % LETTER_HUES.length], chroma: 0.15 };
}

function applyLook(tile, look) {
  const icon = tile.querySelector('.tile__icon');
  icon.classList.add(`tile__icon--${look.kind}`);
  tile.style.setProperty('--hue', look.hue);
  tile.style.setProperty('--chroma', look.chroma);
  if (look.plate) tile.style.setProperty('--plate', look.plate);
  tile.classList.remove('is-pending');
}

const PLAIN_LOOK = { kind: 'plate', plate: '#ffffff', hue: NEUTRAL_HUE, chroma: 0 };

function dressTile(tile, link) {
  const { type, value } = link.icon ?? {};
  if (type !== 'file' && type !== 'emoji') return applyLook(tile, letterLook(link.title));
  if (type === 'emoji') tile.querySelector('.tile__icon').classList.add('tile__icon--emoji');

  const known = looks.get(value);
  if (known) return applyLook(tile, known);

  const decide = (draw, options) => {
    let look = PLAIN_LOOK;
    try {
      look = analyse(draw, options);
      looks.set(value, look);
      saveLooks();
    } catch {
      // Canvas unavailable or the image will not draw: a white plate is safe.
    }
    applyLook(tile, look);
  };

  if (type === 'emoji') {
    return decide((ctx) => {
      ctx.font = `${SAMPLE * 0.7}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(value, SAMPLE / 2, SAMPLE / 2);
    });
  }

  tile.classList.add('is-pending');
  const img = tile.querySelector('img');
  img.addEventListener('load', () => {
    const small = !value.endsWith('.svg') && img.naturalWidth < 64;
    decide((ctx) => ctx.drawImage(img, 0, 0, SAMPLE, SAMPLE), { small });
  });
  // The cached file is missing or broken: use a lettermark, not a torn image.
  img.addEventListener('error', () => {
    tile.querySelector('.tile__icon').textContent = [...link.title][0]?.toUpperCase() ?? '?';
    applyLook(tile, letterLook(link.title));
  });
}

/** The link and its edit button are siblings: a <button> may not sit in an <a>. */
function buildTile(link) {
  const tile = document.createElement('div');
  tile.className = 'tile';
  tile.dataset.id = link.id;

  const anchor = document.createElement('a');
  anchor.className = 'tile__link';
  anchor.href = link.url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';

  const description = link.description
    ? `<span class="tile__desc">${escapeHtml(link.description)}</span>`
    : '';
  anchor.innerHTML = `
    ${iconMarkup(link)}
    <span class="tile__body">
      <span class="tile__title">${escapeHtml(link.title)}</span>
      ${description}
      <span class="tile__host">${escapeHtml(hostOf(link.url))}</span>
    </span>`;

  const edit = document.createElement('button');
  edit.className = 'tile__edit';
  edit.type = 'button';
  edit.setAttribute('aria-label', `Edit ${link.title}`);
  edit.innerHTML = EDIT_ICON;

  tile.append(anchor, edit);
  dressTile(tile, link);

  searchIndex.set(
    tile,
    `${link.title} ${link.description ?? ''} ${hostOf(link.url)}`.toLowerCase()
  );
  return tile;
}

function render() {
  document.body.classList.toggle('is-admin', state.authed);
  adminBar.hidden = !state.authed;
  adminToggle.textContent = state.authed ? 'Sign out' : 'Sign in';

  renderNavigation();
  searchIndex.clear();

  const fragment = document.createDocumentFragment();
  for (const category of visibleCategories()) {
    const links = linksIn(category.id);

    const section = document.createElement('section');
    section.className = 'category';
    section.dataset.categoryId = category.id;

    const head = document.createElement('div');
    head.className = 'category__head';
    head.innerHTML = `
      <h2 class="category__name">${escapeHtml(category.name)}</h2>
      <div class="category__tools">
        <button type="button" data-edit-category aria-label="Edit ${escapeHtml(category.name)}">Edit</button>
        <button type="button" data-add-link aria-label="Add link to ${escapeHtml(category.name)}">Add link</button>
      </div>`;

    const grid = document.createElement('div');
    grid.className = 'grid';
    grid.dataset.categoryId = category.id;
    for (const link of links) grid.append(buildTile(link));

    section.append(head, grid);
    fragment.append(section);
  }

  board.replaceChildren(fragment);
  board.setAttribute('aria-busy', 'false');

  loadError.hidden = true;

  const [text, action] = !state.authed
    ? ['Sign in to add your first one.', 'Sign in']
    : state.categories.length === 0
      ? ['Links live in categories. Create one to get started.', 'Create category']
      : ['Add your first app or service.', 'Add your first link'];
  $('[data-empty-text]', emptyState).textContent = text;
  $('[data-empty-action]', emptyState).textContent = action;

  applySearch();
  refreshDropTargets();
}

// -------------------------------------------------------------------- search

/** The tile Enter opens: the first visible match while searching. */
let topResult = null;

function applySearch() {
  const term = searchInput.value.trim().toLowerCase();
  let visible = 0;
  let elsewhere = 0; // Matches hidden only by the category filter.
  let top = null;

  for (const section of board.children) {
    const inCategory = !selectedCategory || section.dataset.categoryId === selectedCategory;
    let shown = 0;
    for (const tile of section.querySelector('.grid').children) {
      const match = !term || searchIndex.get(tile).includes(term);
      tile.hidden = !(match && inCategory);
      if (match && !inCategory) elsewhere += 1;
      if (!tile.hidden) {
        shown += 1;
        if (term) top ??= tile;
      }
    }
    // Hide a whole category when the search empties it, but keep empty
    // categories visible while browsing so they remain drop targets.
    section.hidden = !inCategory || (Boolean(term) && shown === 0);
    visible += shown;
  }

  topResult?.classList.remove('is-top');
  topResult = top;
  topResult?.classList.add('is-top');
  highlightMatches(term);

  const loaded = board.getAttribute('aria-busy') === 'false' && loadError.hidden;
  emptyState.hidden = !loaded || Boolean(term) || state.links.length > 0;

  noResults.hidden = !loaded || !term || visible > 0;
  noResultsTerm.textContent = searchInput.value.trim();
  const category = state.categories.find((c) => c.id === selectedCategory);
  $('#no-results-scope').textContent = elsewhere
    ? `Nothing in ${category.name}, but ${elsewhere} in other categories.`
    : 'Search looks at names, descriptions and addresses.';
  $('#search-all').hidden = !elsewhere;

  $('#clear-search').hidden = !searchInput.value;
  $('#match-count').textContent = term ? `${visible} found` : '';
  $('#collection-title').textContent = category?.name ?? 'All services';
  if (loaded) {
    const noun = `${visible} service${visible === 1 ? '' : 's'}`;
    $('#results-summary').textContent = term ? `${noun} matching your search` : noun;
  }
}

/** Marks matched text without touching the DOM. Skipped where unsupported. */
function highlightMatches(term) {
  if (!('highlights' in CSS)) return;
  CSS.highlights.delete('search');
  if (!term) return;

  const ranges = [];
  for (const el of board.querySelectorAll(
    '.tile:not([hidden]) :is(.tile__title, .tile__desc, .tile__host)'
  )) {
    const node = el.firstChild;
    const at = node?.data.toLowerCase().indexOf(term) ?? -1;
    // Lowercasing can lengthen a few non-Latin strings; never overrun the node.
    if (at < 0 || at + term.length > node.length) continue;
    const range = new Range();
    range.setStart(node, at);
    range.setEnd(node, at + term.length);
    ranges.push(range);
  }
  CSS.highlights.set('search', new Highlight(...ranges));
}

$('#search-all').addEventListener('click', () => {
  selectCategory(null);
  searchInput.focus();
});

searchInput.addEventListener('input', applySearch);

searchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    searchInput.value = '';
    applySearch();
    searchInput.blur();
  }
  if (event.key === 'Enter' && topResult) {
    window.open(topResult.querySelector('.tile__link').href, '_blank', 'noopener,noreferrer');
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    board.querySelector('.tile:not([hidden]) .tile__link')?.focus();
  }
});

// "/" or simply typing starts a search from anywhere on the page.
document.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  if (event.target.closest('input, select, textarea, dialog')) return;
  if (document.querySelector('dialog[open]')) return;
  if (event.key.length !== 1 || event.key === ' ') return;

  if (event.key === '/') event.preventDefault();
  // Focusing during keydown lets the character itself land in the box.
  searchInput.focus();
});

// Arrow keys move between links by where they sit on screen.
board.addEventListener('keydown', (event) => {
  const from = event.target.closest('.tile__link');
  if (!from || !/^Arrow/.test(event.key)) return;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  event.preventDefault();

  const links = [...board.querySelectorAll('.category:not([hidden]) .tile:not([hidden]) .tile__link')];
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    return links[links.indexOf(from) + (event.key === 'ArrowRight' ? 1 : -1)]?.focus();
  }

  const down = event.key === 'ArrowDown';
  const origin = from.getBoundingClientRect();
  let best = null;
  let bestScore = Infinity;
  for (const link of links) {
    const box = link.getBoundingClientRect();
    const dy = down ? box.top - origin.top : origin.top - box.top;
    if (dy <= 1) continue;
    // Nearest row first, then nearest column within it.
    const score = dy * 10000 + Math.abs(box.left - origin.left);
    if (score < bestScore) [best, bestScore] = [link, score];
  }
  if (best) best.focus();
  else if (!down) searchInput.focus();
});

// -------------------------------------------------------------------- dialogs

function openDialog(dialog) {
  hideError(dialog);
  dialog.showModal();
}

function showError(dialog, message) {
  const el = dialog.querySelector('[data-error]');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
}

function hideError(dialog) {
  const el = dialog.querySelector('[data-error]');
  if (el) el.hidden = true;
}

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.querySelector('[data-close]')?.addEventListener('click', () => dialog.close());
  // Clicking the backdrop closes; clicks inside the form must not bubble here.
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
}

/** Promise-based replacement for window.confirm. */
function confirmAction({ title, message, confirmLabel = 'Delete' }) {
  return new Promise((resolve) => {
    $('[data-title]', confirmDialog).textContent = title;
    $('[data-message]', confirmDialog).textContent = message;
    const button = $('[data-confirm]', confirmDialog);
    button.textContent = confirmLabel;

    const onConfirm = () => {
      confirmDialog.close();
      resolve(true);
    };
    button.addEventListener('click', onConfirm, { once: true });
    confirmDialog.addEventListener(
      'close',
      () => {
        button.removeEventListener('click', onConfirm);
        resolve(false);
      },
      { once: true }
    );
    confirmDialog.showModal();
  });
}

/** Prevents double submits and gives the button a pending label. */
async function withPending(dialog, fn) {
  const submit = dialog.querySelector('[data-submit]');
  const label = submit.textContent;
  submit.disabled = true;
  submit.textContent = 'Saving…';
  try {
    await fn();
  } finally {
    submit.disabled = false;
    submit.textContent = label;
  }
}

// --------------------------------------------------------------------- auth

adminToggle.addEventListener('click', async () => {
  if (!state.authed) return openDialog(loginDialog);

  try {
    await api('/auth/logout', { method: 'POST' });
  } catch (err) {
    // The session may still be live on the server, so don't pretend otherwise.
    return toast(`Could not sign out: ${err.message}`, 'error');
  }
  state.authed = false;
  render();
});

$('[data-form="login"]', loginDialog).addEventListener('submit', async (event) => {
  event.preventDefault();
  const password = $('#login-password').value;

  await withPending(loginDialog, async () => {
    try {
      await api('/auth/login', { method: 'POST', body: { password } });
      state.authed = true;
      loginDialog.close();
      $('#login-password').value = '';
      render();
    } catch (err) {
      showError(loginDialog, err.message);
    }
  });
});

// ---------------------------------------------------------------- link form

const linkForm = $('[data-form="link"]', linkDialog);
const iconValueInput = linkForm.elements.iconValue;
const iconNote = $('[data-icon-note]', linkForm);

const uploadPanel = $('[data-upload]', linkForm);
const uploadDrop = $('[data-upload-drop]', linkForm);
const uploadInput = linkForm.elements.iconFile;
const uploadPreview = $('[data-upload-preview]', linkForm);
const uploadText = $('[data-upload-text]', linkForm);
const uploadClear = $('[data-upload-clear]', linkForm);

const ICON_HINTS = {
  auto: { note: 'Fetched from the site automatically.', placeholder: '' },
  emoji: { note: 'Any single emoji or character.', placeholder: '🎬' },
  url: { note: 'Downloaded once and served from this dashboard.', placeholder: 'https://…/icon.png' },
  upload: { note: 'PNG, JPG, GIF or SVG, up to 512 kB.', placeholder: '' },
  none: { note: 'Uses the first letter of the name.', placeholder: '' },
};

function syncIconMode() {
  const mode = linkForm.elements.iconMode.value;
  const hint = ICON_HINTS[mode];
  const needsValue = mode === 'emoji' || mode === 'url';
  iconValueInput.hidden = !needsValue;
  iconValueInput.required = needsValue;
  iconValueInput.placeholder = hint.placeholder;
  uploadPanel.hidden = mode !== 'upload';
  iconNote.textContent = hint.note;
}

for (const radio of linkForm.elements.iconMode) {
  radio.addEventListener('change', syncIconMode);
}

// -------------------------------------------------------------- icon upload

const MAX_UPLOAD_BYTES = 512 * 1024; // Matches the server's limit.
const CHOOSE_TEXT = '<strong>Choose a file</strong> or drop one here';
const EXT_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
};
const UPLOAD_TYPES = new Set(Object.values(EXT_TYPES));

/** The icon the link being edited already has, so it can be shown and kept. */
let currentIconSrc = null;

/**
 * Some platforms hand over an empty or generic type — notably for SVG — so
 * the extension is the fallback. The server checks the bytes regardless.
 */
function uploadType(file) {
  if (UPLOAD_TYPES.has(file.type)) return file.type;
  return EXT_TYPES[file.name.split('.').pop()?.toLowerCase()] ?? null;
}

function resetUpload() {
  uploadInput.value = '';
  uploadClear.hidden = true;
  if (currentIconSrc) {
    uploadPreview.src = currentIconSrc;
    uploadPreview.hidden = false;
    uploadText.textContent = 'Current icon — choose a file to replace it.';
  } else {
    uploadPreview.hidden = true;
    uploadPreview.removeAttribute('src');
    uploadText.innerHTML = CHOOSE_TEXT;
  }
}

function showChosenFile(file) {
  // A data URL keeps the preview inside the page's img-src CSP, and the file
  // is capped at 512 kB, so reading it whole costs nothing worth measuring.
  const reader = new FileReader();
  reader.onload = () => {
    uploadPreview.src = reader.result;
    uploadPreview.hidden = false;
  };
  reader.readAsDataURL(file);
  uploadText.textContent = file.name;
  uploadClear.hidden = false;
}

uploadInput.addEventListener('change', () => {
  const file = uploadInput.files?.[0];
  if (!file) return resetUpload();

  if (!uploadType(file)) {
    resetUpload();
    return showError(linkDialog, 'Icons must be a PNG, JPG, GIF or SVG.');
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    resetUpload();
    return showError(linkDialog, 'That image is larger than 512 kB.');
  }

  hideError(linkDialog);
  showChosenFile(file);
});

uploadClear.addEventListener('click', () => {
  resetUpload();
  hideError(linkDialog);
});

uploadDrop.addEventListener('dragover', (event) => {
  event.preventDefault();
  uploadDrop.classList.add('is-dropping');
});

uploadDrop.addEventListener('dragleave', () => {
  uploadDrop.classList.remove('is-dropping');
});

uploadDrop.addEventListener('drop', (event) => {
  event.preventDefault();
  uploadDrop.classList.remove('is-dropping');

  const file = event.dataTransfer?.files?.[0];
  if (!file) return;

  // Route the drop through the input so selection and validation have one path.
  const transfer = new DataTransfer();
  transfer.items.add(file);
  uploadInput.files = transfer.files;
  uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
});

/** Stores the file and returns the cached name to attach to the link. */
async function uploadIcon(file) {
  const res = await fetch('/api/icons', {
    method: 'POST',
    headers: { 'content-type': uploadType(file) },
    body: file,
  });

  let payload = null;
  try {
    payload = await res.json();
  } catch {
    // Non-JSON body — the status check below still reports something useful.
  }

  if (!res.ok) {
    if (res.status === 401) handleSessionLoss();
    if (res.status === 413) throw new Error('That image is larger than 512 kB.');
    throw new Error(payload?.error ?? `Could not upload that image (${res.status})`);
  }
  return payload.icon.value;
}

// --------------------------------------------------------------- positioning

/**
 * "First / After X" choices for a list. Dragging needs a mouse and some
 * precision; this covers touch and keyboard.
 */
function fillPositions(form, siblings, index) {
  const select = form.elements.position;
  select.replaceChildren(
    new Option('First', 0),
    ...siblings.map((item, i) => new Option(`After ${item.title ?? item.name}`, i + 1))
  );
  select.value = index;
  $('[data-position-field]', form).hidden = siblings.length === 0;
}

const currentOrder = () => ({
  categoryOrder: state.categories.map((c) => c.id),
  linkOrder: Object.fromEntries(state.categories.map((c) => [c.id, linksIn(c.id).map((l) => l.id)])),
});

/** Moves `id` to `index` within `ids`; false when it is already there. */
function moveTo(ids, id, index) {
  const from = ids.indexOf(id);
  if (from === -1 || from === index) return false;
  ids.splice(index, 0, ...ids.splice(from, 1));
  return true;
}

async function saveOrder(order) {
  Object.assign(state, await api('/reorder', { method: 'POST', body: order }));
  render();
}

/** `link` is null when adding; `categoryId` preselects where it goes. */
function openLinkDialog(link, categoryId) {
  const select = linkForm.elements.categoryId;
  select.replaceChildren(
    ...state.categories.map((c) => new Option(c.name, c.id))
  );

  $('[data-title]', linkForm).textContent = link ? 'Edit link' : 'Add link';
  linkForm.elements.title.value = link?.title ?? '';
  linkForm.elements.url.value = link?.url ?? '';
  linkForm.elements.description.value = link?.description ?? '';
  select.value = link?.categoryId ?? categoryId ?? selectedCategory ?? state.categories[0]?.id ?? '';
  syncLinkPositions(link);

  // Editing starts on "Automatic" but only refetches if the admin touches it.
  linkForm.elements.iconMode.value = link?.icon?.type === 'emoji' ? 'emoji' : 'auto';
  iconValueInput.value = link?.icon?.type === 'emoji' ? link.icon.value : '';
  currentIconSrc =
    link?.icon?.type === 'file' ? `/icons/${encodeURIComponent(link.icon.value)}` : null;
  resetUpload();
  syncIconMode();
  if (link) iconNote.textContent = 'Leave as-is to keep the current icon.';

  const del = $('[data-delete]', linkForm);
  del.hidden = !link;
  linkForm.dataset.editing = link?.id ?? '';

  openDialog(linkDialog);
  linkForm.elements.title.focus();
}

function syncLinkPositions(link) {
  const field = $('[data-position-field]', linkForm);
  if (!link) return void (field.hidden = true); // New links join the end.
  const all = linksIn(linkForm.elements.categoryId.value);
  const siblings = all.filter((l) => l.id !== link.id);
  const at = all.indexOf(link);
  fillPositions(linkForm, siblings, at === -1 ? siblings.length : at);
}

linkForm.elements.categoryId.addEventListener('change', () => {
  syncLinkPositions(state.links.find((l) => l.id === linkForm.dataset.editing));
});

linkForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = linkForm.dataset.editing;
  const mode = linkForm.elements.iconMode.value;
  const file = mode === 'upload' ? (uploadInput.files?.[0] ?? null) : null;

  if (mode === 'upload' && !file && !currentIconSrc) {
    return showError(linkDialog, 'Choose an image to upload, or pick another icon option.');
  }

  const body = {
    title: linkForm.elements.title.value,
    url: linkForm.elements.url.value,
    description: linkForm.elements.description.value,
    categoryId: linkForm.elements.categoryId.value,
  };

  await withPending(linkDialog, async () => {
    try {
      // Omitting `icon` on an edit tells the server to keep the existing one —
      // which is also how "Upload" with no new file keeps the current image.
      if (mode === 'upload') {
        if (file) body.icon = { mode, value: await uploadIcon(file) };
      } else if (!id || mode !== 'auto' || linkForm.dataset.iconTouched === '1') {
        body.icon = { mode, value: iconValueInput.value };
      }

      await api(id ? `/links/${id}` : '/links', {
        method: id ? 'PUT' : 'POST',
        body,
      });
      const position = Number(linkForm.elements.position.value);
      linkDialog.close();
      await refresh();
      if (id) {
        const order = currentOrder();
        if (moveTo(order.linkOrder[body.categoryId], id, position)) await saveOrder(order);
      }
      toast(id ? 'Link updated' : 'Link added');
    } catch (err) {
      showError(linkDialog, err.message);
    }
  });
});

// Any deliberate icon change marks the icon as touched for the next save.
linkForm.addEventListener('change', (event) => {
  if (/^icon(Mode|Value|File)$/.test(event.target.name)) {
    linkForm.dataset.iconTouched = '1';
  }
});
linkDialog.addEventListener('close', () => {
  linkForm.dataset.iconTouched = '0';
  currentIconSrc = null;
  resetUpload();
});

$('[data-delete]', linkForm).addEventListener('click', async () => {
  const id = linkForm.dataset.editing;
  const link = state.links.find((l) => l.id === id);
  if (!link) return;

  const ok = await confirmAction({
    title: 'Delete link',
    message: `“${link.title}” will be removed from the dashboard.`,
  });
  if (!ok) return;

  try {
    await api(`/links/${id}`, { method: 'DELETE' });
    linkDialog.close();
    await refresh();
    toast('Link deleted');
  } catch (err) {
    showError(linkDialog, err.message);
  }
});

$('#add-link').addEventListener('click', () => {
  if (state.categories.length === 0) {
    return toast('Create a category first', 'error');
  }
  openLinkDialog(null);
});

// ------------------------------------------------------------ category form

const categoryForm = $('[data-form="category"]', categoryDialog);

function openCategoryDialog(category) {
  $('[data-title]', categoryForm).textContent = category
    ? 'Edit category'
    : 'New category';
  categoryForm.elements.name.value = category?.name ?? '';
  $('[data-delete]', categoryForm).hidden = !category;
  categoryForm.dataset.editing = category?.id ?? '';
  if (category) {
    fillPositions(
      categoryForm,
      state.categories.filter((c) => c !== category),
      state.categories.indexOf(category)
    );
  } else {
    $('[data-position-field]', categoryForm).hidden = true;
  }

  openDialog(categoryDialog);
  categoryForm.elements.name.focus();
}

categoryForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = categoryForm.dataset.editing;
  const body = { name: categoryForm.elements.name.value };

  await withPending(categoryDialog, async () => {
    try {
      await api(id ? `/categories/${id}` : '/categories', {
        method: id ? 'PUT' : 'POST',
        body,
      });
      const position = Number(categoryForm.elements.position.value);
      categoryDialog.close();
      await refresh();
      if (id) {
        const order = currentOrder();
        if (moveTo(order.categoryOrder, id, position)) await saveOrder(order);
      }
      toast(id ? 'Category updated' : 'Category added');
    } catch (err) {
      showError(categoryDialog, err.message);
    }
  });
});

$('[data-delete]', categoryForm).addEventListener('click', async () => {
  const id = categoryForm.dataset.editing;
  const category = state.categories.find((c) => c.id === id);
  if (!category) return;

  const count = state.links.filter((l) => l.categoryId === id).length;
  const ok = await confirmAction({
    title: 'Delete category',
    message: count
      ? `“${category.name}” and its ${count} link${count === 1 ? '' : 's'} will be deleted.`
      : `“${category.name}” will be deleted.`,
  });
  if (!ok) return;

  try {
    await api(`/categories/${id}`, { method: 'DELETE' });
    categoryDialog.close();
    await refresh();
    toast('Category deleted');
  } catch (err) {
    showError(categoryDialog, err.message);
  }
});

$('#add-category').addEventListener('click', () => openCategoryDialog(null));

$('[data-empty-action]', emptyState).addEventListener('click', () => {
  if (!state.authed) openDialog(loginDialog);
  else if (state.categories.length === 0) openCategoryDialog(null);
  else openLinkDialog(null);
});

// ------------------------------------------------------- board interactions

board.addEventListener('click', (event) => {
  const editTile = event.target.closest('.tile__edit');
  if (editTile) {
    event.preventDefault();
    const id = editTile.closest('.tile').dataset.id;
    const link = state.links.find((l) => l.id === id);
    if (link) openLinkDialog(link);
    return;
  }

  const section = event.target.closest('.category');
  if (event.target.closest('[data-add-link]')) {
    openLinkDialog(null, section.dataset.categoryId);
  } else if (event.target.closest('[data-edit-category]')) {
    const category = state.categories.find((c) => c.id === section.dataset.categoryId);
    if (category) openCategoryDialog(category);
  }
});

// ----------------------------------------------------------- drag to reorder

let dragged = null;

function refreshDropTargets() {
  for (const tile of board.querySelectorAll('.tile')) {
    tile.draggable = state.authed;
    // Links are natively draggable and would win over the tile; in admin mode
    // the drag has to pick up the whole tile instead.
    tile.querySelector('.tile__link').draggable = !state.authed;
  }
  for (const grid of board.querySelectorAll('.grid')) {
    grid.classList.toggle('is-empty-target', state.authed && grid.children.length === 0);
  }
}

board.addEventListener('dragstart', (event) => {
  const tile = event.target.closest('.tile');
  if (!tile || !state.authed) return;
  dragged = tile;
  tile.classList.add('is-dragging');
  event.dataTransfer.effectAllowed = 'move';
  // Firefox refuses to start a drag without data on the transfer.
  event.dataTransfer.setData('text/plain', tile.dataset.id);
});

board.addEventListener('dragover', (event) => {
  if (!dragged) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'move';

  const grid = event.target.closest('.grid');
  if (!grid) return;

  const target = event.target.closest('.tile');
  if (!target || target === dragged) {
    if (!target) grid.append(dragged);
    return;
  }

  // Insert before or after the hovered tile depending on which half the
  // pointer is in, so the placeholder tracks the cursor naturally.
  const box = target.getBoundingClientRect();
  const stacked = box.width > grid.clientWidth * 0.6; // One column: go by height.
  const after = stacked
    ? event.clientY > box.top + box.height / 2
    : event.clientX > box.left + box.width / 2;
  target.parentNode.insertBefore(dragged, after ? target.nextSibling : target);
});

board.addEventListener('drop', (event) => {
  if (dragged) event.preventDefault();
});

board.addEventListener('dragend', async (event) => {
  if (!dragged) return;
  dragged.classList.remove('is-dragging');
  dragged = null;

  // Esc, or a drop outside the board. The tile has already been moved in the
  // DOM while dragging, so put everything back rather than saving it.
  if (event.dataTransfer.dropEffect === 'none') {
    await refresh().catch((err) => toast(err.message, 'error'));
    return;
  }

  const linkOrder = {};
  for (const grid of board.querySelectorAll('.grid')) {
    linkOrder[grid.dataset.categoryId] = [...grid.children].map((t) => t.dataset.id);
  }
  const categoryOrder = [...board.children].map((s) => s.dataset.categoryId);

  try {
    await saveOrder({ categoryOrder, linkOrder });
  } catch (err) {
    toast(err.message, 'error');
    await refresh().catch(() => {}); // Snap back to the server's truth.
  }
});

// ---------------------------------------------------------------- lifecycle

async function refresh() {
  const next = await api('/state');
  Object.assign(state, next);
  render();
}

function load() {
  return refresh().catch((err) => {
    board.setAttribute('aria-busy', 'false');
    // fetch() rejects with a TypeError when the server cannot be reached.
    $('[data-load-error-text]', loadError).textContent =
      err instanceof TypeError ? 'The server isn’t responding.' : err.message;
    loadError.hidden = false;
  });
}

$('#retry').addEventListener('click', load);
load();
