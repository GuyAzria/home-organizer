// The six dashboard cards, drawn into a jsdom page against a fake Home
// Assistant: what they show, what they send, live refresh, theme, language,
// and that a failed purchase is never shown as done.
import assert from 'node:assert/strict';
import { installDom, makeHass, waitFor, tick, test, summary, FRONTEND_URL, csvValue, V } from './setup.mjs';

installDom();
await import(FRONTEND_URL + 'cards/ho-cards.js' + V);
const impl = await import(FRONTEND_URL + 'cards/ho-cards-impl.js' + V);
const { ICONS, ICON_LIB_ITEM } = await import(FRONTEND_URL + 'organizer-icon.js' + V);

const EVIL = '<img src=x onerror="window.__pwned=1">';

// Markup as the page holds it: the parser writes <circle/> back as
// <circle></circle>, so a shipped string is compared after the same parse.
const markup = html => { const s = document.createElement('span'); s.innerHTML = html; return s.innerHTML; };

function shopItem(id, name, extra = {}) {
  return { id, name, qty: 0, order_qty: 1, img: '', icon_spec: null, category: 'Food',
           sub_category: 'Dairy & Eggs', unit: '', unit_value: '', location: 'Kitchen > Fridge', ...extra };
}

// LOCAL calendar dates: toISOString() is UTC and moves local midnight to
// the previous day east of Greenwich (the harness bug that failed first).
function iso(d) {
  const now = new Date();
  const x = new Date(now.getFullYear(), now.getMonth(), now.getDate() + d);
  return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-'
    + String(x.getDate()).padStart(2, '0');
}

function dashboardData(extra = {}) {
  const now = new Date();
  return {
    year: now.getFullYear(), years: [now.getFullYear()], month: '',
    year_months: [{ m: now.getMonth(), total: 120, cur: 'ILS' }],
    spend: [{ cat: 'Food', kind: 'item', total: 120, cur: 'ILS' }],
    expiring: [
      { id: 1, name: 'Yogurt', expiry_date: iso(-2), quantity: 1, category: 'Food', location: 'Kitchen / Fridge' },
      { id: 2, name: EVIL, expiry_date: iso(1), quantity: 1, category: 'First Aid', location: '[ZONE_MARKER_01] Bath / Cabinet' },
      { id: 3, name: 'Rice', expiry_date: iso(20), quantity: 1, category: 'Food', location: '' },
    ],
    counts: { items: 42, by_category: { Food: 10 }, out_of_stock: 3, shopping: 3, receipts: 5, pending: 1 },
    price_watch: [], uncounted: [], undated: 0, recipes: { count: 2 },
    ...extra,
  };
}

let mount = 0;
async function mountCard(kind, hass) {
  const el = document.createElement('home-organizer-' + kind + '-card');
  el.setConfig({ type: 'custom:home-organizer-' + kind + '-card' });
  el.hass = hass;
  const holder = document.createElement('div');
  holder.id = 'mount-' + (++mount);
  document.body.appendChild(holder);
  holder.appendChild(el);
  await waitFor(() => el._controller && el._controller.ready, 3000, kind + ' ready');
  return el;
}
const body = el => el.shadowRoot.querySelector('.ho-body');
const rows = el => [...el.shadowRoot.querySelectorAll('.ho-row')];

// ---- the entry module -----------------------------------------------------

await test('six elements, defined once; a second copy of the module does not throw', async () => {
  for (const k of ['shopping', 'spending', 'expiring', 'overview', 'prices', 'search']) {
    assert.ok(customElements.get('home-organizer-' + k + '-card'), k);
  }
  await import(FRONTEND_URL + 'cards/ho-cards.js?v=other');   // the url after an update
});

await test('setConfig never throws, grid options are a full section', () => {
  const el = document.createElement('home-organizer-prices-card');
  el.setConfig(undefined); el.setConfig(null); el.setConfig('x'); el.setConfig({ type: 'x', extra: 1 });
  assert.deepEqual(el.getGridOptions(), { columns: 12, min_columns: 6 });
  assert.equal(typeof el.getCardSize(), 'number');
});

// ---- shopping -------------------------------------------------------------

await test('shopping: grouped by category, names as text, counts in the header', async () => {
  const list = [shopItem(1, 'Milk', { order_qty: 2 }), shopItem(2, EVIL),
                shopItem(3, 'Plasters', { category: 'First Aid', sub_category: 'General' })];
  const hass = makeHass({ ws: { 'home_organizer/get_data': () => ({ shopping_list: list }) } });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 3, 3000, 'rows');
  const groups = [...el.shadowRoot.querySelectorAll('.ho-group-name')].map(g => g.textContent);
  assert.deepEqual(groups, ['First Aid', 'Food']);
  assert.equal(el.shadowRoot.querySelector('.ho-count').textContent, '3');
  assert.equal(el.shadowRoot.querySelector('.ho-head-title').textContent, 'Shopping list');
  const names = rows(el).map(r => r.querySelector('.ho-row-name').textContent);
  assert.ok(names.includes(EVIL), 'the hostile name is shown as text');
  assert.equal(el.shadowRoot.querySelectorAll('img[src="x"]').length, 0, 'and never parsed as markup');
  assert.equal(window.__pwned, undefined);
  const milk = rows(el).find(r => r.textContent.includes('Milk'));
  assert.ok(milk.querySelector('.ho-row-sub').textContent.includes('×2'), 'quantity shown');
  assert.ok(milk.querySelector('.ho-row-sub').textContent.includes('Dairy & Eggs'), 'sub-category shown');
  const ask = hass.calls.find(c => c[0] === 'ws' && c[1].type === 'home_organizer/get_data');
  assert.deepEqual(ask[1], { type: 'home_organizer/get_data', path: [], shopping_mode: true });
  el.remove();
});

