'use strict';

const jsQR = require('../vendor/jsqr/jsQR');
const MAX_PIXELS = 16 * 1024 * 1024;

function decodeQr(rgbaBuffer, width, height) {
  if (!Buffer.isBuffer(rgbaBuffer) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0 || width * height > MAX_PIXELS || rgbaBuffer.length !== width * height * 4) return null;
  const pixels = new Uint8ClampedArray(rgbaBuffer.buffer, rgbaBuffer.byteOffset, rgbaBuffer.length);
  const first = jsQR(pixels, width, height);
  if (first) return first.data;

  // Nearest-neighbour doubling preserves sharp QR module edges; allocate only on a miss.
  const doubled = new Uint8ClampedArray(rgbaBuffer.length * 4);
  const stride = width * 8;
  for (let y = 0; y < height; y++) {
    const row = y * 2 * stride;
    for (let x = 0; x < width; x++) {
      const source = (y * width + x) * 4;
      const target = row + x * 8;
      for (let channel = 0; channel < 4; channel++) {
        doubled[target + channel] = doubled[target + 4 + channel] = pixels[source + channel];
      }
    }
    doubled.copyWithin(row + stride, row, row + stride);
  }
  return jsQR(doubled, width * 2, height * 2)?.data ?? null;
}

module.exports = { decodeQr };
