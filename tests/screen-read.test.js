'use strict';

// Plain Node: node tests/screen-read.test.js. No Electron process or OCR helper is started.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { decodeQr } = require('../src/main/ocr/qr');

// Fixed 99x99 grayscale PNG encoding https://example.com/scan, generated with
// qrcode-generator 1.4.4 (M error correction, three pixels/module, four-module quiet zone).
const SAMPLE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAGMAAABjCAAAAACqUOFJAAABE0lEQVR4nO2VQQ7FIAhEvf+l+3cNYR7a/rSLjsyiMVR4RBDH8b5GM5rRjGY8zRik0x63xUXlZc/IRylRkIFeOzAw3LkBq7Xw2okRC6AN2gyMjpidGRNLGpFPzpIPMlQpFn7Ry5tRKcK0m9fujgxtTSyJgtHdm5EaEX8pCS07MPDQE3L+9EJAU0Y18nQCYnJsd2TEcNULofd/mYElA1Xd4SHCbcaM5KAhJsiqfS0Z2KmaBBbjaj1cGHGTXuO4rjCYnDejQuo67klfb0Z1snrtq7jrehgxtBLVHEyxsEj2DKwEdi0W797ctWOgfzU0L/XuBgwkVdnswEDLICHjELkyJoHUXv368436FOMlNaMZzWjGE/oBOsc8MiFyKAYAAAAASUVORK5CYII=', 'base64');

function samplePixels() {
  assert.equal(SAMPLE_PNG.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const width = SAMPLE_PNG.readUInt32BE(16), height = SAMPLE_PNG.readUInt32BE(20);
  assert.equal(SAMPLE_PNG[24], 8);
  assert.equal(SAMPLE_PNG[25], 0); // This fixture uses 8-bit grayscale, filter 0, no interlace.
  const chunks = [];
  for (let at = 8; at < SAMPLE_PNG.length;) {
    const length = SAMPLE_PNG.readUInt32BE(at);
    if (SAMPLE_PNG.toString('ascii', at + 4, at + 8) === 'IDAT') chunks.push(SAMPLE_PNG.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(chunks));
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (width + 1)], 0);
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4;
      rgba[at] = rgba[at + 1] = rgba[at + 2] = raw[y * (width + 1) + x + 1];
    }
  }
  return { width, height, rgba };
}

function load(relative, stubs) {
  const file = path.join(__dirname, '..', relative);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports, Buffer, Uint8ClampedArray, URL,
    console: { warn: (...args) => warnings.push(args) },
    require: name => {
      if (Object.hasOwn(stubs, name)) return stubs[name];
      throw new Error(`Unexpected dependency: ${name}`);
    },
  }, { filename: file });
  return module.exports;
}
const warnings = [];
const plain = value => JSON.parse(JSON.stringify(value));

async function main() {
  const { width, height, rgba } = samplePixels();
  assert.equal(decodeQr(rgba, width, height), 'https://example.com/scan');
  assert.equal(decodeQr(Buffer.alloc(32 * 32 * 4, 255), 32, 32), null);
  assert.equal(decodeQr(Buffer.alloc(3), 1, 1), null);
  assert.equal(decodeQr(Buffer.alloc(4), -1, 1), null);
  let calls = 0;
  const retry = load('src/main/ocr/qr.js', { '../vendor/jsqr/jsQR': (pixels, w, h) => {
    calls++;
    if (calls === 1) { assert.equal(w, 2); assert.equal(h, 1); return null; }
    assert.equal(w, 4); assert.equal(h, 2);
    assert.deepEqual(Array.from(pixels), [1,2,3,4,1,2,3,4,5,6,7,8,5,6,7,8,1,2,3,4,1,2,3,4,5,6,7,8,5,6,7,8]);
    return { data: 'retry result' };
  } }).decodeQr;
  assert.equal(retry(Buffer.from([1,2,3,4,5,6,7,8]), 2, 1), 'retry result');
  assert.equal(calls, 2);
  let firstPassCalls = 0;
  const firstPass = load('src/main/ocr/qr.js', { '../vendor/jsqr/jsQR': () => { firstPassCalls++; return { data: 'first' }; } }).decodeQr;
  assert.equal(firstPass(Buffer.alloc(4), 1, 1), 'first');
  assert.equal(firstPassCalls, 1);

  const image = { getSize: () => ({ width, height }), toPNG: () => SAMPLE_PNG, toBitmap: () => Buffer.from(rgba) };
  const service = { recognizeText: async png => { assert.equal(png, SAMPLE_PNG); return { text: ' Extra text ' }; } };
  const read = load('src/main/ocr/screen-read.js', { './ocr-service': service, './qr': { decodeQr } }).readRegion;
  assert.deepEqual(plain(await read(image)), [{ kind: 'link', url: 'https://example.com/scan' }, { kind: 'text', text: 'Extra text' }]);
  service.recognizeText = async () => ({ text: ' https://example.com/scan\n' });
  assert.equal((await read(image)).length, 1);
  service.recognizeText = async () => { throw new Error('private screen content'); };
  assert.equal((await read(image))[0].kind, 'link');
  assert.ok(warnings.length);
  assert.ok(!JSON.stringify(warnings).includes('private screen content'));

  let resolveOcr;
  const parallel = load('src/main/ocr/screen-read.js', {
    './ocr-service': { recognizeText: () => new Promise(resolve => { resolveOcr = resolve; }) },
    './qr': { decodeQr: pixels => {
      assert.equal(typeof resolveOcr, 'function', 'OCR starts before QR decoding');
      assert.deepEqual([...pixels], [30,20,10,255]);
      resolveOcr({ text: ' OCR ' });
      return 'javascript:alert(1)';
    } },
  }).readRegion;
  const colorImage = { ...image, getSize: () => ({ width: 1, height: 1 }), toBitmap: () => Buffer.from([10,20,30,255]) };
  assert.deepEqual(plain(await parallel(colorImage)), [{ kind: 'text', text: 'javascript:alert(1)' }, { kind: 'text', text: 'OCR' }]);
  const noQr = load('src/main/ocr/screen-read.js', { './ocr-service': service, './qr': { decodeQr: () => null } }).readRegion;
  assert.deepEqual(plain(await noQr(image)), []);
  service.recognizeText = async () => ({ text: 'x'.repeat(21000) });
  assert.equal((await noQr(image))[0].text.length, 20000);
  assert.equal((await noQr({ ...image, toBitmap: () => { throw Error('bitmap'); } }))[0].text.length, 20000);
  const longQr = load('src/main/ocr/screen-read.js', { './ocr-service': { recognizeText: async () => ({ text: '' }) }, './qr': { decodeQr: () => 'q'.repeat(21000) } }).readRegion;
  assert.equal((await longQr(image))[0].text.length, 20000);
  service.recognizeText = async () => ({ text: ' \n ' });
  assert.deepEqual(plain(await noQr(image)), []);
  assert.deepEqual(plain(await read(null)), []);
  assert.deepEqual(plain(await read({ isEmpty: () => true })), []);
  assert.equal((await read({ ...image, toPNG: () => { throw Error('PNG'); } }))[0].kind, 'link');
  console.log('PASS: sample QR PNG, blank/invalid images, exact 2x retry, BGRA conversion, parallel OCR, ordering, URL classification, deduplication, caps and partial/total failures.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