await test('shopping: ticked and really gone - service called with the order quantity, row leaves', async () => {
  let list = [shopItem(7, 'Eggs', { order_qty: 3 }), shopItem(8, 'Bread')];
  const hass = makeHass({
    ws: { 'home_organizer/get_data': () => ({ shopping_list: list }) },
    service: (d, s, data) => { if (s === 'update_stock') list = list.filter(i => i.id !== data.item_id); },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  rows(el).find(r => r.textContent.includes('Eggs')).querySelector('.ho-tick').click();
  await waitFor(() => rows(el).length === 1, 3000, 'row gone');
  const svc = hass.calls.filter(c => c[0] === 'svc');
  assert.deepEqual(svc, [['svc', 'home_organizer', 'update_stock', { item_id: 7, quantity: 3 }]]);
  assert.equal(el.shadowRoot.querySelectorAll('.ho-row.failed').length, 0);
  assert.equal(el.shadowRoot.querySelector('.ho-count').textContent, '1');
  el.remove();
});

await test('negative: the service returns but the item is still on the list - shown as NOT updated', async () => {
  const list = [shopItem(9, 'Cheese')];
  const hass = makeHass({ ws: { 'home_organizer/get_data': () => ({ shopping_list: list }) } }); // swallows it
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  rows(el)[0].querySelector('.ho-tick').click();
  await waitFor(() => el.shadowRoot.querySelector('.ho-row.failed'), 3000, 'failure shown');
  assert.equal(rows(el).length, 1, 'the row stays');
  assert.equal(el.shadowRoot.querySelector('.ho-row.failed .ho-row-sub').textContent, 'Not updated - try again.');
  el.remove();
});

await test('negative: the service call rejects - shown as NOT updated', async () => {
  const list = [shopItem(10, 'Butter')];
  const hass = makeHass({
    ws: { 'home_organizer/get_data': () => ({ shopping_list: list }) },
    service: () => { throw { code: 'unauthorized' }; },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  rows(el)[0].querySelector('.ho-tick').click();
  await waitFor(() => el.shadowRoot.querySelector('.ho-row.failed'), 3000, 'failure shown');
  el.remove();
});

await test('shopping: empty list, and "show more" past 12 rows', async () => {
  let list = [];
  const hass = makeHass({ ws: { 'home_organizer/get_data': () => ({ shopping_list: list }) } });
  const el = await mountCard('shopping', hass);
  await waitFor(() => body(el).textContent.includes('Nothing to buy.'));
  assert.equal(el.shadowRoot.querySelector('.ho-count').textContent, '');
  list = Array.from({ length: 15 }, (_, i) => shopItem(100 + i, 'Item ' + i));
  el._controller.fetchShopping();
  await waitFor(() => rows(el).length === 12, 3000, '12 rows');
  const more = el.shadowRoot.querySelector('.ho-more');
  assert.equal(more.textContent, 'Show 3 more');
  more.click();
  assert.equal(rows(el).length, 15);
  assert.equal(el.shadowRoot.querySelector('.ho-more').textContent, 'Show less');
  el.remove();
});

// ---- shopping: the bin, undo, and the header's "everything" pair -----------

// A backend that behaves as the real one: the list is what is out of stock
// and not taken off; a dismissal changes only ids on the list, a put-back
// only ids taken off; update_stock takes an item off by restocking it.
function shopBackend(items, opts = {}) {
  const state = { items: items.map(i => ({ ...i })), off: new Set(), stocked: new Set() };
  const listed = () => state.items.filter(i => !state.off.has(i.id) && !state.stocked.has(i.id));
  const ws = {
    'home_organizer/get_data': () => (opts.read ? opts.read(state, listed) : { shopping_list: listed() }),
    'home_organizer/shopping_dismiss': (msg) => {
      if (opts.dismiss) return opts.dismiss(msg, state, listed);
      const changed = [];
      for (const id of msg.item_ids) {
        const it = state.items.find(i => i.id === id);
        if (!it || state.stocked.has(id)) continue;
        if (msg.dismissed && !state.off.has(id)) { state.off.add(id); changed.push(id); }
        if (!msg.dismissed && state.off.has(id)) { state.off.delete(id); changed.push(id); }
      }
      return { changed };
    },
  };
  const hass = makeHass({
    lang: opts.lang,
    ws,
    service: async (d, s, data) => {
      if (opts.service) return opts.service(d, s, data, state);
      if (s === 'update_stock') state.stocked.add(data.item_id);
    },
  });
  return { hass, state };
}
const dismissCalls = hass => hass.calls.filter(c => c[0] === 'ws' && c[1].type === 'home_organizer/shopping_dismiss').map(c => c[1]);
const svcCalls = hass => hass.calls.filter(c => c[0] === 'svc');
const liveRows = el => [...el.shadowRoot.querySelectorAll('.ho-row:not(.removed)')];
const removedRows = el => [...el.shadowRoot.querySelectorAll('.ho-row.removed')];
const rowOf = (el, name) => rows(el).find(r => r.querySelector('.ho-row-name').textContent === name);
const q = (el, sel) => el.shadowRoot.querySelector(sel);
const focused = el => el.shadowRoot.activeElement;
// "Everything bought" / "everything off", as a user reaches them: ⋮, then
// the item in the menu.
function choose(el, kind) {
  q(el, '.ho-menu-btn').click();
  q(el, kind === 'buy' ? '.ho-menu-buy' : '.ho-menu-remove').click();
}

// The undo windows are 6 and 10 seconds. Inside fast(), a wait that long
// takes 30ms - the harness's clock, not the card's logic.
async function fast(fn) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (cb, ms, ...a) => real(cb, ms >= 5000 ? 30 : ms, ...a);
  window.setTimeout = globalThis.setTimeout;
  try { await fn(); } finally { globalThis.setTimeout = real; window.setTimeout = real; }
}
const quiet = async (fn) => { const e = console.error; console.error = () => {}; try { await fn(); } finally { console.error = e; } };

await test('shopping: a bin beside every tick, the tick stays last, both named for their item', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, EVIL)]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  for (const r of rows(el)) {
    const kids = [...r.children];
    assert.ok(kids.at(-1).classList.contains('ho-tick') && kids.at(-2).classList.contains('ho-bin'),
      'bin, then tick, at the end of the row');
  }
  const bin = rowOf(el, 'Milk').querySelector('.ho-bin');
  assert.equal(bin.tagName, 'BUTTON');
  assert.equal(bin.type, 'button');
  assert.equal(bin.title, 'Take off the list');
  assert.equal(bin.getAttribute('aria-label'), 'Take off the list: Milk');
  assert.equal(bin.innerHTML, markup(ICONS.delete), 'the shipped bin icon');
  assert.equal(rowOf(el, EVIL).querySelector('.ho-bin').getAttribute('aria-label'), 'Take off the list: ' + EVIL,
    'a hostile name is an attribute value, nothing more');
  assert.equal(el.shadowRoot.querySelectorAll('img[src="x"]').length, 0);
  assert.equal(q(el, '.ho-menu-wrap').hidden, false, '⋮ is there while the list has items');
  assert.equal(el.shadowRoot.querySelectorAll('.ho-head > button, .ho-head .ho-menu-wrap > button').length, 2,
    'the header holds two buttons only: ⋮ and open - the big pair is gone');
  const kebab = q(el, '.ho-menu-btn');
  assert.equal(kebab.innerHTML, markup(ICONS.dots), 'the shipped vertical dots');
  assert.equal(kebab.getAttribute('aria-label'), 'List actions');
  assert.equal(kebab.getAttribute('aria-haspopup'), 'menu');
  assert.equal(kebab.getAttribute('aria-expanded'), 'false');
  assert.equal(q(el, '.ho-menu').hidden, true, 'the menu is closed until asked');
  const head = [...q(el, '.ho-head').children].map(c => c.className.split(' ')[0]);
  assert.ok(head.indexOf('ho-menu-wrap') > head.indexOf('ho-count') && head.indexOf('ho-menu-wrap') < head.indexOf('ho-open'),
    'between the count and the open button: ' + head);
  el.remove();
});

await test('shopping: the bin takes the item off the LIST only - one dismissal, no service, an undo row in its place', async () => {
  const { hass, state } = shopBackend([shopItem(7, 'Eggs'), shopItem(8, 'Bread')]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  rowOf(el, 'Eggs').querySelector('.ho-bin').click();
  await waitFor(() => removedRows(el).length === 1, 3000, 'undo row');
  assert.deepEqual(dismissCalls(hass), [{ type: 'home_organizer/shopping_dismiss', item_ids: [7], dismissed: true }]);
  assert.deepEqual(svcCalls(hass), [], 'no update_stock, and above all no delete_item');
  const undoRow = removedRows(el)[0];
  assert.equal(undoRow.querySelector('.ho-row-name').textContent, 'Eggs');
  assert.equal(undoRow.querySelector('.ho-row-sub').textContent, 'Taken off the list');
  assert.equal(undoRow.querySelector('.ho-tick'), null, 'nothing to tick on a removed row');
  const undo = undoRow.querySelector('.ho-undo');
  assert.equal(undo.textContent, 'Undo');
  assert.equal(undo.getAttribute('aria-label'), 'Undo: Eggs');
  await waitFor(() => focused(el) === removedRows(el)[0].querySelector('.ho-undo'), 3000, 'focus on undo');
  assert.equal(q(el, '.ho-count').textContent, '1', 'the count is what is still to buy');
  assert.equal(q(el, '.ho-badge').textContent, '1', 'and so is the group badge');
  assert.ok(state.off.has(7) && state.items.length === 2, 'the item still exists');

  removedRows(el)[0].querySelector('.ho-undo').click();
  await waitFor(() => liveRows(el).length === 2 && !removedRows(el).length, 3000, 'back on the list');
  assert.deepEqual(dismissCalls(hass)[1], { type: 'home_organizer/shopping_dismiss', item_ids: [7], dismissed: false });
  assert.equal(q(el, '.ho-count').textContent, '2');
  await waitFor(() => focused(el) === rowOf(el, 'Eggs').querySelector('.ho-bin'), 3000, 'focus back on its bin');
  assert.deepEqual(svcCalls(hass), []);
  el.remove();
});

await test('shopping: the undo row stays where the item was, not at the end of its group', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Eggs'), shopItem(3, 'Butter'),
                                shopItem(4, 'Plasters', { category: 'First Aid' })]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 4);
  const names = () => rows(el).map(r => (r.classList.contains('removed') ? '-' : '') + r.querySelector('.ho-row-name').textContent);
  rowOf(el, 'Eggs').querySelector('.ho-bin').click();
  await waitFor(() => removedRows(el).length === 1);
  await tick(); await tick();
  assert.deepEqual(names(), ['Plasters', 'Milk', '-Eggs', 'Butter']);
  rowOf(el, 'Milk').querySelector('.ho-bin').click();
  await waitFor(() => removedRows(el).length === 2);
  await tick(); await tick();
  assert.deepEqual(names(), ['Plasters', '-Milk', '-Eggs', 'Butter'], 'two in a row keep their order');
  el.remove();
});

