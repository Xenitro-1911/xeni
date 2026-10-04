// Wallpapers (F10): the user's wallpaper pictures, kept as copies in Xeni's data folder, applied
// to the desktop with wallpaper.js. The list lives here in the main process; the renderer only
// ever sees ids, names, sizes and small data-URL images, and asks for everything by id.
//
//   storage   <userData>/wallpapers/<id>/ holds image.<jpg|png|bmp> (a copy: originals are only
//             read), preview.jpg (fits 480 px), thumb.jpg (fits 96 px) and meta.json (its name and
//             when it was added, for rebuilding a lost index). The index, wallpapers.json in
//             userData: { version: 1, original, wallpapers: [{ id, name, ext, width, height,
//             addedAt }] }, read with a 1 MB limit and validated entry by entry, written atomically
//             (temp file + rename), like projects.json. Unreadable: rebuilt from the folders
//   adding    at most 50 wallpapers and 50 MB per image (the source file); the type comes from
//             the first bytes (jpg, png, webp, bmp), never the name; the size from the header.
//             jpg and png are copied as they are. webp and bmp (which nativeImage can't decode)
//             are converted to png: the bytes go to Xeni's sandboxed renderer, which decodes them
//             with Chromium off its UI thread and sends a png back (requestConversion /
//             converted), at full size up to the largest monitor or 3840x2160, whichever is
//             larger; main only checks the png it gets (size, signature, header). The images
//             for the grid and the preview are made once, when it is added
//             (nativeImage.createThumbnailFromPath, one image at a time, the main process
//             yielding between them)
//   applying  Fill on all monitors, through wallpaper.js; one at a time. Before the very first,
//             the wallpaper in use (its path and fit, and a copy of the picture in
//             <userData>/wallpapers/original/) is kept as the "Original", which can be restored:
//             from its own path if that file is still there (and isn't Windows' own cached copy,
//             which changes with every wallpaper), otherwise from the copy
//
// Nothing about wallpapers (names, paths) is logged; only real failures, through describeError.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app, dialog, nativeImage, screen } = require('electron');
const { describeError } = require('./errors');
const wallpaper = require('./wallpaper');

const MAX_WALLPAPERS = 50;
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_SMALL_IMAGE_BYTES = 2 * 1024 * 1024; // a stored thumb or preview, read back
const MAX_NAME_CHARS = 60;
const MAX_DIMENSION = 65535;
const THUMB_PX = 96;
const PREVIEW_PX = 480;
const JPEG_QUALITY = 82;
const ORIGINAL = 'original';
const EXTENSIONS = ['jpg', 'png', 'bmp']; // stored copies (bmp: added before conversion existed)
const CONVERTED = new Set(['webp', 'bmp']); // converted to png on import
const CONVERT_MIME = { webp: 'image/webp', bmp: 'image/bmp' };
const CONVERT_TIMEOUT_MS = 60000;
const MAX_CONVERTED_BYTES = 200 * 1024 * 1024; // the png that comes back
const CAP_WIDTH = 3840; // converted pictures fit max(the largest monitor, 3840x2160)
const CAP_HEIGHT = 2160;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Windows' own copies of the current wallpaper: they change with it, so never restored from.
const WINDOWS_CACHE = /\\Microsoft\\Windows\\Themes\\/i;

let getWindow = () => null;
let onChange = () => {};
let data = emptyData();
let dialogOpen = false;
let applying = false;
let adding = Promise.resolve(); // adds run one after another
let requestConversion = () => false; // (job) => whether it could be sent to the renderer
const conversions = new Map(); // request id -> { resolve, timer, width, height }

function emptyData() {
  return { version: 1, original: null, wallpapers: [] };
}

// --- Paths --------------------------------------------------------------------------------------

const root = () => path.join(app.getPath('userData'), 'wallpapers');
const folderOf = (id) => path.join(root(), id);
const imageOf = (id, ext) => path.join(folderOf(id), `image.${ext}`);
const thumbOf = (id) => path.join(folderOf(id), 'thumb.jpg');
const previewOf = (id) => path.join(folderOf(id), 'preview.jpg');
const indexFile = () => path.join(app.getPath('userData'), 'wallpapers.json');

// An absolute path on a local drive (C:\...): no UNC, no \\?\ or \\.\.
function isLocalPath(p) {
  return typeof p === 'string' && p.length > 3 && p.length <= 32767 && /^[A-Za-z]:[\\/]/.test(p) && !p.includes('\0');
}

