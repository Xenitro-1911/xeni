// Mascot skins (docs/skins-contract.md): the skins packaged in assets/skins/<id>/, loaded once at
// startup, and which one is chosen (settings.json: mascot.skin, through settings.js).
//
//   folder    assets/skins under the app's own path (app.getAppPath(): the app.asar when
//             packaged, read with Electron's asar-aware fs; the project folder in dev). Only
//             that folder is ever read, and nothing in it is ever written
//   manifest  skin.json (16 KB at most): { id (the folder's name, [a-z0-9-]{1,24}), name (1 to 40
//             characters), version: 1, mascot, preview (file names in the same folder: no
//             separators, ".svg"), glow, accent (hex colours), tintHolding?, tintZip? (hex),
//             tintTarget? (up to eight safe ids in mascot.svg) }
//   svg       read (512 KB at most) and cleaned here first (script, foreignObject and style
//             elements, on* and style attributes, @import, href and url() that point anywhere
//             but "#...", and javascript: are removed; a DOCTYPE or ENTITY rejects the file);
//             the mascot must have the 72-unit viewBox and the ids and classes the page
//             animates. The renderer parses it and cleans the DOM again before using it
//   invalid   a skin that fails any check is skipped with one log line (its folder name and the
//             reason; never its content), and loading carries on: nothing here throws
//   choice    the saved id if that skin loaded, else classic, else the first that loaded
//
// The page gets: list() -> [{ id, name, preview (a data: URL), glow, accent, tintHolding, tintZip }]
// and current() -> { id, name, svg, glow, accent, tintHolding, tintZip, tintTarget }.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { describeError } = require('./errors');
const store = require('./settings');

const SKIN_ID = /^[a-z0-9-]{1,24}$/;
const FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,59}\.svg$/;
const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const TINT_TARGET_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_SVG_BYTES = 512 * 1024;
const MAX_SKINS = 64;
const MAX_NAME_CHARS = 40;
const DEFAULT_ID = 'classic';
const SETTING_KEY = 'mascot.skin';
// What the page animates: the mascot's SVG must have these (docs/skins-contract.md).
const REQUIRED_ID = 'eyes';
const REQUIRED_CLASSES = ['eyes', 'eye', 'yawn-mouth', 'drop-mouth', 'status-light', 'status-glyph', 'lock-badge', 'shelf-tint', 'zip-tint'];

let skins = new Map(); // id -> skin
let currentId = null;
let onChange = () => {};
const selectListeners = new Set(); // fn(id): after select() took a skin (skin-modes.js keeps `single` equal)

// --- Checks -----------------------------------------------------------------------------------

const isId = (value) => typeof value === 'string' && SKIN_ID.test(value);
const isHex = (value) => typeof value === 'string' && HEX.test(value);
const isFileName = (value) => typeof value === 'string' && FILE_NAME.test(value) && !value.includes('..');
const isTintTargetId = (value) => typeof value === 'string' && TINT_TARGET_ID.test(value);

class SkinError extends Error {}

function readSmall(file, limit) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new SkinError(`${path.basename(file)} is not a file`);
  if (stat.size > limit) throw new SkinError(`${path.basename(file)} is too big`);
  return fs.readFileSync(file, 'utf8');
}

// tintTarget is deliberately non-fatal: old and independently authored skins continue loading
// with their original full-mascot overlays if it is absent or unusable.
function checkTintTarget(value) {
  if (value === undefined) return { tintTarget: null, tintTargetProblem: null };
  if (!Array.isArray(value) || value.length > 8 || value.some((id) => !isTintTargetId(id))) {
    return { tintTarget: null, tintTargetProblem: 'tintTarget must be an array of at most 8 valid SVG ids' };
  }
  if (!value.length) return { tintTarget: [], tintTargetProblem: 'tintTarget is empty' };
  return { tintTarget: value, tintTargetProblem: null };
}

function tintTargetIdsInSvg(ids, svg) {
  if (!Array.isArray(ids) || !ids.length) return [];
  return ids.filter((id) => new RegExp(`\\bid\\s*=\\s*["']${id}["']`).test(svg));
}

