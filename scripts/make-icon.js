// Makes Xeni's app icon from the mascot (src/renderer/index.html: the white rounded body with its
// gradient and the two dot eyes; no status light, badge, glow, sticks or animation) on a dark
// rounded tile. Developer tool only: not packaged (the build's files list is src/** and
// package.json), and the files it writes in build/ are used at build time only.
//
//   npx electron scripts/make-icon.js
//
// Writes:
//   build/icon.png   1024x1024 RGBA, transparent outside the tile
//   build/icon.ico   16, 24, 32, 48, 64, 128 and 256 px, each a PNG entry in a standard ICO
//                    container (header, directory, PNG data) written here, then read back and
//                    checked (directory, sizes, PNG signatures and headers)
//   a preview sheet  every size on a light and a dark background, and the 16 and 32 px icons
//                    enlarged 8x, in %TEMP%\xeni-icon-preview (its path is printed)
//
// Every size is rendered on its own from the SVG (never a smaller copy of a bigger bitmap), by a
// hidden window's canvas. The tile is #101012 with corners of 22% of the canvas and 4% padding;
// the mascot's body is 62% of the tile wide, centred. At 16, 24 and 32 px the face is drawn on the
// pixel grid instead (SMALL below): the body on whole pixels, and larger, square, pixel-aligned
// eyes set a little further apart, so the two eyes stay two dots.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const ROOT = path.join(__dirname, '..');
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIZE = 1024;
const PREVIEW_DIR = path.join(os.tmpdir(), 'xeni-icon-preview');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TILE = '#101012';
const EYE = '#141518';
const PAD = 0.04; // of the canvas, around the tile
const RADIUS = 0.22; // of the canvas: the tile's corners
const FILL = 0.62; // of the tile: the body's width

// The mascot in its 72-unit viewBox (index.html): body 62x60 at (6, 8), corner radius 22; eyes
// rx 3.4, ry 5 at x 37 -/+ 6.5, y 42.
const BODY = { w: 62, h: 60, r: 22 };
const EYES = { dx: 6.5, dy: 34, rx: 3.4, ry: 5 }; // dy: from the body's top

// Small sizes, in pixels: padding, the body's box (square, whole pixels, centred) and each eye
// as a square-cornered rectangle on whole pixels.
const SMALL = {
  16: { pad: 1, body: [3, 3, 10], eyes: [[5, 7, 2, 3], [9, 7, 2, 3]], eyeRadius: 0 },
  24: { pad: 1, body: [5, 5, 14], eyes: [[9, 11, 2, 4], [13, 11, 2, 4]], eyeRadius: 0 },
  32: { pad: 1, body: [6, 6, 20], eyes: [[12, 15, 3, 5], [17, 15, 3, 5]], eyeRadius: 1 },
};

