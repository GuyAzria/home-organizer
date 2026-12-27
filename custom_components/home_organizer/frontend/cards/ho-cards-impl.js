// Home Organizer for Home Assistant
// Copyright (C) 2026 Guy Azria
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU General Public License as published by the Free
// Software Foundation, either version 3 of the License, or (at your option)
// any later version.
//
// This program is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
// FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for
// more details. <https://www.gnu.org/licenses/>.
//
// [ADDED v2026.12.27 | 2026-12-13] Purpose: the Home Assistant dashboard
//   cards - what they draw.
//
//   Imported by ho-cards.js the first time a card is on screen. Every card is
//   a CONTROLLER built from the panel's own mixins - the dashboard's chart,
//   tiles, chips and price rows, the translator, the item icons, the restock
//   call - so a card and the panel's home screen are the same code and cannot
//   drift apart (RULE 33d). The controller is not an element: the custom
//   element in ho-cards.js owns the shadow root and hands it over here.
//
//   ALWAYS UP TO DATE. Every card listens on home_organizer/subscribe_updates,
//   which __init__.py fires whenever the database changes, and draws again
//   from a fresh read. One subscription per connection, however many cards
//   there are, and a burst of changes - fifty approved lines of one receipt -
//   is folded into one refresh.
//
//   NOTHING HERE IS TRUSTED TO HAVE WORKED. Ticking an item calls the same
//   update_stock service the panel calls, which logs a database error and
//   returns normally, so a call that came back is not a purchase that was
//   saved. The list is read again and the row is only gone if the item really
//   left it; otherwise the row stays and says it was not updated (RULE 10).
//
//   Every value from the database reaches the page through textContent. The
//   only markup assigned is a shipped icon, or an item icon built by
//   item-icon.js from its checked spec - the same gate the panel uses
//   (RULE 15).
//
//   2026-12-14, same release: Expiring soon opens as two counts and shows
//   its list on a tap, each row with the item's own picture rather than its
//   category's emoji.
//
//   2026-12-15, same release: the shopping card has a bin on every row -
//   off the list, NOT deleted, with an undo - and "everything bought" and
//   "everything off" in its header, each behind a question in the card.
//   A redraw now gives focus back to the same item's button, on every card:
//   a live refresh used to drop a keyboard user onto the page. The two
//   "everything" actions sit in a small ⋮ menu rather than as two large
//   buttons in the header.
//
//   2026-12-27, same release: a card shows the language its Home Assistant
//   user picked in Home Organizer on ANY device, read with the translation
//   table before the first draw (card-i18n.js, loadUserLanguage).

import { ICONS } from '../organizer-icon.js?v=10.11.123';
import { UtilsMixin, categoryEmoji } from '../organizer-utils.js?v=10.11.123';
import { StateMixin } from '../organizer-state.js?v=10.11.123';
import { UIMixin } from '../organizer-ui.js?v=10.11.123';
import { APIMixin } from '../organizer-api.js?v=10.11.123';
import { DashboardMixin } from '../pages/view-dashboard.js?v=10.11.123';
import { cardByKind } from './card-catalog.js?v=10.11.123';
import { assetUrl, loadTranslationTable, loadUserLanguage, pickLanguage }
  from './card-i18n.js?v=10.11.123';

const PANEL_PATH = '/organizer';
const SUBSCRIBE_TYPE = 'home_organizer/subscribe_updates';

// Fetched under card-i18n.js's one stamp, which changes when Home Assistant
// restarts - after every update - and not on every page load.
const STYLESHEETS = ['item-icon.css', 'pages/dashboard.css', 'cards/ho-cards.css'];

// How long a burst of database changes is collected before one refresh.
const REFRESH_DELAY_MS = 700;
// Rows a shopping card shows before "Show more".
const SHOP_ROWS = 12;
// Off the shopping list and back (__init__.py, WS_SHOPPING_DISMISS), and the
// most ids one request may carry - SHOPPING_DISMISS_MAX there.
const DISMISS_TYPE = 'home_organizer/shopping_dismiss';
const DISMISS_MAX = 500;
// How long a removed row, and "everything removed", can be undone.
const UNDO_MS = 6000;
const BULK_UNDO_MS = 10000;
// A search waits for this much quiet typing, and for this many characters.
const SEARCH_DELAY_MS = 350;
const SEARCH_MIN_CHARS = 2;
const SEARCH_ROWS = 8;

// ---------------------------------------------------------------------------
// Translations: card-i18n.js reads the table once per page, for the cards and
// for Home Assistant's card picker alike.
// ---------------------------------------------------------------------------

// Home Assistant's language for this user, as its locale states it.
function haLanguage(hass) {
  return hass && ((hass.locale && hass.locale.language) || hass.language);
}

// ---------------------------------------------------------------------------
// Live updates: one subscription per connection, shared by every card.
//
// Non-admin users may not subscribe to custom bus events, so the cards do not
// use subscribeEvents - they use the integration's own command, which carries
// no data beyond "something changed" and is open to every logged-in user, who
// can already read everything the cards show.
// ---------------------------------------------------------------------------
const hubs = new WeakMap();

export function onDatabaseChange(conn, listener) {
  let hub = hubs.get(conn);
  if (!hub) {
    const fresh = { listeners: new Set(), unsub: null };
    fresh.unsub = Promise.resolve()
      .then(() => conn.subscribeMessage(() => {
        fresh.listeners.forEach(l => {
          try { l(); } catch (e) { console.error(e); }
        });
      }, { type: SUBSCRIBE_TYPE }))
      .catch(err => {
        // An older backend without the command. The cards still draw; they
        // only stop refreshing by themselves.
        console.warn('[Home Organizer] live updates unavailable:', err);
        if (hubs.get(conn) === fresh) hubs.delete(conn);
        return null;
      });
    hubs.set(conn, fresh);
    hub = fresh;
  }
  const mine = hub;
  mine.listeners.add(listener);
  return () => {
    mine.listeners.delete(listener);
    if (mine.listeners.size) return;
    if (hubs.get(conn) === mine) hubs.delete(conn);
    mine.unsub.then(u => { if (typeof u === 'function') u(); }).catch(() => { });
  };
}

// ---------------------------------------------------------------------------
// The controller.
// ---------------------------------------------------------------------------
const PanelParts = APIMixin(DashboardMixin(UIMixin(UtilsMixin(StateMixin(class {})))));

// Cards drawn from the dashboard payload, and the ones with data of their own.
const DASHBOARD_KINDS = ['spending', 'expiring', 'overview', 'prices'];

