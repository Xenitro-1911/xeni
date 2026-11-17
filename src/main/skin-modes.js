// Mascot skins per mode (src/shared/skin-modes.js has the rules): which skin the mascot wears in
// the default state, in zip mode and while the shelf holds items, or one skin everywhere.
//
//   storage   settings.json key `skinModes` (settings.js, main-only):
//             { mode: 'single' | 'perMode', single, default, zip, holding }
//             `single` is also the chosen skin of the older setting mascot.skin: the two are kept
//             equal (choosing a skin there updates `single` here, and the other way round), so the
//             existing Appearance picker keeps working in single mode
//   load      init() validates what was saved against the skins that loaded: a skin that is gone,
//             or a duplicate that slipped in, is replaced by valid unique skins and the fix is saved
//   set       set(candidate) validates in main (duplicates and unknown skins are rejected here, not
//             only in the UI): { ok, value, errors }. Accepted: saved, and the page told
//             (xeni:skin-modes-changed). Rejected: nothing changes and `value` is the config in
//             force. A field left out (undefined / null) is filled in, which is what the first
//             switch to "per mode" does: Default = the current skin, Zip and Holding = the first
//             two other available skins
//   the page  picks what to show from the config and its own state (zip mode, shelf not empty:
//             skins.js); main only stores, validates and broadcasts

const store = require('./settings');
const skins = require('./skins');
const rules = require('../shared/skin-modes');

const KEY = 'skinModes';
const PLACEHOLDER = { mode: 'single', single: 'classic', default: 'classic', zip: 'classic', holding: 'classic' };

let value = { ...PLACEHOLDER };
let onChange = () => {};

const copy = (config) => ({ mode: config.mode, single: config.single, default: config.default, zip: config.zip, holding: config.holding });
const same = (a, b) => ['mode', 'single', 'default', 'zip', 'holding'].every((key) => a[key] === b[key]);

function save(next) {
  value = copy(next);
  store.write(KEY, copy(next));
}

function broadcast() {
  try {
    onChange(copy(value));
  } catch (err) {
    console.error('[xeni] skin modes: a change listener failed:', err && err.message);
  }
}

// changed(value): after the config changed (index.js sends it to the page). Call after skins.init.
function init(changed) {
  if (typeof changed === 'function') onChange = changed;
  const stored = store.read(KEY);
  // Never saved (still the placeholder): start from the skin chosen in the older setting.
  const fresh = !stored || same(stored, PLACEHOLDER);
  const candidate = fresh ? { mode: 'single', single: skins.currentId() } : stored;
  const result = rules.validateSkinModes(candidate, skins.ids());
  if (!result.ok) console.warn(`[xeni] skin modes: repaired the saved choice (${result.errors.length} problem${result.errors.length === 1 ? '' : 's'})`);
  value = copy(result.value);
  if (!stored || !same(stored, value)) store.write(KEY, copy(value));
  if (skins.currentId() !== value.single) skins.select(value.single);
  // The older picker (or the menu) chose another skin: keep `single` equal to it.
  skins.onSelect((id) => {
    if (id === value.single) return;
    save({ ...value, single: id });
    broadcast();
  });
}

function get() {
  return copy(value);
}

function set(candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { ok: false, value: get(), errors: ['skinModes must be an object'] };
  }
  const result = rules.validateSkinModes(candidate, skins.ids());
  if (!result.ok) return { ok: false, value: get(), errors: result.errors };
  const changed = !same(result.value, value);
  save(result.value);
  if (skins.currentId() !== value.single) skins.select(value.single);
  if (changed) broadcast();
  return { ok: true, value: get(), errors: [] };
}

module.exports = { init, get, set };
