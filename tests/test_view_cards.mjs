// The gear-menu "Dashboard cards" screen: the dashboard arithmetic, and the
// whole flow against a fake Home Assistant - including every case in which it
// must NOT write the user's dashboard.
import assert from 'node:assert/strict';
import { installDom, makeHass, waitFor, tick, test, summary, FRONTEND_URL, CSV_TEXT, V, csvValue } from './setup.mjs';

installDom();

const vc = await import(FRONTEND_URL + 'pages/view-cards.js' + V);
const { StateMixin } = await import(FRONTEND_URL + 'organizer-state.js' + V);
const { UIMixin } = await import(FRONTEND_URL + 'organizer-ui.js' + V);
const { UtilsMixin } = await import(FRONTEND_URL + 'organizer-utils.js' + V);
// The cards module too, so the screen's live preview has its elements.
await import(FRONTEND_URL + 'cards/ho-cards.js' + V);

const { addCardToLovelaceConfig, usableViews, countCardsInView, viewKey, viewUrl,
        dashboardProblem, CardsMixin } = vc;
const CARD = { type: 'custom:home-organizer-shopping-card' };

// ---- the pure functions ---------------------------------------------------

await test('masonry view: card appended to view.cards, input untouched', () => {
  const cfg = { title: 'Home', views: [{ path: 'home', cards: [{ type: 'entities', entities: ['light.a'] }] }] };
  const snap = JSON.stringify(cfg);
  const r = addCardToLovelaceConfig(cfg, 'p:home', CARD);
  assert.equal(r.ok, true);
  assert.equal(JSON.stringify(cfg), snap, 'the argument must not be mutated');
  assert.deepEqual(r.config.views[0].cards, [{ type: 'entities', entities: ['light.a'] }, CARD]);
  assert.equal(r.config.title, 'Home');
  assert.notEqual(r.config.views[0].cards[1], CARD, 'the card is copied, not shared');
});

await test('view with no cards array gets one', () => {
  const r = addCardToLovelaceConfig({ views: [{ title: 'A' }] }, 'i:0:A', CARD);
  assert.equal(r.ok, true);
  assert.deepEqual(r.config.views[0].cards, [CARD]);
});

await test('sections view: a new grid section, existing sections untouched', () => {
  const cfg = { views: [{ type: 'sections', path: 's', sections: [{ type: 'grid', cards: [{ type: 'tile', entity: 'x' }] }] }] };
  const r = addCardToLovelaceConfig(cfg, 'p:s', CARD);
  assert.equal(r.ok, true);
  assert.equal(r.config.views[0].sections.length, 2);
  assert.deepEqual(r.config.views[0].sections[0], cfg.views[0].sections[0]);
  assert.deepEqual(r.config.views[0].sections[1], { type: 'grid', cards: [CARD] });
  assert.equal(r.config.views[0].cards, undefined, 'nothing written to view.cards of a sections view');
});

await test('negative: auto-generated / strategy dashboard is refused', () => {
  assert.equal(addCardToLovelaceConfig(null, 'p:x', CARD).reason, 'auto');
  assert.equal(addCardToLovelaceConfig({ strategy: { type: 'original-states' } }, 'p:x', CARD).reason, 'auto');
  assert.equal(dashboardProblem(undefined), 'auto');
});

await test('negative: no views, panel view, strategy view, vanished view', () => {
  assert.equal(addCardToLovelaceConfig({ views: [] }, 'i:0:', CARD).reason, 'no_views');
  assert.equal(addCardToLovelaceConfig({ views: [{ path: 'p', type: 'panel', cards: [{}] }] }, 'p:p', CARD).reason, 'panel_view');
  assert.equal(addCardToLovelaceConfig({ views: [{ path: 'p', strategy: { type: 'x' } }] }, 'p:p', CARD).reason, 'view_strategy');
  assert.equal(addCardToLovelaceConfig({ views: [{ path: 'other' }] }, 'p:gone', CARD).reason, 'no_view');
});

await test('negative: a path-less view that moved is not mistaken for another', () => {
  const before = { views: [{ title: 'Kitchen' }, { title: 'Garden' }] };
  const key = viewKey(before.views[1], 1);            // i:1:Garden
  const after = { views: [{ title: 'Garden' }, { title: 'Kitchen' }] };
  assert.equal(addCardToLovelaceConfig(after, key, CARD).reason, 'no_view');
});

