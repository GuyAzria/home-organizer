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
// [ADDED v2026.12.27 | 2026-12-13] Purpose: put a Home Organizer card on a
//   Home Assistant dashboard from the gear menu.
//
//   The user picks a card, a dashboard and a view, and presses Add. The card
//   itself is drawn by cards/ho-cards-impl.js; this screen only writes one
//   line - { type: "custom:home-organizer-...-card" } - into the dashboard.
//
//   A DASHBOARD IS THE USER'S DATA. It is written the way Home Assistant's
//   own editor writes it: read fresh, add one card to one view, save the
//   whole configuration back, read it again to see that the card is there.
//   Nothing else in it is touched, and a dashboard this screen cannot change
//   safely is never written (RULE 5, RULE 31):
//
//     - a dashboard Home Assistant generates by itself. It has no stored
//       configuration, and saving one would replace every card it shows
//       with this one. The user is told to take control of it first.
//     - a dashboard written in YAML. Home Assistant cannot save it at all.
//     - a view built by a strategy, or a panel view, which holds one card.
//     - a view that moved or vanished between choosing it and pressing Add.
//
//   PERMISSION IS HOME ASSISTANT'S. lovelace/config/save is an admin-only
//   command and Home Assistant refuses it for anyone else; this screen says
//   so up front rather than letting the button fail, and does not try to
//   work around it (RULE 12). "Added" is shown only after the card has been
//   read back from the saved dashboard (RULE 10).

import { ICONS } from '../organizer-icon.js?v=10.11.123';
import { CARD_CATALOG, cardByKind, cardType } from '../cards/card-catalog.js?v=10.11.123';

// ---------------------------------------------------------------------------
// The dashboard arithmetic. Pure functions, exported so they are tested on
// their own: none of them touches the page, the connection or its argument.
// ---------------------------------------------------------------------------

// A view as the user chose it. The path when it has one - a path survives a
// view being moved - and otherwise its position and title together, so a
// different view that slid into the same position is not mistaken for it.
export function viewKey(view, index) {
  const path = view && typeof view.path === 'string' ? view.path.trim() : '';
  if (path) return 'p:' + path;
  const title = view && typeof view.title === 'string' ? view.title : '';
  return 'i:' + index + ':' + title;
}

function findView(views, key) {
  if (!Array.isArray(views) || typeof key !== 'string') return -1;
  for (let i = 0; i < views.length; i++) {
    if (viewKey(views[i], i) === key) return i;
  }
  return -1;
}

// Why a view cannot take a card, or '' when it can.
export function viewProblem(view) {
  if (!view || typeof view !== 'object') return 'no_view';
  if (view.strategy) return 'view_strategy';
  if (view.type === 'panel') return 'panel_view';
  return '';
}

// Why a whole dashboard cannot take a card, or '' when it can.
export function dashboardProblem(config) {
  if (!config || typeof config !== 'object') return 'auto';
  if (config.strategy) return 'auto';
  if (!Array.isArray(config.views) || !config.views.length) return 'no_views';
  return '';
}

// The views a card can go into, in the order the dashboard shows them.
export function usableViews(config) {
  if (dashboardProblem(config)) return [];
  const out = [];
  config.views.forEach((v, i) => {
    if (viewProblem(v)) return;
    const path = typeof v.path === 'string' ? v.path.trim() : '';
    out.push({ index: i, key: viewKey(v, i), path,
               title: (typeof v.title === 'string' && v.title.trim()) || path || '' });
  });
  return out;
}

// How many cards of this type a view holds, top level only - which is where
// this screen puts them.
export function countCardsInView(config, key, type) {
  if (dashboardProblem(config)) return 0;
  const i = findView(config.views, key);
  if (i < 0) return 0;
  const v = config.views[i];
  const lists = v.type === 'sections'
    ? (Array.isArray(v.sections) ? v.sections : []).map(s => (s && s.cards) || [])
    : [v.cards || []];
  let n = 0;
  lists.forEach(list => {
    (Array.isArray(list) ? list : []).forEach(c => { if (c && c.type === type) n += 1; });
  });
  return n;
}

