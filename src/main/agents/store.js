// Saved agent profiles: agent-profiles.json in userData, { version: 1, profiles: [...] }.
// Same approach as reminders.js: read with a size limit and validated entry by entry, debounced
// atomic saves (temp file + rename) with the previous good file kept as .bak, a pending save
// written at once (sync) on quit, and a corrupt file falling back to the .bak, then to empty.
// Only { profileId, agent, name, folder } is stored: never any agent output or credential.

const fs = require('node:fs');
const path = require('node:path');
const { oneLine } = require('./text');

const MAX_FILE_BYTES = 256 * 1024;
const SAVE_DEBOUNCE_MS = 400;
const ID = /^[a-z]{2,12}-[0-9a-f]{8}$/;

function clean(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const { profileId, agent, name, folder } = entry;
  if (typeof profileId !== 'string' || !ID.test(profileId) || typeof agent !== 'string' || !profileId.startsWith(`${agent}-`)) return null;
  if (typeof folder !== 'string' || !folder || folder.length > 400 || !path.isAbsolute(folder)) return null;
  const cleanName = oneLine(name, 40) || oneLine(path.basename(folder), 40) || agent;
  return { profileId, agent, name: cleanName, folder, seenActivity: entry.seenActivity === true };
}

function readFile(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || data.version !== 1 || !Array.isArray(data.profiles)) return null;
    const seen = new Set();
    return data.profiles.map(clean).filter((p) => p && !seen.has(p.profileId) && seen.add(p.profileId));
  } catch {
    return null;
  }
}

function createStore(file) {
  let timer = null;
  let latest = null; // the list waiting to be written
  let lastGoodText = null;

  function load() {
    const list = readFile(file) || readFile(`${file}.bak`) || [];
    try { lastGoodText = fs.readFileSync(file, 'utf8'); } catch { lastGoodText = null; }
    return list;
  }

  function writeNow() {
    if (!latest) return;
    const text = `${JSON.stringify({ version: 1, profiles: latest }, null, 2)}\n`;
    latest = null;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (lastGoodText !== null && lastGoodText !== text && readFile(file)) {
        fs.writeFileSync(`${file}.bak.tmp`, lastGoodText, 'utf8');
        fs.renameSync(`${file}.bak.tmp`, `${file}.bak`);
      }
      fs.writeFileSync(`${file}.tmp`, text, 'utf8');
      fs.renameSync(`${file}.tmp`, file);
      lastGoodText = text;
    } catch (err) {
      console.error('[xeni] agents: could not save profiles:', err && err.code ? err.code : 'error');
    }
  }

  function save(list) {
    latest = list;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; writeNow(); }, SAVE_DEBOUNCE_MS);
  }

  function flush() {
    clearTimeout(timer);
    timer = null;
    writeNow();
  }

  return { load, save, flush };
}

module.exports = { createStore };