function svg(size) {
  const shade =
    '<defs><linearGradient id="shade" x1="0" y1="0" x2="0" y2="1">' +
    '<stop offset="0.45" stop-color="#ffffff"/><stop offset="1" stop-color="#dfe3ea"/>' +
    '</linearGradient></defs>';
  const open = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${shade}`;
  const small = SMALL[size];
  const pad = small ? small.pad : size * PAD;
  const tile = `<rect x="${pad}" y="${pad}" width="${size - 2 * pad}" height="${size - 2 * pad}" rx="${size * RADIUS}" fill="${TILE}"/>`;
  if (small) {
    const [x, y, side] = small.body;
    const body = `<rect x="${x}" y="${y}" width="${side}" height="${side}" rx="${(BODY.r / BODY.w) * side}" fill="url(#shade)"/>`;
    const eyes = small.eyes.map(([ex, ey, w, h]) => `<rect x="${ex}" y="${ey}" width="${w}" height="${h}" rx="${small.eyeRadius}"/>`).join('');
    return `${open}${tile}${body}<g fill="${EYE}">${eyes}</g></svg>`;
  }
  const k = ((size - 2 * pad) * FILL) / BODY.w;
  const bx = (size - BODY.w * k) / 2;
  const by = (size - BODY.h * k) / 2;
  const body = `<rect x="${bx}" y="${by}" width="${BODY.w * k}" height="${BODY.h * k}" rx="${BODY.r * k}" fill="url(#shade)"/>`;
  const eye = (side) => `<ellipse cx="${size / 2 + side * EYES.dx * k}" cy="${by + EYES.dy * k}" rx="${EYES.rx * k}" ry="${EYES.ry * k}"/>`;
  return `${open}${tile}${body}<g fill="${EYE}">${eye(-1)}${eye(1)}</g></svg>`;
}

// In the page: each SVG drawn at its own size on a canvas; PNG data URLs back, with the corner
// pixel's alpha (must be 0: transparent outside the tile). Also the preview sheet.
const RENDER = `async (items) => {
  const load = (src) => new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('the SVG did not load'));
    image.src = src;
  });
  const canvases = [];
  const results = [];
  for (const { size, svg } of items) {
    const image = await load('data:image/svg+xml;base64,' + btoa(svg));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, size, size);
    canvases.push(canvas);
    results.push({ size, png: canvas.toDataURL('image/png'), cornerAlpha: context.getImageData(0, 0, 1, 1).data[3] });
  }
  // Preview: the icon sizes 1:1 on light and dark, then 16 and 32 px at 8x (nearest neighbour).
  const icons = canvases.filter((c) => c.width <= 256);
  const zoomed = canvases.filter((c) => c.width === 16 || c.width === 32);
  const gap = 24;
  const rowHeight = 256 + 2 * gap;
  const width = Math.max(icons.reduce((sum, c) => sum + c.width + gap, gap), zoomed.reduce((sum, c) => sum + c.width * 8 + gap, gap) * 2);
  const sheet = document.createElement('canvas');
  sheet.width = width;
  sheet.height = 2 * rowHeight + 32 * 8 + 2 * gap;
  const c = sheet.getContext('2d');
  c.imageSmoothingEnabled = false;
  const halves = [['#f3f3f3', 0], ['#202020', width / 2]];
  for (const [row, background] of [[0, '#f3f3f3'], [1, '#202020']]) {
    c.fillStyle = background;
    c.fillRect(0, row * rowHeight, width, rowHeight);
    let x = gap;
    for (const icon of icons) {
      c.drawImage(icon, x, row * rowHeight + gap + (256 - icon.width));
      x += icon.width + gap;
    }
  }
  for (const [background, left] of halves) {
    c.fillStyle = background;
    c.fillRect(left, 2 * rowHeight, width / 2, sheet.height - 2 * rowHeight);
    let x = left + gap;
    for (const icon of zoomed) {
      c.drawImage(icon, x, 2 * rowHeight + gap, icon.width * 8, icon.height * 8);
      x += icon.width * 8 + gap;
    }
  }
  return { results, preview: sheet.toDataURL('image/png') };
}`;

// A standard ICO: ICONDIR (reserved 0, type 1, count), one 16-byte ICONDIRENTRY per image (width
// and height, 0 meaning 256; no palette; 1 plane; 32 bits; byte count; offset), then each PNG.
function writeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + 16 * images.length;
  for (const { size, data } of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.data)]);
}

// A PNG's size and colour type from its IHDR chunk (throws if it isn't a PNG).
function pngInfo(data) {
  if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE) || data.toString('latin1', 12, 16) !== 'IHDR') {
    throw new Error('not a PNG');
  }
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), bitDepth: data[24], colorType: data[25] };
}

// Reads an ICO back: every entry's directory size must match its PNG, each one RGBA.
function checkIco(file, sizes) {
  const data = fs.readFileSync(file);
  if (data.readUInt16LE(0) !== 0 || data.readUInt16LE(2) !== 1) throw new Error('ICO: bad header');
  const count = data.readUInt16LE(4);
  if (count !== sizes.length) throw new Error(`ICO: ${count} images, expected ${sizes.length}`);
  const found = [];
  for (let i = 0; i < count; i++) {
    const at = 6 + 16 * i;
    const size = data[at] || 256;
    if ((data[at + 1] || 256) !== size) throw new Error(`ICO entry ${i}: not square`);
    if (data.readUInt16LE(at + 4) !== 1 || data.readUInt16LE(at + 6) !== 32) throw new Error(`ICO entry ${i}: planes/bit count`);
    const length = data.readUInt32LE(at + 8);
    const offset = data.readUInt32LE(at + 12);
    if (offset + length > data.length) throw new Error(`ICO entry ${i}: past the end of the file`);
    const info = pngInfo(data.subarray(offset, offset + length));
    if (info.width !== size || info.height !== size) throw new Error(`ICO entry ${i}: PNG is ${info.width}x${info.height}, directory says ${size}`);
    if (info.colorType !== 6 || info.bitDepth !== 8) throw new Error(`ICO entry ${i}: PNG is not 8-bit RGBA`);
    found.push(size);
  }
  if (found.join() !== sizes.join()) throw new Error(`ICO: sizes ${found.join(', ')}`);
  return found;
}

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, javascript: true } });
    await win.loadURL('data:text/html;charset=utf-8,<!doctype html><html><body></body></html>');
    const sizes = [...ICO_SIZES, PNG_SIZE];
    const { results, preview } = await win.webContents.executeJavaScript(`(${RENDER})(${JSON.stringify(sizes.map((size) => ({ size, svg: svg(size) })))})`);
    const bySize = new Map(results.map((r) => [r.size, { data: Buffer.from(r.png.split(',')[1], 'base64'), cornerAlpha: r.cornerAlpha }]));
    for (const [size, { data, cornerAlpha }] of bySize) {
      const info = pngInfo(data);
      if (info.width !== size || info.height !== size || info.colorType !== 6) throw new Error(`${size} px: rendered ${info.width}x${info.height}, colour type ${info.colorType}`);
      if (cornerAlpha !== 0) throw new Error(`${size} px: the corner isn't transparent`);
    }
    fs.mkdirSync(path.join(ROOT, 'build'), { recursive: true });
    const pngFile = path.join(ROOT, 'build', 'icon.png');
    const icoFile = path.join(ROOT, 'build', 'icon.ico');
    fs.writeFileSync(pngFile, bySize.get(PNG_SIZE).data);
    fs.writeFileSync(icoFile, writeIco(ICO_SIZES.map((size) => ({ size, data: bySize.get(size).data }))));
    const checked = checkIco(icoFile, ICO_SIZES);
    const png = pngInfo(fs.readFileSync(pngFile));
    fs.mkdirSync(PREVIEW_DIR, { recursive: true });
    const previewFile = path.join(PREVIEW_DIR, 'preview.png');
    fs.writeFileSync(previewFile, Buffer.from(preview.split(',')[1], 'base64'));
    console.log(`build/icon.png  ${png.width}x${png.height} RGBA, transparent corners`);
    console.log(`build/icon.ico  ${checked.join(', ')} px, PNG entries, read back and checked (${fs.statSync(icoFile).size} bytes)`);
    console.log(`preview         ${previewFile}`);
  } catch (err) {
    console.error(`make-icon failed: ${err && err.message}`);
    process.exitCode = 1;
  }
  app.quit();
});
