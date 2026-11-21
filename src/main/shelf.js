// The shelf (F1): items dragged onto Xeni, held until they are dragged back out. The list
// lives here in the main process; every change is pushed to the renderer by main (onChange).
//
//   file / folder  stored by reference only (path, name, extension); never copied
//   text           a copy of the text
//   link           a copy of the URL
//   image          an image with no file on disk, copied to a temp file in the shelf folder
//                  (dropped bytes, a data: URL, or an http(s) URL downloaded once)
//   zip            (a 'file' item) a zip made in zip mode (zip.js), moved into its own folder in
//                  the shelf folder under the name chosen for it
// "Clear" (the shelf layer's button) empties the list and that folder, nothing else.
//
// Copies live only in <temp>/xeni-shelf, which is emptied on startup and on quit (and only
// then: a copy dragged out stays until then, for drop targets that read it later), so the
// shelf starts empty every time. Nothing outside that folder is ever written or deleted.
//
// Safety:
//   - image copies are only png, jpeg, gif, bmp, webp or ico: the extension comes from the
//     mime type alone, and the first bytes must match it; downloaded ones are marked as from
//     the internet (Zone.Identifier)
//   - downloads: http(s) only, public addresses only (every redirect hop re-checked), no
//     credentials or cookies, size-capped while streaming, one 15 s timeout overall
//   - paths: no \\?\ or \\.\ device paths; network (UNC) paths are kept as references but
//     never thumbnailed, and only checked when the shelf opens, with a timeout
//   - caps on text, total text and total image bytes; extra items are refused quietly

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const nodeNet = require('net');
const path = require('path');
const { app, nativeImage, net } = require('electron');
const { describeError } = require('./errors');

const MAX_ITEMS_PER_DROP = 100;
const MAX_TEXT_BYTES = 100 * 1024; // one text item
const MAX_TOTAL_TEXT_BYTES = 1024 * 1024; // all stored text and links together
const MAX_URL_CHARS = 8192;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // one image
const MAX_TOTAL_IMAGE_BYTES = 200 * 1024 * 1024; // all image copies written this session
const MAX_THUMB_SOURCE_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;
const UNC_CHECK_TIMEOUT_MS = 2000;
const THUMB_PX = 64;
const DRAG_ICON_PX = 24;

// The only image types kept as copies: mime type -> extension. Raster only (no svg).
const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/webp': 'webp',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

// The first bytes each type must start with.
const IMAGE_SIGNATURES = {
  png: (b) => b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  jpg: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  gif: (b) => b.length >= 4 && b.toString('latin1', 0, 4) === 'GIF8',
  bmp: (b) => b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d,
  webp: (b) => b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  ico: (b) => b.length >= 4 && b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00,
};

// Thumbnails are made for these (raster) file extensions only.
const THUMB_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'ico']);

