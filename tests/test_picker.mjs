// The cards in Home Assistant's own card picker: window.customCards entries,
// their names in the user's language, the background fetch of the table, and
// the card dialog's form. Home Assistant's frontend is simulated the way its
// source behaves (lovelace_custom_cards.ts, hui-card-picker.ts,
// hui-element-editor.ts at 20240703.0 and dev).
import assert from 'node:assert/strict';
import { installDom, makeHass, waitFor, tick, test, summary, FRONTEND_URL, csvValue } from './setup.mjs';

installDom();
// jsdom has no requestIdleCallback; an idle page runs it at once.
window.requestIdleCallback = cb => setTimeout(cb, 0);

// Home Assistant's frontend got here first: it created the array and keeps a
// reference to it (customCards = customCardsWindow.customCards!).
const theirs = { type: 'someone-elses-card', name: 'Theirs' };
const haArray = [theirs];
window.customCards = haArray;
document.documentElement.lang = 'en';

await import(FRONTEND_URL + 'cards/ho-cards.js?v=1765600000');

const csv = csvValue;

const KINDS = ['shopping', 'spending', 'expiring', 'overview', 'prices', 'search'];
const ours = () => window.customCards.filter(c => c && String(c.type).startsWith('home-organizer-'));
const entry = kind => window.customCards.find(c => c.type === 'home-organizer-' + kind + '-card');
// What hui-card-picker copies out of an entry when it opens.
const pickerCopy = c => ({ type: c.type, name: c.name, description: c.description, showElement: c.preview });
const csvFetches = () => fetchLog.filter(u => u.includes('translations.csv'));

await test('six entries pushed into Home Assistant\'s own array; its other entries kept', () => {
  assert.equal(window.customCards, haArray, 'the array was replaced - Home Assistant would never see it');
  assert.equal(haArray[0], theirs);
  assert.equal(ours().length, 6);
  for (const k of KINDS) {
    const c = entry(k);
    assert.ok(c, k);
    assert.ok(!c.type.startsWith('custom:'), 'the picker adds custom: itself');
    assert.ok(customElements.get(c.type), 'an entry for an element that exists');
    assert.equal(c.preview, true);
  }
});

await test('English user: English names that say Home Organizer, and the table is never fetched', async () => {
  const copy = pickerCopy(entry('shopping'));
  assert.equal(copy.name, 'Home Organizer – Shopping list');
  assert.equal(copy.description, 'What is left to buy, by category. Tap the tick when it is bought.');
  for (const k of KINDS) {
    const c = pickerCopy(entry(k));
    assert.ok(c.name.startsWith('Home Organizer – ') && c.name.length > 17, c.name);
    assert.ok(c.description.length > 10, c.description);
  }
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(csvFetches().length, 0, 'an English page paid for a table it does not use');
});

await test('the card dialog: one constant line, no field, in English', () => {
  const form = customElements.get('home-organizer-prices-card').getConfigForm();
  assert.equal(form.schema.length, 1);
  assert.equal(form.schema[0].type, 'constant', 'a constant writes nothing into the configuration');
  assert.equal(form.computeLabel(form.schema[0]), csv('card_editor_note', 'en'));
});

await test('Home Assistant sets Hebrew later: fetched once, in the background, under the start-up stamp', async () => {
  document.documentElement.lang = 'he';
  await waitFor(() => csvFetches().length === 1, 3000, 'the background fetch');
  assert.equal(csvFetches()[0], '/home_organizer_static/translations.csv?v=1765600000');
  await waitFor(() => entry('shopping').name !== 'Home Organizer – Shopping list', 3000, 'Hebrew names');
  const copy = pickerCopy(entry('shopping'));
  assert.equal(copy.name, 'Home Organizer – ' + csv('card_shopping_name', 'he'));
  assert.equal(copy.description, csv('card_shopping_desc', 'he'));
  assert.equal(pickerCopy(entry('search')).name, 'Home Organizer – ' + csv('card_search_name', 'he'));
  document.documentElement.lang = 'he-IL';
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(csvFetches().length, 1, 'a second change of language fetched again');
});

await test('the card dialog in Hebrew', () => {
  const form = customElements.get('home-organizer-shopping-card').getConfigForm();
  assert.equal(form.computeLabel(form.schema[0]), csv('card_editor_note', 'he'));
});

await test('the language picked in the panel wins over Home Assistant\'s', () => {
  localStorage.setItem('home_organizer_lang', 'ru');
  try {
    assert.equal(entry('expiring').name, 'Home Organizer – ' + csv('card_expiring_name', 'ru'));
  } finally {
    localStorage.removeItem('home_organizer_lang');
  }
  assert.equal(entry('expiring').name, 'Home Organizer – ' + csv('card_expiring_name', 'he'));
});

