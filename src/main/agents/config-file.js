// Shared by the agent adapters: read a JSON config file safely, back it up, write it atomically.
// Rules (contract): a backup next to the file (name.xeni-backup-YYYYMMDD-HHMMSS) before the first
// change, at most 3 kept (the first one, from before Xeni ever touched the file, is also kept for
// good as name.xeni-first-backup); temp file + rename; an unparsable file is refused, never
// overwritten; a file that changed since it was read is refused too.

const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_BYTES = 4 * 1024 * 1024;
const KEEP_BACKUPS = 3;

// { exists, data } or { error }. A missing file is { exists: false, data: {} }.
async function readJson(file) {
  let text;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return { error: `${path.basename(file)} is not a file` };
    if (stat.size > MAX_BYTES) return { error: `${path.basename(file)} is too large` };
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, data: {} };
    return { error: `cannot read ${path.basename(file)}: ${err.code || 'error'}` };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) return { exists: true, data: {}, text };
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: `${path.basename(file)} is not a JSON object` };
    return { exists: true, data, text };
  } catch {
    return { error: `${path.basename(file)} is not valid JSON; fix or remove it, then try again` };
  }
}

function stamp(date = new Date()) {
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

// The permanent first backup: the oldest copy that does not contain Xeni's hooks (an older
// timestamped backup, or the file itself if Xeni has not changed it yet). Made once.
async function keepFirst(file, names) {
  const first = `${file}.xeni-first-backup`;
  try {
    await fs.access(first);
    return;
  } catch { /* not there yet */ }
  const dir = path.dirname(file);
  for (const candidate of [...names.map((n) => path.join(dir, n)), file]) {
    try {
      const text = await fs.readFile(candidate, 'utf8');
      if (/xenirelay\.exe/i.test(text)) continue;
      await fs.copyFile(candidate, first, 1 /* COPYFILE_EXCL */);
      return;
    } catch { /* try the next one */ }
  }
}

async function backup(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  await keepFirst(file, (await fs.readdir(dir)).filter((n) => n.startsWith(`${base}.xeni-backup-`)).sort());
  await fs.copyFile(file, path.join(dir, `${base}.xeni-backup-${stamp()}`));
  const names = (await fs.readdir(dir)).filter((n) => n.startsWith(`${base}.xeni-backup-`)).sort();
  for (const old of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) {
    await fs.rm(path.join(dir, old), { force: true });
  }
}

// Writes data as JSON. Backs the old file up first (only when it exists and the content changes).
async function writeJson(file, data, previousText) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  if (previousText !== undefined && previousText.replace(/^﻿/, '').trim() === text.trim()) return false;
  // Refuse to replace a file that someone else changed since it was read (or that appeared).
  const now = await readJson(file);
  const same = previousText === undefined ? now.exists === false : (now.text !== undefined && now.text === previousText.replace(/^﻿/, ''));
  if (!same) {
    const err = new Error(`${path.basename(file)} changed while Xeni was editing it`);
    err.code = 'XENI_CHANGED';
    throw err;
  }
  if (previousText !== undefined) await backup(file);
  const temp = `${file}.xeni-tmp-${process.pid}`;
  await fs.writeFile(temp, text, 'utf8');
  try {
    await fs.rename(temp, file);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
  return true;
}

module.exports = { readJson, writeJson };