// Addresses a download may never reach: unspecified, loopback, private, link-local and
// unique-local (IPv4-mapped IPv6 addresses are checked against the IPv4 rules).
const BLOCKED_ADDRESSES = new nodeNet.BlockList();
BLOCKED_ADDRESSES.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('10.0.0.0', 8, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('172.16.0.0', 12, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('192.168.0.0', 16, 'ipv4');
BLOCKED_ADDRESSES.addSubnet('169.254.0.0', 16, 'ipv4');
BLOCKED_ADDRESSES.addAddress('::', 'ipv6');
BLOCKED_ADDRESSES.addAddress('::1', 'ipv6');
BLOCKED_ADDRESSES.addSubnet('fe80::', 10, 'ipv6');
BLOCKED_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');

const BLOCKED_HOST_SUFFIXES = ['.local', '.localhost', '.internal'];

let items = [];
let nextId = 1;
let onChange = () => {};
let imageBytesWritten = 0; // copies are only deleted at quit, so this is what the folder holds

function tempDir() {
  return path.join(app.getPath('temp'), 'xeni-shelf');
}

// --- The temp folder ---------------------------------------------------------------------------
// Always checked with lstat first: if something replaced it with a link (symlink or junction),
// only the link is removed, never what it points to; recursive removal only ever runs on a
// real folder.

function removeLinkSync(dir) {
  try {
    fs.unlinkSync(dir);
  } catch {
    fs.rmdirSync(dir); // a directory link or junction: removes the link only
  }
}

// Empty the shelf's own temp folder (only that folder).
function clearTempDir() {
  const dir = tempDir();
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) {
      removeLinkSync(dir);
    } else if (stat.isDirectory()) {
      fs.rmSync(dir, { recursive: true, force: true });
    } else {
      fs.unlinkSync(dir);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[xeni] shelf: could not clear temp folder:', describeError(err));
  }
  imageBytesWritten = 0;
}

// The temp folder as a real folder, created if needed (a link in its place is removed first).
async function ensureTempDir() {
  const dir = tempDir();
  let stat = null;
  try {
    stat = await fs.promises.lstat(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (stat && stat.isDirectory() && !stat.isSymbolicLink()) return dir;
  if (stat) {
    if (stat.isSymbolicLink()) {
      await fs.promises.unlink(dir).catch(() => fs.promises.rmdir(dir));
    } else {
      await fs.promises.unlink(dir);
    }
  }
  await fs.promises.mkdir(dir);
  stat = await fs.promises.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('shelf folder is not a real folder');
  return dir;
}

function init(changeHandler) {
  onChange = changeHandler;
  clearTempDir();
}

// --- Validation of what the renderer sends ---------------------------------------------------

const isString = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;

// \\?\ and \\.\ (or with forward slashes): device and raw paths, never accepted.
function isDevicePath(p) {
  return /^[\\/]{2}[?.][\\/]/.test(p);
}

// \\host\share\... : a network path.
function isUncPath(p) {
  return /^[\\/]{2}(?![?.][\\/])[^\\/]/.test(p);
}

function validDescriptor(d) {
  if (d === null || typeof d !== 'object') return false;
  switch (d.kind) {
    case 'path':
      return isString(d.path, 32767) && path.isAbsolute(d.path) && !isDevicePath(d.path);
    case 'text':
      return isString(d.text, MAX_TEXT_BYTES) && Buffer.byteLength(d.text, 'utf8') <= MAX_TEXT_BYTES;
    case 'link':
      return isString(d.url, MAX_URL_CHARS);
    case 'image-bytes':
      return (
        d.bytes instanceof Uint8Array && d.bytes.length > 0 && d.bytes.length <= MAX_IMAGE_BYTES &&
        typeof d.mime === 'string' && Object.hasOwn(IMAGE_TYPES, d.mime.toLowerCase()) && typeof d.name === 'string'
      );
    case 'image-url':
      return isString(d.url, MAX_IMAGE_BYTES * 2);
    default:
      return false;
  }
}

// --- Adding ----------------------------------------------------------------------------------

function extensionOf(name) {
  return path.extname(name).slice(1).toLowerCase();
}

function safeFileName(name) {
  const cleaned = String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 80);
  return cleaned || 'image';
}

// A promise that gives up after ms (the work itself may still finish in the background).
function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A small data-URL thumbnail, or null (wrong type, too big, unreadable, network path). The file
// is read asynchronously; the decode itself (nativeImage) still runs in this process.
async function thumbnailFor(filePath, ext) {
  if (!THUMB_EXTENSIONS.has(ext) || isUncPath(filePath)) return null;
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.size > MAX_THUMB_SOURCE_BYTES) return null;
    const bytes = await fs.promises.readFile(filePath);
    let image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    const scale = THUMB_PX / Math.max(width, height);
    if (scale < 1) image = image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' });
    return image.toDataURL();
  } catch {
    return null;
  }
}

async function fromPath(filePath) {
  const unc = isUncPath(filePath);
  const statting = fs.promises.stat(filePath);
  const stat = unc ? await withTimeout(statting, UNC_CHECK_TIMEOUT_MS) : await statting;
  const folder = stat.isDirectory();
  const name = path.basename(filePath) || filePath;
  const ext = folder ? '' : extensionOf(name);
  return { kind: folder ? 'folder' : 'file', name, ext, path: filePath, thumb: folder ? null : await thumbnailFor(filePath, ext) };
}

const textBytes = (item) =>
  item.kind === 'text' ? Buffer.byteLength(item.text, 'utf8') : item.kind === 'link' ? Buffer.byteLength(item.url, 'utf8') : 0;

function storedTextBytes() {
  return items.reduce((sum, item) => sum + textBytes(item), 0);
}

function fromText(text) {
  const firstLine = text.trim().split(/\r?\n/, 1)[0];
  return { kind: 'text', name: firstLine.slice(0, 60) || 'Text', ext: '', text };
}

function fromLink(url) {
  let name = url;
  try {
    name = new URL(url).hostname || url;
  } catch {
    // Not a parseable URL: keep it as written.
  }
  return { kind: 'link', name: name.slice(0, 60), ext: '', url };
}