await test('negative: a card without a type is refused', () => {
  assert.equal(addCardToLovelaceConfig({ views: [{ path: 'a' }] }, 'p:a', {}).reason, 'bad_card');
});

await test('usableViews leaves out panel and strategy views', () => {
  const v = usableViews({ views: [{ path: 'a', title: 'A' }, { path: 'b', type: 'panel' },
                                  { path: 'c', strategy: {} }, { title: 'D' }] });
  assert.deepEqual(v.map(x => x.key), ['p:a', 'i:3:D']);
  assert.deepEqual(v.map(x => x.title), ['A', 'D']);
});

await test('countCardsInView counts top-level cards of the type, both layouts', () => {
  const cfg = { views: [
    { path: 'm', cards: [CARD, { type: 'x' }, CARD] },
    { path: 's', type: 'sections', sections: [{ cards: [CARD] }, { cards: [{ type: 'y' }, CARD] }] },
  ] };
  assert.equal(countCardsInView(cfg, 'p:m', CARD.type), 2);
  assert.equal(countCardsInView(cfg, 'p:s', CARD.type), 2);
  assert.equal(countCardsInView(cfg, 'p:none', CARD.type), 0);
});

await test('viewUrl', () => {
  assert.equal(viewUrl(null, { index: 0, path: '' }), '/lovelace/0');
  assert.equal(viewUrl('dashboard-home', { index: 2, path: 'kitchen' }), '/dashboard-home/kitchen');
  assert.equal(viewUrl('d', { index: 1, path: 'a b' }), '/d/a%20b');
});

// ---- the screen -----------------------------------------------------------

// parseCSV ends by showing the panel's language and reading the user's saved one;
// a bare reader has neither a shell nor a connection, as in card-i18n.js.
class Reader extends StateMixin(class {}) { showLanguage() {} syncUserLanguage() {} }
const reader = new Reader(); reader.translations = {}; reader.parseCSV(CSV_TEXT);

let hostN = 0;
function makeHost(hass, lang = 'en') {
  const tag = 'cards-test-host-' + (++hostN);
  customElements.define(tag, class extends CardsMixin(UIMixin(UtilsMixin(StateMixin(HTMLElement)))) {});
  const host = document.createElement(tag);
  host.attachShadow({ mode: 'open' });
  host.shadowRoot.innerHTML = '<div id="app"><div id="setup-dropdown-menu" class="show"></div></div>';
  host.translations = reader.translations;
  host.currentLang = lang;
  host._hass = hass;
  document.body.appendChild(host);
  return host;
}
const modal = h => h.shadowRoot.getElementById('cards-modal');
const buttons = h => [...modal(h).querySelectorAll('button')];
const byText = (h, text) => buttons(h).find(b => b.textContent === text);
const saves = hass => hass.calls.filter(c => c[0] === 'ws' && c[1].type === 'lovelace/config/save');

function lovelace(store, extra = {}) {
  return {
    'lovelace/dashboards/list': () => [
      { url_path: 'dashboard-home', title: 'Home', mode: 'storage' },
      { url_path: 'dashboard-yaml', title: 'Old', mode: 'yaml' },
    ],
    'lovelace/config': (msg) => {
      const key = msg.url_path || '';
      if (!(key in store)) throw { code: 'config_not_found', message: 'No config found.' };
      return JSON.parse(JSON.stringify(store[key]));
    },
    'lovelace/config/save': (msg) => { store[msg.url_path || ''] = JSON.parse(JSON.stringify(msg.config)); return null; },
    'home_organizer/get_data': () => ({ shopping_list: [] }),
    'home_organizer/dashboard': () => ({ year: 2026, counts: {}, expiring: [], price_watch: [] }),
    ...extra,
  };
}

