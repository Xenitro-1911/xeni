// Settings: the one owner of settings.json, and the allowlist of settings the renderer may read
// and change (docs/settings-contract.md).
//
//   storage   settings.json in userData: one flat JSON object, read with a 64 KB limit; every
//             stored key has a type and a default (STORED) and is validated on load (wrong or
//             unknown: the default / dropped). Saves are debounced (SAVE_DEBOUNCE_MS) and atomic
//             (temp file + rename); a pending save is written at once on quit (stop). The same
//             format as before: startup.js's keys (startWithWindows, startupDefaultApplied) are
//             read and written through read() / write() here, so nothing else writes the file
//   public    the renderer's view (window.xeni.settings): only keys defined with define(), each
//             with a type, an optional validate(value), readOnly, and get() / set(value) (a
//             stored key's default get/set, or a feature's own, e.g. Start with Windows, which
//             lives in the registry: startup.js). Unknown keys and bad values are refused. Every
//             change made through set(), or reported with changed(key), reaches onChange
//             listeners (index.js sends it to the renderer)
//
// Nothing about the values is logged; only real failures, through describeError.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { describeError } = require('./errors');
const { quarantine } = require('./quarantine');

const MAX_FILE_BYTES = 64 * 1024;
const SAVE_DEBOUNCE_MS = 300;
const KEY = /^[a-zA-Z][a-zA-Z0-9.]{0,63}$/;
const TYPES = new Set(['boolean', 'number', 'string']);

// Every key that may be stored in settings.json: its type and default.
const STORED = {
  startWithWindows: { type: 'boolean', default: false }, // startup.js: the saved choice
  startupDefaultApplied: { type: 'boolean', default: false }, // startup.js: the first-run default done
  'snippets.pasteAnywhere': { type: 'boolean', default: true },
  'snippets.blockedPasteApps': { type: 'blockedApps', default: [] }, // Main-only structured blocklist.
  'mascot.skin': { type: 'string', default: 'classic' }, // skins.js: the chosen skin's id
  // skin-modes.js: { mode, single, default, zip, holding } (src/shared/skin-modes.js). Main-only: the
  // renderer reaches it through xeni:skin-modes-get / -set, never the generic settings IPC.
  uiScale: { type: 'uiScale', default: 1 }, // index.js: the UI scale, 1 or 1.15 (Settings > Appearance > Large size); main-only, not a generic public key
  skinModes: { type: 'skinModes', default: { mode: 'single', single: 'classic', default: 'classic', zip: 'classic', holding: 'classic' } },
};

let data = defaults();
let saveTimer = null;
let saving = false;
// A change is "saved" only once it is in the renamed file: version counts changes, savedVersion the
// last one known to be on disk, so a failed or interrupted write (or a quit during one) leaves the
// data dirty and it is written again.
let version = 0;
let savedVersion = 0;
const isDirty = () => savedVersion !== version;
let writeBlocked = false; // an unusable file could not be set aside: never write over it
let stopped = false;
let legacyPasteData = false;
let migratedUiScale = false; // a stored 1.5 (the first large size) is now 1.15
const publicKeys = new Map(); // key -> { type, readOnly, validate, get, set }
const listeners = new Set();

function defaults() {
  const out = {};
  for (const [key, spec] of Object.entries(STORED)) out[key] = spec.default && typeof spec.default === 'object' ? JSON.parse(JSON.stringify(spec.default)) : spec.default;
  return out;
}

const SKIN_ID = /^[a-z0-9-]{1,24}$/;
const isSkinModes = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && (value.mode === 'single' || value.mode === 'perMode')
  && ['single', 'default', 'zip', 'holding'].every((key) => typeof value[key] === 'string' && SKIN_ID.test(value[key]));

const isType = (value, type) => type === 'uiScale' ? value === 1 || value === 1.15 : type === 'skinModes' ? isSkinModes(value) : type === 'blockedApps'
  ? Array.isArray(value) && value.length <= 20 && value.every((entry) => entry && typeof entry === 'object'
    && typeof entry.path === 'string' && entry.path.length <= 1024 && typeof entry.name === 'string' && entry.name.length <= 260)
    && Buffer.byteLength(JSON.stringify(value), 'utf8') <= 48 * 1024
  : (type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === type);

// --- Storage ----------------------------------------------------------------------------------

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

// An unusable settings.json is renamed to settings.json.bad-<time> (never overwritten unseen) and the
// defaults are used.
function setAside(file, why) {
  const moved = quarantine(file);
  if (moved) console.warn(`[xeni] settings: settings.json ${why}; kept as ${path.basename(moved)}`);
  else writeBlocked = true;
  return defaults();
}

function load() {
  try {
    const file = settingsFile();
    if (fs.statSync(file).size > MAX_FILE_BYTES) return setAside(file, 'is too large');
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err instanceof SyntaxError) return setAside(file, 'is not valid JSON');
      throw err;
    }
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return setAside(file, 'is not a settings object');
    // Old trusted apps must be deleted, never interpreted as apps to block.
    legacyPasteData = Object.hasOwn(saved, 'snippets.pasteApps') || Object.hasOwn(saved, 'snippets.pasteAppsSeeded');
    const result = defaults();
    for (const [key, spec] of Object.entries(STORED)) {
      if (isType(saved[key], spec.type)) result[key] = saved[key];
    }
    if (saved.uiScale === 1.5) {
      result.uiScale = 1.15;
      migratedUiScale = true;
    }
    return result;
  } catch (err) {
    if (err.code === 'ENOENT') return defaults(); // missing: the defaults
    console.warn('[xeni] settings: could not read settings.json:', describeError(err));
    return setAside(settingsFile(), 'could not be read'); // unreadable: set aside, then the defaults
  }
}

