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
// [FIXED v2026.12.27 | 2026-12-15] Purpose: a device where nobody has picked
//   a language opens in the user's Home Assistant language.
//
//   It always opened in English - a Hebrew Home Assistant included. initUI
//   saved a guess (Hebrew or English), but this.currentLang had already been
//   read by initState as 'en', and parseCSV ended with changeLanguage('en'),
//   which wrote 'en' over the guess. The language is now decided in parseCSV,
//   when the table says which languages exist: Home Assistant's when the
//   table has a column for it, else English (defaultUiLanguage). A language
//   already picked in Home Organizer is never changed. defaultUiLanguage is
//   also what the dashboard cards use (cards/card-i18n.js), so a card and the
//   panel cannot open in two different languages (RULE 33d).
//
//   2026-12-27, same release: the language is kept per Home Assistant USER,
//   not per device. A pick is saved in Home Assistant's own per-user store
//   (frontend/set_user_data, key home_organizer_language) and read back on
//   every device; localStorage is now this device's copy of it. A user with
//   nothing saved yet keeps what this device showed, which is saved as
//   theirs. A page that could not read the saved language writes nothing.
// [ADDED v2026.10.7 | 2026-10-07] Purpose: the wizard's catalogue of
//   translations, fetched when it opens rather than at boot.
//
//   wizard-locations.csv is ~165 rows - every room and every kind of storage -
//   that the main panel would otherwise load on every start and never use. Keys
//   are prefixed wiz_ and loc_ and st45 asserts the two files share none, so
//   merging cannot overwrite a panel string and "which file wins" is a question
//   that never arises. A failed fetch leaves the wizard on its English
//   fallbacks instead of breaking the panel.
//
//   The banner's dismissal is read back here as well, from
//   localStorage, beside the language and the theme. It is a nudge
//   rather than installation state, and reading it per render would
//   mean a round trip for it.
const NAV_KEY = 'home_organizer_nav';
// Bumped when the shape below changes, so an older saved position is ignored
// rather than half-read.
const NAV_VERSION = 1;

// The interface language for a device where nobody has picked one in Home
// Organizer: the Home Assistant user's language ('fr-CA' counts as 'fr')
// when translations.csv has a column for it, else English, which every row
// has. Used by the panel and by the dashboard cards.
export function defaultUiLanguage(haLanguage, langs) {
  const base = String(haLanguage || '').split('-')[0].toLowerCase();
  return base && Array.isArray(langs) && langs.indexOf(base) !== -1 ? base : 'en';
}

// [ADDED v2026.12.27] The language each Home Assistant USER picked in Home
// Organizer, kept by Home Assistant in that user's own store:
// frontend/get_user_data and frontend/set_user_data, which 2024.7 already has,
// which every logged-in user may call, and which only ever reach the caller's
// own data (core: frontend/storage.py, keyed by connection.user.id). It
// follows the user to every device and browser. localStorage stays as this
// device's copy, so the first paint does not wait for the server.
//
// Read once per connection - a page has one, for one user - and shared by
// the panel and every card on the page. The stored value is untrusted: only
// a plain language code is accepted, and a caller uses it only when
// translations.csv has a column for it.
export const USER_LANGUAGE_KEY = 'home_organizer_language';
const LANGUAGE_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const userLanguages = new WeakMap();

function userLanguageState(hass) {
  const conn = hass && hass.connection;
  if (!conn || typeof conn !== 'object') return null;
  let s = userLanguages.get(conn);
  if (!s) {
    s = { value: null, read: null, saves: 0 };
    userLanguages.set(conn, s);
  }
  return s;
}

// The user's language as far as this page knows: what the read returned, or
// what was saved since. null when nothing is known.
export function knownUserLanguage(hass) {
  const s = userLanguageState(hass);
  return s ? s.value : null;
}

// One read per connection; every caller shares it. A failed read is tried
// again by the next caller, and is never taken to mean "nothing saved".
export function readUserLanguage(hass) {
  const s = userLanguageState(hass);
  if (!s || typeof hass.callWS !== 'function') {
    return Promise.reject(new Error('no Home Assistant connection'));
  }
  if (s.read) return s.read;
  const saves = s.saves;
  const read = Promise.resolve()
    .then(() => hass.callWS({ type: 'frontend/get_user_data', key: USER_LANGUAGE_KEY }))
    .then(res => {
      const v = res && res.value;
      // A pick saved while the read was out is newer than its answer.
      if (s.saves === saves) s.value = (typeof v === 'string' && LANGUAGE_CODE.test(v)) ? v : null;
      return s.value;
    });
  s.read = read;
  read.catch(() => { if (s.read === read) s.read = null; });
  return read;
}