await test('admin: lists dashboards (YAML hidden), adds the card, verifies it, offers to open', async () => {
  const store = { '': { views: [{ path: 'main', title: 'Main', cards: [{ type: 'weather-forecast' }] }] },
                  'dashboard-home': { views: [{ title: 'Rooms', type: 'sections', sections: [] }] } };
  const hass = makeHass({ ws: lovelace(store) });
  const h = makeHost(hass);
  h.openCardsScreen();
  assert.equal(h.shadowRoot.getElementById('setup-dropdown-menu').classList.contains('show'), false, 'gear menu closed');
  await waitFor(() => h.cardsUi.state === 'ready', 3000, 'views loaded');
  const opts = [...modal(h).querySelectorAll('select')[0].options].map(o => o.textContent);
  assert.deepEqual(opts, ['Overview', 'Home'], 'default first, YAML dashboard not offered');
  assert.ok(modal(h).textContent.includes('Dashboards written in YAML are not listed'), 'says why');
  assert.equal(h.cardsUi.viewKey, 'p:main');
  const add = byText(h, 'Add to dashboard');
  assert.equal(add.disabled, false);
  add.click();
  await waitFor(() => h.cardsUi.status, 3000, 'status');
  assert.equal(h.cardsUi.status.ok, true, JSON.stringify(h.cardsUi.status));
  assert.equal(saves(hass).length, 1);
  assert.deepEqual(store[''].views[0].cards, [{ type: 'weather-forecast' }, { type: 'custom:home-organizer-shopping-card' }]);
  assert.ok(modal(h).textContent.includes('Added. The card updates by itself.'));
  // read fresh BEFORE the save, and again AFTER it
  const reads = hass.calls.filter(c => c[0] === 'ws' && c[1].type === 'lovelace/config').length;
  assert.ok(reads >= 3, 'initial read, fresh read, verify read: ' + reads);
  assert.ok(byText(h, 'Open the dashboard'), 'open button offered');
  assert.equal(h.shadowRoot.querySelectorAll('#cards-modal').length, 1, 'one overlay, not a stack');
  // and the button navigates
  let nav = null;
  window.addEventListener('location-changed', () => { nav = window.location.pathname; }, { once: true });
  byText(h, 'Open the dashboard').click();
  assert.equal(nav, '/lovelace/main');
  assert.equal(modal(h), null, 'screen closed');
});

await test('admin: a sections view gets its own section', async () => {
  const store = { '': { views: [{ path: 'x', type: 'panel', cards: [{ type: 'map' }] },
                                { path: 's', type: 'sections', sections: [{ type: 'grid', cards: [] }] }] } };
  const hass = makeHass({ ws: lovelace(store) });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  assert.deepEqual(h.cardsUi.views.map(v => v.key), ['p:s'], 'the panel view is not offered');
  assert.ok(modal(h).textContent.includes('Views that cannot take another card are not listed.'));
  h.cardsUi.kind = 'spending';
  await h.addSelectedCard();
  assert.equal(h.cardsUi.status.ok, true);
  assert.deepEqual(store[''].views[1].sections[1], { type: 'grid', cards: [{ type: 'custom:home-organizer-spending-card' }] });
  assert.deepEqual(store[''].views[0], { path: 'x', type: 'panel', cards: [{ type: 'map' }] }, 'panel view untouched');
  h.closeCardsScreen();
});

await test('negative: non-admin - button disabled, nothing is saved', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const hass = makeHass({ admin: false, ws: lovelace(store) });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  assert.ok(modal(h).textContent.includes('Only a Home Assistant administrator can change a dashboard.'));
  assert.equal(byText(h, 'Add to dashboard').disabled, true);
  await h.addSelectedCard();               // forced past the disabled button
  assert.equal(saves(hass).length, 0);
  assert.equal(h.cardsUi.status.ok, false);
  assert.deepEqual(store[''].views[0].cards, []);
  h.closeCardsScreen();
});

await test('negative: auto-generated default dashboard is never written', async () => {
  const store = {};                          // nothing stored: config_not_found
  const hass = makeHass({ ws: lovelace(store) });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'auto');
  assert.ok(modal(h).textContent.includes('take control'));
  assert.equal(byText(h, 'Add to dashboard').disabled, true);
  h.cardsUi.state = 'ready';                 // even when forced
  h.cardsUi.views = [{ key: 'i:0:', index: 0, path: '', title: '' }];
  h.cardsUi.viewKey = 'i:0:';
  await h.addSelectedCard();
  assert.equal(saves(hass).length, 0, 'no save on a dashboard without stored config');
  assert.deepEqual(store, {});
  h.closeCardsScreen();
});

await test('negative: a dashboard that became a strategy before Add is not written', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const hass = makeHass({ ws: lovelace(store) });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  store[''] = { strategy: { type: 'original-states' } };
  await h.addSelectedCard();
  assert.equal(saves(hass).length, 0);
  assert.equal(h.cardsUi.status.ok, false);
  assert.ok(h.cardsUi.status.text.includes('take control'));
  h.closeCardsScreen();
});

