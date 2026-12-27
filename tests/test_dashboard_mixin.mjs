// The panel's home screen after ensureDashboardData was split out of
// renderDashboardView: the same draw-cached-then-check behaviour, and no
// request loop when the query fails.
import assert from 'node:assert/strict';
import { installDom, makeHass, test, summary, FRONTEND_URL, CSV_TEXT, V } from './setup.mjs';

installDom();
const { DashboardMixin } = await import(FRONTEND_URL + 'pages/view-dashboard.js' + V);
const { UIMixin } = await import(FRONTEND_URL + 'organizer-ui.js' + V);
const { UtilsMixin } = await import(FRONTEND_URL + 'organizer-utils.js' + V);
const { StateMixin } = await import(FRONTEND_URL + 'organizer-state.js' + V);

// parseCSV ends by showing the panel's language and reading the user's saved one;
// a bare reader has neither a shell nor a connection, as in card-i18n.js.
class Reader extends StateMixin(class {}) { showLanguage() {} syncUserLanguage() {} }
const reader = new Reader(); reader.translations = {}; reader.parseCSV(CSV_TEXT);

class Panel extends DashboardMixin(UIMixin(UtilsMixin(StateMixin(class {})))) {
  constructor(hass) {
    super();
    this._hass = hass; this.translations = reader.translations; this.currentLang = 'en';
    this.renders = 0;
    this.content = document.createElement('div');
  }
  render() {
    this.renders += 1;
    this.content.replaceChildren();
    this.renderDashboardView(this.content);
  }
}
const data = { year: 2026, years: [2026], year_months: [], spend: [], expiring: [],
               counts: { items: 5 }, price_watch: [], recipes: {} };
const wait = ms => new Promise(r => setTimeout(r, ms));
const asked = h => h.calls.filter(c => c[0] === 'ws' && c[1].type === 'home_organizer/dashboard').length;

await test('no stored copy: one request, then the screen (was two in a row)', async () => {
  localStorage.clear();
  const hass = makeHass({ ws: { 'home_organizer/dashboard': async () => { await wait(5); return data; } } });
  const p = new Panel(hass);
  p.render();
  assert.ok(p.content.textContent.includes('Loading'));
  await wait(150);
  assert.equal(asked(hass), 1);
  assert.ok(p.content.querySelector('.dash-tiles'), 'drawn');
  p.render(); await wait(50);
  assert.equal(asked(hass), 1, 'a redraw does not ask again');
});

await test('stored copy: drawn at once, one quiet check behind it', async () => {
  localStorage.clear();
  localStorage.setItem('ho_dash_v1_0', JSON.stringify({ ...data, counts: { items: 99 } }));
  const hass = makeHass({ ws: { 'home_organizer/dashboard': async () => { await wait(5); return data; } } });
  const p = new Panel(hass);
  p.render();
  assert.equal(p.content.querySelector('.dash-tile-n').textContent, '99', 'cached figure first');
  await wait(150);
  assert.equal(asked(hass), 1);
  assert.equal(p.content.querySelector('.dash-tile-n').textContent, '5', 'then the fresh one');
});

await test('negative: a failing query shows the error and is not asked again until the data changes', async () => {
  localStorage.clear();
  const hass = makeHass({ ws: { 'home_organizer/dashboard': async () => { await wait(5); return { error: 'dashboard_failed' }; } } });
  const p = new Panel(hass);
  p.render();
  await wait(300);
  assert.equal(asked(hass), 1, 'requests: ' + asked(hass));
  assert.ok(p.content.textContent.includes('dashboard_failed'));
  assert.ok(p.renders < 5, 'renders: ' + p.renders);
  p.render(); p.render(); await wait(50);
  assert.equal(asked(hass), 1);
  p.markDashboardStale(); p.render(); await wait(100);
  assert.equal(asked(hass), 2, 'retried once after a database change');
});

await test('a later success clears the error', async () => {
  localStorage.clear();
  let fail = true;
  const hass = makeHass({ ws: { 'home_organizer/dashboard': async () => { await wait(5); return fail ? { error: 'x' } : data; } } });
  const p = new Panel(hass);
  p.render(); await wait(100);
  fail = false;
  p.markDashboardStale(); p.render(); await wait(100);
  assert.equal(p.dashboardError, null);
  assert.ok(p.content.querySelector('.dash-tiles'));
});

await test('the panel\'s expiring tile and chip: the backend count past the 60-row list', async () => {
  localStorage.clear();
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: i, name: 'x' + i, expiry_date: '2020-01-01' }));
  const full = { ...data, expiring: rows, expiring_counts: { total: 75, expired: 75 } };
  const hass = makeHass({ ws: { 'home_organizer/dashboard': async () => full } });
  const p = new Panel(hass);
  p.render(); await wait(100);
  const tile = [...p.content.querySelectorAll('.dash-tile')]
    .find(t => t.querySelector('.dash-tile-l').textContent === 'Expiring soon');
  assert.equal(tile.querySelector('.dash-tile-n').textContent, '75');
  assert.ok(tile.classList.contains('warn'));
  const chip = [...p.content.querySelectorAll('.dash-chip')]
    .find(c => c.querySelector('.dash-chip-l').textContent === 'Expiring soon');
  assert.equal(chip.querySelector('.dash-chip-n').textContent, '75');
  // A stored copy from before the count: the length of its list, as before.
  const old = p.expiringCounts({ expiring: rows });
  assert.deepEqual(old, { total: 60, expired: 60, upcoming: 0 });
});

summary('dashboard-mixin');