// The configuration with one card added to one view - a NEW object; the one
// passed in is left exactly as it was. { ok: true, config } or
// { ok: false, reason }.
export function addCardToLovelaceConfig(config, key, card) {
  const problem = dashboardProblem(config);
  if (problem) return { ok: false, reason: problem };
  if (!card || typeof card !== 'object' || typeof card.type !== 'string') {
    return { ok: false, reason: 'bad_card' };
  }
  let copy;
  try {
    copy = JSON.parse(JSON.stringify(config));
  } catch (e) {
    return { ok: false, reason: 'bad_config' };
  }
  const i = findView(copy.views, key);
  if (i < 0) return { ok: false, reason: 'no_view' };
  const view = copy.views[i];
  const vp = viewProblem(view);
  if (vp) return { ok: false, reason: vp };
  const entry = JSON.parse(JSON.stringify(card));
  if (view.type === 'sections') {
    // A section of its own: a card dropped into somebody's existing section
    // would rearrange a layout they built by hand.
    if (!Array.isArray(view.sections)) view.sections = [];
    view.sections.push({ type: 'grid', cards: [entry] });
  } else {
    if (!Array.isArray(view.cards)) view.cards = [];
    view.cards.push(entry);
  }
  return { ok: true, config: copy };
}

// Where Home Assistant shows a view.
export function viewUrl(urlPath, view) {
  const base = '/' + (urlPath || 'lovelace');
  if (!view) return base;
  return base + '/' + encodeURIComponent(view.path || String(view.index));
}