await test('negative: the backend does not list the id as changed - the row stays and says NOT updated', async () => {
  const { hass } = shopBackend([shopItem(9, 'Cheese')], { dismiss: () => ({ changed: [] }) });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  rows(el)[0].querySelector('.ho-bin').click();
  await waitFor(() => q(el, '.ho-row.failed'), 3000, 'failure shown');
  assert.equal(removedRows(el).length, 0, 'never shown as removed');
  assert.equal(q(el, '.ho-row.failed .ho-row-sub').textContent, 'Not updated - try again.');
  el.remove();
});

await test('negative: an error answer, a refusal, an older backend, an answer with no list - NOT shown as removed', async () => {
  const answers = [
    () => ({ error: 'shopping_dismiss_failed' }),
    () => { throw { code: 'invalid_format', message: 'expected int' }; },
    () => { throw { code: 'unknown_command' }; },
    () => ({}),
    () => ({ changed: 'all' }),
    () => null,
  ];
  for (const a of answers) {
    const { hass } = shopBackend([shopItem(9, 'Cheese')], { dismiss: a });
    const el = await mountCard('shopping', hass);
    await waitFor(() => rows(el).length === 1);
    await quiet(async () => {
      rows(el)[0].querySelector('.ho-bin').click();
      await waitFor(() => q(el, '.ho-row.failed'), 3000, 'failure shown for ' + a);
    });
    assert.equal(removedRows(el).length, 0, String(a));
    el.remove();
  }
});

await test('shopping: the undo row leaves after its time; the item is not back on the list', async () => {
  await fast(async () => {
    const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')]);
    const el = await mountCard('shopping', hass);
    await waitFor(() => rows(el).length === 2);
    rowOf(el, 'Milk').querySelector('.ho-bin').click();
    await waitFor(() => removedRows(el).length === 1);
    await waitFor(() => !removedRows(el).length, 3000, 'undo row expired');
    assert.deepEqual(rows(el).map(r => r.querySelector('.ho-row-name').textContent), ['Tea']);
    assert.equal(dismissCalls(hass).length, 1, 'expiring sends nothing');
    el.remove();
  });
});

await test('shopping: an undo row whose item is back on the list from elsewhere becomes a row again', async () => {
  const { hass, state } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  rowOf(el, 'Milk').querySelector('.ho-bin').click();
  await waitFor(() => removedRows(el).length === 1);
  state.off.delete(1);                       // the assistant put it back
  hass.connection.fire();
  await waitFor(() => !removedRows(el).length && liveRows(el).length === 2, 3000, 'a row again');
  assert.equal(rows(el).length, 2, 'once, not twice');
  el.remove();
});

await test('negative: the put-back fails - said on the row, and offered again', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk')], {
    dismiss: (msg, state) => {
      if (!msg.dismissed) throw { code: 'home_assistant_error' };
      state.off.add(1); return { changed: [1] };
    },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  rows(el)[0].querySelector('.ho-bin').click();
  await waitFor(() => removedRows(el).length === 1);
  await quiet(async () => {
    removedRows(el)[0].querySelector('.ho-undo').click();
    await waitFor(() => q(el, '.ho-row.removed .ho-row-sub.ho-error'), 3000, 'failure on the undo row');
  });
  assert.equal(q(el, '.ho-row.removed .ho-row-sub').textContent, 'Not updated - try again.');
  assert.equal(q(el, '.ho-row.removed .ho-undo').disabled, false, 'undo offered again');
  assert.equal(liveRows(el).length, 0, 'not shown as back');
  el.remove();
});

await test('the ⋮ menu: opens on the first item, keys move in it, Escape / a tap beside it / a tap outside close it', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  const kebab = q(el, '.ho-menu-btn'), menu = q(el, '.ho-menu');
  const buy = q(el, '.ho-menu-buy'), off = q(el, '.ho-menu-remove');
  const reads = hass.calls.length;

  kebab.click();
  assert.equal(menu.hidden, false);
  assert.equal(menu.getAttribute('role'), 'menu');
  assert.equal(kebab.getAttribute('aria-expanded'), 'true');
  assert.deepEqual([buy, off].map(b => b.getAttribute('role')), ['menuitem', 'menuitem']);
  assert.deepEqual([buy, off].map(b => b.querySelector('.ho-menu-label').textContent),
    ['Mark everything as bought', 'Take everything off the list']);
  assert.equal(buy.querySelector('.ho-menu-icon').innerHTML, markup(ICONS.check));
  assert.equal(off.querySelector('.ho-menu-icon').innerHTML, markup(ICONS.delete));
  assert.equal(focused(el), buy, 'focus on the first item');
  assert.equal(q(el, '.ho-menu-backdrop').hidden, false, 'the list is covered while it is open');
  const key = (k) => menu.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
  key('ArrowDown'); assert.equal(focused(el), off);
  key('ArrowDown'); assert.equal(focused(el), buy, 'wraps round');
  key('ArrowUp');   assert.equal(focused(el), off);
  key('Home');      assert.equal(focused(el), buy);
  key('End');       assert.equal(focused(el), off);
  key('Escape');
  assert.equal(menu.hidden, true);
  assert.equal(kebab.getAttribute('aria-expanded'), 'false');
  assert.equal(focused(el), kebab, 'Escape gives focus back to ⋮');
  assert.equal(q(el, '.ho-menu-backdrop').hidden, true);

  kebab.click(); kebab.click();
  assert.equal(menu.hidden, true, '⋮ again closes it');

  kebab.click();
  q(el, '.ho-menu-backdrop').click();
  assert.equal(menu.hidden, true, 'a tap beside the menu closes it');
  assert.deepEqual(svcCalls(hass), [], '...and reaches nothing under it');
  assert.equal(q(el, '.ho-confirm'), null);

  kebab.click();
  const outside = document.createElement('button');
  document.body.appendChild(outside);
  outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true }));
  assert.equal(menu.hidden, true, 'a tap elsewhere on the page closes it');
  outside.remove();

  kebab.click();
  rows(el)[0].querySelector('.ho-tick').dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true }));
  assert.equal(menu.hidden, false, 'a pointer inside the card is the backdrop\'s to handle, not the page listener\'s');
  q(el, '.ho-open').focus();
  assert.equal(menu.hidden, true, 'focus moving away closes it');

  assert.equal(hass.calls.length, reads, 'opening and closing sent nothing');
  el.remove();
});