const isId = (id) => typeof id === 'string' && (id === ORIGINAL || (id.length === 36 && UUID.test(id)));

function cleanName(value) {
  if (typeof value !== 'string') return 'Wallpaper';
  // eslint-disable-next-line no-control-regex
  const name = Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim()).slice(0, MAX_NAME_CHARS).join('').trim();
  return name || 'Wallpaper';
}

function uniqueName(name) {
  const taken = new Set(data.wallpapers.map((entry) => entry.name.toLowerCase()));
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${name} (${n})`;
  return candidate;
}

// --- Image type and size from the file's first bytes ----------------------------------------------

function imageType(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg';
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47 && head.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (head.length >= 26 && head[0] === 0x42 && head[1] === 0x4d) return 'bmp';
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// JPEG: walk the segments to the frame header (SOFn).
async function jpegSize(handle, fileSize) {
  const buffer = Buffer.alloc(9);
  let offset = 2;
  for (let guard = 0; guard < 2000 && offset + 4 <= fileSize; guard++) {
    const { bytesRead } = await handle.read(buffer, 0, 9, offset);
    if (bytesRead < 4 || buffer[0] !== 0xff) return null;
    const marker = buffer[1];
    if (marker === 0xff) {
      offset += 1; // fill byte
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // no frame header before the data
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return bytesRead < 9 ? null : { width: buffer.readUInt16BE(7), height: buffer.readUInt16BE(5) };
    }
    offset += 2 + buffer.readUInt16BE(2);
  }
  return null;
}

// { width, height } from the header, or null.
async function imageSize(handle, type, head, fileSize) {
  let size = null;
  if (type === 'png') {
    if (head.length >= 24 && head.toString('latin1', 12, 16) === 'IHDR') size = { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
  } else if (type === 'bmp') {
    const headerSize = head.readUInt32LE(14);
    if (headerSize === 12) size = { width: head.readUInt16LE(18), height: head.readUInt16LE(20) };
    else if (headerSize >= 40) size = { width: Math.abs(head.readInt32LE(18)), height: Math.abs(head.readInt32LE(22)) };
  } else if (type === 'jpg') {
    size = await jpegSize(handle, fileSize);
  } else if (type === 'webp' && head.length >= 30) {
    const chunk = head.toString('latin1', 12, 16);
    if (chunk === 'VP8 ' && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
      size = { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
    } else if (chunk === 'VP8L' && head[20] === 0x2f) {
      const bits = head.readUInt32LE(21);
      size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (chunk === 'VP8X') {
      size = { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 };
    }
  }
  if (!size || !(size.width >= 1 && size.width <= MAX_DIMENSION && size.height >= 1 && size.height <= MAX_DIMENSION)) return null;
  return size;
}

// Checks a picture on disk: a regular file of at most MAX_IMAGE_BYTES, a type we take, and a size
// in its header. { type, width, height, bytes } or { error }.
async function inspect(file) {
  let handle;
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return { error: 'unreadable' };
    if (stat.size > MAX_IMAGE_BYTES) return { error: 'too-big' };
    handle = await fs.promises.open(file, 'r');
    const head = Buffer.alloc(32);
    const { bytesRead } = await handle.read(head, 0, 32, 0);
    const type = imageType(head.subarray(0, bytesRead));
    if (!type) return { error: 'unsupported' };
    const size = await imageSize(handle, type, head.subarray(0, bytesRead), stat.size);
    if (!size) return { error: 'decode' };
    return { type, ...size, bytes: stat.size };
  } catch {
    return { error: 'unreadable' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

// The preview (fits PREVIEW_PX) and thumbnail (fits THUMB_PX) of a stored picture, as JPEG files
// next to it. The picture is decoded once (Windows' thumbnailer, which reads jpg, png and bmp);
// the thumbnail is made from the preview. Throws if it can't be decoded.
async function makeSmallImages(id, ext) {
  const preview = await nativeImage.createThumbnailFromPath(imageOf(id, ext), { width: PREVIEW_PX, height: PREVIEW_PX });
  if (!preview || preview.isEmpty()) throw new Error('could not decode the picture');
  const { width, height } = preview.getSize();
  const scale = Math.min(1, THUMB_PX / Math.max(width, height));
  const thumb = scale < 1 ? preview.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), quality: 'good' }) : preview;
  await fs.promises.writeFile(previewOf(id), preview.toJPEG(JPEG_QUALITY));
  await fs.promises.writeFile(thumbOf(id), thumb.toJPEG(JPEG_QUALITY));
}

// The main process gets a turn between two pictures.
const breathe = () => new Promise((resolve) => setImmediate(resolve));

// --- Storage ------------------------------------------------------------------------------------

function validEntry(entry, seen) {
  if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || !UUID.test(entry.id)) return null;
  if (seen.has(entry.id.toLowerCase()) || !EXTENSIONS.includes(entry.ext)) return null;
  const width = Number(entry.width);
  const height = Number(entry.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) return null;
  const addedAt = Number.isFinite(entry.addedAt) ? entry.addedAt : 0;
  return { id: entry.id.toLowerCase(), name: cleanName(entry.name), ext: entry.ext, width, height, addedAt };
}

const STYLE_TEXT = /^\d{1,2}$/;

function validOriginal(original) {
  if (original === null || typeof original !== 'object') return null;
  const result = {
    path: typeof original.path === 'string' && original.path.length <= 32767 ? original.path : '',
    style: STYLE_TEXT.test(original.style) ? original.style : wallpaper.FILL.style,
    tile: STYLE_TEXT.test(original.tile) ? original.tile : wallpaper.FILL.tile,
    ext: EXTENSIONS.includes(original.ext) ? original.ext : null,
    width: Number.isInteger(original.width) ? original.width : 0,
    height: Number.isInteger(original.height) ? original.height : 0,
  };
  return result;
}

// The index, validated entry by entry; entries whose picture is gone are dropped. null when it
// is missing or unreadable (then rebuilt from the folders).
function load() {
  let saved;
  try {
    const file = indexFile();
    if (fs.statSync(file).size > MAX_INDEX_BYTES) return null;
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return err.code === 'ENOENT' ? emptyData() : null;
  }
  if (saved === null || typeof saved !== 'object' || !Array.isArray(saved.wallpapers)) return null;
  const result = emptyData();
  result.original = validOriginal(saved.original);
  const seen = new Set();
  for (const raw of saved.wallpapers) {
    if (result.wallpapers.length >= MAX_WALLPAPERS) break;
    const entry = validEntry(raw, seen);
    if (!entry || !fs.existsSync(imageOf(entry.id, entry.ext))) {
      result.dropped = true; // saved again without it
      continue;
    }
    seen.add(entry.id);
    result.wallpapers.push(entry);
  }
  return result;
}

// A lost or broken index: the list again from the folders (each picture's meta.json for its
// name, its header for its size). The Original, if its copy is there, comes back as that copy
// with Fill (its own path and fit were only in the index).
async function rebuild() {
  const result = emptyData();
  let folders = [];
  try {
    folders = await fs.promises.readdir(root(), { withFileTypes: true });
  } catch {
    return result;
  }
  const seen = new Set();
  for (const folder of folders) {
    if (!folder.isDirectory() || folder.isSymbolicLink()) continue;
    const id = folder.name.toLowerCase();
    for (const ext of EXTENSIONS) {
      const file = imageOf(id, ext);
      if (!fs.existsSync(file)) continue;
      const info = await inspect(file);
      if (info.error || info.type !== ext) break;
      if (id === ORIGINAL) {
        result.original = { path: '', style: wallpaper.FILL.style, tile: wallpaper.FILL.tile, ext, width: info.width, height: info.height };
        break;
      }
      if (!UUID.test(id) || seen.has(id) || result.wallpapers.length >= MAX_WALLPAPERS) break;
      let meta = {};
      try {
        meta = JSON.parse(await fs.promises.readFile(path.join(folderOf(id), 'meta.json'), 'utf8'));
      } catch {
        // No name: "Wallpaper".
      }
      seen.add(id);
      result.wallpapers.push({ id, name: cleanName(meta && meta.name), ext, width: info.width, height: info.height, addedAt: Number.isFinite(meta && meta.addedAt) ? meta.addedAt : 0 });
      break;
    }
  }
  result.wallpapers.sort((a, b) => a.addedAt - b.addedAt);
  const names = new Set();
  for (const entry of result.wallpapers) {
    let name = entry.name;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${entry.name} (${n})`;
    entry.name = name;
    names.add(name.toLowerCase());
  }
  return result;
}