// Write image bytes into the shelf folder as an 'image' item. The type comes from the mime type
// only (never from a file name or URL) and must match the bytes; anything else is refused.
// downloaded: mark the copy as coming from the internet.
async function saveImage(bytes, name, mime, downloaded = false) {
  const ext = IMAGE_TYPES[String(mime).toLowerCase()];
  if (!ext || bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || !IMAGE_SIGNATURES[ext](bytes)) return null;
  if (imageBytesWritten + bytes.length > MAX_TOTAL_IMAGE_BYTES) return null;
  imageBytesWritten += bytes.length; // reserved now, so concurrent drops can't both pass the cap
  try {
    const base = safeFileName(path.basename(name, path.extname(name)));
    const dir = await ensureTempDir();
    const filePath = path.join(dir, `${crypto.randomUUID()}-${base}.${ext}`);
    await fs.promises.writeFile(filePath, bytes, { flag: 'wx' });
    if (downloaded) {
      await fs.promises.writeFile(`${filePath}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n').catch(() => {});
    }
    return { kind: 'image', name: `${base}.${ext}`, ext, path: filePath, thumb: await thumbnailFor(filePath, ext) };
  } catch (err) {
    imageBytesWritten -= bytes.length;
    throw err;
  }
}

// --- Downloading an image by URL ---------------------------------------------------------------

function blockedAddress(address) {
  const family = nodeNet.isIP(address);
  if (!family) return true;
  return BLOCKED_ADDRESSES.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

// The URL if it may be fetched: http(s), not a local host name, and every address it resolves
// to public. Otherwise null.
async function publicUrl(href) {
  let parsed;
  try {
    parsed = new URL(href);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  if (nodeNet.isIP(host)) return blockedAddress(host) ? null : parsed;
  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    return null;
  }
  if (!addresses.length || addresses.some(({ address }) => blockedAddress(address))) return null;
  return parsed;
}

const headerValue = (headers, name) => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

// One request, never following a redirect itself. Resolves to { redirect: url },
// { mime, bytes }, or null (refused, failed, too big, aborted).
function requestOnce(href, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    const request = net.request({ url: href, method: 'GET', redirect: 'manual', credentials: 'omit' });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const stop = (value) => {
      try {
        request.abort();
      } catch {
        // Already finished.
      }
      finish(value);
    };
    const onAbort = () => stop(null);
    signal.addEventListener('abort', onAbort);

    request.on('redirect', (_status, _method, redirectUrl) => stop({ redirect: redirectUrl }));
    request.on('response', (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        stop(null);
        return;
      }
      const mime = String(headerValue(response.headers, 'content-type') || '').split(';')[0].trim().toLowerCase();
      if (!IMAGE_TYPES[mime] || Number(headerValue(response.headers, 'content-length') || 0) > MAX_IMAGE_BYTES) {
        stop(null);
        return;
      }
      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_IMAGE_BYTES) {
          stop(null);
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish({ mime, bytes: Buffer.concat(chunks) }));
      response.on('aborted', () => finish(null));
      response.on('error', () => finish(null));
    });
    request.on('error', () => finish(null));
    request.on('abort', () => finish(null));
    request.end();
  });
}

// Download an image: every hop (the URL and up to MAX_REDIRECTS redirects) re-checked with
// publicUrl, the whole thing within DOWNLOAD_TIMEOUT_MS. { mime, bytes, url } or null.
async function downloadImage(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const parsed = await publicUrl(target);
      if (!parsed || controller.signal.aborted) return null;
      const result = await requestOnce(parsed.href, controller.signal);
      if (!result) return null;
      if (!result.redirect) return { ...result, url: parsed };
      try {
        target = new URL(result.redirect, parsed).href;
      } catch {
        return null;
      }
    }
    return null; // too many redirects
  } finally {
    clearTimeout(timeout);
  }
}

// An image dropped only as a URL: data: URLs are decoded here; http(s) URLs are downloaded once
// (see downloadImage). Nothing else is fetched.
async function fromImageUrl(url) {
  const data = /^data:(image\/[\w.+-]+);base64,(.+)$/i.exec(url);
  if (data) return saveImage(Buffer.from(data[2], 'base64'), 'image', data[1].toLowerCase());

  const downloaded = await downloadImage(url);
  if (!downloaded) return null;
  return saveImage(downloaded.bytes, path.basename(downloaded.url.pathname) || 'image', downloaded.mime, true);
}

function makeItem(d) {
  switch (d.kind) {
    case 'path':
      return fromPath(d.path);
    case 'text':
      return fromText(d.text);
    case 'link':
      return fromLink(d.url);
    case 'image-bytes':
      return saveImage(Buffer.from(d.bytes), d.name || 'image', d.mime);
    case 'image-url':
      return fromImageUrl(d.url);
    default:
      return null;
  }
}

async function add(descriptors) {
  const added = [];
  let textTotal = storedTextBytes();
  for (const descriptor of descriptors.slice(0, MAX_ITEMS_PER_DROP)) {
    try {
      const item = await makeItem(descriptor);
      if (!item) continue;
      const bytes = textBytes(item);
      if (textTotal + bytes > MAX_TOTAL_TEXT_BYTES) continue; // over the text cap: refused quietly
      textTotal += bytes;
      added.push({ id: String(nextId++), addedAt: Date.now(), missing: false, ...item });
    } catch (err) {
      console.warn('[xeni] shelf: could not add an item:', describeError(err));
    }
  }
  if (added.length) {
    items = items.concat(added);
    onChange();
  }
}

// --- Checking, removing, reading -------------------------------------------------------------

// Whether a stored file/folder still exists; null when that can't be told in time (a network
// path that doesn't answer within UNC_CHECK_TIMEOUT_MS).
async function exists(item) {
  const access = fs.promises.access(item.path).then(() => true, () => false);
  if (!isUncPath(item.path)) return access;
  return withTimeout(access, UNC_CHECK_TIMEOUT_MS).catch(() => null);
}

// Re-check whether files/folders stored by reference still exist: one item (a dot hovered;
// network paths are skipped then), or all of them when id is null (the shelf layer opened;
// network paths too, each with a timeout). No watchers, no timers. Tells main only if something changed.
async function check(id = null) {
  const targets = items.filter(
    (item) => (item.kind === 'file' || item.kind === 'folder') && (id === null ? true : item.id === id && !isUncPath(item.path)),
  );
  const results = await Promise.all(targets.map(exists));
  let changed = false;
  targets.forEach((item, index) => {
    const found = results[index];
    if (found === null || !items.includes(item)) return;
    if (!found !== item.missing) {
      item.missing = !found;
      changed = true;
    }
  });
  if (changed) onChange();
}

// Removed from the shelf. An image's temp copy stays (a drop target may still be reading it);
// the folder is emptied at quit and on the next start.
function remove(id) {
  const item = items.find((entry) => entry.id === id);
  if (!item) return;
  items = items.filter((entry) => entry !== item);
  onChange();
}

// Clear: every item leaves the shelf, and the shelf's own copies go with them (text and links
// were only ever in memory; images and zips made in zip mode are files in the shelf's temp folder,
// which is emptied: clearTempDir only ever touches that folder, checks it with lstat and never
// follows a link). Files and folders are held by reference, so their originals are never opened,
// let alone deleted. Returns whether there was anything to clear.
function clear() {
  if (!items.length) return false;
  items = [];
  clearTempDir();
  onChange();
  return true;
}

// A finished zip (zip.js) joins the shelf as a normal file item: moved into a folder of its own
// in the shelf folder, so it keeps exactly its name there (dragged out, the file is called that).
// If an item on the shelf already has that name: "name (2).zip", "name (3).zip", ...
async function adoptFile(sourcePath, fileName) {
  const taken = new Set(items.map((item) => item.name.toLowerCase()));
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  let name = fileName;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`;
  const folder = path.join(await ensureTempDir(), crypto.randomUUID());
  await fs.promises.mkdir(folder);
  const target = path.join(folder, name);
  try {
    await fs.promises.rename(sourcePath, target);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fs.promises.copyFile(sourcePath, target, fs.constants.COPYFILE_EXCL);
    await fs.promises.rm(sourcePath, { force: true });
  }
  items = items.concat({ id: String(nextId++), addedAt: Date.now(), missing: false, kind: 'file', name, ext: extensionOf(name), path: target, thumb: null });
  onChange();
}

// Whether the item is a file in the shelf's own temp folder (a zip, an image): Xeni's only copy.
function isOwnCopy(item) {
  if (!item || typeof item.path !== 'string') return false;
  const relative = path.relative(tempDir(), item.path);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function get(id) {
  return items.find((entry) => entry.id === id) || null;
}

function list() {
  return items.map((item) => ({ ...item }));
}

// Icon shown under the cursor while a file/folder/image is dragged out: its thumbnail, or a
// plain light dot.
let plainDragIcon = null;

function dragIcon(item) {
  if (item.thumb) {
    const image = nativeImage.createFromDataURL(item.thumb);
    if (!image.isEmpty()) return image;
  }
  if (!plainDragIcon) {
    const size = DRAG_ICON_PX;
    const pixels = Buffer.alloc(size * size * 4); // BGRA
    const r = size / 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (Math.hypot(x + 0.5 - r, y + 0.5 - r) > r - 0.5) continue;
        pixels.set([0xea, 0xe6, 0xe2, 0xff], (y * size + x) * 4);
      }
    }
    plainDragIcon = nativeImage.createFromBitmap(pixels, { width: size, height: size });
  }
  return plainDragIcon;
}

module.exports = {
  MAX_ITEMS_PER_DROP,
  init,
  clearTempDir,
  validDescriptor,
  isUncPath,
  add,
  check,
  remove,
  clear,
  adoptFile,
  isOwnCopy,
  get,
  list,
  dragIcon,
};