await test('the ⋮ menu: closes and goes when the list empties, waits while everything is written, and leaves no listener', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const { hass, state } = shopBackend([shopItem(1, 'Milk')], {
    service: async (d, s, data, st) => { await gate; st.stocked.add(data.item_id); },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  q(el, '.ho-menu-btn').click();
  state.off.add(1);                                   // emptied from elsewhere
  hass.connection.fire();
  await waitFor(() => body(el).textContent.includes('Nothing to buy.'), 3000, 'empty');
  assert.equal(q(el, '.ho-menu').hidden, true, 'an open menu closes with the list');
  assert.equal(q(el, '.ho-menu-wrap').hidden, true);
  state.off.delete(1);
  hass.connection.fire();
  await waitFor(() => rows(el).length === 1, 3000, 'back');
  choose(el, 'buy');
  q(el, '.ho-confirm-yes').click();
  await waitFor(() => q(el, '.ho-menu-btn').disabled, 3000, '⋮ waits');
  q(el, '.ho-menu-btn').click();
  assert.equal(q(el, '.ho-menu').hidden, true, 'no menu while everything is written');
  release();
  await waitFor(() => body(el).textContent.includes('Nothing to buy.'), 3000, 'bought');

  const added = [], removed = [];
  const add0 = document.addEventListener, rem0 = document.removeEventListener;
  document.addEventListener = function (t, f, o) { if (t === 'pointerdown') added.push(f); return add0.call(this, t, f, o); };
  document.removeEventListener = function (t, f, o) { if (t === 'pointerdown') removed.push(f); return rem0.call(this, t, f, o); };
  try {
    state.stocked.delete(1);
    hass.connection.fire();
    await waitFor(() => rows(el).length === 1);
    q(el, '.ho-menu-btn').click();
    el.remove();                                      // left the page with it open
    await tick();
  } finally { document.addEventListener = add0; document.removeEventListener = rem0; }
  assert.equal(added.length, 1);
  assert.deepEqual(removed, added, 'the page listener is removed with the card');
});

await test('header: hidden on an empty list; the question is asked in the card, Cancel sends nothing', async () => {
  const empty = shopBackend([]);
  const e = await mountCard('shopping', empty.hass);
  await waitFor(() => body(e).textContent.includes('Nothing to buy.'));
  assert.equal(q(e, '.ho-menu-wrap').hidden, true, 'nothing to act on, no ⋮');
  e.remove();

  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  const reads = hass.calls.length;
  choose(el, 'buy');
  assert.equal(q(el, '.ho-menu').hidden, true, 'choosing closes the menu');
  const bar = q(el, '.ho-confirm');
  assert.ok(bar && !bar.classList.contains('remove'));
  assert.equal(bar.getAttribute('role'), 'group');
  assert.equal(q(el, '.ho-confirm-text').textContent, 'Mark everything on the list as bought?');
  assert.equal(bar.getAttribute('aria-label'), 'Mark everything on the list as bought?');
  assert.equal(q(el, '.ho-confirm-no').textContent, 'Cancel');
  assert.equal(q(el, '.ho-confirm-yes').textContent, 'Mark as bought');
  assert.equal(focused(el), q(el, '.ho-confirm-no'), 'focus on the safe answer');
  assert.equal(body(el).firstElementChild, bar, 'above the list');
  q(el, '.ho-confirm-no').click();
  assert.equal(q(el, '.ho-confirm'), null);
  assert.equal(focused(el), q(el, '.ho-menu-btn'), 'focus back on ⋮');

  choose(el, 'remove');
  assert.ok(q(el, '.ho-confirm.remove'));
  assert.equal(q(el, '.ho-confirm-text').textContent,
    'Take everything off the list? The items stay in the house and come back when they run out again.');
  assert.equal(q(el, '.ho-confirm-yes').textContent, 'Take off');
  choose(el, 'buy');
  assert.ok(q(el, '.ho-confirm') && !q(el, '.ho-confirm').classList.contains('remove'), 'the other question replaces it');
  choose(el, 'buy');
  assert.equal(el.shadowRoot.querySelectorAll('.ho-confirm').length, 1, 'chosen again: the same question, once');
  q(el, '.ho-confirm-no').click();
  assert.equal(q(el, '.ho-confirm'), null);
  assert.equal(hass.calls.length, reads, 'asking sent nothing');
  assert.deepEqual(svcCalls(hass), []);
  el.remove();
});

await test('approve all: one update_stock per item, ONE AT A TIME, each with its own quantity; every row leaves', async () => {
  let inFlight = 0, most = 0, seenDisabled = null;
  const items = [shopItem(1, 'Milk', { order_qty: 3 }), shopItem(2, 'Tea'), shopItem(3, 'Rice', { order_qty: 2 })];
  let el;
  const { hass } = shopBackend(items, {
    service: async (d, s, data, state) => {
      if (seenDisabled === null) {
        seenDisabled = [...el.shadowRoot.querySelectorAll('.ho-tick, .ho-bin, .ho-menu-btn')].every(b => b.disabled);
      }
      inFlight += 1; most = Math.max(most, inFlight);
      await new Promise(r => setTimeout(r, 15));
      inFlight -= 1;
      if (s === 'update_stock') state.stocked.add(data.item_id);
    },
  });
  el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 3);
  choose(el, 'buy');
  q(el, '.ho-confirm-yes').click();
  await waitFor(() => body(el).textContent.includes('Nothing to buy.'), 3000, 'all bought');
  const order = rows => rows.map(c => [c[2], c[3].item_id, c[3].quantity]);
  assert.deepEqual(order(svcCalls(hass)).sort((a, b) => a[1] - b[1]),
    [['update_stock', 1, 3], ['update_stock', 2, 1], ['update_stock', 3, 2]]);
  assert.equal(most, 1, 'never two writes at once');
  assert.equal(seenDisabled, true, 'every row button and both header buttons wait meanwhile');
  assert.equal(svcCalls(hass).filter(c => c[2] !== 'update_stock').length, 0);
  assert.equal(q(el, '.ho-row.failed'), null);
  assert.equal(q(el, '.ho-menu-wrap').hidden, true);
  assert.equal(q(el, '.ho-count').textContent, '');
  el.remove();
});

await test('negative: approve all - an item still listed afterwards is shown as NOT updated; the rest leave', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea'), shopItem(3, 'Rice')], {
    service: async (d, s, data, state) => {
      if (data.item_id === 2) throw { code: 'unauthorized' };
      state.stocked.add(data.item_id);
    },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 3);
  await quiet(async () => {
    choose(el, 'buy');
    q(el, '.ho-confirm-yes').click();
    await waitFor(() => rows(el).length === 1 && q(el, '.ho-row.failed'), 3000, 'one left, failed');
  });
  assert.equal(q(el, '.ho-row.failed .ho-row-name').textContent, 'Tea');
  assert.equal(svcCalls(hass).length, 3, 'one failure does not stop the rest');
  el.remove();
});

await test('negative: approve all - the list cannot be read back: every row stays and says NOT updated', async () => {
  let reads = 0;
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')], {
    read: (state, listed) => (++reads === 1 ? { shopping_list: listed() } : {}),   // no list in it
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  await quiet(async () => {
    choose(el, 'buy');
    q(el, '.ho-confirm-yes').click();
    await waitFor(() => el.shadowRoot.querySelectorAll('.ho-row.failed').length === 2, 3000, 'both failed');
  });
  assert.equal(rows(el).length, 2, 'an answer with no list is not an empty list');
  assert.ok(!body(el).textContent.includes('Nothing to buy.'));
  el.remove();
});

await test('negative: a single tick whose read-back has no list - NOT shown as bought', async () => {
  let reads = 0;
  const { hass } = shopBackend([shopItem(1, 'Milk')], {
    read: (state, listed) => (++reads === 1 ? { shopping_list: listed() } : { shopping_list: null }),
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  await quiet(async () => {
    rows(el)[0].querySelector('.ho-tick').click();
    await waitFor(() => q(el, '.ho-row.failed'), 3000, 'failed');
  });
  assert.equal(rows(el).length, 1);
  el.remove();
});

await test('remove all: one dismissal with every id, no service; a bar with the count; its undo puts them all back', async () => {
  const { hass, state } = shopBackend([shopItem(1, 'Milk'), shopItem(2, EVIL), shopItem(3, 'Rice')]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 3);
  choose(el, 'remove');
  q(el, '.ho-confirm-yes').click();
  await waitFor(() => q(el, '.ho-undo-bar'), 3000, 'undo bar');
  assert.deepEqual(dismissCalls(hass), [{ type: 'home_organizer/shopping_dismiss', item_ids: [1, 2, 3], dismissed: true }]);
  assert.deepEqual(svcCalls(hass), [], 'nothing bought, nothing deleted');
  assert.equal(state.items.length, 3);
  const bar = q(el, '.ho-undo-bar');
  assert.equal(bar.getAttribute('role'), 'status');
  assert.equal(bar.querySelector('span').textContent, 'Taken off the list: 3');
  assert.equal(rows(el).length, 0, 'no rows: the bar stands for them');
  assert.ok(body(el).textContent.includes('Nothing to buy.'));
  assert.equal(q(el, '.ho-menu-wrap').hidden, true);
  await waitFor(() => focused(el) === q(el, '.ho-undo-bar .ho-undo'), 3000, 'focus on the bar undo');
  assert.equal(el.shadowRoot.querySelectorAll('img[src="x"]').length, 0);

  q(el, '.ho-undo-bar .ho-undo').click();
  await waitFor(() => rows(el).length === 3 && !q(el, '.ho-undo-bar'), 3000, 'all back');
  assert.deepEqual(dismissCalls(hass)[1], { type: 'home_organizer/shopping_dismiss', item_ids: [1, 2, 3], dismissed: false });
  assert.equal(q(el, '.ho-count').textContent, '3');
  el.remove();
});

await test('negative: remove all - only what the backend changed leaves; the rest stay and say NOT updated', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea'), shopItem(3, 'Rice')], {
    dismiss: (msg, state) => { state.off.add(1); state.off.add(3); return { changed: [1, 3] }; },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 3);
  choose(el, 'remove');
  q(el, '.ho-confirm-yes').click();
  await waitFor(() => q(el, '.ho-undo-bar'), 3000, 'bar');
  assert.equal(q(el, '.ho-undo-bar span').textContent, 'Taken off the list: 2');
  await waitFor(() => rows(el).length === 1);
  assert.equal(q(el, '.ho-row.failed .ho-row-name').textContent, 'Tea');
  el.remove();
});