let saving = false;
let queuedSave = null;

function save() {
  queuedSave = JSON.stringify(data, null, 2);
  if (!saving) flushSaves().catch((err) => console.error('[xeni] could not save wallpapers:', describeError(err)));
}

async function flushSaves() {
  saving = true;
  const file = indexFile();
  const temp = `${file}.tmp`;
  while (queuedSave !== null) {
    const text = queuedSave;
    queuedSave = null;
    try {
      await fs.promises.writeFile(temp, text);
      await fs.promises.rename(temp, file);
    } catch (err) {
      console.error('[xeni] could not save wallpapers:', describeError(err));
    }
  }
  saving = false;
}

// Removes a wallpaper's own folder (a link in its place is removed, never followed).
async function removeFolder(id) {
  const folder = folderOf(id);
  try {
    const stat = await fs.promises.lstat(folder);
    if (stat.isSymbolicLink()) await fs.promises.unlink(folder).catch(() => fs.promises.rmdir(folder));
    else await fs.promises.rm(folder, { recursive: true, force: true });
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[xeni] wallpapers: could not remove a folder:', describeError(err));
  }
}

// --- The Original ------------------------------------------------------------------------------------

const exists = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// The file the Original is restored from: its own path if usable, else its copy; or null.
function originalSource() {
  const original = data.original;
  if (!original) return null;
  if (original.path && original.path.length <= wallpaper.MAX_SET_PATH_CHARS && !WINDOWS_CACHE.test(original.path) && isLocalPath(original.path) && exists(original.path)) {
    return original.path;
  }
  if (original.ext && exists(imageOf(ORIGINAL, original.ext))) return imageOf(ORIGINAL, original.ext);
  return null;
}