await test('a language the table does not have: English', () => {
  document.documentElement.lang = 'de';
  try {
    assert.equal(entry('prices').name, 'Home Organizer – Price watch');
  } finally {
    document.documentElement.lang = 'he';
  }
});

await test('a second copy of the module: no new entries, and the cards keep the first stamp', async () => {
  await import(FRONTEND_URL + 'cards/ho-cards.js?v=later');
  assert.equal(ours().length, 6);
  // Home Assistant in Hebrew, as <html lang> has said since the test above.
  const hass = makeHass({ lang: 'he', ws: { 'home_organizer/get_data': () => ({ shopping_list: [] }) } });
  const el = document.createElement('home-organizer-shopping-card');
  el.setConfig({ type: 'custom:home-organizer-shopping-card' });   // as the picker does
  el.hass = hass;
  document.body.appendChild(el);
  await waitFor(() => el._controller && el._controller.ready, 3000, 'preview ready');
  const hrefs = [...el.shadowRoot.querySelectorAll('link[rel=stylesheet]')].map(l => l.getAttribute('href'));
  assert.equal(hrefs.length, 3);
  for (const h of hrefs) assert.ok(h.endsWith('?v=1765600000'), h);
  assert.equal(csvFetches().length, 1, 'the card read the table the picker had already fetched');
  // The picker's preview is the real card, in the user's language.
  assert.equal(el.shadowRoot.querySelector('.ho-head-title').textContent, csv('card_shopping_name', 'he'));
  el.remove();
});

await test('something other than an array in window.customCards is left alone', async () => {
  const foreign = { not: 'an array' };
  window.customCards = foreign;
  try {
    await import(FRONTEND_URL + 'cards/ho-cards.js?v=third');
    assert.equal(window.customCards, foreign);
    assert.deepEqual(Object.keys(foreign), ['not']);
  } finally {
    window.customCards = haArray;
  }
});

await test('no window.customCards yet: created, and filled', async () => {
  delete window.customCards;
  try {
    await import(FRONTEND_URL + 'cards/ho-cards.js?v=fourth');
    assert.ok(Array.isArray(window.customCards));
    assert.equal(window.customCards.length, 6);
  } finally {
    window.customCards = haArray;
  }
});

// ---- card-i18n.js alone, in a fresh copy (its own module state) -----------

await test('negative: the table fails to load - English, no table kept, and the next reader tries again', async () => {
  const i18n = await import(FRONTEND_URL + 'cards/card-i18n.js?v=fresh');
  const realFetch = globalThis.fetch;
  let calls = 0;
  const errors = [];
  const realError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  globalThis.fetch = async (url) => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 500, text: async () => '' };
    return realFetch(url);
  };
  try {
    const first = await i18n.loadTranslationTable();
    assert.deepEqual(first.langs, ['en']);
    assert.equal(i18n.loadedTranslationTable(), null, 'a failure was kept as the table');
    assert.equal(i18n.translate(i18n.loadedTranslationTable(), 'he', 'card_picker_name', 'Home Organizer – {0}', 'X'),
      'Home Organizer – X', 'no table: the English default, placeholder filled');
    assert.ok(errors.some(e => e.includes('translations.csv: HTTP 500')), 'the failure is logged');
    const second = await i18n.loadTranslationTable();
    assert.ok(second.langs.includes('he'), 'not retried');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
});

await test('pickLanguage and mayNeedTranslations', async () => {
  const i18n = await import(FRONTEND_URL + 'cards/card-i18n.js?v=fresh');
  const langs = ['en', 'he', 'it', 'es', 'fr', 'ar', 'ru'];
  assert.equal(i18n.pickLanguage('he-IL', langs), 'he');
  assert.equal(i18n.pickLanguage('de', langs), 'en');
  assert.equal(i18n.pickLanguage('', langs), 'en');
  assert.equal(i18n.mayNeedTranslations('en'), false);
  assert.equal(i18n.mayNeedTranslations(''), false);
  assert.equal(i18n.mayNeedTranslations('fr-CA'), true);
  localStorage.setItem('home_organizer_lang', 'ar');
  try {
    assert.equal(i18n.pickLanguage('he', langs), 'ar');
    assert.equal(i18n.mayNeedTranslations('en'), true);
    localStorage.setItem('home_organizer_lang', 'xx');      // not in the table
    assert.equal(i18n.pickLanguage('fr', langs), 'fr');
  } finally {
    localStorage.removeItem('home_organizer_lang');
  }
});

await test('every request stayed inside the integration', () => {
  assert.ok(fetchLog.every(u => u.startsWith('/home_organizer_static/')), JSON.stringify(fetchLog));
});

summary('picker');