export class CardController extends PanelParts {
  constructor(kind, host) {
    super();
    this.kind = kind;
    this.entry = cardByKind(kind);
    this.host = host;
    this.config = {};
    this._hass = null;
    this.translations = {};
    this.availableLangs = [];
    this.currentLang = 'en';
    this.ready = false;
    this.starting = false;
    this.unsubscribe = null;
    this.refreshTimer = null;
    this.lastLook = '';

    // The shopping card.
    this.shopItems = null;
    this.shopError = null;
    this.shopBusy = false;
    this.shopAgain = false;
    this.shopExpanded = false;
    this.pendingIds = new Set();
    this.failedIds = new Set();
    this.removedRows = new Map();   // id -> { item, timer, failed }: the bin's undo
    this.bulkUndo = null;           // { ids, timer, failed }: "take everything off"
    this.confirming = null;         // 'buy' | 'remove': the question from the menu
    this.bulkBusy = false;
    this.menuOpen = false;          // the header's ⋮ menu
    this.onOutside = null;          // its document listener, while it is open

    // The expiring card: closed until it is asked to open.
    this.expiringOpen = false;

    // The search card.
    this.searchText = '';
    this.searchItems = null;
    this.searchBusy = false;
    this.searchFailed = false;
    this.searchSeq = 0;
    this.searchTimer = null;
  }

  // The panel's mixins find their elements through shadowRoot. Here it is the
  // card's.
  get shadowRoot() { return this.host.shadowRoot; }

  isDashboardKind() { return DASHBOARD_KINDS.indexOf(this.kind) !== -1; }

  // ---- what the element calls ---------------------------------------------

  setConfig(config) {
    this.config = config || {};
  }