await test('negative: remove all fails outright - nothing shown as removed, no bar', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')], {
    dismiss: () => { throw { code: 'unknown_command' }; },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  await quiet(async () => {
    choose(el, 'remove');
    q(el, '.ho-confirm-yes').click();
    await waitFor(() => el.shadowRoot.querySelectorAll('.ho-row.failed').length === 2, 3000, 'both failed');
  });
  assert.equal(q(el, '.ho-undo-bar'), null);
  assert.equal(removedRows(el).length, 0);
  el.remove();
});

await test('remove all: the bar leaves after its time; a failed undo says so and is offered again', async () => {
  await fast(async () => {
    const { hass } = shopBackend([shopItem(1, 'Milk')]);
    const el = await mountCard('shopping', hass);
    await waitFor(() => rows(el).length === 1);
    choose(el, 'remove');
    q(el, '.ho-confirm-yes').click();
    await waitFor(() => q(el, '.ho-undo-bar'));
    await waitFor(() => !q(el, '.ho-undo-bar'), 3000, 'bar expired');
    assert.equal(dismissCalls(hass).length, 1);
    el.remove();
  });
  const { hass } = shopBackend([shopItem(1, 'Milk')], {
    dismiss: (msg, state) => {
      if (!msg.dismissed) return { error: 'shopping_dismiss_failed' };
      state.off.add(1); return { changed: [1] };
    },
  });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  choose(el, 'remove');
  q(el, '.ho-confirm-yes').click();
  await waitFor(() => q(el, '.ho-undo-bar'));
  await quiet(async () => {
    q(el, '.ho-undo-bar .ho-undo').click();
    await waitFor(() => q(el, '.ho-undo-bar .ho-error'), 3000, 'failure in the bar');
  });
  assert.equal(q(el, '.ho-undo-bar .ho-error').textContent, 'Not updated - try again.');
  assert.equal(q(el, '.ho-undo-bar .ho-undo').disabled, false);
  assert.equal(rows(el).length, 0);
  el.remove();
});

await test('remove all: past 500 items the ids go in chunks the backend accepts', async () => {
  const many = Array.from({ length: 1203 }, (_, i) => shopItem(i + 1, 'Item ' + i));
  const { hass } = shopBackend(many);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 12);
  choose(el, 'remove');
  q(el, '.ho-confirm-yes').click();
  await waitFor(() => q(el, '.ho-undo-bar'), 5000, 'bar');
  assert.deepEqual(dismissCalls(hass).map(c => c.item_ids.length), [500, 500, 203]);
  assert.equal(new Set(dismissCalls(hass).flatMap(c => c.item_ids)).size, 1203, 'every id once');
  assert.equal(q(el, '.ho-undo-bar span').textContent, 'Taken off the list: 1203');
  el.remove();
});

await test('keyboard: a live refresh keeps focus on the same item\'s button; a failed bin gives it back', async () => {
  const { hass, state } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  const tea = rowOf(el, 'Tea').querySelector('.ho-tick');
  tea.focus();
  assert.equal(focused(el), tea);
  state.items.push(shopItem(3, 'Rice'));
  hass.connection.fire();
  await waitFor(() => rows(el).length === 3, 3000, 'refreshed');
  assert.notEqual(focused(el), tea, 'a new element...');
  assert.equal(focused(el), rowOf(el, 'Tea').querySelector('.ho-tick'), '...for the same item');
  el.remove();

  const b = shopBackend([shopItem(9, 'Cheese')], { dismiss: () => ({ changed: [] }) });
  const el2 = await mountCard('shopping', b.hass);
  await waitFor(() => rows(el2).length === 1);
  const bin = rows(el2)[0].querySelector('.ho-bin');
  bin.focus();
  bin.click();
  await waitFor(() => q(el2, '.ho-row.failed'), 3000, 'failed');
  await waitFor(() => focused(el2) === q(el2, '.ho-row.failed .ho-bin'), 3000, 'focus back on the bin');
  el2.remove();
});

await test('leaving the page drops every pending undo and timer', async () => {
  const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')]);
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 2);
  rowOf(el, 'Milk').querySelector('.ho-bin').click();
  await waitFor(() => removedRows(el).length === 1);
  choose(el, 'buy');
  const c = el._controller;
  el.remove();
  await tick();
  assert.equal(c.removedRows.size, 0);
  assert.equal(c.bulkUndo, null);
  assert.equal(c.confirming, null);
});

await test('Hebrew: the bin, the undo, the header pair and both questions in Hebrew', async () => {
  localStorage.setItem('home_organizer_lang', 'he');
  try {
    const { hass } = shopBackend([shopItem(1, 'Milk'), shopItem(2, 'Tea')], { lang: 'he' });
    const el = await mountCard('shopping', hass);
    await waitFor(() => rows(el).length === 2);
    const he = k => csvValue(k, 'he');
    assert.equal(rowOf(el, 'Milk').querySelector('.ho-bin').getAttribute('aria-label'), he('card_shop_remove') + ': Milk');
    assert.equal(q(el, '.ho-menu-btn').title, he('card_shop_menu'));
    q(el, '.ho-menu-btn').click();
    assert.equal(q(el, '.ho-menu-buy .ho-menu-label').textContent, he('card_shop_buy_all'));
    assert.equal(q(el, '.ho-menu-remove .ho-menu-label').textContent, he('card_shop_remove_all'));
    q(el, '.ho-menu-buy').click();
    assert.equal(q(el, '.ho-confirm-text').textContent, he('card_shop_confirm_buy'));
    assert.equal(q(el, '.ho-confirm-no').textContent, he('cancel'));
    assert.equal(q(el, '.ho-confirm-yes').textContent, he('card_shop_yes_buy'));
    choose(el, 'remove');
    assert.equal(q(el, '.ho-confirm-text').textContent, he('card_shop_confirm_remove'));
    assert.equal(q(el, '.ho-confirm-yes').textContent, he('card_shop_yes_remove'));
    q(el, '.ho-confirm-no').click();
    rowOf(el, 'Milk').querySelector('.ho-bin').click();
    await waitFor(() => removedRows(el).length === 1);
    assert.equal(q(el, '.ho-row.removed .ho-row-sub').textContent, he('card_shop_removed'));
    assert.equal(q(el, '.ho-row.removed .ho-undo').textContent, he('card_shop_undo'));
    choose(el, 'remove');
    q(el, '.ho-confirm-yes').click();
    await waitFor(() => q(el, '.ho-undo-bar'));
    assert.equal(q(el, '.ho-undo-bar span').textContent, he('card_shop_removed_n').replace('{0}', '1'));
    assert.ok(/[\u0590-\u05FF]/.test(he('card_shop_removed_n')), 'the table really has Hebrew there');
    assert.ok(!q(el, '.ho-app').classList.contains('ltr'));
    el.remove();
  } finally {
    localStorage.removeItem('home_organizer_lang');
  }
});

// ---- live updates ---------------------------------------------------------

