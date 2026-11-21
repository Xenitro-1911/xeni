// Text snippets (F12): the list, kept here in the main process.
//
//   storage   snippets.json in userData: { version: 1, snippets: [{ id, name, text, input?,
//             createdAt }] }, read with an 8 MiB limit and validated entry by entry (a bad entry is
//             dropped, never the file; missing or unreadable: an empty list, and nothing
//             crashes). Written atomically (temp file + rename), one write at a time, the latest
//             queued (like projects.json)
//   limits    100 snippets, text 1 to 10,000 characters (stored exactly as typed), names 1 to 40
//             characters, input { start, end } inside the text (src/shared/snippet-text.js).
//             Anything over is refused (the renderer shakes the mascot)
//   ids       random UUIDs; the renderer names snippets by id only
//
// Nothing about snippets (names, texts) is logged; only real failures, through describeError.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { describeError } = require('./errors');
const { quarantine } = require('./quarantine');
const rules = require('../shared/snippet-text');

const MAX_FILE_BYTES = 8 * 1024 * 1024;
// Saved snippets never add up to more than this (checked on every save), so a valid list can never
// be bigger than the read limit above.
const MAX_SAVE_BYTES = 6 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value) => typeof value === 'string' && value.length === 36 && UUID.test(value);

let snippets = [];
let onChange = () => {};
let saving = false;
let queued = null;
let writeBlocked = false; // an unusable file could not be set aside: never write over it

function dataFile() {
  return path.join(app.getPath('userData'), 'snippets.json');
}

function clean(entry, seen) {
  if (entry === null || typeof entry !== 'object' || !isId(entry.id) || seen.has(entry.id.toLowerCase())) return null;
  const name = rules.cleanName(entry.name);
  if (!name || !rules.isText(entry.text)) return null;
  seen.add(entry.id.toLowerCase());
  return {
    id: entry.id.toLowerCase(),
    name,
    text: entry.text,
    input: rules.cleanRange(entry.input, entry.text),
    createdAt: Number.isFinite(entry.createdAt) && entry.createdAt > 0 ? entry.createdAt : Date.now(),
  };
}

// An unusable snippets.json is renamed to snippets.json.bad-<time> (never overwritten unseen) and the
// list starts empty.
function setAside(file, why) {
  const moved = quarantine(file);
  if (moved) console.warn(`[xeni] snippets: snippets.json ${why}; kept as ${path.basename(moved)}`);
  else writeBlocked = true;
  return [];
}

function load() {
  const file = dataFile();
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return setAside(file, 'is too large');
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err instanceof SyntaxError) return setAside(file, 'is not valid JSON');
      throw err;
    }
    if (saved === null || typeof saved !== 'object' || !Array.isArray(saved.snippets)) return setAside(file, 'is not a snippets file');
    const seen = new Set();
    const list = [];
    let dropped = 0;
    for (const entry of saved.snippets) {
      if (list.length >= rules.LIMITS.snippets) { dropped++; continue; }
      const ok = clean(entry, seen);
      if (ok) list.push(ok);
      else dropped++;
    }
    // Entries that had to be left out would be gone at the next save: keep a copy of the file first.
    if (dropped) quarantine(file, { copy: true });
    return list;
  } catch (err) {
    if (err.code === 'ENOENT') return []; // missing: no snippets
    console.warn('[xeni] snippets: could not read snippets.json:', describeError(err));
    return setAside(file, 'could not be read');
  }
}

function save() {
  if (writeBlocked) return;
  queued = JSON.stringify({ version: 1, snippets }, null, 2);
  if (!saving) flush().catch((err) => console.error('[xeni] snippets: could not save:', describeError(err)));
}

async function flush() {
  saving = true;
  const file = dataFile();
  const temp = `${file}.tmp`;
  try {
    while (queued !== null) {
      const text = queued;
      queued = null;
      try {
        await fs.promises.writeFile(temp, text);
        await fs.promises.rename(temp, file);
      } catch (err) {
        console.error('[xeni] snippets: could not save:', describeError(err));
      }
    }
  } finally {
    saving = false;
  }
}

// Quitting: a write still queued is written now.
function stop() {
  if (queued === null) return;
  const file = dataFile();
  try {
    fs.writeFileSync(`${file}.quit.tmp`, queued);
    fs.renameSync(`${file}.quit.tmp`, file);
    queued = null;
  } catch (err) {
    console.error('[xeni] snippets: could not save on quit:', describeError(err));
  }
}

function changed() {
  save();
  try {
    onChange(list());
  } catch (err) {
    console.error('[xeni] snippets: a change listener failed:', describeError(err));
  }
}

// --- API ------------------------------------------------------------------------------------------

function init(sendList) {
  if (typeof sendList === 'function') onChange = sendList;
  snippets = load();
}

const copyOf = (s) => ({ id: s.id, name: s.name, text: s.text, input: s.input ? { ...s.input } : null, createdAt: s.createdAt });

function list() {
  return snippets.map(copyOf);
}

function get(id) {
  if (!isId(id)) return null;
  const key = id.toLowerCase();
  const found = snippets.find((s) => s.id === key);
  return found ? copyOf(found) : null;
}

// Would this list, as saved, be over MAX_SAVE_BYTES?
function tooBig(list) {
  return Buffer.byteLength(JSON.stringify({ version: 1, snippets: list }, null, 2), 'utf8') > MAX_SAVE_BYTES;
}

// { id (null: a new one), name, text, input (null: none) } -> { ok: true, id } | { ok: false,
// reason: 'name' | 'text' | 'input' | 'full' | 'missing' }.
function saveSnippet({ id, name, text, input }) {
  const cleanName = rules.cleanName(name);
  if (!cleanName) return { ok: false, reason: 'name' };
  if (!rules.isText(text)) return { ok: false, reason: 'text' };
  const range = input === null || input === undefined ? null : rules.cleanRange(input, text);
  if (input !== null && input !== undefined && !range) return { ok: false, reason: 'input' };
  if (id === null || id === undefined) {
    if (snippets.length >= rules.LIMITS.snippets) return { ok: false, reason: 'full' };
    const fresh = { id: crypto.randomUUID(), name: cleanName, text, input: range, createdAt: Date.now() };
    if (tooBig([...snippets, fresh])) return { ok: false, reason: 'full' };
    snippets.push(fresh);
    changed();
    return { ok: true, id: fresh.id };
  }
  if (!isId(id)) return { ok: false, reason: 'missing' };
  const found = snippets.find((s) => s.id === id.toLowerCase());
  if (!found) return { ok: false, reason: 'missing' };
  if (tooBig(snippets.map((s) => (s === found ? { ...found, name: cleanName, text, input: range } : s)))) return { ok: false, reason: 'full' };
  found.name = cleanName;
  found.text = text;
  found.input = range;
  changed();
  return { ok: true, id: found.id };
}

function remove(id) {
  if (!isId(id)) return false;
  const before = snippets.length;
  snippets = snippets.filter((s) => s.id !== id.toLowerCase());
  if (snippets.length === before) return false;
  changed();
  return true;
}

module.exports = { init, stop, list, get, isId, save: saveSnippet, remove };