// Before the first wallpaper Xeni ever applies: the current one becomes the Original (its path,
// its fit, and a copy of the picture with its preview and thumbnail).
async function captureOriginal() {
  if (data.original) return;
  const current = wallpaper.currentPath() || '';
  const fit = wallpaper.currentStyle() || wallpaper.FILL;
  const original = { path: current, style: fit.style, tile: fit.tile, ext: null, width: 0, height: 0 };
  if (current && current.length <= 32767) {
    const info = await inspect(current);
    if (!info.error && EXTENSIONS.includes(info.type)) {
      try {
        await removeFolder(ORIGINAL);
        await fs.promises.mkdir(folderOf(ORIGINAL), { recursive: true });
        await fs.promises.copyFile(current, imageOf(ORIGINAL, info.type));
        await makeSmallImages(ORIGINAL, info.type);
        Object.assign(original, { ext: info.type, width: info.width, height: info.height });
      } catch (err) {
        console.warn('[xeni] wallpapers: could not keep a copy of the original:', describeError(err));
        await removeFolder(ORIGINAL);
      }
    }
  }
  data.original = original;
  save();
}

// --- The list for the renderer ---------------------------------------------------------------------

const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' && a !== '' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// { max, original: { available, current, width, height } | null, wallpapers: [{ id, name, width,
// height, current }] }. current: the wallpaper Windows uses right now (so a change made in
// Settings clears it).
function list() {
  const now = wallpaper.currentPath();
  const original = data.original;
  const source = originalSource();
  return {
    max: MAX_WALLPAPERS,
    original: original
      ? {
          available: source !== null,
          current: source !== null && (samePath(now, original.path) || samePath(now, source)),
          width: original.width,
          height: original.height,
        }
      : null,
    wallpapers: data.wallpapers.map((entry) => ({
      id: entry.id,
      name: entry.name,
      width: entry.width,
      height: entry.height,
      current: samePath(now, imageOf(entry.id, entry.ext)),
    })),
  };
}

function changed() {
  try {
    onChange(list());
  } catch {
    // The window may be gone.
  }
}

// --- Images for the grid and the preview ---------------------------------------------------------------

async function readSmallImage(file) {
  const stat = await fs.promises.stat(file);
  if (!stat.isFile() || stat.size > MAX_SMALL_IMAGE_BYTES) throw new Error('not a small image');
  return `data:image/jpeg;base64,${(await fs.promises.readFile(file)).toString('base64')}`;
}

// The stored file for an id: { id, ext, name, width, height } or null.
function storedEntry(id) {
  if (id === ORIGINAL) {
    const original = data.original;
    return original && original.ext ? { id: ORIGINAL, ext: original.ext, name: 'Original', width: original.width, height: original.height } : null;
  }
  return data.wallpapers.find((entry) => entry.id === id) || null;
}