// ---------------------------------------------------------------------------
// The screen.
// ---------------------------------------------------------------------------
export const CardsMixin = (Base) => class extends Base {

  cardsIsAdmin() {
    return !!(this._hass && this._hass.user && this._hass.user.is_admin);
  }

  openCardsScreen() {
    const menu = this.shadowRoot.getElementById('setup-dropdown-menu');
    if (menu) menu.classList.remove('show');
    this.cardsUi = {
      kind: CARD_CATALOG[0].kind,
      dashboards: null,      // null while loading, then the list
      hiddenYaml: false,
      dashKey: '',           // '' is the default dashboard
      config: null,
      views: [],
      hiddenViews: false,
      viewKey: '',
      state: 'loading',      // loading | ready | auto | no_views | failed
      busy: false,
      status: null,          // { ok, text }
      added: null,           // { urlPath, view } once a card is in
      listFailed: false,
    };
    this.cardsPreview = null;
    this.renderCardsScreen();
    this.loadCardDashboards();
  }

  closeCardsScreen() {
    const old = this.shadowRoot.getElementById('cards-modal');
    if (old) old.remove();
    this.cardsUi = null;
    this.cardsPreview = null;
  }

  // ---- reading the dashboards ---------------------------------------------

  async loadCardDashboards() {
    const ui = this.cardsUi;
    if (!ui) return;
    const list = [];
    // The default dashboard is not in lovelace/dashboards/list. Its mode is on
    // its panel: "yaml" there means Home Assistant cannot save it.
    const defMode = this._hass && this._hass.panels && this._hass.panels.lovelace
      && this._hass.panels.lovelace.config && this._hass.panels.lovelace.config.mode;
    if (defMode === 'yaml') ui.hiddenYaml = true;
    else list.push({ key: '', urlPath: null,
                     title: this._t('cards_default_dashboard', 'Overview') });
    try {
      const res = await this._hass.callWS({ type: 'lovelace/dashboards/list' });
      const panels = (this._hass && this._hass.panels) || {};
      (Array.isArray(res) ? res : []).forEach(d => {
        if (!d || typeof d.url_path !== 'string' || !d.url_path) return;
        // The list returns each dashboard's own configuration, so `mode` is
        // there only when it was stored; the dashboard's panel always says.
        const panel = panels[d.url_path];
        const mode = d.mode || (panel && panel.config && panel.config.mode);
        if (mode === 'yaml') { ui.hiddenYaml = true; return; }
        list.push({ key: d.url_path, urlPath: d.url_path,
                    title: (typeof d.title === 'string' && d.title) || d.url_path });
      });
    } catch (e) {
      // The default dashboard is still offered; the others could not be read.
      console.error('[Home Organizer] dashboards list:', e);
      ui.listFailed = true;
    }
    if (this.cardsUi !== ui) return;
    ui.dashboards = list;
    ui.dashKey = list.length ? list[0].key : '';
    if (list.length) await this.loadCardViews();
    else { ui.state = 'failed'; this.renderCardsScreen(); }
  }

  // One read of one dashboard. Rejects with Home Assistant's error, whose
  // code says whether the dashboard has no stored configuration at all.
  readLovelaceConfig(urlPath) {
    return this._hass.callWS({ type: 'lovelace/config', url_path: urlPath, force: true });
  }

  async loadCardViews() {
    const ui = this.cardsUi;
    if (!ui) return;
    const dash = (ui.dashboards || []).find(d => d.key === ui.dashKey);
    ui.state = 'loading';
    ui.config = null;
    ui.views = [];
    ui.viewKey = '';
    ui.hiddenViews = false;
    this.renderCardsScreen();
    let config = null;
    let state = 'ready';
    try {
      config = await this.readLovelaceConfig(dash ? dash.urlPath : null);
    } catch (e) {
      state = (e && e.code === 'config_not_found') ? 'auto' : 'failed';
    }
    if (this.cardsUi !== ui) return;
    if (state === 'ready') {
      const problem = dashboardProblem(config);
      if (problem) state = problem;
    }
    ui.config = state === 'ready' ? config : null;
    ui.views = state === 'ready' ? usableViews(config) : [];
    ui.hiddenViews = state === 'ready' && ui.views.length < config.views.length;
    if (state === 'ready' && !ui.views.length) state = 'no_views';
    ui.viewKey = ui.views.length ? ui.views[0].key : '';
    ui.state = state;
    this.renderCardsScreen();
  }

  // ---- adding -------------------------------------------------------------

  cardsReason(reason) {
    if (reason === 'auto') {
      return this._t('cards_auto', 'Home Assistant builds this dashboard by itself. Open it, edit it and take control, then add the card here.');
    }
    if (reason === 'no_views' || reason === 'view_strategy' || reason === 'panel_view') {
      return this._t('cards_no_views', 'This dashboard has no view that can take another card.');
    }
    if (reason === 'no_view') {
      return this._t('cards_view_changed', 'The dashboard changed in the meantime. Choose the view again.');
    }
    return this._t('cards_failed', 'The card was not added.');
  }

  async addSelectedCard() {
    const ui = this.cardsUi;
    if (!ui || ui.busy || ui.state !== 'ready') return;
    // Home Assistant refuses the save for anyone else anyway; this only
    // spares the user a button that cannot work.
    if (!this.cardsIsAdmin()) {
      ui.status = { ok: false, text: this._t('cards_admin_only', 'Only a Home Assistant administrator can change a dashboard.') };
      this.renderCardsScreen();
      return;
    }
    const dash = (ui.dashboards || []).find(d => d.key === ui.dashKey);
    const view = ui.views.find(v => v.key === ui.viewKey);
    const entry = cardByKind(ui.kind);
    if (!dash || !view || !entry) return;
    const urlPath = dash.urlPath;
    const card = { type: cardType(entry) };

    ui.busy = true;
    ui.status = null;
    ui.added = null;
    this.renderCardsScreen();
    try {
      // Read again: the copy on this screen may be minutes old, and saving it
      // would undo whatever was changed on the dashboard since.
      let fresh = null;
      try {
        fresh = await this.readLovelaceConfig(urlPath);
      } catch (e) {
        if (e && e.code === 'config_not_found') {
          ui.status = { ok: false, text: this.cardsReason('auto') };
          return;
        }
        throw e;
      }
      const result = addCardToLovelaceConfig(fresh, view.key, card);
      if (!result.ok) {
        ui.status = { ok: false, text: this.cardsReason(result.reason) };
        return;
      }
      const before = countCardsInView(fresh, view.key, card.type);
      await this._hass.callWS({ type: 'lovelace/config/save', url_path: urlPath,
                                config: result.config });
      const after = await this.readLovelaceConfig(urlPath);
      if (countCardsInView(after, view.key, card.type) === before + 1) {
        const i = findView(after.views, view.key);
        ui.added = { urlPath, view: { index: i, path: view.path } };
        ui.status = { ok: true, text: this._t('cards_added', 'Added. The card updates by itself.') };
        ui.config = after;
      } else {
        ui.status = { ok: false, text: this.cardsReason('') };
      }
    } catch (e) {
      console.error('[Home Organizer] add card:', e);
      const code = (e && (e.code || e.message)) ? String(e.code || e.message) : '';
      ui.status = { ok: false,
                    text: (code === 'unauthorized')
                      ? this._t('cards_admin_only', 'Only a Home Assistant administrator can change a dashboard.')
                      : this.cardsReason('') + (code ? ' (' + code + ')' : '') };
    } finally {
      ui.busy = false;
      if (this.cardsUi === ui) this.renderCardsScreen();
    }
  }

  openAddedDashboard() {
    const ui = this.cardsUi;
    if (!ui || !ui.added) return;
    const url = viewUrl(ui.added.urlPath, ui.added.view);
    this.closeCardsScreen();
    try {
      window.history.pushState(null, '', url);
      window.dispatchEvent(new CustomEvent('location-changed', { detail: { replace: false } }));
    } catch (e) {
      window.location.assign(url);
    }
  }

  // ---- drawing ------------------------------------------------------------
  //
  // Rebuilt on every change, like the categories screen, keeping its scroll
  // position. The preview card is the one element carried across, so it is
  // never built twice; being moved, it reads its data once more, as a card
  // does when Home Assistant brings its view back on screen.
  renderCardsScreen() {
    const ui = this.cardsUi;
    if (!ui) return;
    const prev = this.shadowRoot.getElementById('cards-modal');
    const keptScroll = prev ? (prev.querySelector('.modal-content') || {}).scrollTop || 0 : 0;
    if (prev) prev.remove();

    const ov = document.createElement('div');
    ov.id = 'cards-modal';
    ov.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;'
      + 'background:rgba(0,0,0,.85);z-index:3500;display:flex;'
      + 'align-items:center;justify-content:center;padding:15px;box-sizing:border-box;';
    ov.onclick = (e) => { if (e.target === ov) this.closeCardsScreen(); };

    const box = document.createElement('div');
    box.className = 'modal-content';
    box.style.cssText = 'text-align:start;max-width:680px;width:100%;';

    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:8px;'
      + 'font-size:16px;font-weight:bold;color:var(--primary);';
    const hi = document.createElement('span');
    hi.style.cssText = 'display:inline-flex;width:22px;height:22px;';
    hi.innerHTML = ICONS.dashboard;
    const ht = document.createElement('span');
    ht.textContent = this._t('cards_title', 'Dashboard cards');
    head.appendChild(hi); head.appendChild(ht);
    box.appendChild(head);

    box.appendChild(this.cardsNote(this._t('cards_intro',
      'Put Home Organizer on a Home Assistant dashboard. Every card updates by itself when something changes in the house.')));

    if (!this.cardsIsAdmin()) {
      box.appendChild(this.cardsNote(this._t('cards_admin_only',
        'Only a Home Assistant administrator can change a dashboard.'), 'warn'));
    }
    // The settings screen can be newer than the running integration: HACS
    // replaces the files at once, and the cards are registered at start-up.
    if (CARD_CATALOG.some(c => !customElements.get(c.tag))) {
      box.appendChild(this.cardsNote(this._t('cards_restart',
        'Restart Home Assistant once so that the cards can be shown.'), 'warn'));
    }

    // What, then where, then how it will look: the two choices the button
    // needs come before the preview, which can be tall.
    box.appendChild(this.cardsKindPicker(ui));
    box.appendChild(this.cardsWherePicker(ui));
    const preview = this.cardsPreviewBox(ui);
    if (preview) box.appendChild(preview);

    // Pinned to the bottom of the window, so Add is in reach on a phone
    // without scrolling past six cards and a preview to find it (RULE 36).
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;flex:0 0 auto;'
      + 'position:sticky;bottom:-20px;z-index:1;margin:0 -20px -20px;'
      + 'padding:12px 20px 20px;background:var(--bg-card);'
      + 'border-top:1px solid var(--border-light);';
    // The outcome sits in the pinned bar, beside the button that caused it.
    if (ui.status) {
      const note = this.cardsNote(ui.status.text, ui.status.ok ? 'ok' : 'error');
      note.style.flex = '1 1 100%';
      actions.appendChild(note);
    }
    const canAdd = ui.state === 'ready' && !ui.busy && !!ui.viewKey && this.cardsIsAdmin();
    const add = this.cardsButton(
      ui.busy ? this._t('loading', 'Loading...') : this._t('cards_add', 'Add to dashboard'),
      () => this.addSelectedCard(), true);
    add.disabled = !canAdd;
    if (!canAdd) add.style.opacity = '.5';
    actions.appendChild(add);
    if (ui.added) {
      actions.appendChild(this.cardsButton(
        this._t('cards_open_dashboard', 'Open the dashboard'),
        () => this.openAddedDashboard(), false));
    }
    actions.appendChild(this.cardsButton(this._t('close', 'Close'),
      () => this.closeCardsScreen(), false));
    box.appendChild(actions);

    ov.appendChild(box);
    this.mountOverlay(ov);
    if (keptScroll) box.scrollTop = keptScroll;
  }

  cardsNote(text, tone) {
    const n = document.createElement('div');
    const colour = tone === 'error' ? 'var(--danger)'
      : tone === 'ok' ? 'var(--success)'
      : tone === 'warn' ? 'var(--text-main)' : 'var(--text-sub)';
    n.style.cssText = 'font-size:13px;line-height:1.45;color:' + colour + ';'
      + (tone === 'warn' || tone === 'error' || tone === 'ok'
        ? 'padding:8px 12px;border-radius:8px;border:1px solid var(--border-light);'
          + 'background:var(--bg-input-edit);' : '');
    if (tone === 'ok' || tone === 'error') n.setAttribute('role', 'status');
    n.textContent = text;
    return n;
  }

  cardsButton(label, onClick, primary) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'action-btn';
    b.style.cssText = 'flex:1 1 120px;width:auto;min-height:44px;height:auto;'
      + 'padding:8px 14px;font-weight:600;'
      + (primary ? 'background:var(--primary);color:#fff;border-color:var(--primary);' : '');
    b.textContent = label;
    b.onclick = onClick;
    return b;
  }

  // Six cards, each a button with its icon, its name and one line on what it
  // shows. A grid that is one column on a phone and two or three wider.
  cardsKindPicker(ui) {
    const grid = document.createElement('div');
    grid.setAttribute('role', 'radiogroup');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:8px;';
    CARD_CATALOG.forEach(c => {
      const on = c.kind === ui.kind;
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.style.cssText = 'display:flex;align-items:flex-start;gap:10px;text-align:start;'
        + 'min-height:64px;padding:10px 12px;border-radius:12px;cursor:pointer;'
        + 'font:inherit;color:var(--text-main);'
        + 'border:2px solid ' + (on ? 'var(--primary)' : 'var(--border-light)') + ';'
        + 'background:' + (on ? 'var(--bg-card-hover)' : 'var(--bg-input-edit)') + ';';
      const ic = document.createElement('span');
      ic.style.cssText = 'flex:0 0 auto;display:inline-flex;width:24px;height:24px;color:var(--primary);fill:var(--primary);';
      ic.innerHTML = ICONS[c.icon] || ICONS.item;
      const tx = document.createElement('span');
      tx.style.cssText = 'display:flex;flex-direction:column;gap:3px;min-width:0;';
      const nm = document.createElement('span');
      nm.style.cssText = 'font-size:14px;font-weight:600;';
      nm.textContent = this._t(c.nameKey, c.name);
      const ds = document.createElement('span');
      ds.style.cssText = 'font-size:12px;color:var(--text-sub);line-height:1.35;';
      ds.textContent = this._t(c.descKey, c.desc);
      tx.appendChild(nm); tx.appendChild(ds);
      b.appendChild(ic); b.appendChild(tx);
      b.onclick = () => {
        if (ui.kind === c.kind) return;
        ui.kind = c.kind;
        ui.status = null;
        ui.added = null;
        this.renderCardsScreen();
      };
      grid.appendChild(b);
    });
    return grid;
  }

  // The real card, live, when the cards are installed - nothing to imagine.
  cardsPreviewBox(ui) {
    const entry = cardByKind(ui.kind);
    if (!entry || !customElements.get(entry.tag)) return null;
    if (!this.cardsPreview || this.cardsPreview.kind !== ui.kind) {
      const el = document.createElement(entry.tag);
      try {
        el.setConfig({ type: cardType(entry) });
        el.hass = this._hass;
      } catch (e) {
        console.error('[Home Organizer] card preview:', e);
        return null;
      }
      this.cardsPreview = { kind: ui.kind, el };
    }
    // flex: none - an overflowing child of the window's flex column may
    // otherwise be squeezed to nothing, which is how this first rendered.
    const wrap = document.createElement('div');
    wrap.style.cssText = 'flex:0 0 auto;border:1px dashed var(--border-light);border-radius:14px;'
      + 'padding:10px;background:var(--bg-body);max-height:min(420px,50vh);overflow:auto;';
    wrap.appendChild(this.cardsPreview.el);
    return wrap;
  }

  cardsWherePicker(ui) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;';

    const field = (label, control) => {
      const f = document.createElement('label');
      f.style.cssText = 'flex:1 1 220px;display:flex;flex-direction:column;gap:5px;min-width:0;'
        + 'font-size:12px;color:var(--text-sub);';
      const l = document.createElement('span');
      l.textContent = label;
      f.appendChild(l); f.appendChild(control);
      return f;
    };
    const select = () => {
      const s = document.createElement('select');
      s.className = 'move-select';
      s.style.cssText = 'min-height:44px;font-size:15px;width:100%;';
      return s;
    };

    const dashSel = select();
    (ui.dashboards || []).forEach(d => {
      const o = document.createElement('option');
      o.value = d.key;
      o.textContent = d.title;
      if (d.key === ui.dashKey) o.selected = true;
      dashSel.appendChild(o);
    });
    dashSel.disabled = !ui.dashboards || ui.busy;
    dashSel.onchange = () => {
      ui.dashKey = dashSel.value;
      ui.status = null;
      ui.added = null;
      this.loadCardViews();
    };
    wrap.appendChild(field(this._t('cards_dashboard', 'Dashboard'), dashSel));

    const viewSel = select();
    ui.views.forEach(v => {
      const o = document.createElement('option');
      o.value = v.key;
      o.textContent = v.title || String(v.index + 1);
      if (v.key === ui.viewKey) o.selected = true;
      viewSel.appendChild(o);
    });
    viewSel.disabled = ui.state !== 'ready' || ui.busy;
    viewSel.onchange = () => {
      ui.viewKey = viewSel.value;
      ui.status = null;
      ui.added = null;
      this.renderCardsScreen();
    };
    wrap.appendChild(field(this._t('cards_view', 'View'), viewSel));

    const notes = document.createElement('div');
    notes.style.cssText = 'flex:1 1 100%;display:flex;flex-direction:column;gap:6px;';
    if (ui.state === 'loading') {
      notes.appendChild(this.cardsNote(this._t('loading', 'Loading...')));
    } else if (ui.state === 'auto' || ui.state === 'no_views') {
      notes.appendChild(this.cardsNote(this.cardsReason(ui.state), 'warn'));
    } else if (ui.state === 'failed') {
      notes.appendChild(this.cardsNote(this._t('cards_load_failed',
        'The dashboards could not be read.'), 'error'));
    }
    if (ui.listFailed) {
      notes.appendChild(this.cardsNote(this._t('cards_load_failed',
        'The dashboards could not be read.'), 'error'));
    }
    if (ui.hiddenYaml) {
      notes.appendChild(this.cardsNote(this._t('cards_yaml',
        'Dashboards written in YAML are not listed: they can only be changed in their file.')));
    }
    if (ui.hiddenViews) {
      notes.appendChild(this.cardsNote(this._t('cards_hidden_views',
        'Views that cannot take another card are not listed.')));
    }
    if (notes.childNodes.length) wrap.appendChild(notes);
    return wrap;
  }
};