function scheduleSave() {
  version++;
  if (stopped || writeBlocked) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSaves().catch((err) => console.error('[xeni] settings: could not save:', describeError(err)));
  }, SAVE_DEBOUNCE_MS);
}

// One write at a time, each to a temp file renamed over the real one; changes made meanwhile are
// written right after.
async function flushSaves() {
  if (saving) return;
  saving = true;
  const file = settingsFile();
  const temp = `${file}.tmp`;
  try {
    while (isDirty() && !stopped) {
      const writing = version;
      try {
        await fs.promises.writeFile(temp, JSON.stringify(data, null, 2));
        if (stopped) break; // the quit's sync write has the latest
        await fs.promises.rename(temp, file);
        savedVersion = writing; // only now is it on disk
      } catch (err) {
        console.error('[xeni] settings: could not save:', describeError(err));
        break;
      }
    }
  } finally {
    saving = false;
  }
}

function flushSync() {
  if (!isDirty() || writeBlocked) return;
  const file = settingsFile();
  try {
    const writing = version;
    fs.writeFileSync(`${file}.quit.tmp`, JSON.stringify(data, null, 2));
    fs.renameSync(`${file}.quit.tmp`, file);
    savedVersion = writing;
  } catch (err) {
    console.error('[xeni] settings: could not save on quit:', describeError(err));
  }
}

// A stored key's value (main only; startup.js and stored public keys).
function read(key) {
  return Object.prototype.hasOwnProperty.call(STORED, key) ? data[key] : undefined;
}

// Stores a value of the key's type; returns whether it was. Saved (debounced) when it changed.
function write(key, value) {
  const spec = STORED[key];
  if (!spec || !isType(value, spec.type)) return false;
  if (data[key] === value) return true;
  data[key] = value;
  scheduleSave();
  return true;
}

// --- The renderer's allowlist -------------------------------------------------------------------

// key: KEY's shape. spec: { type, readOnly?, validate?(value) -> boolean, get?(), set?(value) ->
// the value now }. A key in STORED needs no get/set (read/write are used).
function define(key, spec) {
  if (!KEY.test(key) || publicKeys.has(key) || !spec || !TYPES.has(spec.type)) throw new Error(`settings: bad key definition ${key}`);
  const stored = Object.prototype.hasOwnProperty.call(STORED, key);
  if (!stored && typeof spec.get !== 'function') throw new Error(`settings: ${key} needs get()`);
  if (!stored && !spec.readOnly && typeof spec.set !== 'function') throw new Error(`settings: ${key} needs set()`);
  publicKeys.set(key, {
    type: spec.type,
    readOnly: spec.readOnly === true,
    validate: typeof spec.validate === 'function' ? spec.validate : () => true,
    get: spec.get || (() => read(key)),
    set:
      spec.set ||
      ((value) => {
        write(key, value);
        return read(key);
      }),
  });
}

const isPublicKey = (key) => typeof key === 'string' && KEY.test(key) && publicKeys.has(key);

// The value, or undefined for a key that isn't allowed (or can't be read now).
function get(key) {
  if (!isPublicKey(key)) return undefined;
  try {
    const value = publicKeys.get(key).get();
    return isType(value, publicKeys.get(key).type) ? value : undefined;
  } catch (err) {
    console.warn('[xeni] settings: could not read a setting:', describeError(err));
    return undefined;
  }
}

function getAll() {
  const out = {};
  for (const key of publicKeys.keys()) {
    const value = get(key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// A change from the renderer: { ok: true, value } (the value now, which may differ: a refused
// registry write keeps the old one) or { ok: false } for an unknown, read-only or bad one.
function set(key, value) {
  if (!isPublicKey(key)) return { ok: false };
  const spec = publicKeys.get(key);
  if (spec.readOnly || !isType(value, spec.type) || !spec.validate(value)) return { ok: false };
  let now;
  try {
    now = spec.set(value);
  } catch (err) {
    console.warn('[xeni] settings: could not change a setting:', describeError(err));
    return { ok: false };
  }
  changed(key);
  return { ok: true, value: isType(now, spec.type) ? now : get(key) };
}

// The key's value changed (through set, or elsewhere: the menu's Start with Windows): listeners
// get { key, value }.
function changed(key) {
  if (!isPublicKey(key)) return;
  const event = { key, value: get(key) };
  for (const fn of listeners) {
    try {
      fn(event);
    } catch (err) {
      console.error('[xeni] settings: a listener failed:', describeError(err));
    }
  }
}

function onChange(fn) {
  listeners.add(fn);
}

// --- Lifecycle ----------------------------------------------------------------------------------

function init() {
  data = load();
  if (legacyPasteData || migratedUiScale) { version++; flushSync(); } // Persist migration immediately, even without later edits.
  require('./pasteSettings').init(module.exports); // SNIPPETS PASTE SETTINGS: persistence + scoped IPC.
}

function stop() {
  clearTimeout(saveTimer);
  saveTimer = null;
  stopped = true;
  flushSync();
}

module.exports = { init, stop, read, write, define, isPublicKey, get, getAll, set, changed, onChange };