  setHass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) { this.start(); return; }
    // Home Assistant sets hass on every state change in the house - many times
    // a second. Only a change of theme or language redraws a card.
    if (this.ready && this.lookSignature() !== this.lastLook) this.render();
  }

  async start() {
    if (this.starting || this.ready) return;
    this.starting = true;
    // Both at once: the user's saved language costs no time beyond the table.
    const [table] = await Promise.all([loadTranslationTable(), loadUserLanguage(this._hass)]);
    this.translations = table.translations;
    this.availableLangs = table.langs;
    this.buildShell();
    this.ready = true;
    this.starting = false;
    if (this.host.isConnected) this.connected();
    else this.render();
  }

  connected() {
    if (!this.ready || !this._hass) return;
    const conn = this._hass.connection;
    if (!this.unsubscribe && conn && typeof conn.subscribeMessage === 'function') {
      this.unsubscribe = onDatabaseChange(conn, () => this.scheduleRefresh());
    }
    // Back on screen: whatever changed while it was away is read again.
    this.refresh();
  }

  disconnected() {
    if (this.unsubscribe) { this.unsubscribe(); this.unsubscribe = null; }
    if (this.refreshTimer) { clearTimeout(this.refreshTimer); this.refreshTimer = null; }
    if (this.searchTimer) { clearTimeout(this.searchTimer); this.searchTimer = null; }
    // Off screen, an undo is no longer on offer. What it would undo is
    // already saved; only the chance to take it back ends.
    for (const id of [...this.removedRows.keys()]) this.dropUndo(id);
    this.clearBulkUndo();
    this.confirming = null;
    this.closeMenu(false);
  }

  cardSize() {
    if (this.kind === 'shopping') {
      const n = Array.isArray(this.shopItems) ? this.shopItems.length : 4;
      return 2 + Math.ceil(Math.min(n, SHOP_ROWS) / 2);
    }
    return { spending: 8, expiring: 4, overview: 5, prices: 4, search: 3 }[this.kind] || 4;
  }

  // ---- refreshing ---------------------------------------------------------

  scheduleRefresh() {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      if (this.isDashboardKind()) this.markDashboardStale();
      this.refresh();
    }, REFRESH_DELAY_MS);
  }

  refresh() {
    if (!this.ready) return;
    if (this.isDashboardKind()) {
      // The stored copy stays on screen and one quiet request confirms it -
      // the same rule the home screen follows (ensureDashboardData).
      this.dashboardChecked = false;
      this.render();
    } else if (this.kind === 'shopping') {
      this.render();
      this.fetchShopping();
    } else if (this.kind === 'search') {
      this.render();
      if (this.searchText.length >= SEARCH_MIN_CHARS) this.runSearch();
    }
  }

  // ---- the shell ----------------------------------------------------------
  //
  // Built once. Only the body is redrawn, so the search box keeps its focus
  // and its caret while results arrive under it.
  buildShell() {
    const root = this.shadowRoot;
    root.textContent = '';
    let pending = STYLESHEETS.length;
    const card = document.createElement('ha-card');
    card.className = 'ho-card';
    const settle = () => { pending -= 1; if (pending <= 0) card.classList.add('ready'); };
    // Hidden until its stylesheets arrive, so a card never flashes unstyled.
    // An error counts as arrived: a card without one sheet is still a card.
    const hide = document.createElement('style');
    hide.textContent = ':host{display:block}.ho-card:not(.ready){visibility:hidden}';
    root.appendChild(hide);
    STYLESHEETS.forEach(path => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = assetUrl(path);
      link.onload = settle;
      link.onerror = settle;
      root.appendChild(link);
    });

    const app = document.createElement('div');
    app.className = 'ho-app';
    const head = document.createElement('div');
    head.className = 'ho-head';
    const icon = document.createElement('span');
    icon.className = 'ho-head-icon';
    // A shipped icon (RULE 15).
    icon.innerHTML = ICONS[this.entry ? this.entry.icon : 'item'] || ICONS.item;
    const title = document.createElement('span');
    title.className = 'ho-head-title';
    // The shopping card's total. Empty, and hidden by the stylesheet, on
    // every other card.
    const count = document.createElement('span');
    count.className = 'ho-count';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'ho-open';
    open.innerHTML = ICONS.open_in_new;
    open.onclick = () => this.openPanel();
    head.appendChild(icon); head.appendChild(title);
    head.appendChild(count);
    // The shopping card's "everything" actions, in a small menu behind ⋮.
    // Labelled in applyLook; ⋮ is shown by renderShopping only while there
    // is something on the list.
    let menuWrap = null, menuBtn = null, menu = null, menuBuy = null, menuRemove = null,
      backdrop = null;
    if (this.kind === 'shopping') {
      menuWrap = document.createElement('span');
      menuWrap.className = 'ho-menu-wrap';
      menuWrap.hidden = true;
      menuBtn = document.createElement('button');
      menuBtn.type = 'button';
      menuBtn.className = 'ho-menu-btn';
      menuBtn.setAttribute('aria-haspopup', 'menu');
      menuBtn.setAttribute('aria-expanded', 'false');
      // Shipped icons (RULE 15).
      menuBtn.innerHTML = ICONS.dots;
      menuBtn.onclick = (e) => { e.stopPropagation(); this.toggleMenu(); };
      menu = document.createElement('div');
      menu.className = 'ho-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      const item = (cls, icon, kind) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'ho-menu-item ' + cls;
        b.setAttribute('role', 'menuitem');
        b.tabIndex = -1;
        const i = document.createElement('span');
        i.className = 'ho-menu-icon';
        i.innerHTML = icon;
        const l = document.createElement('span');
        l.className = 'ho-menu-label';
        b.appendChild(i); b.appendChild(l);
        b.onclick = (e) => { e.stopPropagation(); this.closeMenu(false); this.askBulk(kind); };
        return b;
      };
      menuBuy = item('ho-menu-buy', ICONS.check, 'buy');
      menuRemove = item('ho-menu-remove', ICONS.delete, 'remove');
      menu.appendChild(menuBuy); menu.appendChild(menuRemove);
      menuWrap.appendChild(menuBtn);
      head.appendChild(menuWrap);
      // Outside the header's flex row, so it can drop over the list.
      head.appendChild(menu);
      menuWrap.onkeydown = (e) => this.menuKey(e);
      menu.onkeydown = (e) => this.menuKey(e);
      // Focus moving out of the menu closes it. Only when it lands somewhere
      // KNOWN: a tap in Safari does not focus a button, so the item being
      // tapped loses focus to nothing before its click arrives, and closing
      // on that would swallow the click.
      const away = (e) => {
        const to = e.relatedTarget;
        if (to && !menu.contains(to) && to !== menuBtn) this.closeMenu(false);
      };
      menuWrap.addEventListener('focusout', away);
      menu.addEventListener('focusout', away);
      // Over the list while the menu is open: a tap beside the menu closes
      // it and goes no further - it does not tick or bin the row under it.
      backdrop = document.createElement('div');
      backdrop.className = 'ho-menu-backdrop';
      backdrop.hidden = true;
      backdrop.onclick = (e) => { e.stopPropagation(); this.closeMenu(true); };
    }
    head.appendChild(open);

    const body = document.createElement('div');
    body.className = 'ho-body';
    app.appendChild(head);
    app.appendChild(body);
    if (backdrop) app.appendChild(backdrop);
    card.appendChild(app);
    root.appendChild(card);

    this.els = { card, app, head, title, count, open, body,
                 menuWrap, menuBtn, menu, menuBuy, menuRemove, backdrop,
                 search: null, results: null };
    if (this.kind === 'search') this.buildSearchBox();
  }

  // ---- language and theme -------------------------------------------------

  lookSignature() {
    const h = this._hass || {};
    const dark = !!(h.themes && h.themes.darkMode);
    const lang = pickLanguage(haLanguage(h), this.availableLangs, h);
    return (dark ? 'dark' : 'light') + '|' + lang;
  }

  applyLook() {
    const h = this._hass || {};
    this.currentLang = pickLanguage(haLanguage(h), this.availableLangs, h);
    const dir = (this.translations._direction && this.translations._direction[this.currentLang]) || 'ltr';
    const app = this.els.app;
    // The panel's own convention: a direction on the element and an .ltr
    // class, never a dir attribute (RULE 33b).
    app.style.direction = dir;
    app.classList.toggle('ltr', dir === 'ltr');
    // The colours of the chart and of the drawn icons have a light set and a
    // dark set; Home Assistant's theme decides which, not the panel's toggle.
    app.classList.toggle('light-mode', !(h.themes && h.themes.darkMode));
    this.els.title.textContent = this._t(this.entry.nameKey, this.entry.name);
    this.els.count.textContent = '';
    const openLabel = this._t('card_open_panel', 'Open Home Organizer');
    this.els.open.title = openLabel;
    this.els.open.setAttribute('aria-label', openLabel);
    if (this.els.search) {
      this.els.search.placeholder = this._t('card_search_hint', 'What are you looking for?');
    }
    if (this.els.menuBtn) {
      const menuLabel = this._t('card_shop_menu', 'List actions');
      this.els.menuBtn.title = menuLabel;
      this.els.menuBtn.setAttribute('aria-label', menuLabel);
      this.els.menu.setAttribute('aria-label', menuLabel);
      this.els.menuBuy.querySelector('.ho-menu-label').textContent =
        this._t('card_shop_buy_all', 'Mark everything as bought');
      this.els.menuRemove.querySelector('.ho-menu-label').textContent =
        this._t('card_shop_remove_all', 'Take everything off the list');
    }
    this.lastLook = this.lookSignature();
  }

  // ---- where a tap goes ---------------------------------------------------
  //
  // The panel opens on its home screen, which is where every tile and chip of
  // these cards leads. Home Assistant's router is told through the same
  // location-changed event its own links fire.
  openPanel() {
    try {
      window.history.pushState(null, '', PANEL_PATH);
      window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: false } }));
    } catch (e) {
      window.location.assign(PANEL_PATH);
    }
  }

  dashGoto() { this.openPanel(); }
  openCategoryItems() { this.openPanel(); }
  showExpiringList() { this.openPanel(); }

  // ---- drawing ------------------------------------------------------------

  render() {
    if (!this.ready || !this.els) return;
    this.applyLook();
    const body = this.els.body;
    if (this.kind === 'search') { this.renderSearchResults(); return; }
    // A fresh fragment, then one swap: nothing appended earlier is wiped by
    // an assignment afterwards (RULE 33a.5).
    const frag = document.createDocumentFragment();
    if (this.kind === 'shopping') this.renderShopping(frag);
    else this.renderFromDashboard(frag);
    // The swap replaces every element in the body, the one with focus too;
    // a live refresh would drop a keyboard user onto the page. Its
    // replacement - same class, same item - gets the focus back.
    const keep = this.focusedInBody();
    body.replaceChildren(frag);
    if (keep) this.focusById(keep.cls, keep.id);
  }

  focusedInBody() {
    const a = this.shadowRoot && this.shadowRoot.activeElement;
    if (!a || !this.els.body.contains(a)) return null;
    const cls = a.classList[0];
    // The card's own class names only, so the selector below cannot break.
    if (!cls || !/^[a-z][a-z0-9-]*$/.test(cls)) return null;
    return { cls, id: a.dataset.id };
  }

  message(text, cls) {
    const m = document.createElement('div');
    m.className = 'dash-empty' + (cls ? ' ' + cls : '');
    m.textContent = text;
    return m;
  }

  // The four cards that read the dashboard payload.
  renderFromDashboard(frag) {
    this.ensureDashboardData();
    const d = this.dashboardData;
    if (!d) {
      if (this.dashboardError && !this.dashboardBusy) {
        frag.appendChild(this.message(this._t('error', 'Error') + ': ' + this.dashboardError, 'ho-error'));
      } else {
        frag.appendChild(this.message(this._t('loading', 'Loading...')));
      }
      return;
    }
    if (this.kind === 'spending') {
      const s = this.dashSpendSection(d);
      // The card's header already names it.
      s.classList.add('ho-own-title');
      frag.appendChild(s);
    } else if (this.kind === 'prices') {
      const p = this.dashPriceSection(d);
      if (p) {
        p.classList.add('ho-own-title');
        frag.appendChild(p);
      } else {
        frag.appendChild(this.message(this._t('card_prices_empty', 'No price went up.')));
      }
    } else if (this.kind === 'overview') {
      frag.appendChild(this.dashTilesSection(d));
      frag.appendChild(this.dashAttentionSection(d));
    } else if (this.kind === 'expiring') {
      this.renderExpiring(frag, d);
    }
  }

  // ---- expiring soon ------------------------------------------------------
  //
  // The count first, the list on request. A house keeps dozens of things
  // past their date, and a card that opened as all of them pushed every
  // other card down the dashboard. Closed, it is two numbers - what expires
  // in the next 30 days and what already has, counted by the backend over
  // every item (expiringCounts, shared with the home screen's tile). One tap
  // anywhere on them opens the list; the same tap, or the button at its
  // foot, closes it.
  //
  // Each row shows the item's OWN picture, through itemThumb - the same
  // photograph, drawn icon or library icon the panel shows for it - and not
  // its category's emoji, which made a whole fridge of apples.

  // "today", "tomorrow", "in 3 days", "2 days ago" - in the card's language,
  // from the browser, so no sentence has to be assembled from translated words.
  relativeDays(days) {
    try {
      return new Intl.RelativeTimeFormat(this.localeTag(), { numeric: 'auto' })
        .format(days, 'day');
    } catch (e) {
      return String(days);
    }
  }

  renderExpiring(frag, d) {
    const counts = this.expiringCounts(d);
    if (!counts.total) {
      frag.appendChild(this.message(this._t('dash_nothing_expiring', 'Nothing expiring soon')));
      return;
    }
    const open = this.expiringOpen === true;
    const upcomingLabel = this._t('card_expiring_upcoming', 'In the next 30 days');
    const expiredLabel = this._t('card_expiring_expired', 'Already expired');

    const summary = document.createElement('button');
    summary.type = 'button';
    summary.className = 'ho-exp-summary';
    summary.setAttribute('aria-expanded', open ? 'true' : 'false');
    const tiles = document.createElement('span');
    tiles.className = 'ho-exp-tiles';
    tiles.appendChild(this.expiringTile(counts.upcoming, upcomingLabel, 'soon'));
    tiles.appendChild(this.expiringTile(counts.expired, expiredLabel, 'gone'));
    const toggle = document.createElement('span');
    toggle.className = 'ho-exp-toggle';
    const toggleText = document.createElement('span');
    toggleText.textContent = open
      ? this._t('card_expiring_hide', 'Hide the list')
      : this._t('card_expiring_show', 'Show the list');
    const chevron = document.createElement('span');
    chevron.className = 'ho-exp-chevron';
    // A shipped icon (RULE 15).
    chevron.innerHTML = ICONS.chevron_down;
    toggle.appendChild(toggleText); toggle.appendChild(chevron);
    summary.appendChild(tiles); summary.appendChild(toggle);
    summary.onclick = () => this.toggleExpiring();
    frag.appendChild(summary);
    if (!open) return;

    // The backend sends what expires next first, then the most recently
    // expired. A date it could not read is listed with the expired: the
    // backend's count put it there too.
    const rows = (d && Array.isArray(d.expiring)) ? d.expiring : [];
    const upcoming = [];
    const expired = [];
    rows.forEach(r => {
      const days = this.daysUntil(r && r.expiry_date);
      (days === null || days < 0 ? expired : upcoming).push(r);
    });
    const list = document.createElement('div');
    list.className = 'ho-list';
    [[upcoming, upcomingLabel], [expired, expiredLabel]].forEach(([group, label]) => {
      if (!group.length) return;
      const head = document.createElement('div');
      head.className = 'ho-group';
      const name = document.createElement('span');
      name.className = 'ho-group-name';
      name.textContent = label;
      head.appendChild(name);
      list.appendChild(head);
      group.forEach(r => list.appendChild(this.expiringRow(r)));
    });
    frag.appendChild(list);

    // The list stops at 60; the count does not. Say so rather than let the
    // list pass for all of it.
    if (rows.length < counts.total) {
      const note = document.createElement('div');
      note.className = 'ho-exp-note';
      note.textContent = this._t('card_expiring_partial', 'Showing {0} of {1}.')
        .replace('{0}', String(rows.length))
        .replace('{1}', String(counts.total));
      frag.appendChild(note);
    }

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ho-more';
    close.textContent = this._t('card_expiring_hide', 'Hide the list');
    close.onclick = () => this.toggleExpiring();
    frag.appendChild(close);
  }

  expiringTile(value, label, tone) {
    const tile = document.createElement('span');
    tile.className = 'dash-tile' + (value ? ' ' + tone : '');
    const n = document.createElement('span');
    n.className = 'dash-tile-n';
    n.textContent = String(value);
    const l = document.createElement('span');
    l.className = 'dash-tile-l';
    l.textContent = label;
    tile.appendChild(n); tile.appendChild(l);
    return tile;
  }

  expiringRow(r) {
    const days = this.daysUntil(r.expiry_date);
    const row = document.createElement('div');
    row.className = 'ho-row' + (days !== null && days < 0 ? ' gone'
      : (days !== null && days <= 3 ? ' soon' : ''));
    row.appendChild(this.itemThumb(r));
    const text = document.createElement('span');
    text.className = 'ho-row-text';
    const nm = document.createElement('span');
    nm.className = 'ho-row-name';
    nm.textContent = r.name || '';
    const loc = document.createElement('span');
    loc.className = 'ho-row-sub';
    loc.textContent = this.cleanLocation(r.location, ' / ');
    text.appendChild(nm);
    if (loc.textContent) text.appendChild(loc);
    const when = document.createElement('span');
    when.className = 'ho-when';
    when.textContent = days === null ? String(r.expiry_date || '') : this.relativeDays(days);
    when.title = String(r.expiry_date || '');
    row.appendChild(text); row.appendChild(when);
    return row;
  }

  // Opened or closed from either button. The summary is drawn again, so it
  // is given the focus back - a keyboard user is not dropped onto the page -
  // and closing from the foot of a long list brings the CARD back into view,
  // its title included, instead of leaving the reader below a card that has
  // shrunk. The card and not the summary: the summary at the top edge left
  // the title under Home Assistant's bar (ho-cards.css, scroll-margin-top).
  toggleExpiring() {
    this.expiringOpen = !this.expiringOpen;
    this.render();
    const summary = this.shadowRoot && this.shadowRoot.querySelector('.ho-exp-summary');
    if (!summary) return;
    try { summary.focus({ preventScroll: true }); } catch (e) { /* focus is a courtesy */ }
    if (!this.expiringOpen && typeof this.host.scrollIntoView === 'function') {
      this.host.scrollIntoView({ block: 'nearest' });
    }
  }

  // A location as the panel prints it: the zone and order markers removed
  // from every step.
  cleanLocation(text, sep) {
    return String(text || '').split(sep.trim())
      .map(p => this.stripMarkerForDisplay(p.trim()))
      .filter(Boolean)
      .join(sep);
  }

  // ---- the item picture ---------------------------------------------------
  itemThumb(item) {
    const box = document.createElement('span');
    box.className = 'ho-thumb';
    if (this.itemHasPhoto(item)) {
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.onerror = () => { box.textContent = ''; box.innerHTML = ICONS.item; };
      img.src = String(item.img);
      box.appendChild(img);
    } else {
      // Shipped library markup, or a drawing rebuilt from its checked spec
      // by item-icon.js (RULE 15).
      box.innerHTML = this.getItemIcon(item);
    }
    return box;
  }

  // ---- the shopping list --------------------------------------------------
  //
  // Three ways off the list, and only one of them is buying:
  //
  //   the tick       bought - the panel's own update_stock call and quantity
  //                  rule, as the panel's shopping screen does it.
  //   the bin        NOT needed this time. The item is neither bought nor
  //                  deleted: it stays on its shelf, out of stock, and comes
  //                  back to the list by itself the next time it runs out
  //                  (items.shop_dismissed, which the database clears when
  //                  the item is restocked). For a few seconds the row offers
  //                  an undo, because no other screen puts an item back.
  //   the ⋮ menu     the same two, for everything on the list, each behind a
  //                  question asked inside the card. Not window.confirm: a
  //                  browser dialog in the companion app's webview is exactly
  //                  the kind of thing that silently does nothing (RULE 33b).
  //
  // Nothing is shown as done on the strength of a call returning. A bought
  // item must really have left the list when it is read again; a removed one
  // must be among the ids the backend says it changed (RULE 10).

  // The list as the backend has it now, or an exception. An answer with no
  // list in it is NOT an empty list: read as one, it would report every
  // ticked item as bought (RULE 10, RULE 31).
  async readShopList() {
    const res = await this._hass.callWS({
      type: 'home_organizer/get_data', path: [], shopping_mode: true,
    });
    if (!res || !Array.isArray(res.shopping_list)) throw new Error('no shopping list in the answer');
    return res.shopping_list;
  }

  async fetchShopping() {
    if (!this._hass) return;
    if (this.shopBusy) { this.shopAgain = true; return; }
    this.shopBusy = true;
    try {
      this.shopItems = await this.readShopList();
      this.shopError = null;
    } catch (e) {
      console.error('[Home Organizer] shopping card:', e);
      this.shopError = (e && e.message) ? e.message : String(e);
    }
    this.shopBusy = false;
    this.render();
    if (this.shopAgain) { this.shopAgain = false; await this.fetchShopping(); }
  }

  // Ticked: bought. Reported done only once the item has really left the list.
  async markBought(item) {
    const id = String(item.id);
    if (this.pendingIds.has(id) || this.bulkBusy) return;
    this.pendingIds.add(id);
    this.failedIds.delete(id);
    this.render();
    let gone = false;
    try {
      // The panel's own call, with the panel's own quantity rule.
      this.localData = { shopping_list: this.shopItems || [] };
      await this.submitShopStock(item.id);
      const list = await this.readShopList();
      this.shopItems = list;
      gone = !list.some(i => String(i.id) === id);
    } catch (e) {
      console.error('[Home Organizer] mark bought:', e);
      gone = false;
    }
    this.pendingIds.delete(id);
    if (!gone) this.failedIds.add(id);
    this.render();
    // Disabled while it waited, so focus left it: back, to try again.
    if (!gone) this.focusById('ho-tick', id);
  }

  // Off the list or back on it, for any number of ids. The answer is the set
  // of ids the backend really changed; a refusal or an error throws.
  async sendDismiss(ids, dismissed) {
    const changed = new Set();
    for (let i = 0; i < ids.length; i += DISMISS_MAX) {
      const res = await this._hass.callWS({
        type: DISMISS_TYPE, item_ids: ids.slice(i, i + DISMISS_MAX), dismissed,
      });
      if (!res || res.error || !Array.isArray(res.changed)) {
        throw new Error((res && res.error) || 'shopping_dismiss_failed');
      }
      res.changed.forEach(c => changed.add(String(c)));
    }
    return changed;
  }

  // The bin.
  async removeFromList(item) {
    const id = String(item.id);
    if (this.pendingIds.has(id) || this.bulkBusy) return;
    this.pendingIds.add(id);
    this.failedIds.delete(id);
    this.render();
    let gone = false;
    try {
      gone = (await this.sendDismiss([item.id], true)).has(id);
    } catch (e) {
      console.error('[Home Organizer] take off the list:', e);
    }
    this.pendingIds.delete(id);
    if (gone) {
      this.keepUndo(item, (this.shopItems || []).findIndex(i => String(i.id) === id));
      this.shopItems = (this.shopItems || []).filter(i => String(i.id) !== id);
    } else {
      this.failedIds.add(id);
    }
    this.render();
    this.focusById(gone ? 'ho-undo' : 'ho-bin', id);
    this.fetchShopping();
  }

  // index: where the item was in the list, so its undo row stays there
  // rather than jumping to the end of its group.
  keepUndo(item, index) {
    const id = String(item.id);
    this.dropUndo(id);
    const entry = { item, index: index >= 0 ? index : Infinity, timer: null, failed: false };
    entry.timer = setTimeout(() => {
      if (this.removedRows.get(id) === entry) { this.removedRows.delete(id); this.render(); }
    }, UNDO_MS);
    this.removedRows.set(id, entry);
  }

  dropUndo(id) {
    const entry = this.removedRows.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.removedRows.delete(id);
  }

  // The undo row's button: back on the list.
  async putBack(item) {
    const id = String(item.id);
    const entry = this.removedRows.get(id);
    if (!entry || this.pendingIds.has(id)) return;
    clearTimeout(entry.timer);
    entry.failed = false;
    this.pendingIds.add(id);
    this.render();
    let ok = false;
    try {
      await this.sendDismiss([item.id], false);
      ok = true;
    } catch (e) {
      console.error('[Home Organizer] put back on the list:', e);
    }
    this.pendingIds.delete(id);
    if (ok) {
      // Kept until the fresh list is in, so the row does not vanish and
      // come back; dropped then, whether or not the item is on it.
      await this.fetchShopping();
      this.dropUndo(id);
      this.render();
      this.focusById('ho-bin', id);
    } else {
      // Said, and offered again for as long as a fresh undo would be.
      this.keepUndo(item, entry.index);
      this.removedRows.get(id).failed = true;
      this.render();
      this.focusById('ho-undo', id);
    }
  }

  // ---- everything at once --------------------------------------------------

  // From the menu: the question for one of the two. Asked again, the same
  // question stays; the other one replaces it.
  askBulk(kind) {
    if (this.bulkBusy) return;
    this.confirming = kind;
    this.render();
    this.focusIn('.ho-confirm-no');
  }

  // ---- the ⋮ menu ----------------------------------------------------------
  //
  // Inside the card, under the header, so nothing outside the card is needed
  // to show it and no stacking order of Home Assistant's can hide it. The
  // card clips what overflows it, so while the menu is open the list is held
  // at least as tall as the menu reaches.

  toggleMenu() {
    if (this.menuOpen) this.closeMenu(true); else this.openMenu();
  }

  openMenu() {
    const els = this.els;
    if (!els || !els.menu || this.menuOpen || this.bulkBusy || els.menuWrap.hidden) return;
    this.menuOpen = true;
    els.menu.hidden = false;
    els.backdrop.hidden = false;
    els.menuBtn.setAttribute('aria-expanded', 'true');
    els.app.classList.add('menu-open');
    const reach = els.menu.getBoundingClientRect().bottom - els.body.getBoundingClientRect().top;
    if (reach > els.body.offsetHeight) els.body.style.minHeight = Math.ceil(reach) + 'px';
    // A tap anywhere else on the page closes it. composedPath, because this
    // listener sits on the document and the menu inside a shadow root.
    this.onOutside = (e) => {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (path.indexOf(this.host) === -1) this.closeMenu(false);
    };
    document.addEventListener('pointerdown', this.onOutside, true);
    this.focusEl(els.menuBuy);
  }

  closeMenu(refocus) {
    if (!this.menuOpen) return;
    const els = this.els;
    this.menuOpen = false;
    els.menu.hidden = true;
    els.backdrop.hidden = true;
    els.menuBtn.setAttribute('aria-expanded', 'false');
    els.app.classList.remove('menu-open');
    els.body.style.minHeight = '';
    if (this.onOutside) document.removeEventListener('pointerdown', this.onOutside, true);
    this.onOutside = null;
    if (refocus) this.focusEl(els.menuBtn);
  }

  // The keys a menu answers to: up and down move, Home and End jump, Escape
  // closes and gives focus back to ⋮.
  menuKey(e) {
    if (!this.menuOpen) return;
    const items = [this.els.menuBuy, this.els.menuRemove];
    const at = items.indexOf(this.shadowRoot && this.shadowRoot.activeElement);
    let to = -1;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.closeMenu(true); return; }
    if (e.key === 'ArrowDown') to = at < 0 ? 0 : (at + 1) % items.length;
    else if (e.key === 'ArrowUp') to = at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = items.length - 1;
    if (to < 0) return;
    e.preventDefault();
    this.focusEl(items[to]);
  }

  // Everything on the list at the moment the question is answered.
  async buyAll() {
    const items = (this.shopItems || []).slice();
    this.confirming = null;
    if (!items.length || this.bulkBusy) { this.render(); return; }
    this.bulkBusy = true;
    const keys = items.map(i => String(i.id));
    keys.forEach(k => { this.pendingIds.add(k); this.failedIds.delete(k); });
    this.render();
    // One at a time, as the panel approves a receipt: each is a write to the
    // same SQLite file, and eighteen at once only fight over it.
    this.localData = { shopping_list: items };
    for (const it of items) {
      try { await this.submitShopStock(it.id); } catch (e) { console.error('[Home Organizer] mark bought:', e); }
    }
    let still = null;
    try {
      const list = await this.readShopList();
      this.shopItems = list;
      still = new Set(list.map(i => String(i.id)));
    } catch (e) {
      console.error('[Home Organizer] mark bought:', e);
    }
    // Not read back is not done: every row stays and says so.
    keys.forEach(k => { this.pendingIds.delete(k); if (!still || still.has(k)) this.failedIds.add(k); });
    this.bulkBusy = false;
    this.render();
    // The answer button went with the question: focus to the header.
    this.focusIn(this.els.menuWrap.hidden ? '.ho-open' : '.ho-menu-btn');
  }

  async removeAll() {
    const items = (this.shopItems || []).slice();
    this.confirming = null;
    if (!items.length || this.bulkBusy) { this.render(); return; }
    this.bulkBusy = true;
    const keys = items.map(i => String(i.id));
    keys.forEach(k => { this.pendingIds.add(k); this.failedIds.delete(k); });
    this.render();
    let changed = new Set();
    try {
      changed = await this.sendDismiss(items.map(i => i.id), true);
    } catch (e) {
      console.error('[Home Organizer] take everything off the list:', e);
    }
    keys.forEach(k => { this.pendingIds.delete(k); if (!changed.has(k)) this.failedIds.add(k); });
    if (changed.size) {
      this.setBulkUndo(items.filter(i => changed.has(String(i.id))).map(i => i.id));
      this.shopItems = (this.shopItems || []).filter(i => !changed.has(String(i.id)));
    }
    this.bulkBusy = false;
    this.render();
    this.focusIn(changed.size ? '.ho-undo-bar .ho-undo' : '.ho-menu-btn');
    this.fetchShopping();
  }

  setBulkUndo(ids) {
    this.clearBulkUndo();
    const entry = { ids, timer: null, failed: false };
    entry.timer = setTimeout(() => {
      if (this.bulkUndo === entry) { this.bulkUndo = null; this.render(); }
    }, BULK_UNDO_MS);
    this.bulkUndo = entry;
  }

  clearBulkUndo() {
    if (this.bulkUndo) clearTimeout(this.bulkUndo.timer);
    this.bulkUndo = null;
  }

  async putBackAll() {
    const entry = this.bulkUndo;
    if (!entry || this.bulkBusy) return;
    clearTimeout(entry.timer);
    this.bulkBusy = true;
    entry.failed = false;
    this.render();
    let ok = false;
    try {
      await this.sendDismiss(entry.ids, false);
      ok = true;
    } catch (e) {
      console.error('[Home Organizer] put everything back:', e);
    }
    this.bulkBusy = false;
    if (ok) {
      this.clearBulkUndo();
      await this.fetchShopping();
      this.focusIn(this.els.menuWrap.hidden ? '.ho-open' : '.ho-menu-btn');
    } else {
      this.setBulkUndo(entry.ids);
      this.bulkUndo.failed = true;
      this.render();
      this.focusIn('.ho-undo-bar .ho-undo');
    }
  }

  // Focus after a redraw, so a keyboard user is not dropped onto the page.
  focusIn(selector) {
    this.focusEl(this.shadowRoot && this.shadowRoot.querySelector(selector));
  }

  // A button by its class and, for a row's, its item id - the id compared,
  // never put into a selector. With no id, the first one without an id.
  focusById(cls, id) {
    const root = this.shadowRoot;
    if (!root) return;
    this.focusEl([...root.querySelectorAll('.' + cls)].find(b => b.dataset.id === id));
  }

  focusEl(el) {
    if (el) { try { el.focus({ preventScroll: true }); } catch (e) { /* a courtesy */ } }
  }

  // ---- drawing the shopping card -------------------------------------------

  renderShopping(frag) {
    const items = this.shopItems;
    this.showListMenu(false);
    if (!Array.isArray(items)) {
      frag.appendChild(this.shopError
        ? this.message(this._t('error', 'Error') + ': ' + this.shopError, 'ho-error')
        : this.message(this._t('loading', 'Loading...')));
      return;
    }
    // An undo row stands for an item that has left the list. One that is
    // back on it - from here, from the assistant, from anywhere - is a row.
    const onList = new Set(items.map(i => String(i.id)));
    for (const id of [...this.removedRows.keys()]) {
      if (onList.has(id) && !this.pendingIds.has(id)) this.dropUndo(id);
    }
    const undo = [...this.removedRows.values()].sort((a, b) => a.index - b.index);
    const removed = undo.map(u => u.item);
    // Each undo row back where its item was.
    const merged = items.slice();
    undo.forEach(u => merged.splice(Math.min(u.index, merged.length), 0, u.item));
    if (!items.length) this.confirming = null;

    if (this.confirming) frag.appendChild(this.confirmBar(this.confirming));
    if (this.bulkUndo) frag.appendChild(this.bulkUndoBar());
    if (!items.length && !removed.length) {
      frag.appendChild(this.message(this._t('card_shop_empty', 'Nothing to buy.'), 'ho-calm'));
      return;
    }
    this.showListMenu(items.length > 0);
    if (items.length) this.els.count.textContent = String(items.length);

    const groups = {};
    merged.forEach(it => {
      const raw = String(it.category || '').trim() || 'Other';
      if (!groups[raw]) {
        groups[raw] = {
          raw,
          label: this._t('cat_' + raw.replace(/[^a-zA-Z0-9]+/g, '_'), raw),
          items: [],
        };
      }
      groups[raw].items.push(it);
    });
    const ordered = Object.values(groups)
      .sort((a, b) => a.label.localeCompare(b.label, this.localeTag()));

    const total = items.length + removed.length;
    let shown = 0;
    const limit = this.shopExpanded ? Infinity : SHOP_ROWS;
    const list = document.createElement('div');
    list.className = 'ho-list';
    for (const g of ordered) {
      if (shown >= limit) break;
      const head = document.createElement('div');
      head.className = 'ho-group';
      const emoji = document.createElement('span');
      emoji.className = 'ho-group-emoji';
      emoji.textContent = categoryEmoji(g.raw);
      const name = document.createElement('span');
      name.className = 'ho-group-name';
      name.textContent = g.label;
      const n = document.createElement('span');
      n.className = 'ho-badge';
      n.textContent = String(g.items.filter(it => !this.removedRows.has(String(it.id))).length);
      head.appendChild(emoji); head.appendChild(name); head.appendChild(n);
      list.appendChild(head);
      for (const it of g.items) {
        if (shown >= limit) break;
        list.appendChild(this.removedRows.has(String(it.id)) ? this.undoRow(it) : this.shopRow(it));
        shown += 1;
      }
    }
    frag.appendChild(list);

    if (total > SHOP_ROWS) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'ho-more';
      more.textContent = this.shopExpanded
        ? this._t('card_show_less', 'Show less')
        : this._t('card_show_more', 'Show {0} more')
          .replace('{0}', String(total - shown));
      more.onclick = () => { this.shopExpanded = !this.shopExpanded; this.render(); };
      frag.appendChild(more);
    }
  }

  // ⋮ is there only while there is something to act on, and waits while
  // everything is being written.
  showListMenu(on) {
    const els = this.els;
    if (!els || !els.menuWrap) return;
    if (!on || this.bulkBusy) this.closeMenu(false);
    els.menuWrap.hidden = !on;
    els.menuBtn.disabled = this.bulkBusy;
  }

  confirmBar(kind) {
    const buy = kind === 'buy';
    const bar = document.createElement('div');
    bar.className = 'ho-confirm' + (buy ? '' : ' remove');
    bar.setAttribute('role', 'group');
    const text = document.createElement('p');
    text.className = 'ho-confirm-text';
    text.textContent = buy
      ? this._t('card_shop_confirm_buy', 'Mark everything on the list as bought?')
      : this._t('card_shop_confirm_remove',
        'Take everything off the list? The items stay in the house and come back when they run out again.');
    bar.setAttribute('aria-label', text.textContent);
    const actions = document.createElement('span');
    actions.className = 'ho-confirm-actions';
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'ho-confirm-no';
    no.textContent = this._t('cancel', 'Cancel');
    no.onclick = () => {
      this.confirming = null;
      this.render();
      this.focusIn('.ho-menu-btn');
    };
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'ho-confirm-yes';
    yes.textContent = buy
      ? this._t('card_shop_yes_buy', 'Mark as bought')
      : this._t('card_shop_yes_remove', 'Take off');
    yes.onclick = () => (buy ? this.buyAll() : this.removeAll());
    actions.appendChild(no); actions.appendChild(yes);
    bar.appendChild(text); bar.appendChild(actions);
    return bar;
  }

  bulkUndoBar() {
    const entry = this.bulkUndo;
    const bar = document.createElement('div');
    bar.className = 'ho-undo-bar';
    bar.setAttribute('role', 'status');
    const text = document.createElement('span');
    if (entry.failed) {
      text.className = 'ho-error';
      text.textContent = this._t('card_mark_failed', 'Not updated - try again.');
    } else {
      text.textContent = this._t('card_shop_removed_n', 'Taken off the list: {0}')
        .replace('{0}', String(entry.ids.length));
    }
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'ho-undo';
    undo.disabled = this.bulkBusy;
    undo.textContent = this._t('card_shop_undo', 'Undo');
    undo.onclick = () => this.putBackAll();
    bar.appendChild(text); bar.appendChild(undo);
    return bar;
  }

  shopRow(it) {
    const id = String(it.id);
    const busy = this.pendingIds.has(id);
    const failed = this.failedIds.has(id);
    const row = document.createElement('div');
    row.className = 'ho-row' + (busy ? ' busy' : '') + (failed ? ' failed' : '');
    row.appendChild(this.itemThumb(it));

    const text = document.createElement('span');
    text.className = 'ho-row-text';
    const nm = document.createElement('span');
    nm.className = 'ho-row-name';
    nm.textContent = it.name || '';
    text.appendChild(nm);
    const sub = document.createElement('span');
    sub.className = 'ho-row-sub';
    if (failed) {
      sub.classList.add('ho-error');
      sub.textContent = this._t('card_mark_failed', 'Not updated - try again.');
    } else {
      const parts = [];
      const qty = Number(it.order_qty) || 1;
      if (qty > 1) parts.push('×' + qty);
      const uval = String(it.unit_value || '').trim();
      const unit = it.unit && it.unit !== 'Units' ? this._t('unit_' + it.unit, it.unit) : '';
      if (uval || unit) parts.push([uval, unit].filter(Boolean).join(' '));
      const subCat = String(it.sub_category || '').trim();
      if (subCat && subCat !== 'General') {
        parts.push(this._t('sub_' + subCat.replace(/[^a-zA-Z0-9]+/g, '_'), subCat));
      }
      sub.textContent = parts.join(' · ');
    }
    if (sub.textContent) text.appendChild(sub);
    row.appendChild(text);

    // The bin sits on the inside and the tick stays at the end of the row,
    // where it has always been: the action done most keeps its place.
    const bin = document.createElement('button');
    bin.type = 'button';
    bin.className = 'ho-bin';
    bin.dataset.id = id;
    bin.disabled = busy || this.bulkBusy;
    const binLabel = this._t('card_shop_remove', 'Take off the list');
    bin.title = binLabel;
    bin.setAttribute('aria-label', binLabel + ': ' + (it.name || ''));
    bin.innerHTML = ICONS.delete;
    bin.onclick = (e) => { e.stopPropagation(); this.removeFromList(it); };
    row.appendChild(bin);

    const tick = document.createElement('button');
    tick.type = 'button';
    tick.className = 'ho-tick';
    tick.dataset.id = id;
    tick.disabled = busy || this.bulkBusy;
    const label = this._t('card_mark_bought', 'Bought');
    tick.title = label;
    tick.setAttribute('aria-label', label + ': ' + (it.name || ''));
    tick.innerHTML = ICONS.check;
    tick.onclick = (e) => { e.stopPropagation(); this.markBought(it); };
    row.appendChild(tick);
    return row;
  }

  // Where a removed item was, for a few seconds: what happened, and undo.
  undoRow(it) {
    const id = String(it.id);
    const entry = this.removedRows.get(id);
    const busy = this.pendingIds.has(id);
    const row = document.createElement('div');
    row.className = 'ho-row removed' + (busy ? ' busy' : '');
    row.appendChild(this.itemThumb(it));
    const text = document.createElement('span');
    text.className = 'ho-row-text';
    const nm = document.createElement('span');
    nm.className = 'ho-row-name';
    nm.textContent = it.name || '';
    const sub = document.createElement('span');
    sub.className = 'ho-row-sub';
    if (entry && entry.failed) {
      sub.classList.add('ho-error');
      sub.textContent = this._t('card_mark_failed', 'Not updated - try again.');
    } else {
      sub.textContent = this._t('card_shop_removed', 'Taken off the list');
    }
    text.appendChild(nm); text.appendChild(sub);
    row.appendChild(text);
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'ho-undo';
    undo.dataset.id = id;
    undo.disabled = busy;
    const undoLabel = this._t('card_shop_undo', 'Undo');
    undo.textContent = undoLabel;
    undo.setAttribute('aria-label', undoLabel + ': ' + (it.name || ''));
    undo.onclick = (e) => { e.stopPropagation(); this.putBack(it); };
    row.appendChild(undo);
    return row;
  }

  // ---- where is it? -------------------------------------------------------

  buildSearchBox() {
    const wrap = document.createElement('div');
    wrap.className = 'ho-search';
    const icon = document.createElement('span');
    icon.className = 'ho-search-icon';
    icon.innerHTML = ICONS.search;
    const input = document.createElement('input');
    input.type = 'search';
    input.className = 'ho-search-input';
    input.autocomplete = 'off';
    input.enterKeyHint = 'search';
    input.oninput = () => {
      this.searchText = input.value.trim();
      if (this.searchTimer) clearTimeout(this.searchTimer);
      if (this.searchText.length < SEARCH_MIN_CHARS) {
        this.searchSeq += 1;
        this.searchItems = null;
        this.searchBusy = false;
        this.searchFailed = false;
        this.renderSearchResults();
        return;
      }
      this.searchTimer = setTimeout(() => this.runSearch(), SEARCH_DELAY_MS);
    };
    // Typing inside a card must not trigger Home Assistant's own shortcuts.
    input.onkeydown = (e) => e.stopPropagation();
    wrap.appendChild(icon);
    wrap.appendChild(input);
    const results = document.createElement('div');
    results.className = 'ho-results';
    this.els.body.appendChild(wrap);
    this.els.body.appendChild(results);
    this.els.search = input;
    this.els.results = results;
  }

  async runSearch() {
    if (!this._hass) return;
    const q = this.searchText;
    if (q.length < SEARCH_MIN_CHARS) return;
    const seq = ++this.searchSeq;
    this.searchBusy = true;
    this.renderSearchResults();
    let items = [];
    let failed = false;
    try {
      const res = await this._hass.callWS({
        type: 'home_organizer/get_data', path: [], search_query: q,
      });
      items = Array.isArray(res && res.items) ? res.items : [];
    } catch (e) {
      console.error('[Home Organizer] search card:', e);
      failed = true;
    }
    // An older answer arriving after a newer question is dropped.
    if (seq !== this.searchSeq) return;
    this.searchBusy = false;
    this.searchItems = failed ? null : items;
    this.searchFailed = failed;
    this.renderSearchResults();
  }

  renderSearchResults() {
    const box = this.els.results;
    if (!box) return;
    const frag = document.createDocumentFragment();
    const q = this.searchText;
    if (q.length < SEARCH_MIN_CHARS) {
      // Nothing typed yet: the box alone says what to do.
    } else if (this.searchBusy && !Array.isArray(this.searchItems)) {
      frag.appendChild(this.message(this._t('loading', 'Loading...')));
    } else if (this.searchFailed) {
      frag.appendChild(this.message(this._t('error', 'Error'), 'ho-error'));
    } else if (Array.isArray(this.searchItems) && !this.searchItems.length) {
      frag.appendChild(this.message(this._t('card_search_none', 'Not found in the house.')));
    } else if (Array.isArray(this.searchItems)) {
      const list = document.createElement('div');
      list.className = 'ho-list';
      this.searchItems.slice(0, SEARCH_ROWS).forEach(it => {
        const row = document.createElement('div');
        row.className = 'ho-row' + (Number(it.qty) === 0 ? ' out' : '');
        row.appendChild(this.itemThumb(it));
        const text = document.createElement('span');
        text.className = 'ho-row-text';
        const nm = document.createElement('span');
        nm.className = 'ho-row-name';
        nm.textContent = it.name || '';
        const loc = document.createElement('span');
        loc.className = 'ho-row-sub';
        const where = [this.cleanLocation(it.location, ' > ')];
        if (it.box_id && it.box_label) where.push(String(it.box_label));
        loc.textContent = where.filter(Boolean).join(' · ');
        text.appendChild(nm);
        if (loc.textContent) text.appendChild(loc);
        const qty = document.createElement('span');
        qty.className = 'ho-qty';
        qty.textContent = String(Number(it.qty) || 0);
        row.appendChild(text); row.appendChild(qty);
        list.appendChild(row);
      });
      frag.appendChild(list);
    }
    box.replaceChildren(frag);
  }
}

export function createCardController(kind, host) {
  return new CardController(kind, host);
}