// Saves a language as this user's. The caller has checked it against the
// table; nothing else is ever written under the key.
export function saveUserLanguage(hass, lang) {
  const s = userLanguageState(hass);
  if (!s || typeof hass.callWS !== 'function' || !LANGUAGE_CODE.test(String(lang))) {
    return Promise.reject(new Error('not saved'));
  }
  s.saves++;
  s.value = lang;
  return hass.callWS({ type: 'frontend/set_user_data', key: USER_LANGUAGE_KEY, value: lang });
}

export const StateMixin = (Base) => class extends Base {

  // The eight view flags, set in one place so a restored mode cannot leave
  // two of them true - the failure RULE 33a.1 describes, which has shipped
  // three times in this project.
  //
  // The FAB handlers still set their own flags inline. They are not touched
  // here: changing them is a refactor nobody asked for (RULE 30), and this
  // function is only ever used to restore.
  applyNavMode(mode) {
    this.isRecipesMode  = mode === 'recipes';
    // [ADDED v2026.9.22] The dashboard is a view mode like the other eight
    // and was missing from all three places in this file. The visible cost
    // was that a refresh threw the user off the home screen and back onto
    // the locations view; the quieter one is the line below - this function
    // exists to leave exactly ONE flag true, and a flag it never touched
    // could not be turned off by it (RULE 33a.1).
    this.isDashboardMode = mode === 'dashboard';
    this.isReceiptsMode = mode === 'receipts';
    this.isReviewMode   = mode === 'review';
    this.isChatMode     = mode === 'chat';
    this.isShopMode     = mode === 'shop';
    this.isSearch       = mode === 'search';
    this.isStylistMode  = mode === 'stylist';
    this.isBarcodeMode  = false;   // never restored - see restoreNavState
    // [ADDED v2026.9.30] The box page, cleared for the same reason and by
    // the same argument as the line above it. It is not restored, and this
    // function exists to leave exactly ONE screen selected: with openBoxId
    // left alone, restoring a state whose mode is 'home' would put the box
    // page back instead of the shelf, because no mode flag would be on to
    // beat it in the dispatch. currentNavState records 'home' for the box
    // page deliberately - the shelf is the screen that always exists.
    this.openBoxId = null;
  }

  currentNavState() {
    // The order mirrors the dispatch in renderView: whichever flag that
    // function would honour is the one recorded here, so a restore puts
    // back the screen that was actually on show.
    const mode =
        this.isRecipesMode  ? 'recipes'
      : this.isDashboardMode ? 'dashboard'
      : this.isReceiptsMode ? 'receipts'
      : this.isReviewMode   ? 'review'
      : this.isChatMode     ? 'chat'
      : this.isShopMode     ? 'shop'
      : this.isSearch       ? 'search'
      : this.isStylistMode  ? 'stylist'
      : this.isBarcodeMode  ? 'barcode'
      : 'home';
    let query = '';
    try {
      query = this.shadowRoot?.getElementById('search-input')?.value || '';
    } catch { query = ''; }
    return {
      v: NAV_VERSION,
      mode,
      // The open recipe, the inventory path, the shopping tab and the search
      // text: the four things that make one screen a different screen.
      recipeId: (this.openRecipe && this.openRecipe.id) || null,
      path: Array.isArray(this.currentPath) ? this.currentPath.slice(0, 8) : [],
      catalogPath: Array.isArray(this.catalogPath)
        ? this.catalogPath.slice(0, 8) : [],
      shopTab: this.shopTab || 'list',
      query: String(query).slice(0, 120),
    };
  }

  // Called from render(), which is the one place every change of screen
  // passes through - so no new screen can be added and forgotten here.
  // Written only when something actually moved: render runs on every keypress
  // in the chat, and localStorage writes are synchronous.
  saveNavState() {
    try {
      const json = JSON.stringify(this.currentNavState());
      if (json === this._navSaved) return;
      this._navSaved = json;
      localStorage.setItem(NAV_KEY, json);
    } catch {
      // Private browsing, a full quota, storage turned off. A forgotten
      // position is not worth interrupting anyone for.
    }
  }

  // Called once, after initUI has built the shell - it needs the search box
  // to exist - and before the first fetchData, which then loads the restored
  // path rather than the root.
  restoreNavState() {
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(NAV_KEY) || 'null');
    } catch {
      saved = null;
    }
    if (!saved || saved.v !== NAV_VERSION || typeof saved.mode !== 'string') {
      return;
    }

    // [MODIFIED v2026.9.27] Only the cookbook is worth coming back to.
    //
    // A recipe is a place you are in the middle of - half way down the method,
    // with a pan on the heat - and losing it to a refresh costs something. No
    // other screen is like that: a shelf, a search, the review queue and the
    // receipts archive are all one tap from anywhere, so returning to them is
    // at best neutral and usually not where the user now wants to be.
    //
    // Everything that is not the cookbook opens the dashboard. That includes
    // the barcode screen, which was already excluded for its own reason: it is
    // a live camera, and coming back from a phone call to a running scanner is
    // a side effect nobody asked for.
    //
    // The cookbook covers both of its screens - the contents, and a recipe
    // opened from it - because both are recipes mode; the open recipe is the
    // recipeId picked up below.
    const isCookbook = saved.mode === 'recipes';
    const mode = isCookbook ? 'recipes' : 'dashboard';
    this.applyNavMode(mode);

    if (isCookbook) {
      // Kept so that leaving the cookbook returns to where the user was
      // standing before they opened it.
      if (Array.isArray(saved.path)) this.currentPath = saved.path.slice(0, 8);
      if (Array.isArray(saved.catalogPath)) {
        this.catalogPath = saved.catalogPath.slice(0, 8);
      }
    } else {
      // Cleared deliberately. The dashboard draws the same either way, but the
      // path underneath it is what the FIRST tap out of the dashboard follows -
      // and a restored Kitchen > Fridge would send the user somewhere they did
      // not ask to go. btn-home calls navigate("root") for exactly this reason.
      this.currentPath = [];
      this.catalogPath = [];
    }
    if (saved.shopTab) this.shopTab = saved.shopTab;

    // Held for the cookbook to pick up once its list has loaded: the recipe
    // has to be fetched by id, and there is nothing to fetch it with yet.
    this._restoreRecipeId = (mode === 'recipes' && saved.recipeId)
      ? saved.recipeId : null;

    // [REMOVED v2026.9.27] Putting the search text back into the box lived
    // here. A search is never restored any more, so its guard could not be
    // true and the block was unreachable. currentNavState still records the
    // query: it is what makes the saved state change when the text changes,
    // which is how saveNavState knows something moved.
  }


  initState() {
    this.currentPath = [];
    this.catalogPath = [];
    this.isEditMode = false;
    this.isSearch = false;
    this.isShopMode = false;
    this.isChatMode = false;
    this.isStylistMode = false;
    this.isReviewMode = false;
    // [ADDED v2026.9.22] It was never declared here at all, and worked only
    // because an undefined property is falsy. A flag this file does not know
    // about is a flag it cannot save or clear, which is exactly what went
    // wrong: see applyNavMode and currentNavState below.
    this.isDashboardMode = false;

    this.useExternalCamera = localStorage.getItem('ho_use_ext_camera') === 'true';

    this.shopTab = 'list';
    this.collapsedShopCats = new Set();
    this.collapsedShopSubCats = new Set();

    this.chatHistory = [];
    // [ADDED v2026.10.5] What the barcode page is showing: the progress or
    // error line, and the question for a code the inventory does not know.
    this.barcodeStatus = null;
    this.barcodePrompt = null;
    // [ADDED v2026.10.5] The lookup-order sheet, and what it is showing.
    // [ADDED v2026.10.7] The locations wizard. wizProfile is the answer
    // sheet, kept so that reopening it shows what was ticked rather than a
    // blank form; wizTree is what already exists, for the review's diff.
    this.wizStep = 0;
    this.wizProfile = null;
    this.wizTree = {};
    this.wizIssues = [];
    this.wizAppliedBefore = false;
    this.wizBusy = false;
    this.wizResult = null;
    this.wizTranslationsLoaded = false;
    // Per browser, beside the language and the theme, which are stored the
    // same way. The banner is a nudge, not installation state.
    this.wizBannerHidden =
      localStorage.getItem('ho_wizard_banner_hidden') === 'true';
    this.barcodeSheet = false;
    this.barcodeSources = [];
    this.viewMode = 'list';
    this.expandedIdx = null;
    this.lastAI = "";
    this.localData = null;
    this.pendingItem = null;
    this.pendingItemId = null;
    this.pendingFolderIcon = null;
    this.useAiBg = true;
    this.expandedSublocs = new Set();
    this.subscribed = false;
    this.pickerContext = 'room';
    this.pickerMainCategory = null;
    this.pickerSubCategory = null;

    this.chatImage = null;
    this.chatMimeType = "image/jpeg";

    this.locationEditIds = new Set();
    this.locationEditState = {};

    this.translations = {};
    this.availableLangs = [];
    this.allDbItems = [];
    // [ADDED v2026.9.30] The open box. Not a mode flag and not restored on
    // reload: a page keyed on a row that may since have been deleted is how
    // someone gets stranded, and the shelf behind it always exists.
    this.openBoxId = null;

    this.loadingSet = new Set();
    this.imageVersions = {};
    this.persistentIds = {};

    this.selectedItems = new Set();

    try {
      this.showIds = localStorage.getItem('home_organizer_show_ids') !== 'false';
    } catch {
      this.showIds = true;
    }

    this.currentLang = localStorage.getItem('home_organizer_lang') || 'en';
  }

  loadTranslations() {
    const timestamp = new Date().getTime();
    fetch(`/home_organizer_static/translations.csv?v=${timestamp}`)
      .then(r => { if (!r.ok) throw new Error("CSV not found"); return r.text(); })
      .then(text => this.parseCSV(text))
      .catch(err => {
        console.error("Failed to load translations:", err);
        this.availableLangs = ['en'];
        this.translations = { "_direction": { "en": "ltr" } };
        this.render();
      });
  }

  // [ADDED v2026.10.7] The locations wizard's own translations, fetched
  // when the wizard opens rather than at boot.
  //
  // It is ~165 rows - the room and storage catalogue - that the main panel
  // would otherwise load on every start and never use. Keys are prefixed
  // wiz_ and loc_ and are asserted to be disjoint from translations.csv, so
  // merging cannot overwrite a panel string and "which file wins" is a
  // question that never arises.
  //
  // Failing is soft: the wizard then shows its English fallbacks, which are
  // in the same file's `en` column, rather than breaking the panel. Loaded
  // once per session - re-opening the wizard does not refetch.
  async loadWizardTranslations() {
    if (this.wizTranslationsLoaded) return;
    try {
      const res = await fetch('/home_organizer_static/wizard-locations.csv?v='
                              + Date.now());
      if (!res.ok) throw new Error('wizard CSV not found');
      const rows = this.parseCsvRows(await res.text());
      const header = (rows[0] || []).map(h => String(h || '').trim());
      rows.slice(1).forEach(row => {
        if (!row || !row[0]) return;
        const key = String(row[0]).trim();
        if (!key) return;
        const entry = {};
        for (let i = 1; i < header.length; i++) {
          if (header[i]) entry[header[i]] = row[i] || '';
        }
        // Never clobber a key the panel already has: translations.csv is the
        // authority for anything that is in it.
        if (!this.translations[key]) this.translations[key] = entry;
      });
      this.wizTranslationsLoaded = true;
    } catch (err) {
      console.warn('Home Organizer: the wizard catalogue could not be '
                   + 'loaded; it will show in English.', err);
    }
  }

  // [ADDED v2026.9.16] RFC-4180 field splitter.
  //
  // translations.csv is written with standard CSV quoting: a value containing
  // a comma is wrapped in double quotes, and a literal quote inside such a
  // value is doubled. The previous row.split(',') knew nothing about that, so
  // one comma inside a translated sentence pushed that value into the NEXT
  // language column, shifted every later language by one, and left a stray
  // quote on screen. Python's csv.reader already reads this same file
  // correctly in agents/shopping_agent.py; this brings the panel in line.
  //
  // The scan runs over the whole text rather than line by line, because a
  // quoted value may legitimately contain a newline, and splitting on
  // newlines first would tear such a record in half.
  parseCsvRows(text) {
    const rows = [];
    let row = [], field = "", inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const c = text[i];

      if (inQuotes) {
        if (c === '"') {
          // A doubled quote is one literal quote; a single one ends the field.
          if (text[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else if (c !== '\r') {
          field += c;
        }
        continue;
      }

      if (c === '"') inQuotes = true;
      else if (c === ',') { row.push(field); field = ""; }
      else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ""; }
      else if (c !== '\r') field += c;
    }
    // The last record has no trailing newline to close it.
    if (field !== "" || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  parseCSV(csvText) {
    if (csvText.charCodeAt(0) === 0xFEFF) csvText = csvText.slice(1);
    const rows = this.parseCsvRows(csvText);
    if (rows.length < 2) return;

    const headers = rows[0].map(h => h.trim());
    this.availableLangs = headers.slice(1);
    this.translations = {};

    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      const key = (cols[0] || "").trim();
      if (!key) continue;
      if (!this.translations[key]) this.translations[key] = {};
      for (let j = 1; j < headers.length; j++) {
        this.translations[key][headers[j]] = (cols[j] || "").trim();
      }
    }

    // Fallback keys
    const fb = (k, v) => { if (!this.translations[k]) this.translations[k] = v; };
    fb('duplicate', { en: "Duplicate", he: "שכפל", it: "Duplica", es: "Duplicar", fr: "Dupliquer", ar: "تكرار" });
    fb('review_tab', { en: "AI Exports", he: "ייצוא AI", it: "Esportazioni AI", es: "Exportaciones de IA", fr: "Exportations IA", ar: "صادرات الذكاء الاصطناعي" });
    fb('reject',     { en: "Reject", he: "דחה", it: "Rifiuta", es: "Rechazar", fr: "Rejeter", ar: "رفض" });
    fb('confirm',    { en: "Confirm", he: "אישור", it: "Conferma", es: "Confirmar", fr: "Confirmer", ar: "تأكيد" });
    fb('stylist',    { en: "Stylist", he: "סטייליסט", it: "Stilista", es: "Estilista", fr: "Styliste", ar: "مصمم أزياء" });

    // [FIXED v2026.12.27] Nobody has picked a language on this device yet:
    // decided here, now that the table says which languages exist, and
    // written to this device's copy, as a pick from the menu is.
    //
    // [MODIFIED v2026.12.27] The user's own language, when this page already
    // knows it (a card read it first), comes before this device's copy; else
    // it is read now and applied when it arrives (syncUserLanguage).
    const h = this._hass;
    let picked = null;
    try { picked = localStorage.getItem('home_organizer_lang'); } catch (e) { picked = null; }
    const mine = knownUserLanguage(h);
    if (mine && this.availableLangs.indexOf(mine) !== -1) {
      this.currentLang = mine;
    } else if (!picked) {
      this.currentLang = defaultUiLanguage(h && ((h.locale && h.locale.language) || h.language),
        this.availableLangs);
    }
    this.showLanguage(this.currentLang);
    this.syncUserLanguage();
  }

  t(key, ...args) {
    if (!this.translations[key])
      return key.replace(/^cat_|^sub_|^unit_|^zone_|^item_/, '').replace(/_/g, ' ');
    let text = this.translations[key][this.currentLang] || this.translations[key]['en'] || key;
    args.forEach((arg, i) => { text = text.replace(`{${i}}`, arg); });
    return text;
  }

  // [MODIFIED v2026.12.27] A language picked from the menu or the wizard:
  // shown, and kept for this Home Assistant user.
  changeLanguage(lang) {
    this.showLanguage(lang);
    this.rememberUserLanguage(lang);
  }

  // Kept for this user - never before their saved language has been read: a
  // page that has not heard the answer yet must not overwrite a choice made
  // on another device. A pick made meanwhile is held, sent once the read is
  // back, and wins over its answer, being newer.
  rememberUserLanguage(lang) {
    if (!this.userLanguageRead) {
      this.userLanguageHeld = lang;
      this.syncUserLanguage();
      return;
    }
    if (lang === knownUserLanguage(this._hass)) return;
    saveUserLanguage(this._hass, lang).catch(err =>
      console.warn('[Home Organizer] the language could not be saved for this user:', err));
  }

  // The language this user picked, from Home Assistant (USER_LANGUAGE_KEY).
  // Nothing saved for them yet: what this device shows becomes theirs - a
  // language picked here before per-user languages existed, or the
  // first-open default - so an update changes nobody's language.
  async syncUserLanguage() {
    const h = this._hass;
    if (this.userLanguageRead || this.userLanguageReading) return;
    if (!h || typeof h.callWS !== 'function') return;
    this.userLanguageReading = true;
    try {
      await readUserLanguage(h);
    } catch (err) {
      // Unknown is not "none": nothing is saved, and this device's copy stays.
      console.warn('[Home Organizer] the language saved for this user could not be read:', err);
      return;
    } finally {
      this.userLanguageReading = false;
    }
    this.userLanguageRead = true;
    const held = this.userLanguageHeld;
    this.userLanguageHeld = null;
    if (held) { this.rememberUserLanguage(held); return; }
    const saved = knownUserLanguage(h);
    if (saved && (this.availableLangs || []).indexOf(saved) !== -1) {
      if (saved !== this.currentLang) this.showLanguage(saved);
      return;
    }
    this.rememberUserLanguage(this.currentLang);
  }

  // The panel in a language. This device's copy is written; the user's own
  // is changeLanguage's business.
  showLanguage(lang) {
    this.currentLang = lang;
    localStorage.setItem('home_organizer_lang', lang);
    const dir = this.translations?._direction?.[lang] || 'ltr';
    const app = this.shadowRoot.getElementById('app');
    app.style.direction = dir;
    if (dir === 'ltr') app.classList.add('ltr'); else app.classList.remove('ltr');
    const dropdown = this.shadowRoot.getElementById('setup-dropdown-menu');
    if (dropdown) dropdown.style.direction = dir;
    this.shadowRoot.getElementById('setup-dropdown-menu').classList.remove('show');
    this.applyStaticTranslations();
    this.render();
  }

  setTheme(mode) {
    const app = this.shadowRoot.getElementById('app');
    if (mode === 'light') app.classList.add('light-mode');
    else app.classList.remove('light-mode');
    localStorage.setItem('home_organizer_theme', mode);
    this.shadowRoot.getElementById('setup-dropdown-menu').classList.remove('show');
  }

  showMenu(menuId) {
    ['main', 'lang', 'theme'].forEach(id => {
      const el = this.shadowRoot.getElementById(`menu-${id}`);
      if (el) el.style.display = 'none';
    });
    const target = this.shadowRoot.getElementById(`menu-${menuId}`);
    if (target) target.style.display = 'block';
  }

  showAbout() {
    this.shadowRoot.getElementById('setup-dropdown-menu').classList.remove('show');
    this.shadowRoot.getElementById('about-modal').style.display = 'flex';
  }

  // [ADDED v7.7.55 | 2026-04-07] Purpose: Shows the External Camera App setup modal and closes the setup dropdown.
  showExternalAppSetup() {
    this.shadowRoot.getElementById('setup-dropdown-menu').classList.remove('show');
    this.shadowRoot.getElementById('ext-app-modal').style.display = 'flex';
  }

  toggleIds() {
    this.showIds = !this.showIds;
    localStorage.setItem('home_organizer_show_ids', this.showIds);
    const app = this.shadowRoot.getElementById('app');
    if (this.showIds) app.classList.remove('hide-catalog-ids');
    else app.classList.add('hide-catalog-ids');
    const btn = this.shadowRoot.getElementById('btn-toggle-ids');
    if (btn) btn.style.color = this.showIds ? 'var(--catalog-bg)' : 'var(--primary)';
  }

  toggleExternalCamera() {
    this.useExternalCamera = !this.useExternalCamera;
    localStorage.setItem('ho_use_ext_camera', this.useExternalCamera);
    const cb = this.shadowRoot.getElementById('ext-cam-checkbox');
    if (cb) cb.checked = this.useExternalCamera;
  }

  toggleWhiteBG() {
    this.useAiBg = !this.useAiBg;
    const btn = this.shadowRoot.getElementById('btn-cam-wb');
    if (this.useAiBg) btn.classList.add('active'); else btn.classList.remove('active');
  }

  setShopTab(tab) {
    this.shopTab = tab;
    this.render();
  }

  setLoading(target, state) {
    if (state) this.loadingSet.add(target); else this.loadingSet.delete(target);
    this.render();
  }

  refreshImageVersion(target) {
    this.imageVersions[target] = Date.now();
  }

  clearSearchInput() {
    const el = this.shadowRoot.getElementById('search-input');
    if (el) el.value = '';
  }

  toggleItemSelection(id, isChecked) {
    const numId = Number(id);
    if (isChecked) this.selectedItems.add(numId); else this.selectedItems.delete(numId);
    this.render();
  }

};