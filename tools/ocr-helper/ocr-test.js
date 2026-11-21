// Manual test for the OCR service (development only, not packaged):
//   node tools/ocr-helper/ocr-test.js <picture.png>
// Runs recognizeText on the file exactly as Xeni does (hash check, helper started, answer validated)
// and prints the text and how long it took. Needs tools/ocr-helper/XeniOcr.exe (npm run build:ocr).
const fs = require('node:fs');
const path = require('node:path');
const { recognizeText } = require('../../src/main/ocr/ocr-service');

const file = process.argv[2];
if (!file) {
  console.error('usage: node tools/ocr-helper/ocr-test.js <picture.png>');
  process.exit(2);
}
let png;
try {
  png = fs.readFileSync(path.resolve(file));
} catch (err) {
  console.error(`cannot read ${file}: ${err.code || err.message}`);
  process.exit(2);
}
const started = Date.now();
recognizeText(png).then(
  ({ text }) => {
    console.log(`--- ${Date.now() - started} ms, ${text.length} characters ---`);
    console.log(text || '(no text found)');
  },
  (err) => {
    console.error(`FAILED after ${Date.now() - started} ms: ${err.message}`);
    process.exit(1);
  },
);
