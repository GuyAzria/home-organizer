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
// [ADDED v2026.12.27 | 2026-12-13] Purpose: the dashboard cards' words, read
//   once per page.
//
//   Two readers share this one table: the cards themselves (ho-cards-impl.js)
//   and the entries ho-cards.js puts in Home Assistant's card picker. Both
//   import this file under the same URL, so the page holds one copy of the
//   module, one request for translations.csv and one parsed table, however
//   many cards and pickers there are.
//
//   The table is translations.csv itself, read with the panel's own parser
//   (StateMixin.parseCSV) - the only source of panel strings (RULE 33c), and
//   a quoted value with a comma or a newline is read the same way here as in
//   the panel.
//
//   ONE STAMP FOR EVERY FILE THE CARDS FETCH. __init__.py registers
//   ho-cards.js under ?v=<the time Home Assistant started>, and the entry
//   module hands that value here. The files are then fetched again after a
//   restart - which an update needs anyway, the cards being registered at
//   start-up - and are otherwise the same URL from one page load to the next,
//   so the browser's cache can answer. A stamp per page load would download
//   the whole translation table on every visit, and the picker needs that
//   table on pages that hold no card at all.
//
//   2026-12-15, same release: with no language picked in Home Organizer,
//   pickLanguage uses the panel's own rule (defaultUiLanguage), which the
//   panel itself now follows on a first open as well.
//
//   2026-12-27, same release: a card shows the language its Home Assistant
//   USER picked in Home Organizer, on any device - read once per page from
//   Home Assistant's per-user store (organizer-state.js, readUserLanguage),
//   then this device's copy, then the first-open rule. A card only reads it;
//   saving a language is the panel's.

import { StateMixin, defaultUiLanguage, knownUserLanguage, readUserLanguage }
  from '../organizer-state.js?v=10.11.123';

const STATIC = '/home_organizer_static';

let stamp = String(Date.now());
let stampSet = false;

// The first entry module to load decides. A second copy of ho-cards.js under
// another ?v= must not move the cards to different URLs mid-page.
export function setAssetStamp(value) {
  if (stampSet || !value) return;
  stamp = String(value);
  stampSet = true;
}

export function assetUrl(path) {
  return `${STATIC}/${path}?v=${encodeURIComponent(stamp)}`;
}

// showLanguage and syncUserLanguage are silenced because parseCSV ends by
// applying the PANEL's language to the panel's shell, which does not exist
// here, and by reading the user's saved one for the panel; nothing is ever
// written to the user's language, or this device's copy of it, from a card.
class TranslationReader extends StateMixin(class {}) {
  showLanguage() { }
  syncUserLanguage() { }
  render() { }
}

let tablePromise = null;
let loaded = null;

export function loadTranslationTable() {
  if (!tablePromise) {
    tablePromise = fetch(assetUrl('translations.csv'))
      .then(r => {
        if (!r.ok) throw new Error('translations.csv: HTTP ' + r.status);
        return r.text();
      })
      .then(text => {
        const reader = new TranslationReader();
        reader.translations = {};
        reader.availableLangs = [];
        reader.parseCSV(text);
        loaded = { translations: reader.translations || {},
                   langs: reader.availableLangs || [] };
        return loaded;
      })
      .catch(err => {
        // English defaults now, and another try from the next reader.
        console.error('[Home Organizer] card translations failed:', err);
        tablePromise = null;
        return { translations: { _direction: { en: 'ltr' } }, langs: ['en'] };
      });
  }
  return tablePromise;
}

// The table once it has arrived, for a reader that cannot wait.
export function loadedTranslationTable() {
  return loaded;
}

// The language picked in Home Organizer on this device, if any.
function pickedLanguage() {
  try { return localStorage.getItem('home_organizer_lang'); } catch (e) { return null; }
}

// The languages wanted, most wanted first: the one the user picked for Home
// Organizer, then Home Assistant's.
function wantedLanguages(haLanguage) {
  const ha = String(haLanguage || '').split('-')[0].toLowerCase();
  return [pickedLanguage(), ha].filter(Boolean);
}

// The language the user picked in Home Organizer, when the table has it:
// their saved one (only a card has the hass to know it; the card picker has
// none), else this device's copy. Else the panel's own rule for a device
// where none is picked (defaultUiLanguage), so a card never opens in a
// different language than the panel would.
export function pickLanguage(haLanguage, langs, hass) {
  for (const lang of [knownUserLanguage(hass), pickedLanguage()]) {
    if (lang && langs.indexOf(lang) !== -1) return lang;
  }
  return defaultUiLanguage(haLanguage, langs);
}

// The user's saved language, read for the cards. Waited for at most waitMs,
// so a slow or silent connection delays a card's first draw by that much and
// no more; an answer that comes later is applied at the next redraw. null
// when it could not be read: the card falls back as above.
let readWarned = false;
export function loadUserLanguage(hass, waitMs = 2500) {
  const read = readUserLanguage(hass).catch(err => {
    if (!readWarned) {
      readWarned = true;
      console.warn('[Home Organizer] the language saved for this user could not be read:', err);
    }
    return null;
  });
  let timer = null;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs); });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

// Whether the table is worth fetching at all: an English reader needs nothing
// but the English defaults the code already carries.
export function mayNeedTranslations(haLanguage) {
  return wantedLanguages(haLanguage).some(l => l !== 'en');
}

// One key in one language, through the panel's own t() - the same lookup,
// English fallback and {0} placeholders as everywhere else. A key the table
// does not have shows the English default it was given.
let lookup = null;
export function translate(table, lang, key, fallback, ...args) {
  if (!table || !table.translations || !table.translations[key]) {
    return args.reduce((text, arg, i) => text.replace(`{${i}}`, arg), fallback);
  }
  if (!lookup) lookup = new TranslationReader();
  lookup.translations = table.translations;
  lookup.currentLang = lang;
  return lookup.t(key, ...args);
}
