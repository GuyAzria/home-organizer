// Test harness for the Home Organizer dashboard cards: a jsdom window as the
// global environment, a recording fake of Home Assistant's hass object, and
// the real translations.csv served to fetch().
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// The integration's frontend folder, found from this file: tests/ sits
// beside custom_components/ in the repository.
export const FRONTEND_URL = new URL('../custom_components/home_organizer/frontend/', import.meta.url).href;
export const FRONTEND = fileURLToPath(FRONTEND_URL);
export const CSV_TEXT = fs.readFileSync(FRONTEND + 'translations.csv', 'utf8');

// The cache stamp the modules import each other with. A test must import a
// module with the SAME query string, or it gets a second copy of it with
// its own state. Read from the source, so a release that bumps the stamp
// does not break every suite.
export const V = '?v=' + /from '\.\.\/organizer-state\.js\?v=([0-9.]+)'/
  .exec(fs.readFileSync(FRONTEND + 'cards/ho-cards-impl.js', 'utf8'))[1];

// translations.csv read by the TEST's own RFC 4180 reader - written apart
// from the panel's parser, so an expectation never comes from the code under
// test. csvValue(key, lang) is the file's value, quotes and commas included.
const CSV_TABLE = (() => {
  const text = CSV_TEXT.replace(/^\uFEFF/, '');
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const header = rows[0];
  const byKey = new Map(rows.slice(1).map(r => [r[0], r]));
  return { header, byKey };
})();
export function csvValue(key, lang) {
  const r = CSV_TABLE.byKey.get(key);
  if (!r) throw new Error('no row ' + key);
  return r[CSV_TABLE.header.indexOf(lang)].trim();
}

export function installDom() {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'http://ha.local/lovelace/0', pretendToBeVisual: true,
  });
  const w = dom.window;
  const names = ['window', 'document', 'HTMLElement', 'customElements', 'CustomEvent',
    'Event', 'Node', 'DocumentFragment', 'localStorage', 'history', 'getComputedStyle',
    'requestAnimationFrame', 'HTMLInputElement', 'KeyboardEvent', 'MouseEvent',
    'MutationObserver'];
  for (const k of names) {
    const value = k === 'window' ? w : w[k];
    // Node 22+ has read-only globals (navigator); defineProperty always works.
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true, writable: true });
  globalThis.fetchLog = [];
  globalThis.fetch = async (url) => {
    globalThis.fetchLog.push(String(url));
    if (String(url).includes('translations.csv')) {
      return { ok: true, status: 200, text: async () => CSV_TEXT };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  // Home Assistant's ha-card, reduced to an element.
  if (!w.customElements.get('ha-card')) {
    w.customElements.define('ha-card', class extends w.HTMLElement {});
  }
  return w;
}

// A recording stand-in for hass. ws maps a command type to a handler that
// returns the result or throws an {code} error.
export function makeHass(opts = {}) {
  const calls = [];
  const conn = {
    subs: [],
    subscribeMessage(cb, msg) {
      calls.push(['sub', msg]);
      const s = { cb, msg, active: true };
      this.subs.push(s);
      if (opts.subscribeFails) return Promise.reject({ code: 'unknown_command' });
      return Promise.resolve(() => { s.active = false; calls.push(['unsub', msg]); });
    },
    fire() { this.subs.filter(s => s.active).forEach(s => s.cb({ changed: true })); },
  };
  const hass = {
    calls,
    connection: conn,
    user: { is_admin: opts.admin !== false },
    themes: { darkMode: opts.dark !== false },
    locale: { language: opts.lang || 'en' },
    language: opts.lang || 'en',
    panels: { lovelace: { config: { mode: opts.defaultMode || 'storage' } } },
    async callWS(msg) {
      calls.push(['ws', JSON.parse(JSON.stringify(msg))]);
      const h = (opts.ws || {})[msg.type];
      if (!h) throw { code: 'unknown_command', message: 'no handler ' + msg.type };
      return h(msg);
    },
    async callService(domain, service, data) {
      calls.push(['svc', domain, service, data]);
      if (opts.service) return opts.service(domain, service, data);
      return undefined;
    },
  };
  return hass;
}

export const tick = () => new Promise(r => setTimeout(r, 0));

export async function waitFor(cond, ms = 3000, what = 'condition') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (cond()) return; } catch (e) { /* not yet */ }
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('timed out waiting for ' + what);
}

let failures = 0;
let passes = 0;
export async function test(name, fn) {
  try {
    await fn();
    passes += 1;
    console.log('PASS', name);
  } catch (e) {
    failures += 1;
    console.log('FAIL', name);
    console.log('   ', e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e);
  }
}
export function summary(label) {
  console.log(`${label}: ${passes} passed, ${failures} failed`);
  if (failures) process.exitCode = 1;
}