// A thumbnail or preview data URL; one lost from the folder is made again from the picture.
async function smallImage(id, which) {
  const entry = storedEntry(id);
  if (!entry) return null;
  const file = which === 'thumb' ? thumbOf(entry.id) : previewOf(entry.id);
  try {
    return await readSmallImage(file);
  } catch {
    try {
      await makeSmallImages(entry.id, entry.ext);
      return await readSmallImage(file);
    } catch {
      return null;
    }
  }
}

function thumb(id) {
  return isId(id) ? smallImage(id, 'thumb') : Promise.resolve(null);
}

// { dataUrl, name, width, height } or null.
async function preview(id) {
  if (!isId(id)) return null;
  const entry = storedEntry(id);
  if (!entry) return null;
  const dataUrl = await smallImage(id, 'preview');
  return dataUrl ? { dataUrl, name: entry.name, width: entry.width, height: entry.height } : null;
}

// --- Adding ------------------------------------------------------------------------------------------

// One picture: checked, copied into its own folder, its small images made, listed. { ok } or
// { error }.
async function addOne(file) {
  if (data.wallpapers.length >= MAX_WALLPAPERS) return { error: 'too-many' };
  if (!isLocalPath(file)) return { error: 'unreadable' };
  const info = await inspect(file);
  if (info.error) return info;
  const id = crypto.randomUUID();
  const name = uniqueName(cleanName(path.basename(file, path.extname(file))));
  const addedAt = Date.now();
  const convert = CONVERTED.has(info.type);
  const ext = convert ? 'png' : info.type;
  let size = { width: info.width, height: info.height };
  try {
    await fs.promises.mkdir(folderOf(id), { recursive: true });
    if (convert) {
      size = await convertToPng(file, info, imageOf(id, ext));
    } else {
      await fs.promises.copyFile(file, imageOf(id, ext), fs.constants.COPYFILE_EXCL);
    }
    await makeSmallImages(id, ext);
    await fs.promises.writeFile(path.join(folderOf(id), 'meta.json'), JSON.stringify({ name, addedAt }));
  } catch (err) {
    console.warn('[xeni] wallpapers: could not add a picture:', describeError(err));
    await removeFolder(id);
    return { error: 'decode' };
  }
  data.wallpapers.push({ id, name, ext, width: size.width, height: size.height, addedAt });
  return { ok: true };
}

// --- Converting webp and bmp (in the renderer) -----------------------------------------------------------

// The size a converted picture is made at: its own, scaled down (never up) to fit
// max(the largest monitor in device pixels, CAP_WIDTH x CAP_HEIGHT).
function convertedSize(width, height) {
  let capWidth = CAP_WIDTH;
  let capHeight = CAP_HEIGHT;
  try {
    for (const display of screen.getAllDisplays()) {
      capWidth = Math.max(capWidth, Math.round(display.size.width * display.scaleFactor));
      capHeight = Math.max(capHeight, Math.round(display.size.height * display.scaleFactor));
    }
  } catch {
    // The defaults.
  }
  const scale = Math.min(1, capWidth / width, capHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// The renderer decodes the bytes and sends back a png of the given size (or nothing). The png is
// checked here (size, signature, header) and written to target. Resolves to its { width, height };
// throws if it couldn't be converted.
async function convertToPng(file, info, target) {
  const bytes = await fs.promises.readFile(file);
  const size = convertedSize(info.width, info.height);
  const requestId = crypto.randomUUID();
  const png = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      conversions.delete(requestId);
      resolve(null);
    }, CONVERT_TIMEOUT_MS);
    conversions.set(requestId, { resolve, timer, ...size });
    if (!requestConversion({ id: requestId, bytes, type: CONVERT_MIME[info.type], width: size.width, height: size.height })) {
      clearTimeout(timer);
      conversions.delete(requestId);
      resolve(null);
    }
  });
  if (!png) throw new Error('the picture could not be converted');
  await fs.promises.writeFile(target, png, { flag: 'wx' });
  return size;
}

