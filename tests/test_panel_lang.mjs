// The panel's language on a device where nobody has picked one yet: the real
// panel element, set up as Home Assistant sets it up (set hass -> initState ->
// initUI -> loadTranslations -> parseCSV), against the real translations.csv.
import assert from 'node:assert/strict';
import { installDom, makeHass, waitFor, test, summary, FRONTEND_URL, V } from './setup.mjs';

const w = installDom();
for (const k of ['HTMLCanvasElement', 'HTMLVideoElement', 'Image', 'FileReader', 'Blob', 'URL', 'ResizeObserver', 'IntersectionObserver', 'matchMedia', 'HTMLImageElement', 'speechSynthesis', 'SpeechSynthesisUtterance', 'AbortController', 'DOMParser', 'XMLSerializer', 'NodeFilter', 'Element', 'HTMLButtonElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'getSelection', 'scrollTo', 'innerWidth', 'innerHeight', 'location'])
  if (!(k in globalThis) && w[k] !== undefined) Object.defineProperty(globalThis, k, { value: w[k], configurable: true, writable: true });
if (!w.matchMedia) w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
globalThis.matchMedia = w.matchMedia;
w.HTMLElement.prototype.scrollIntoView = function () {};
w.HTMLCanvasElement.prototype.getContext = () => null;

await import(FRONTEND_URL + 'organizer-panel.js' + V);

let n = 0;
async function openPanel({ stored, haLang, haLocale }) {
  localStorage.clear();
  if (stored) localStorage.setItem('home_organizer_lang', stored);
  const hass = makeHass({ lang: haLang, ws: new Proxy({}, { get: () => () => ({}) }) });
  hass.language = haLang;
  hass.locale = { language: haLocale || haLang };
  hass.connection.subscribeEvents = async () => () => {};
  hass.callApi = async () => ({});
  const p = document.createElement('home-organizer-panel');
  p.id = 'p' + (++n);
  document.body.appendChild(p);
  const errs = [];
  const orig = console.error; console.error = (...a) => errs.push(a.join(' '));
  try {
    p.hass = hass;
    await waitFor(() => p.translations && p.translations.card_shopping_name, 5000, 'table loaded');
    await new Promise(r => setTimeout(r, 30));
  } finally { console.error = orig; }
  const app = p.shadowRoot.getElementById('app');
  const out = { lang: p.currentLang, saved: localStorage.getItem('home_organizer_lang'),
                dir: app.style.direction, ltr: app.classList.contains('ltr') };
  p.remove();
  return out;
}

await test('first open, Home Assistant in Hebrew: HO opens in Hebrew, right to left, and keeps it', async () => {
  const r = await openPanel({ haLang: 'he' });
  assert.deepEqual(r, { lang: 'he', saved: 'he', dir: 'rtl', ltr: false });
});
await test('first open, Home Assistant in Russian: Russian, left to right', async () => {
  const r = await openPanel({ haLang: 'ru' });
  assert.deepEqual(r, { lang: 'ru', saved: 'ru', dir: 'ltr', ltr: true });
});
await test('first open, Home Assistant in Arabic: Arabic, right to left', async () => {
  const r = await openPanel({ haLang: 'ar' });
  assert.deepEqual(r, { lang: 'ar', saved: 'ar', dir: 'rtl', ltr: false });
});
await test('first open, a regional locale (fr-CA): its language', async () => {
  const r = await openPanel({ haLang: 'fr', haLocale: 'fr-CA' });
  assert.equal(r.lang, 'fr');
});
await test('first open, a language the table does not have (de): English', async () => {
  const r = await openPanel({ haLang: 'de' });
  assert.deepEqual(r, { lang: 'en', saved: 'en', dir: 'ltr', ltr: true });
});
await test('a language already picked in HO wins over Home Assistant\'s, and is not rewritten', async () => {
  assert.deepEqual(await openPanel({ stored: 'it', haLang: 'he' }), { lang: 'it', saved: 'it', dir: 'ltr', ltr: true });
  assert.deepEqual(await openPanel({ stored: 'en', haLang: 'he' }), { lang: 'en', saved: 'en', dir: 'ltr', ltr: true });
  assert.deepEqual(await openPanel({ stored: 'he', haLang: 'en' }), { lang: 'he', saved: 'he', dir: 'rtl', ltr: false });
});

await test('the cards and the panel choose the same language on a device where none is picked', async () => {
  const { pickLanguage } = await import(FRONTEND_URL + 'cards/card-i18n.js' + V);
  const langs = ['en', 'he', 'it', 'es', 'fr', 'ar', 'ru'];
  for (const ha of ['he', 'ru', 'ar', 'it', 'es', 'fr', 'en', 'de', 'zh-Hans', 'pt-BR']) {
    const panel = await openPanel({ haLang: ha });
    localStorage.clear();
    assert.equal(pickLanguage(ha, langs), panel.lang, 'HA ' + ha);
  }
  localStorage.clear();
  assert.equal(pickLanguage('', langs), 'en');
  assert.equal(pickLanguage(undefined, langs), 'en');
});

summary('panel-lang');