await test('negative: the chosen view vanished before Add - nothing saved', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }, { path: 'two', cards: [] }] } };
  const hass = makeHass({ ws: lovelace(store) });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  h.cardsUi.viewKey = 'p:two';
  store[''].views.pop();                   // someone deleted it in another tab
  await h.addSelectedCard();
  assert.equal(saves(hass).length, 0);
  assert.ok(h.cardsUi.status.text.includes('changed in the meantime'));
  h.closeCardsScreen();
});

await test('negative: save "succeeded" but the card is not there - never reported as added', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const ws = lovelace(store, { 'lovelace/config/save': () => null });   // silently drops it
  const hass = makeHass({ ws });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  await h.addSelectedCard();
  assert.equal(saves(hass).length, 1);
  assert.equal(h.cardsUi.status.ok, false);
  assert.equal(h.cardsUi.status.text, 'The card was not added.');
  assert.equal(h.cardsUi.added, null);
  assert.equal(byText(h, 'Open the dashboard'), undefined);
  h.closeCardsScreen();
});

await test('negative: Home Assistant refuses the save - explained, not reported as added', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const ws = lovelace(store, { 'lovelace/config/save': () => { throw { code: 'unauthorized', message: 'Unauthorized' }; } });
  const hass = makeHass({ ws });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  await h.addSelectedCard();
  assert.equal(h.cardsUi.status.ok, false);
  assert.ok(h.cardsUi.status.text.includes('administrator'));
  h.closeCardsScreen();
});

await test('YAML default dashboard is not offered', async () => {
  const store = { 'dashboard-home': { views: [{ path: 'a', cards: [] }] } };
  const hass = makeHass({ ws: lovelace(store), defaultMode: 'yaml' });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  assert.deepEqual(h.cardsUi.dashboards.map(d => d.key), ['dashboard-home']);
  h.closeCardsScreen();
});

await test('a YAML dashboard whose list entry has no mode is still recognised from its panel', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const ws = lovelace(store, { 'lovelace/dashboards/list': () => [
    { url_path: 'dash-a', title: 'A' }, { url_path: 'dash-b', title: 'B' }] });
  const hass = makeHass({ ws });
  hass.panels['dash-a'] = { config: { mode: 'yaml' } };
  hass.panels['dash-b'] = { config: { mode: 'storage' } };
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  assert.deepEqual(h.cardsUi.dashboards.map(d => d.key), ['', 'dash-b']);
  assert.equal(h.cardsUi.hiddenYaml, true);
  h.closeCardsScreen();
});

await test('the dashboards list failing still offers the default', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const ws = lovelace(store, { 'lovelace/dashboards/list': () => { throw { code: 'x' }; } });
  const hass = makeHass({ ws });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  assert.deepEqual(h.cardsUi.dashboards.map(d => d.key), ['']);
  assert.ok(modal(h).textContent.includes('The dashboards could not be read.'));
  h.closeCardsScreen();
});

await test('Hebrew: every label on the screen comes from the translations', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const hass = makeHass({ ws: lovelace(store) });
  const h = makeHost(hass, 'he');
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  const text = modal(h).textContent;
  for (const key of ['cards_title', 'card_shopping_name', 'card_overview_name', 'card_search_name',
                     'card_prices_name', 'card_expiring_name', 'cards_dashboard', 'cards_view',
                     'cards_default_dashboard', 'cards_add']) {
    const he = csvValue(key, 'he');
    assert.ok(text.includes(he), 'missing: ' + he);
  }
  for (const en of ['Dashboard cards', 'Add to dashboard', 'Shopping list', 'Overview']) {
    assert.ok(!text.includes(en), 'English left on a Hebrew screen: ' + en);
  }
  h.closeCardsScreen();
});

await test('the live preview is the real card element, removed with the screen', async () => {
  const store = { '': { views: [{ path: 'main', cards: [] }] } };
  const hass = makeHass({ ws: lovelace(store) });
  const h = makeHost(hass);
  h.openCardsScreen();
  await waitFor(() => h.cardsUi.state === 'ready');
  const el = modal(h).querySelector('home-organizer-shopping-card');
  assert.ok(el, 'preview present');
  const radios = [...modal(h).querySelectorAll('[role=radio]')];
  assert.equal(radios.length, 6);
  radios[3].click();
  assert.ok(modal(h).querySelector('home-organizer-overview-card'), 'preview follows the choice');
  assert.equal(modal(h).querySelectorAll('[aria-checked=true]').length, 1);
  h.closeCardsScreen();
  assert.equal(el.isConnected, false);
});

summary('view-cards');