// From the renderer: the png for a conversion request, or null. Taken only for a request still
// waiting, and only if it is a png of the size asked for.
function converted(requestId, bytes) {
  const pending = conversions.get(requestId);
  if (!pending) return;
  conversions.delete(requestId);
  clearTimeout(pending.timer);
  const png = bytes instanceof Uint8Array && bytes.length > 33 && bytes.length <= MAX_CONVERTED_BYTES ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length) : null;
  const ok =
    png &&
    imageType(png.subarray(0, 32)) === 'png' &&
    png.toString('latin1', 12, 16) === 'IHDR' &&
    Math.abs(png.readUInt32BE(16) - pending.width) <= 1 &&
    Math.abs(png.readUInt32BE(20) - pending.height) <= 1;
  pending.resolve(ok ? png : null);
}

// Add pictures (the picker's, or dropped ones: absolute local paths, checked again here). One add
// at a time. { added, refused, reasons: [codes] }.
function add(files) {
  const run = async () => {
    const result = { added: 0, refused: 0, reasons: [] };
    for (const file of files) {
      const one = await addOne(file);
      if (one.ok) {
        result.added += 1;
      } else {
        result.refused += 1;
        if (!result.reasons.includes(one.error)) result.reasons.push(one.error);
      }
      await breathe();
    }
    if (result.added) {
      save();
      changed();
    }
    return result;
  };
  const next = adding.then(run, run);
  adding = next.catch(() => {});
  return next;
}

// The "+" dot: the file picker (several at once), then add. { added, refused, reasons } or
// { cancelled } or { error: 'busy' }.
async function pick() {
  const win = getWindow();
  if (dialogOpen || !win) return { error: 'busy' };
  dialogOpen = true;
  let chosen;
  try {
    chosen = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'bmp', 'webp'] }],
    });
  } finally {
    dialogOpen = false;
  }
  if (chosen.canceled || !chosen.filePaths.length) return { cancelled: true };
  return add(chosen.filePaths.slice(0, MAX_WALLPAPERS));
}

// --- Applying and removing -----------------------------------------------------------------------------

// Apply a wallpaper (or the Original). { ok } or { error: 'busy' | 'not-found' | 'unavailable' |
// 'failed' }.
async function apply(id) {
  if (!isId(id)) return { error: 'not-found' };
  if (applying) return { error: 'busy' };
  applying = true;
  try {
    await captureOriginal();
    let file;
    let fit = wallpaper.FILL;
    if (id === ORIGINAL) {
      file = originalSource();
      if (!file) return { error: 'unavailable' };
      fit = { style: data.original.style, tile: data.original.tile };
    } else {
      const entry = data.wallpapers.find((candidate) => candidate.id === id);
      if (!entry) return { error: 'not-found' };
      file = imageOf(entry.id, entry.ext);
      if (!exists(file)) return { error: 'unavailable' };
    }
    const ok = await wallpaper.apply(file, fit);
    changed();
    return ok ? { ok: true } : { error: 'failed' };
  } catch (err) {
    console.warn('[xeni] wallpapers: could not apply:', describeError(err));
    return { error: 'failed' };
  } finally {
    applying = false;
  }
}

// Remove a wallpaper: its copy and small images are deleted. The desktop is left as it is, even
// if it was the one applied. { ok } or { error: 'not-found' }.
async function remove(id) {
  if (!isId(id) || id === ORIGINAL) return { error: 'not-found' };
  const before = data.wallpapers.length;
  data.wallpapers = data.wallpapers.filter((entry) => entry.id !== id);
  if (data.wallpapers.length === before) return { error: 'not-found' };
  save();
  changed();
  await removeFolder(id);
  return { ok: true };
}

// The grid opened: the list as it is now (the applied ring follows Windows' current wallpaper).
function refresh() {
  return list();
}

// getWin: () => the main window (dialog parent); send(list): pushes the list to the renderer;
// convert(job): asks the renderer to convert a picture ({ id, bytes, type, width, height }),
// returning whether it could be sent.
function init(getWin, send, convert) {
  getWindow = getWin;
  onChange = send;
  requestConversion = typeof convert === 'function' ? convert : () => false;
  const loaded = load();
  if (loaded) {
    const dropped = loaded.dropped === true;
    delete loaded.dropped;
    data = loaded;
    if (dropped) save();
    return;
  }
  // The index is unreadable: start from what is in the folders (it is saved again then).
  data = emptyData();
  rebuild()
    .then((rebuilt) => {
      data = rebuilt;
      save();
      changed();
    })
    .catch((err) => console.warn('[xeni] wallpapers: could not rebuild the list:', describeError(err)));
}

module.exports = { MAX_WALLPAPERS, init, list, refresh, thumb, preview, add, pick, apply, remove, converted, isId };
