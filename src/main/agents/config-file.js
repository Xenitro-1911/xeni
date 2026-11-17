// Shared by the agent adapters: read a JSON config file safely, back it up, write it atomically.
// Rules (contract): a backup next to the file (name.xeni-backup-YYYYMMDD-HHMMSS) before the first
// change, at most 3 kept; temp file + rename; an unparsable file is refused, never overwritten.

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
  if (!text.trim()) return { exists: true, data: {} };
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

async function backup(file) {
  const dir = path.dirname(file);
  const base = path.basename(file);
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