await test('live: one subscription for two cards, a burst of changes is one refresh each', async () => {
  let list = [shopItem(1, 'Milk')];
  const hass = makeHass({ ws: {
    'home_organizer/get_data': () => ({ shopping_list: list }),
    'home_organizer/dashboard': () => dashboardData(),
  } });
  const a = await mountCard('shopping', hass);
  const b = await mountCard('overview', hass);
  await waitFor(() => rows(a).length === 1);
  await tick();
  const subs = hass.calls.filter(c => c[0] === 'sub');
  assert.equal(subs.length, 1, 'shared per connection');
  assert.deepEqual(subs[0][1], { type: 'home_organizer/subscribe_updates' });
  const before = hass.calls.filter(c => c[0] === 'ws').length;
  list = [shopItem(1, 'Milk'), shopItem(2, 'Tea')];
  for (let i = 0; i < 20; i++) hass.connection.fire();
  await waitFor(() => rows(a).length === 2, 3000, 'refreshed by itself');
  await new Promise(r => setTimeout(r, 900));
  const after = hass.calls.filter(c => c[0] === 'ws').slice(before).map(c => c[1].type);
  assert.equal(after.filter(t => t === 'home_organizer/get_data').length, 1, 'one shopping read: ' + after);
  assert.equal(after.filter(t => t === 'home_organizer/dashboard').length, 1, 'one dashboard read: ' + after);
  a.remove(); b.remove();
  await tick(); await tick();
  assert.equal(hass.calls.filter(c => c[0] === 'unsub').length, 1, 'unsubscribed once both left');
});

await test('an older backend without the command: the card still draws', async () => {
  const hass = makeHass({ subscribeFails: true,
    ws: { 'home_organizer/get_data': () => ({ shopping_list: [shopItem(1, 'Milk')] }) } });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  el.remove();
});

// ---- the dashboard-payload cards ------------------------------------------

// ---- expiring soon: the count first, the list on a tap ---------------------

// The backend's order: what expires next first, then the most recently
// expired. Each row carries its own picture fields, as the backend now sends.
function expiringRows() {
  return [
    { id: 2, name: EVIL, expiry_date: iso(1), quantity: 1, category: 'Food',
      img: 'ICON_LIB_ITEM|Food|Vegetables|Tomatoes', icon_spec: null,
      location: '[ZONE_MARKER_01] Bath / Cabinet' },
    { id: 3, name: 'Rice', expiry_date: iso(20), quantity: 1, category: 'Food',
      img: null, icon_spec: null, location: '' },
    { id: 1, name: 'Yogurt', expiry_date: iso(-2), quantity: 1, category: 'Food',
      img: '/local/home_organizer_images/yog.jpg?v=1', icon_spec: null,
      location: 'Kitchen / Fridge' },
    { id: 4, name: 'Old jam', expiry_date: '15/03/2026', quantity: 1, category: 'Food',
      img: null, icon_spec: null, location: 'Pantry' },
  ];
}
const summaryOf = el => el.shadowRoot.querySelector('.ho-exp-summary');
const tilesOf = el => [...el.shadowRoot.querySelectorAll('.ho-exp-tiles .dash-tile')];

await test('expiring: closed by default - the two counts from the backend, and no list', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData({
    expiring: expiringRows(), expiring_counts: { total: 75, expired: 72 } }) } });
  const el = await mountCard('expiring', hass);
  await waitFor(() => summaryOf(el), 3000, 'summary');
  const s = summaryOf(el);
  assert.equal(s.tagName, 'BUTTON');
  assert.equal(s.getAttribute('aria-expanded'), 'false');
  assert.equal(rows(el).length, 0, 'no rows until asked');
  const tiles = tilesOf(el);
  assert.deepEqual(tiles.map(t => t.querySelector('.dash-tile-n').textContent), ['3', '72'],
    'the backend count, not the length of the list');
  assert.deepEqual(tiles.map(t => t.querySelector('.dash-tile-l').textContent),
    ['In the next 30 days', 'Already expired']);
  assert.ok(tiles[0].classList.contains('soon') && tiles[1].classList.contains('gone'));
  assert.equal(s.querySelector('.ho-exp-toggle').textContent, 'Show the list');
  assert.equal(el.shadowRoot.querySelector('.ho-exp-note'), null);
  assert.equal(el.shadowRoot.querySelector('.ho-more'), null);
  assert.ok(el._controller.cardSize() <= 4, 'a short card for the layout');
  el.remove();
});

await test('expiring: a tap opens the list - next first, then expired, each row with its OWN picture', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData({
    expiring: expiringRows(), expiring_counts: { total: 75, expired: 72 } }) } });
  const el = await mountCard('expiring', hass);
  await waitFor(() => summaryOf(el));
  summaryOf(el).click();
  assert.equal(rows(el).length, 4);
  assert.equal(summaryOf(el).getAttribute('aria-expanded'), 'true');
  assert.equal(summaryOf(el).querySelector('.ho-exp-toggle').textContent, 'Hide the list');
  assert.deepEqual([...el.shadowRoot.querySelectorAll('.ho-group-name')].map(g => g.textContent),
    ['In the next 30 days', 'Already expired']);
  const [tomato, rice, yogurt, jam] = rows(el);
  assert.deepEqual(rows(el).map(r => r.querySelector('.ho-row-name').textContent),
    [EVIL, 'Rice', 'Yogurt', 'Old jam'], 'backend order kept inside the groups');
  // The pictures: a library key, nothing, a photograph.
  assert.equal(tomato.querySelector('.ho-thumb').innerHTML, markup(ICON_LIB_ITEM.Food.Vegetables.Tomatoes),
    'the tomato gets the tomato');
  assert.equal(rice.querySelector('.ho-thumb').innerHTML, markup(ICONS.item), 'no picture: the plain item icon');
  assert.equal(yogurt.querySelector('.ho-thumb img').getAttribute('src'),
    '/local/home_organizer_images/yog.jpg?v=1');
  assert.equal(el.shadowRoot.querySelectorAll('.ho-emoji').length, 0, 'no category emoji');
  // Every row without a photograph shows exactly what the panel's
  // getItemIcon gives that item.
  for (const r of rows(el)) {
    const item = expiringRows().find(x => x.name === r.querySelector('.ho-row-name').textContent);
    if (el._controller.itemHasPhoto(item)) continue;
    assert.equal(r.querySelector('.ho-thumb').innerHTML, markup(el._controller.getItemIcon(item)),
      'the panel\'s own icon for ' + item.name);
  }
  // Dates, colours, places.
  assert.ok(tomato.classList.contains('soon'));
  assert.equal(tomato.querySelector('.ho-when').textContent, 'tomorrow');
  assert.equal(tomato.querySelector('.ho-row-sub').textContent, 'Bath / Cabinet');
  assert.ok(!rice.classList.contains('soon') && !rice.classList.contains('gone'));
  assert.equal(rice.querySelector('.ho-when').textContent, 'in 20 days');
  assert.ok(yogurt.classList.contains('gone'));
  assert.equal(yogurt.querySelector('.ho-when').textContent, '2 days ago');
  assert.equal(jam.querySelector('.ho-when').textContent, '15/03/2026', 'an unreadable date is shown as it is');
  // Hostile text stays text.
  assert.equal(el.shadowRoot.querySelectorAll('img[src="x"]').length, 0);
  assert.equal(window.__pwned, undefined);
  // The cap is said, not hidden.
  assert.equal(el.shadowRoot.querySelector('.ho-exp-note').textContent, 'Showing 4 of 75.');
  el.remove();
});

await test('expiring: closed again from the foot of the list - focus goes back to the summary', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData({
    expiring: expiringRows(), expiring_counts: { total: 4, expired: 2 } }) } });
  const el = await mountCard('expiring', hass);
  await waitFor(() => summaryOf(el));
  summaryOf(el).click();
  assert.equal(el.shadowRoot.activeElement, summaryOf(el), 'focus survives the redraw');
  assert.equal(el.shadowRoot.querySelector('.ho-exp-note'), null, 'every row is listed: no note');
  const foot = el.shadowRoot.querySelector('.ho-more');
  assert.equal(foot.textContent, 'Hide the list');
  foot.click();
  assert.equal(rows(el).length, 0);
  assert.equal(summaryOf(el).getAttribute('aria-expanded'), 'false');
  assert.equal(el.shadowRoot.activeElement, summaryOf(el));
  summaryOf(el).click(); summaryOf(el).click();
  assert.equal(rows(el).length, 0, 'the summary closes it too');
  el.remove();
});