// skin.json -> the checked manifest; throws a SkinError saying what is wrong.
function checkManifest(text, folder) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SkinError('skin.json is not JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new SkinError('skin.json is not an object');
  if (raw.id !== folder) throw new SkinError('id does not match the folder name');
  if (raw.version !== 1) throw new SkinError('version must be 1');
  const name = typeof raw.name === 'string' ? raw.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() : '';
  if (!name || Array.from(name).length > MAX_NAME_CHARS) throw new SkinError(`name must be 1 to ${MAX_NAME_CHARS} characters`);
  if (!isFileName(raw.mascot)) throw new SkinError('mascot must be a plain .svg file name');
  if (!isFileName(raw.preview)) throw new SkinError('preview must be a plain .svg file name');
  if (!isHex(raw.glow)) throw new SkinError('glow must be a hex colour');
  if (!isHex(raw.accent)) throw new SkinError('accent must be a hex colour');
  for (const key of ['tintHolding', 'tintZip']) {
    if (raw[key] !== undefined && !isHex(raw[key])) throw new SkinError(`${key} must be a hex colour`);
  }
  const { tintTarget, tintTargetProblem } = checkTintTarget(raw.tintTarget);
  return {
    id: raw.id,
    name,
    mascot: raw.mascot,
    preview: raw.preview,
    glow: raw.glow,
    accent: raw.accent,
    tintHolding: raw.tintHolding || null,
    tintZip: raw.tintZip || null,
    tintTarget,
    tintTargetProblem,
  };
}

