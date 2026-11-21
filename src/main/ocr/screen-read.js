'use strict';

const { decodeQr } = require('./qr');
const MAX_TEXT = 20000;

function logFailure(area, error) {
  // Screen contents and helper error messages may be private: log only the failure type.
  console.warn(`[xeni] screen read ${area} failed:`, error instanceof Error ? error.name : 'error');
}

async function readRegion(image) {
  try {
    if (!image || image.isEmpty?.()) return [];
    const [ocr, qr] = await Promise.allSettled([
      Promise.resolve().then(() => require('./ocr-service').recognizeText(image.toPNG({ scaleFactor: 1 }))),
      Promise.resolve().then(() => {
        const { width, height } = image.getSize(1);
        const bitmap = image.toBitmap({ scaleFactor: 1 });
        if (!Buffer.isBuffer(bitmap) || bitmap.length !== width * height * 4) return null;
        const rgba = Buffer.allocUnsafe(bitmap.length);
        for (let at = 0; at < bitmap.length; at += 4) {
          rgba[at] = bitmap[at + 2];
          rgba[at + 1] = bitmap[at + 1];
          rgba[at + 2] = bitmap[at];
          rgba[at + 3] = bitmap[at + 3];
        }
        return decodeQr(rgba, width, height);
      }),
    ]);
    if (ocr.status === 'rejected') logFailure('OCR', ocr.reason);
    if (qr.status === 'rejected') logFailure('QR', qr.reason);
    const payload = qr.status === 'fulfilled' && typeof qr.value === 'string' ? qr.value : null;
    const items = [];
    if (payload !== null && payload.trim()) {
      let url;
      try {
        const parsed = new URL(payload);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') url = parsed.href;
      } catch { /* A QR can contain ordinary text. */ }
      items.push(url ? { kind: 'link', url } : { kind: 'text', text: payload.slice(0, MAX_TEXT) });
    }
    const recognized = ocr.status === 'fulfilled' && typeof ocr.value?.text === 'string' ? ocr.value.text.trim() : '';
    if (recognized && recognized !== payload?.trim()) items.push({ kind: 'text', text: recognized.slice(0, MAX_TEXT) });
    return items;
  } catch (error) {
    logFailure('image', error);
    return [];
  }
}

module.exports = { readRegion };