await test('expiring: an open list stays open through a live refresh, and takes the new rows', async () => {
  let data = dashboardData({ expiring: expiringRows(), expiring_counts: { total: 4, expired: 2 } });
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => data } });
  const el = await mountCard('expiring', hass);
  await waitFor(() => summaryOf(el));
  summaryOf(el).click();
  assert.equal(rows(el).length, 4);
  data = dashboardData({ expiring: expiringRows().slice(0, 3), expiring_counts: { total: 3, expired: 1 } });
  hass.connection.fire();
  await waitFor(() => rows(el).length === 3, 3000, 'refreshed');
  assert.equal(summaryOf(el).getAttribute('aria-expanded'), 'true');
  assert.deepEqual(tilesOf(el).map(t => t.querySelector('.dash-tile-n').textContent), ['2', '1']);
  el.remove();
});

await test('expiring: a stored copy from before the count existed is counted from its own rows', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData() } });
  const el = await mountCard('expiring', hass);
  await waitFor(() => summaryOf(el));
  // dashboardData() has no expiring_counts: Yogurt expired, two to come.
  assert.deepEqual(tilesOf(el).map(t => t.querySelector('.dash-tile-n').textContent), ['2', '1']);
  el.remove();
});

await test('expiring: nothing at all - the calm message, no summary', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData({
    expiring: [], expiring_counts: { total: 0, expired: 0 } }) } });
  const el = await mountCard('expiring', hass);
  await waitFor(() => body(el).textContent.includes('Nothing expiring soon'));
  assert.equal(summaryOf(el), null);
  el.remove();
});

await test('negative: counts that make no sense are clamped, never shown as they came', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData({
    expiring: expiringRows(), expiring_counts: { total: 5, expired: 9 } }) } });
  const el = await mountCard('expiring', hass);
  await waitFor(() => summaryOf(el));
  assert.deepEqual(tilesOf(el).map(t => t.querySelector('.dash-tile-n').textContent), ['0', '5']);
  assert.ok(!tilesOf(el)[0].classList.contains('soon'), 'a zero is not coloured');
  el.remove();
  const c = el._controller;
  assert.deepEqual(c.expiringCounts({ expiring_counts: { total: -4, expired: 2 } }),
    { total: 0, expired: 0, upcoming: 0 });
  assert.deepEqual(c.expiringCounts({ expiring_counts: { total: 'x', expired: '<b>' } }),
    { total: 0, expired: 0, upcoming: 0 });
  assert.deepEqual(c.expiringCounts(null), { total: 0, expired: 0, upcoming: 0 });
  assert.deepEqual(c.expiringCounts({ expiring: 'not a list' }), { total: 0, expired: 0, upcoming: 0 });
});

await test('Hebrew: the summary, the groups and the note in Hebrew, right to left', async () => {
  localStorage.setItem('home_organizer_lang', 'he');
  try {
    const hass = makeHass({ lang: 'he', ws: { 'home_organizer/dashboard': () => dashboardData({
      expiring: expiringRows(), expiring_counts: { total: 75, expired: 72 } }) } });
    const el = await mountCard('expiring', hass);
    await waitFor(() => summaryOf(el));
    assert.deepEqual(tilesOf(el).map(t => t.querySelector('.dash-tile-l').textContent),
      [csvValue('card_expiring_upcoming', 'he'), csvValue('card_expiring_expired', 'he')]);
    assert.equal(summaryOf(el).querySelector('.ho-exp-toggle').textContent, csvValue('card_expiring_show', 'he'));
    summaryOf(el).click();
    assert.equal(el.shadowRoot.querySelector('.ho-exp-note').textContent,
      csvValue('card_expiring_partial', 'he').replace('{0}', '4').replace('{1}', '75'));
    assert.equal(el.shadowRoot.querySelector('.ho-more').textContent, csvValue('card_expiring_hide', 'he'));
    assert.ok(!el.shadowRoot.querySelector('.ho-app').classList.contains('ltr'));
    el.remove();
  } finally {
    localStorage.removeItem('home_organizer_lang');
  }
});

await test('overview: the expiring tile and chip show the backend count, not the length of the list', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData({
    expiring: expiringRows(), expiring_counts: { total: 75, expired: 72 } }) } });
  const el = await mountCard('overview', hass);
  await waitFor(() => el.shadowRoot.querySelectorAll('.dash-tile').length === 8);
  const tile = [...el.shadowRoot.querySelectorAll('.dash-tile')]
    .find(t => t.querySelector('.dash-tile-l').textContent === 'Expiring soon');
  assert.equal(tile.querySelector('.dash-tile-n').textContent, '75');
  const chip = [...el.shadowRoot.querySelectorAll('.dash-chip')]
    .find(c => c.querySelector('.dash-chip-l').textContent === 'Expiring soon');
  assert.equal(chip.querySelector('.dash-chip-n').textContent, '75');
  el.remove();
});

await test('overview: the home screen tiles and chips; a tap opens the panel', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData() } });
  const el = await mountCard('overview', hass);
  await waitFor(() => el.shadowRoot.querySelectorAll('.dash-tile').length === 8);
  assert.equal(el.shadowRoot.querySelector('.dash-tile .dash-tile-n').textContent, '42');
  assert.ok(el.shadowRoot.querySelectorAll('.dash-chip').length >= 3);
  let nav = null;
  window.addEventListener('location-changed', () => { nav = window.location.pathname; }, { once: true });
  el.shadowRoot.querySelector('.dash-tile').click();
  assert.equal(nav, '/organizer');
  window.history.pushState(null, '', '/lovelace/0');
  el.remove();
});

await test('spending: the home screen chart with its year picker, own title hidden', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData() } });
  const el = await mountCard('spending', hass);
  await waitFor(() => el.shadowRoot.querySelector('.dash-chart'));
  assert.ok(el.shadowRoot.querySelector('.ho-own-title .dash-title'), 'the reused title is there to hide');
  assert.ok(el.shadowRoot.querySelector('select.dash-year'));
  assert.equal(el.shadowRoot.querySelectorAll('.dash-col').length, 12);
  assert.equal(el.shadowRoot.querySelector('.ho-head-title').textContent, 'Spending');
  el.remove();
});

await test('prices: nothing went up - says so', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData() } });
  const el = await mountCard('prices', hass);
  await waitFor(() => body(el).textContent.includes('No price went up.'));
  el.remove();
});

await test('prices: rows from price_watch', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData({
    price_watch: [{ name: 'Coffee', was_price: 30, now_price: 36, pct: 20, cur: 'ILS' }] }) } });
  // the panel's dashboard cache is shared through localStorage
  localStorage.clear();
  const el = await mountCard('prices', hass);
  await waitFor(() => el.shadowRoot.querySelectorAll('.dash-price').length === 1);
  assert.equal(el.shadowRoot.querySelector('.dash-price-pct').textContent, '+20%');
  el.remove();
});

await test('negative: a failing dashboard query is shown, and NOT asked again on every render', async () => {
  localStorage.clear();
  const hass = makeHass({ ws: { 'home_organizer/dashboard': async () => {
    await new Promise(r => setTimeout(r, 5));      // a real round trip yields
    return { error: 'dashboard_failed' };
  } } });
  const el = await mountCard('prices', hass);
  await waitFor(() => body(el).textContent.includes('dashboard_failed'));
  await new Promise(r => setTimeout(r, 300));
  const asked = () => hass.calls.filter(c => c[0] === 'ws' && c[1].type === 'home_organizer/dashboard').length;
  assert.equal(asked(), 1, 'one request, not a loop: ' + asked());
  el._controller.render(); el._controller.render();
  await new Promise(r => setTimeout(r, 100));
  assert.equal(asked(), 1, 'a redraw does not retry');
  hass.connection.fire();                           // the database changed
  await new Promise(r => setTimeout(r, 1000));
  assert.equal(asked(), 2, 'a change retries exactly once');
  el.remove();
});

// ---- search ---------------------------------------------------------------

