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
//   cards - the entry module.
//
//   __init__.py hands this file to frontend.add_extra_js_url, so Home
//   Assistant loads it on EVERY page of its frontend, for every user, whether
//   or not a dashboard holds one of these cards. That is why it is small: the
//   drawing code and the panel modules it reuses are imported the first time
//   a card is actually put on screen, and never on a page without one.
//
//   HOME ASSISTANT'S CARD PICKER. Each card has an entry in
//   window.customCards, so "Add card" in a dashboard's edit mode lists it
//   beside the built-in cards, with a live preview. The picker reads an
//   entry's name and description at the moment it opens, so they are getters
//   that translate at that moment, from the table card-i18n.js holds.
//
//   That table has to be there BEFORE the picker opens, so it is fetched in
//   the background once the page is idle - but only when the user's language
//   is not English, English being the defaults the catalog already carries.
//   The fetch is cached from one page load to the next (see card-i18n.js), so
//   in practice it costs a request after each restart of Home Assistant. If
//   the picker still opens first, it shows English that once and starts the
//   fetch, and the next opening is translated.
//
//   Every name says "Home Organizer": Home Assistant has a built-in shopping
//   list card, and two cards called "Shopping list" side by side in the
//   picker cannot be told apart.
//
//   NO SETTINGS. A card's whole configuration is its type. Without an editor
//   Home Assistant's card dialog says the visual editor is not supported,
//   which reads like a fault, so getConfigForm returns a form whose only line
//   says there is nothing to set.
//
//   setConfig never throws. A card whose element exists but rejects its
//   configuration is a red box on someone's dashboard; these cards need
//   nothing in their configuration beyond the type Home Assistant set.

import { CARD_CATALOG } from './card-catalog.js?v=10.11.123';
import { setAssetStamp, loadTranslationTable, loadedTranslationTable,
         pickLanguage, mayNeedTranslations, translate } from './card-i18n.js?v=10.11.123';

// The ?v= Home Assistant was given at start-up, for every file the cards fetch.
setAssetStamp(new URL(import.meta.url).searchParams.get('v'));

// Home Assistant writes the user's language on <html lang> (translations-mixin).
const haLanguage = () => document.documentElement.lang;

// A text in the user's language if the table is already here, else the
// English default - and then the table is fetched, for the next reader.
function cardText(key, fallback, ...args) {
  const table = loadedTranslationTable();
  if (!table && mayNeedTranslations(haLanguage())) loadTranslationTable();
  const lang = table ? pickLanguage(haLanguage(), table.langs) : 'en';
  return translate(table, lang, key, fallback, ...args);
}

let implPromise = null;

// One import for every card on the page. A failure is not cached: the next
// card to connect tries again, so one dropped request on a flaky connection
// does not leave the dashboard without cards until a reload.
function loadImplementation() {
  if (!implPromise) {
    implPromise = import('./ho-cards-impl.js?v=10.11.123').catch(err => {
      implPromise = null;
      throw err;
    });
  }
  return implPromise;
}

class HomeOrganizerCardElement extends HTMLElement {
  setConfig(config) {
    this._config = (config && typeof config === 'object') ? { ...config } : {};
    if (this._controller) this._controller.setConfig(this._config);
  }

  set hass(hass) {
    this._hass = hass;
    if (this._controller) this._controller.setHass(hass);
  }

  get hass() { return this._hass; }

  // Masonry views place cards by this. A first guess until the card has drawn.
  getCardSize() {
    return this._controller ? this._controller.cardSize() : 4;
  }

  // Sections views: the full width of a section, and never narrower than
  // half of it - the chart and the tiles need room.
  getGridOptions() {
    return { columns: 12, min_columns: 6 };
  }

  // Home Assistant's card dialog: one line of text and no field, so the
  // configuration stays exactly { type }.
  static getConfigForm() {
    return {
      schema: [{ name: 'home_organizer_note', type: 'constant' }],
      computeLabel: () => cardText('card_editor_note',
        'Nothing to set up. The card shows what is in Home Organizer and updates by itself.'),
    };
  }

  connectedCallback() {
    if (!this.shadowRoot) this.attachShadow({ mode: 'open' });
    if (this._controller) {
      this._controller.connected();
      return;
    }
    const kind = this.constructor.cardKind;
    loadImplementation().then(mod => {
      if (this._controller) return;
      this._controller = mod.createCardController(kind, this);
      this._controller.setConfig(this._config || {});
      if (this._hass) this._controller.setHass(this._hass);
      if (this.isConnected) this._controller.connected();
    }).catch(err => {
      console.error('[Home Organizer] dashboard card failed to load:', err);
      this.showLoadFailure();
    });
  }

  disconnectedCallback() {
    if (this._controller) this._controller.disconnected();
  }

  // Shown only when the drawing code itself could not be fetched, so there
  // are no translations either. The product name and a warning sign carry no
  // language; the reason is in the browser console.
  showLoadFailure() {
    if (!this.shadowRoot || this._controller) return;
    this.shadowRoot.textContent = '';
    const card = document.createElement('ha-card');
    const line = document.createElement('div');
    line.style.cssText = 'padding:16px;color:var(--error-color,#db4437);';
    line.textContent = '⚠ Home Organizer';
    card.appendChild(line);
    this.shadowRoot.appendChild(card);
  }
}

// Defined once per page. The module can be evaluated a second time under a
// different ?v= after an update, and defining a name twice throws.
CARD_CATALOG.forEach(entry => {
  if (customElements.get(entry.tag)) return;
  customElements.define(entry.tag, class extends HomeOrganizerCardElement {
    static get cardKind() { return entry.kind; }
  });
});

// Home Assistant's frontend creates window.customCards when it is missing and
// keeps a reference to THAT array, so it is only ever pushed to, never
// replaced. Something that is not an array belongs to someone else and is
// left alone. One entry per card, however many times this module runs.
function registerInCardPicker() {
  if (window.customCards === undefined) window.customCards = [];
  const list = window.customCards;
  if (!Array.isArray(list)) return;
  CARD_CATALOG.forEach(entry => {
    if (list.some(c => c && c.type === entry.tag)) return;
    list.push({
      type: entry.tag,
      preview: true,
      get name() {
        return cardText('card_picker_name', 'Home Organizer – {0}',
          cardText(entry.nameKey, entry.name));
      },
      get description() { return cardText(entry.descKey, entry.desc); },
    });
  });
}

// Fetch the table while the page is idle, if this user will want it. Home
// Assistant may set <html lang> after this module has run, so a change of it
// is a reason to look again.
function prefetchForCardPicker() {
  const look = () => {
    if (loadedTranslationTable() || !mayNeedTranslations(haLanguage())) return false;
    const idle = window.requestIdleCallback
      ? cb => window.requestIdleCallback(cb, { timeout: 5000 })
      : cb => setTimeout(cb, 2000);
    idle(() => { loadTranslationTable(); });
    return true;
  };
  if (look() || typeof MutationObserver !== 'function') return;
  const watch = new MutationObserver(() => { if (look()) watch.disconnect(); });
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
}

registerInCardPicker();
prefetchForCardPicker();