// The first cleaning of an SVG file's text (the renderer cleans the parsed DOM again). Throws a
// SkinError for what can't be cleaned safely.
function sanitizeSvg(text, label) {
  let svg = String(text).replace(/^﻿/, '');
  if (/<!DOCTYPE|<!ENTITY/i.test(svg)) throw new SkinError(`${label}: DOCTYPE or ENTITY`);
  if (/javascript\s*:/i.test(svg)) throw new SkinError(`${label}: javascript: URL`);
  svg = svg
    .replace(/<\?[\s\S]*?\?>/g, '') // <?xml ...?> and other processing instructions
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\/>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, '')
    .replace(/<foreignObject\b[^>]*\/>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<style\b[^>]*\/>/gi, '')
    .replace(/@import[^;>]*;?/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+style\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+(?:xlink:)?href\s*=\s*(?:"(?!#)[^"]*"|'(?!#)[^']*')/gi, '')
    .replace(/url\(\s*(['"]?)(?!#)[^)]*\)/gi, 'none');
  if (/<(?:script|foreignObject|iframe|embed|object|image|audio|video)\b/i.test(svg)) throw new SkinError(`${label}: a forbidden element`);
  if (!/^\s*(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(svg)) throw new SkinError(`${label}: not an <svg> document`);
  return svg.trim();
}

function checkMascot(svg) {
  const root = /<svg\b[^>]*>/i.exec(svg);
  if (!root || !/\bviewBox\s*=\s*["']\s*0[\s,]+0[\s,]+72[\s,]+72\s*["']/.test(root[0])) throw new SkinError('mascot.svg needs viewBox="0 0 72 72"');
  if (!new RegExp(`\\bid\\s*=\\s*["']${REQUIRED_ID}["']`).test(svg)) throw new SkinError(`mascot.svg needs id="${REQUIRED_ID}"`);
  const classes = new Set();
  for (const match of svg.matchAll(/\bclass\s*=\s*["']([^"']*)["']/g)) for (const name of match[1].split(/\s+/)) classes.add(name);
  const missing = REQUIRED_CLASSES.filter((name) => !classes.has(name));
  if (missing.length) throw new SkinError(`mascot.svg lacks class ${missing.join(', ')}`);
  // The sticks (privacy.js) go behind the body: the first <rect> right under the root.
  if (!/<svg\b[^>]*>[\s\S]*?<rect\b/i.test(svg)) throw new SkinError('mascot.svg needs a body <rect>');
}

// --- Loading ------------------------------------------------------------------------------------

function skinsDir() {
  return path.join(app.getAppPath(), 'assets', 'skins');
}

function loadSkin(dir, folder) {
  const manifest = checkManifest(readSmall(path.join(dir, 'skin.json'), MAX_MANIFEST_BYTES), folder);
  const svg = sanitizeSvg(readSmall(path.join(dir, manifest.mascot), MAX_SVG_BYTES), manifest.mascot);
  checkMascot(svg);
  const preview = sanitizeSvg(readSmall(path.join(dir, manifest.preview), MAX_SVG_BYTES), manifest.preview);
  const tintTarget = tintTargetIdsInSvg(manifest.tintTarget, svg);
  const tintTargetProblem = manifest.tintTargetProblem || (manifest.tintTarget && !tintTarget.length
    ? 'none of its ids occur in sanitized mascot.svg'
    : null);
  if (tintTargetProblem) console.warn(`[xeni] skins: tintTarget ignored for "${folder}": ${tintTargetProblem}`);
  const { tintTargetProblem: ignoredProblem, ...checkedManifest } = manifest;
  return { ...checkedManifest, tintTarget: tintTarget.length ? tintTarget : null, svg, previewUrl: `data:image/svg+xml;base64,${Buffer.from(preview, 'utf8').toString('base64')}` };
}

function loadAll() {
  const found = new Map();
  let folders = [];
  try {
    folders = fs.readdirSync(skinsDir()).sort();
  } catch (err) {
    console.warn('[xeni] skins: no skins folder:', describeError(err));
    return found;
  }
  for (const folder of folders) {
    if (found.size >= MAX_SKINS) break;
    if (!isId(folder)) continue; // not a skin's folder (e.g. a dot file)
    const dir = path.join(skinsDir(), folder);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      found.set(folder, loadSkin(dir, folder));
    } catch (err) {
      const reason = err instanceof SkinError ? err.message : describeError(err);
      console.warn(`[xeni] skins: skipped "${folder}": ${reason}`);
    }
  }
  return found;
}

function pickId(wanted) {
  if (isId(wanted) && skins.has(wanted)) return wanted;
  if (skins.has(DEFAULT_ID)) return DEFAULT_ID;
  return skins.size ? skins.keys().next().value : null;
}

// --- API -----------------------------------------------------------------------------------------

// changed(skin): after the choice changes (index.js sends it to the page).
function init(changed) {
  if (typeof changed === 'function') onChange = changed;
  try {
    skins = loadAll();
  } catch (err) {
    console.error('[xeni] skins: could not load:', describeError(err));
    skins = new Map();
  }
  currentId = pickId(store.read(SETTING_KEY));
  if (!currentId) console.error('[xeni] skins: no skin could be loaded');
  else if (store.read(SETTING_KEY) !== currentId) console.warn('[xeni] skins: the chosen skin is missing, using', currentId);
}

const has = (id) => isId(id) && skins.has(id);

function list() {
  return [...skins.values()].map((s) => ({
    id: s.id,
    name: s.name,
    preview: s.previewUrl,
    glow: s.glow,
    accent: s.accent,
    tintHolding: s.tintHolding,
    tintZip: s.tintZip,
  }));
}

const shape = (s) => ({ id: s.id, name: s.name, svg: s.svg, glow: s.glow, accent: s.accent, tintHolding: s.tintHolding, tintZip: s.tintZip, tintTarget: s.tintTarget });

// The chosen skin, as the page needs it to show it.
function current() {
  const s = currentId ? skins.get(currentId) : null;
  return s ? shape(s) : null;
}

// Any loaded skin, same shape (the page shows the skin of the current mode: skin-modes.js), or null.
function byId(id) {
  return has(id) ? shape(skins.get(id)) : null;
}

// The ids of the loaded skins, in list order.
function ids() {
  return [...skins.keys()];
}

function onSelect(fn) {
  if (typeof fn === 'function') selectListeners.add(fn);
}

function currentIdOf() {
  return currentId || DEFAULT_ID;
}

// The choice (a loaded skin's id): saved, and the page told. Returns whether it was taken.
function select(id) {
  if (!has(id)) return false;
  store.write(SETTING_KEY, id);
  const changed = id !== currentId;
  currentId = id;
  if (changed) {
    try {
      onChange(current());
    } catch (err) {
      console.error('[xeni] skins: a change listener failed:', describeError(err));
    }
  }
  for (const fn of selectListeners) {
    try {
      fn(id);
    } catch (err) {
      console.error('[xeni] skins: a select listener failed:', describeError(err));
    }
  }
  return true;
}

module.exports = { init, isId, has, list, current, byId, ids, onSelect, currentId: currentIdOf, select, sanitizeSvg, checkManifest, checkMascot, checkTintTarget, tintTargetIdsInSvg };
