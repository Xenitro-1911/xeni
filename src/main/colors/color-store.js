// The eyedropper's saved colours, kept in the main process.
//
//   item      { id, kind: 'single', hex, createdAt } | { id, kind: 'palette', hexes: [hex, ...], createdAt }
//             hex is "#RRGGBB", upper case, validated with /^#[0-9A-F]{6}$/ (lower case input is
//             upper-cased first). A palette has 1 to 24 colours. ids are random UUIDs.
//   limit     100 items. When it is full a new item is refused with the error 'full'; nothing is ever
//             deleted to make room
//   storage   colors.json in userData: { version: 1, items: [...] }, read with a 1 MB limit and
//             validated item by item. Every change is written at once, atomically (a temp file, then
//             a rename), so there is nothing to flush on quit. A file that cannot be used (not JSON,
//             wrong shape, too big) is kept as colors.json.bad and the list starts empty; a usable
//             file with some bad items is also copied to colors.json.bad before the bad items go
//   order     as saved: the oldest first
//
// Results: addSingle / addPalette -> { ok: true, item } | { ok: false, error: 'full' | 'invalid' | 'write' }.
// The values come back as copies. Nothing about the colours is logged.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_ITEMS = 100;
const MAX_PALETTE_COLORS = 24;
const MAX_FILE_BYTES = 1024 * 1024;
const HEX = /^#[0-9A-F]{6}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let file = null;
let items = [];

const isId = (value) => typeof value === 'string' && value.length === 36 && UUID.test(value);

// "#rrggbb" or "#RRGGBB" -> "#RRGGBB"; null for anything else.
function cleanHex(value) {
  if (typeof value !== 'string' || value.length !== 7) return null;
  const hex = value.toUpperCase();
  return HEX.test(hex) ? hex : null;
}

function cleanItem(raw) {
  if (!raw || typeof raw !== 'object' || !isId(raw.id)) return null;
  const createdAt = Number.isFinite(raw.createdAt) && raw.createdAt > 0 ? raw.createdAt : Date.now();
  if (raw.kind === 'single') {
    const hex = cleanHex(raw.hex);
    return hex ? { id: raw.id.toLowerCase(), kind: 'single', hex, createdAt } : null;
  }
  if (raw.kind === 'palette' && Array.isArray(raw.hexes) && raw.hexes.length >= 1 && raw.hexes.length <= MAX_PALETTE_COLORS) {
    const hexes = raw.hexes.map(cleanHex);
    return hexes.every(Boolean) ? { id: raw.id.toLowerCase(), kind: 'palette', hexes, createdAt } : null;
  }
  return null;
}

const copyOf = (item) => (item.kind === 'single' ? { ...item } : { ...item, hexes: [...item.hexes] });

// --- Storage ------------------------------------------------------------------------------------

// The file that cannot be used is kept as colors.json.bad (an older .bad is replaced).
function setAside(copy) {
  try {
    const bad = `${file}.bad`;
    fs.rmSync(bad, { force: true });
    if (copy) fs.copyFileSync(file, bad);
    else fs.renameSync(file, bad);
  } catch (err) {
    console.error('[xeni] colors: could not keep the unusable colors.json:', err && err.code ? err.code : 'error');
  }
}

function load() {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) {
      setAside(false);
      return [];
    }
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      setAside(false);
      return [];
    }
    if (!saved || typeof saved !== 'object' || !Array.isArray(saved.items)) {
      setAside(false);
      return [];
    }
    const seen = new Set();
    const list = [];
    let dropped = 0;
    for (const raw of saved.items) {
      const item = list.length < MAX_ITEMS ? cleanItem(raw) : null;
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        list.push(item);
      } else {
        dropped++;
      }
    }
    if (dropped) setAside(true); // the bad items are gone at the next write: keep the file as it was
    return list;
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    console.error('[xeni] colors: could not read colors.json:', err && err.code ? err.code : 'error');
    setAside(false);
    return [];
  }
}

// One synchronous atomic write. false (and nothing changed on disk) when it failed.
function write(list) {
  const temp = `${file}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify({ version: 1, items: list }, null, 2)}\n`);
    fs.renameSync(temp, file);
    return true;
  } catch (err) {
    console.error('[xeni] colors: could not save:', err && err.code ? err.code : 'error');
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    return false;
  }
}

// --- API ----------------------------------------------------------------------------------------

// Once at startup: the file to keep the colours in (colors.json in userData), loaded now.
function init(dataFile) {
  file = dataFile;
  items = load();
}

function list() {
  return items.map(copyOf);
}

function get(id) {
  if (!isId(id)) return null;
  const found = items.find((item) => item.id === id.toLowerCase());
  return found ? copyOf(found) : null;
}

function add(item) {
  if (items.length >= MAX_ITEMS) return { ok: false, error: 'full' };
  const next = [...items, item];
  if (!write(next)) return { ok: false, error: 'write' };
  items = next;
  return { ok: true, item: copyOf(item) };
}

function addSingle(hex) {
  const clean = cleanHex(hex);
  if (!clean) return { ok: false, error: 'invalid' };
  return add({ id: crypto.randomUUID(), kind: 'single', hex: clean, createdAt: Date.now() });
}

function addPalette(hexes) {
  if (!Array.isArray(hexes) || hexes.length < 1 || hexes.length > MAX_PALETTE_COLORS) return { ok: false, error: 'invalid' };
  const clean = hexes.map(cleanHex);
  if (!clean.every(Boolean)) return { ok: false, error: 'invalid' };
  return add({ id: crypto.randomUUID(), kind: 'palette', hexes: clean, createdAt: Date.now() });
}

// true if it was there and is gone.
function remove(id) {
  if (!isId(id)) return false;
  const key = id.toLowerCase();
  if (!items.some((item) => item.id === key)) return false;
  const next = items.filter((item) => item.id !== key);
  if (!write(next)) return false;
  items = next;
  return true;
}

module.exports = { init, list, get, addSingle, addPalette, remove, cleanHex, MAX_ITEMS, MAX_PALETTE_COLORS };