await test('search: waits for 2 characters, sends the query, drops a stale answer', async () => {
  let release;
  const slow = new Promise(r => { release = r; });
  const hass = makeHass({ ws: { 'home_organizer/get_data': async (msg) => {
    if (msg.search_query === 'sc') { await slow; return { items: [{ id: 1, name: 'STALE', qty: 1, location: 'X' }] }; }
    return { items: [{ id: 2, name: 'Screws M8', qty: 4, location: '[Floor 1] Garage > Shelf B', box_id: 5, box_label: 'box3' },
                     { id: 3, name: EVIL, qty: 0, location: '' }] };
  } } });
  const el = await mountCard('search', hass);
  const input = el.shadowRoot.querySelector('.ho-search-input');
  assert.equal(input.placeholder, 'What are you looking for?');
  input.value = 's'; input.dispatchEvent(new Event('input'));
  await new Promise(r => setTimeout(r, 450));
  // Searches only: the card's one read of the user's language is not a query.
  const searches = () => hass.calls.filter(c => c[0] === 'ws' && c[1].type === 'home_organizer/get_data');
  assert.equal(searches().length, 0, 'one character sends nothing');
  input.value = 'sc'; input.dispatchEvent(new Event('input'));
  await new Promise(r => setTimeout(r, 450));
  input.value = 'scr'; input.dispatchEvent(new Event('input'));
  await waitFor(() => rows(el).length === 2, 3000, 'results');
  release();
  await new Promise(r => setTimeout(r, 50));
  const names = rows(el).map(r => r.querySelector('.ho-row-name').textContent);
  assert.deepEqual(names, ['Screws M8', EVIL], 'the stale answer did not replace the newer one');
  assert.equal(rows(el)[0].querySelector('.ho-row-sub').textContent, 'Garage > Shelf B · box3');
  assert.ok(rows(el)[1].classList.contains('out'));
  const q = hass.calls.filter(c => c[0] === 'ws').map(c => c[1]);
  assert.deepEqual(q[q.length - 1], { type: 'home_organizer/get_data', path: [], search_query: 'scr' });
  assert.equal(el.shadowRoot.activeElement === null || el.shadowRoot.activeElement === input, true);
  assert.ok(el.shadowRoot.contains(input), 'the box survives a redraw');
  el.remove();
});

await test('search: nothing found', async () => {
  const hass = makeHass({ ws: { 'home_organizer/get_data': () => ({ items: [] }) } });
  const el = await mountCard('search', hass);
  const input = el.shadowRoot.querySelector('.ho-search-input');
  input.value = 'zzz'; input.dispatchEvent(new Event('input'));
  await waitFor(() => body(el).textContent.includes('Not found in the house.'));
  el.remove();
});

// ---- language and theme ---------------------------------------------------

await test('Hebrew from the panel setting: right to left, no .ltr, translated title', async () => {
  localStorage.setItem('home_organizer_lang', 'he');
  const hass = makeHass({ lang: 'en', ws: { 'home_organizer/get_data': () => ({ shopping_list: [shopItem(1, 'Milk')] }) } });
  const el = await mountCard('shopping', hass);
  await waitFor(() => rows(el).length === 1);
  const app = el.shadowRoot.querySelector('.ho-app');
  assert.equal(app.style.direction, 'rtl');
  assert.equal(app.classList.contains('ltr'), false);
  assert.equal(el.shadowRoot.querySelector('.ho-head-title').textContent, csvValue('card_shopping_name', 'he'));
  assert.equal(el.shadowRoot.querySelector('.ho-tick').title, csvValue('card_mark_bought', 'he'));
  assert.equal(el.shadowRoot.querySelector('.ho-open').title, csvValue('card_open_panel', 'he'));
  assert.equal(localStorage.getItem('home_organizer_lang'), 'he', 'never written by a card');
  localStorage.removeItem('home_organizer_lang');
  el.remove();
});

await test('language changed in HO while the dashboard is open: the card follows at the next hass update', async () => {
  localStorage.setItem('home_organizer_lang', 'en');
  try {
    const hass = makeHass({ lang: 'en', ws: { 'home_organizer/get_data': () => ({ shopping_list: [shopItem(1, 'Milk')] }) } });
    const el = await mountCard('shopping', hass);
    await waitFor(() => rows(el).length === 1);
    assert.equal(el.shadowRoot.querySelector('.ho-head-title').textContent, 'Shopping list');
    localStorage.setItem('home_organizer_lang', 'he');          // picked in the panel
    el.hass = { ...hass };                                       // any state change in the house
    await waitFor(() => el.shadowRoot.querySelector('.ho-head-title').textContent === csvValue('card_shopping_name', 'he'),
      3000, 'Hebrew title');
    assert.equal(el.shadowRoot.querySelector('.ho-bin').title, csvValue('card_shop_remove', 'he'));
    assert.equal(el.shadowRoot.querySelector('.ho-app').style.direction, 'rtl');
    localStorage.setItem('home_organizer_lang', 'ru');
    el.hass = { ...hass };
    await waitFor(() => el.shadowRoot.querySelector('.ho-head-title').textContent === csvValue('card_shopping_name', 'ru'),
      3000, 'Russian title');
    assert.equal(el.shadowRoot.querySelector('.ho-app').style.direction, 'ltr');
    el.remove();
  } finally {
    localStorage.removeItem('home_organizer_lang');
  }
});

await test('no panel setting: Home Assistant\'s language when the table has it, else English', async () => {
  localStorage.removeItem('home_organizer_lang');
  const ws = { 'home_organizer/dashboard': () => dashboardData() };
  const fr = await mountCard('prices', makeHass({ lang: 'fr', ws }));
  assert.equal(fr.shadowRoot.querySelector('.ho-head-title').textContent, 'Suivi des prix');
  assert.ok(fr.shadowRoot.querySelector('.ho-app').classList.contains('ltr'));
  fr.remove();
  const xx = await mountCard('prices', makeHass({ lang: 'de-DE', ws }));
  assert.equal(xx.shadowRoot.querySelector('.ho-head-title').textContent, 'Price watch');
  xx.remove();
});

await test('theme follows Home Assistant; an ordinary state update does not redraw', async () => {
  const hass = makeHass({ dark: false, ws: { 'home_organizer/dashboard': () => dashboardData() } });
  const el = await mountCard('overview', hass);
  await waitFor(() => el.shadowRoot.querySelectorAll('.dash-tile').length === 8);
  const app = el.shadowRoot.querySelector('.ho-app');
  assert.ok(app.classList.contains('light-mode'));
  const ctrl = el._controller;
  let renders = 0;
  const orig = ctrl.render.bind(ctrl);
  ctrl.render = () => { renders += 1; orig(); };
  for (let i = 0; i < 50; i++) el.hass = { ...hass, states: { ['sensor.t' + i]: {} } };
  assert.equal(renders, 0, 'fifty state changes, no redraw');
  el.hass = { ...hass, themes: { darkMode: true } };
  assert.equal(renders, 1);
  assert.equal(app.classList.contains('light-mode'), false);
  el.remove();
});

await test('the card loads its three stylesheets from the integration only, under the start-up stamp', async () => {
  const hass = makeHass({ ws: { 'home_organizer/dashboard': () => dashboardData() } });
  const el = await mountCard('prices', hass);
  const hrefs = [...el.shadowRoot.querySelectorAll('link[rel=stylesheet]')].map(l => l.getAttribute('href'));
  assert.equal(hrefs.length, 3);
  for (const h of hrefs) assert.ok(h.startsWith('/home_organizer_static/'), h);
  // The ?v= of the FIRST entry module (V), not of the second copy
  // imported above (?v=other), and not a per-page-load timestamp.
  for (const h of hrefs) assert.ok(h.endsWith(V), h);
  const csv = fetchLog.filter(u => u.includes('translations.csv'));
  assert.ok(csv.length >= 1 && csv.every(u => u.endsWith(V)), JSON.stringify(csv));
  assert.ok(fetchLog.every(u => u.startsWith('/home_organizer_static/')), 'no request leaves the integration');
  el.remove();
});

await test('onDatabaseChange: a listener that throws does not stop the others', async () => {
  const hass = makeHass();
  let got = 0;
  const offA = impl.onDatabaseChange(hass.connection, () => { throw new Error('boom'); });
  const offB = impl.onDatabaseChange(hass.connection, () => { got += 1; });
  await tick(); await tick();
  const origErr = console.error; console.error = () => {};
  hass.connection.fire();
  console.error = origErr;
  assert.equal(got, 1);
  offA(); offB();
});

summary('cards');
