// The shelf (F1): items dragged onto Xeni, held until they are dragged back out. The list
// lives here in the main process; every change is pushed to the renderer by main (onChange).
//
//   file / folder  stored by reference only (path, name, extension); never copied
//   text           a copy of the text
//   link           a copy of the URL
//   image          an image with no file on disk, copied to a temp file in the shelf folder
//                  (dropped bytes, a data: URL, or an http(s) URL downloaded once)
//
// Copies live only in <temp>/xeni-shelf, which is emptied on startup and on quit, so the
// shelf starts empty every time. Nothing outside that folder is ever written or deleted.

const fs = require('fs');
const path = require('path');
const { app, nativeImage, net } = require('electron');

const MAX_ITEMS_PER_DROP = 100;
const MAX_TEXT_CHARS = 1_000_000;
const MAX_URL_CHARS = 8192;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_THUMB_SOURCE_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15000;
const THUMB_PX = 64;
const DRAG_ICON_PX = 24;

// Image types a thumbnail is made for (by extension), and extensions for dropped image data.
const THUMB_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'ico']);
const IMAGE_MIME_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/avif': 'avif',
};

let items = [];
let nextId = 1;
let onChange = () => {};

function tempDir() {
  return path.join(app.getPath('temp'), 'xeni-shelf');
}

// Empty the shelf's own temp folder (only that folder).
function clearTempDir() {
  try {
    fs.rmSync(tempDir(), { recursive: true, force: true });
  } catch (err) {
    console.warn('[xeni] shelf: could not clear temp folder:', err.message);
  }
}

function init(changeHandler) {
  onChange = changeHandler;
  clearTempDir();
}

// --- Validation of what the renderer sends ---------------------------------------------------

const isString = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;

function validDescriptor(d) {
  if (d === null || typeof d !== 'object') return false;
  switch (d.kind) {
    case 'path':
      return isString(d.path, 32767) && path.isAbsolute(d.path);
    case 'text':
      return isString(d.text, MAX_TEXT_CHARS);
    case 'link':
      return isString(d.url, MAX_URL_CHARS);
    case 'image-bytes':
      return (
        d.bytes instanceof Uint8Array && d.bytes.length > 0 && d.bytes.length <= MAX_IMAGE_BYTES &&
        typeof d.mime === 'string' && d.mime.startsWith('image/') && typeof d.name === 'string'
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

// A small data-URL thumbnail, or null (wrong type, too big, unreadable).
function thumbnailFor(filePath, ext) {
  if (!THUMB_EXTENSIONS.has(ext)) return null;
  try {
    if (fs.statSync(filePath).size > MAX_THUMB_SOURCE_BYTES) return null;
    let image = nativeImage.createFromPath(filePath);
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
  const stat = await fs.promises.stat(filePath);
  const folder = stat.isDirectory();
  const name = path.basename(filePath) || filePath;
  const ext = folder ? '' : extensionOf(name);
  return { kind: folder ? 'folder' : 'file', name, ext, path: filePath, thumb: folder ? null : thumbnailFor(filePath, ext) };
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

// Write image bytes into the shelf folder as an 'image' item.
async function saveImage(bytes, name, mime) {
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;
  const ext = IMAGE_MIME_EXTENSIONS[mime] || extensionOf(name) || 'png';
  const base = safeFileName(path.basename(name, path.extname(name)));
  const dir = tempDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${Date.now()}-${nextId}-${base}.${ext}`);
  await fs.promises.writeFile(filePath, bytes);
  return { kind: 'image', name: `${base}.${ext}`, ext, path: filePath, thumb: thumbnailFor(filePath, ext) };
}

// An image dropped only as a URL: data: URLs are decoded here; http(s) URLs are downloaded once
// (image types only, size-capped, with a timeout). Nothing else is fetched.
async function fromImageUrl(url) {
  const data = /^data:(image\/[\w.+-]+);base64,(.+)$/i.exec(url);
  if (data) return saveImage(Buffer.from(data[2], 'base64'), 'image', data[1].toLowerCase());

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const response = await net.fetch(parsed.href, { signal: controller.signal });
    if (!response.ok) return null;
    const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!mime.startsWith('image/')) return null;
    if (Number(response.headers.get('content-length') || 0) > MAX_IMAGE_BYTES) return null;
    const bytes = Buffer.from(await response.arrayBuffer());
    return saveImage(bytes, path.basename(parsed.pathname) || 'image', mime);
  } finally {
    clearTimeout(timeout);
  }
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
  for (const descriptor of descriptors.slice(0, MAX_ITEMS_PER_DROP)) {
    try {
      const item = await makeItem(descriptor);
      if (item) added.push({ id: String(nextId++), addedAt: Date.now(), missing: false, ...item });
    } catch (err) {
      console.warn('[xeni] shelf: could not add an item:', err.message);
    }
  }
  if (added.length) {
    items = items.concat(added);
    onChange();
  }
}

// --- Checking, removing, reading -------------------------------------------------------------

// Re-check whether files/folders stored by reference still exist (one item, or all when id is
// null). Called when the panel opens and when a dot is hovered; no watchers, no timers.
async function check(id = null) {
  let changed = false;
  for (const item of items) {
    if ((item.kind !== 'file' && item.kind !== 'folder') || (id !== null && item.id !== id)) continue;
    const missing = !(await fs.promises.access(item.path).then(() => true, () => false));
    if (missing !== item.missing) {
      item.missing = missing;
      changed = true;
    }
  }
  if (changed) onChange();
}

function remove(id) {
  const item = items.find((entry) => entry.id === id);
  if (!item) return;
  items = items.filter((entry) => entry !== item);
  // Only our own copies are deleted, and only from the shelf folder.
  if (item.kind === 'image' && path.dirname(item.path) === tempDir()) {
    fs.promises.rm(item.path, { force: true }).catch(() => {});
  }
  onChange();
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

module.exports = { init, clearTempDir, validDescriptor, add, check, remove, get, list, dragIcon };
