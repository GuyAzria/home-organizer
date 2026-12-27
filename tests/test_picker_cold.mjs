// The picker opened before the background fetch ran: a fresh process, so the
// translation table is not loaded yet.
import assert from 'node:assert/strict';
import { installDom, waitFor, tick, test, summary, FRONTEND_URL, csvValue } from './setup.mjs';

installDom();
// No requestIdleCallback (Safari before 18): the module falls back to a timer.
delete window.requestIdleCallback;
document.documentElement.lang = '';            // Home Assistant has not said yet

await import(FRONTEND_URL + 'cards/ho-cards.js?v=1765600000');

const csvHe = key => csvValue(key, 'he');
const shopping = () => window.customCards.find(c => c.type === 'home-organizer-shopping-card');
const csvFetches = () => fetchLog.filter(u => u.includes('translations.csv'));

await test('no language known at load: nothing fetched', async () => {
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(csvFetches().length, 0);
});

await test('the picker opens first: English that once, the fetch starts, the next opening is Hebrew', async () => {
  // The panel's language was stored by another tab; no <html lang> change
  // announces it, so only the picker's own reading can notice.
  localStorage.setItem('home_organizer_lang', 'he');
  const first = shopping().name;
  assert.equal(first, 'Home Organizer – Shopping list');
  assert.equal(csvFetches().length, 1, 'reading the name did not start the fetch');
  await waitFor(() => shopping().name !== first, 3000, 'translated name');
  assert.equal(shopping().name, 'Home Organizer – ' + csvHe('card_shopping_name'));
  // Reading every entry again fetches nothing more.
  window.customCards.forEach(c => { void c.name; void c.description; });
  await tick();
  assert.equal(csvFetches().length, 1);
});

summary('picker-cold');
