// The language is kept per Home Assistant USER, not per device: the real
// panel element and the real cards, against a fake of Home Assistant's
// per-user store (frontend/get_user_data, frontend/set_user_data - the shapes
// of core's frontend/storage.py at 2024.7.0 and dev: {key} -> {value}).
//
// Covers: a pick follows the user to another device; the panel never writes
// before it has read, and writes nothing when the read fails; a pick made
// while the read is out wins over its answer; hostile stored values are
// ignored; a card reads but never writes; a card does not wait forever for
// the read; two users on one page do not share a language.
//
// [ADDED v2026.12.27 | 2026-12-27] Purpose: the regression suite for
// per-user languages.
import assert from 'node:assert/strict';
import { installDom, makeHass, waitFor, test, summary, FRONTEND_URL, V, csvValue } from './setup.mjs';

const w = installDom();
for (const k of ['HTMLCanvasElement', 'HTMLVideoElement', 'Image', 'FileReader', 'Blob', 'URL', 'ResizeObserver', 'IntersectionObserver', 'matchMedia', 'HTMLImageElement', 'speechSynthesis', 'SpeechSynthesisUtterance', 'AbortController', 'DOMParser', 'XMLSerializer', 'NodeFilter', 'Element', 'HTMLButtonElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'getSelection', 'scrollTo', 'innerWidth', 'innerHeight', 'location'])
  if (!(k in globalThis) && w[k] !== undefined) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
if (!w.matchMedia) w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
globalThis.matchMedia = w.matchMedia;
w.HTMLElement.prototype.scrollIntoView = function () {};
w.HTMLCanvasElement.prototype.getContext = () => null;

await import(FRONTEND_URL + 'organizer-panel.js' + V);
await import(FRONTEND_URL + 'cards/ho-cards.js' + V);
const { USER_LANGUAGE_KEY } = await import(FRONTEND_URL + 'organizer-state.js' + V);

const KEY = 'home_organizer_language';
const DEVICE = 'home_organizer_lang';
const quiet = () => {
  const o = { warn: console.warn, error: console.error };
  console.warn = () => {}; console.error = () => {};
  return () => { console.warn = o.warn; console.error = o.error; };
};

// Home Assistant's per-user store for one user. read: 'ok' | 'fail' |
// 'hang' | a promise to wait for first.
function userStore({ saved, read = 'ok', saveFails = false } = {}) {
  const store = { value: saved, reads: 0, writes: [], order: [] };
  store.ws = {
    'frontend/get_user_data': async (msg) => {
      store.reads++; store.order.push('get');
      assert.equal(msg.key, KEY);
      if (read === 'fail') throw { code: 'unknown_command', message: 'Unknown command.' };
      if (read === 'hang') return new Promise(() => {});
      if (read && typeof read.then === 'function') await read;
      return { value: store.value === undefined ? null : store.value };
    },
    'frontend/set_user_data': async (msg) => {
      store.order.push('set');
      store.writes.push(msg);
      if (saveFails) throw { code: 'unknown_error', message: 'nope' };
      store.value = msg.value;
      return null;
    },
  };
  return store;
}

function hassFor(store, haLang = 'en', extraWs = {}) {
  const ws = new Proxy({}, { get: (t, type) => store.ws[type] || extraWs[type] || (() => ({})) });
  const hass = makeHass({ lang: haLang, ws });
  hass.connection.subscribeEvents = async () => () => {};
  hass.callApi = async () => ({});
  return hass;
}

let n = 0;
async function openPanel(store, { device, haLang = 'en', clear = true } = {}) {
  if (clear) localStorage.clear();
  if (device) localStorage.setItem(DEVICE, device);
  const hass = hassFor(store, haLang);
  const p = document.createElement('home-organizer-panel');
  p.id = 'panel' + (++n);
  document.body.appendChild(p);
  const done = quiet();
  try {
    p.hass = hass;
    await waitFor(() => p.translations && p.translations.card_shopping_name, 5000, 'table loaded');
    await new Promise(r => setTimeout(r, 60));
  } finally { done(); }
  return { p, hass };
}
const shown = p => ({ lang: p.currentLang, device: localStorage.getItem(DEVICE),
                      dir: p.shadowRoot.getElementById('app').style.direction });

// The panel's own language menu: one item per column, in the table's order,
// after its back button (also a .dropdown-item - the harness bug that failed
// first: every pick landed one language early).
function pickFromMenu(p, lang) {
  p.renderMenu();
  const items = [...p.shadowRoot.querySelectorAll('#menu-lang .dropdown-item:not(.back-btn)')];
  assert.equal(items.length, p.availableLangs.length, 'one item per language');
  const i = p.availableLangs.indexOf(lang);
  assert.ok(i !== -1 && items[i], 'menu item for ' + lang);
  items[i].click();
}

let mount = 0;
async function mountCard(kind, hass, ms = 3000) {
  const el = document.createElement('home-organizer-' + kind + '-card');
  el.setConfig({ type: 'custom:home-organizer-' + kind + '-card' });
  el.hass = hass;
  const holder = document.createElement('div');
  holder.id = 'mount-' + (++mount);
  document.body.appendChild(holder);
  holder.appendChild(el);
  await waitFor(() => el._controller && el._controller.ready, ms, kind + ' ready');
  return el;
}
const title = el => el.shadowRoot.querySelector('.ho-head-title').textContent;

// ---- the panel ---------------------------------------------------------------

await test('the key is the one constant, under Home Assistant\'s own per-user commands', async () => {
  assert.equal(USER_LANGUAGE_KEY, KEY);
});

await test('nothing saved anywhere, Home Assistant in Hebrew: Hebrew, saved for the user once, read first', async () => {
  const store = userStore();
  const { p } = await openPanel(store, { haLang: 'he' });
  assert.deepEqual(shown(p), { lang: 'he', device: 'he', dir: 'rtl' });
  assert.deepEqual(store.writes, [{ type: 'frontend/set_user_data', key: KEY, value: 'he' }]);
  assert.deepEqual(store.order, ['get', 'set'], 'never written before it was read');
  p.remove();
});

await test('a language picked on another device follows the user here, and becomes this device\'s copy', async () => {
  const store = userStore({ saved: 'ru' });
  const { p } = await openPanel(store, { device: 'he', haLang: 'en' });
  assert.deepEqual(shown(p), { lang: 'ru', device: 'ru', dir: 'ltr' });
  assert.equal(store.writes.length, 0, 'what was read is not written back');
  p.remove();
});

await test('upgrade: the language this device used is kept, and saved as the user\'s', async () => {
  const store = userStore();
  const { p } = await openPanel(store, { device: 'it', haLang: 'he' });
  assert.deepEqual(shown(p), { lang: 'it', device: 'it', dir: 'ltr' });
  assert.deepEqual(store.writes.map(m => m.value), ['it']);
  p.remove();
});

await test('negative: the read fails - this device\'s language stays, and NOTHING is written', async () => {
  const store = userStore({ saved: 'ru', read: 'fail' });
  const { p } = await openPanel(store, { device: 'he' });
  assert.deepEqual(shown(p), { lang: 'he', device: 'he', dir: 'rtl' });
  assert.equal(store.writes.length, 0, 'an unknown answer is not "nothing saved"');
  // A pick now is held rather than written blind; the read is tried again.
  const done = quiet();
  try { pickFromMenu(p, 'fr'); await new Promise(r => setTimeout(r, 60)); } finally { done(); }
  assert.equal(p.currentLang, 'fr', 'the pick is shown at once');
  assert.equal(store.writes.length, 0, 'still nothing written while the read fails');
  assert.ok(store.reads >= 2, 'the read was tried again: ' + store.reads);
  p.remove();
});

await test('a pick from the menu is saved for the user; the same pick again sends nothing', async () => {
  const store = userStore({ saved: 'en' });
  const { p } = await openPanel(store, { device: 'en' });
  pickFromMenu(p, 'fr');
  await waitFor(() => store.writes.length === 1, 2000, 'saved');
  assert.deepEqual(store.writes[0], { type: 'frontend/set_user_data', key: KEY, value: 'fr' });
  assert.deepEqual(shown(p), { lang: 'fr', device: 'fr', dir: 'ltr' });
  pickFromMenu(p, 'fr');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(store.writes.length, 1, 'no second write for the same language');
  pickFromMenu(p, 'ar');
  await waitFor(() => store.writes.length === 2, 2000, 'saved again');
  assert.equal(store.value, 'ar');
  assert.equal(p.shadowRoot.getElementById('app').style.direction, 'rtl');
  p.remove();
});

await test('a pick made while the read is out wins over its answer, and is saved', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const store = userStore({ saved: 'ru', read: gate });
  const { p } = await openPanel(store, { device: 'en' });
  assert.equal(p.currentLang, 'en', 'the device copy while the read is out');
  pickFromMenu(p, 'es');
  release();
  await waitFor(() => store.writes.length === 1, 2000, 'the pick saved');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(store.writes[0].value, 'es');
  assert.equal(p.currentLang, 'es', 'not switched to the older answer');
  p.remove();
});

await test('negative: hostile or unusable saved values are ignored, never shown, and replaced', async () => {
  for (const bad of ['<img src=x onerror=alert(1)>', 'xx', 'HE', 'he; drop', 123, { lang: 'he' }, ['he'], '', true]) {
    const store = userStore({ saved: bad });
    const { p } = await openPanel(store, { device: 'it', haLang: 'he' });
    assert.equal(p.currentLang, 'it', 'value ' + JSON.stringify(bad));
    assert.ok(!p.shadowRoot.innerHTML.includes('onerror'), 'nothing of it on the page');
    assert.deepEqual(store.writes.map(m => m.value), ['it'], 'replaced by the shown language: ' + JSON.stringify(bad));
    p.remove();
  }
});

await test('a failed save keeps the pick on screen and on this device, and does not throw', async () => {
  const store = userStore({ saved: 'en', saveFails: true });
  const { p } = await openPanel(store, { device: 'en' });
  const done = quiet();
  try { pickFromMenu(p, 'he'); await new Promise(r => setTimeout(r, 60)); } finally { done(); }
  assert.deepEqual(shown(p), { lang: 'he', device: 'he', dir: 'rtl' });
  assert.equal(store.writes.length, 1);
  p.remove();
});

await test('only Home Assistant\'s per-user commands are used: no Home Organizer command, no other key', async () => {
  const store = userStore();
  const { p, hass } = await openPanel(store, { haLang: 'fr' });
  pickFromMenu(p, 'ru');
  await waitFor(() => store.writes.length === 2, 2000, 'two saves');
  const lang = hass.calls.filter(c => c[0] === 'ws' && /user_data|lang/i.test(c[1].type));
  assert.ok(lang.every(c => ['frontend/get_user_data', 'frontend/set_user_data'].includes(c[1].type)
                            && c[1].key === KEY), JSON.stringify(lang));
  p.remove();
});

// ---- the cards -----------------------------------------------------------------

await test('a card shows the user\'s saved language over this device\'s copy and Home Assistant\'s', async () => {
  localStorage.clear(); localStorage.setItem(DEVICE, 'he');
  const store = userStore({ saved: 'ru' });
  const el = await mountCard('shopping', hassFor(store, 'en'));
  assert.equal(title(el), csvValue('card_shopping_name', 'ru'));
  assert.equal(el.shadowRoot.querySelector('.ho-app').style.direction, 'ltr');
  assert.equal(store.writes.length, 0, 'a card never writes the user\'s language');
  assert.equal(localStorage.getItem(DEVICE), 'he', 'nor this device\'s copy');
  el.remove();
});

await test('negative: the card\'s read fails - this device\'s copy, then Home Assistant\'s', async () => {
  localStorage.clear(); localStorage.setItem(DEVICE, 'he');
  const done = quiet();
  let el;
  try { el = await mountCard('shopping', hassFor(userStore({ read: 'fail' }), 'en')); } finally { done(); }
  assert.equal(title(el), csvValue('card_shopping_name', 'he'));
  el.remove();
  localStorage.clear();
  const done2 = quiet();
  try { el = await mountCard('shopping', hassFor(userStore({ read: 'fail' }), 'ar')); } finally { done2(); }
  assert.equal(title(el), csvValue('card_shopping_name', 'ar'));
  el.remove();
});

await test('a read that never answers delays the first draw a little, not forever', async () => {
  localStorage.clear();
  const t0 = Date.now();
  const el = await mountCard('shopping', hassFor(userStore({ read: 'hang' }), 'fr'), 6000);
  const took = Date.now() - t0;
  assert.ok(took < 4000, 'drawn after ' + took + ' ms');
  assert.equal(title(el), csvValue('card_shopping_name', 'fr'));
  el.remove();
});

await test('panel and card on one page: a pick in the panel reaches the card at its next update', async () => {
  const store = userStore({ saved: 'en' });
  const { p, hass } = await openPanel(store, { device: 'en' });
  const el = await mountCard('shopping', hass);
  assert.equal(title(el), csvValue('card_shopping_name', 'en'));
  pickFromMenu(p, 'it');
  await waitFor(() => store.writes.length === 1, 2000, 'saved');
  el.hass = Object.assign(Object.create(Object.getPrototypeOf(hass)), hass);   // Home Assistant's next state
  await waitFor(() => title(el) === csvValue('card_shopping_name', 'it'), 2000, 'card in Italian');
  el.remove(); p.remove();
});

await test('two users on one page do not share a language', async () => {
  localStorage.clear();
  const a = await mountCard('shopping', hassFor(userStore({ saved: 'he' }), 'en'));
  const b = await mountCard('shopping', hassFor(userStore({ saved: 'ru' }), 'en'));
  assert.equal(title(a), csvValue('card_shopping_name', 'he'));
  assert.equal(title(b), csvValue('card_shopping_name', 'ru'));
  a.remove(); b.remove();
});

summary('user-language');
