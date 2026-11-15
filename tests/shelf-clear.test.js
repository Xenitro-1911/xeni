// Tests for the shelf's clear() (src/main/shelf.js): everything leaves the list and the shelf's
// own copies go, but the originals of files and folders (held by reference) are never touched.
// Plain node; electron is stubbed (the shelf only needs app.getPath, nativeImage and net):
//   node tests/shelf-clear.test.js
// Everything happens in a throw-away folder. Not packaged (the build takes src/** and
// package.json only).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xeni-shelf-test-'));
const tempRoot = path.join(root, 'temp'); // the stub's app.getPath('temp'): the shelf folder is under it
const originals = path.join(root, 'originals'); // files dropped by reference live here
fs.mkdirSync(tempRoot);
fs.mkdirSync(originals);

const electron = {
  app: { getPath: () => tempRoot },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }), createFromDataURL: () => ({ isEmpty: () => true }), createFromBitmap: () => ({}) },
  net: {},
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'electron' ? 'electron-stub' : resolve.call(this, request, ...rest);
};
require.cache['electron-stub'] = { id: 'electron-stub', filename: 'electron-stub', loaded: true, exports: electron };
console.warn = () => {};

const shelf = require(path.join(__dirname, '../src/main/shelf.js'));

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const shelfFolder = path.join(tempRoot, 'xeni-shelf');

(async () => {
  let changes = 0;
  shelf.init(() => changes++);

  // Originals: a file and a folder with a file in it, dropped by reference.
  const originalFile = path.join(originals, 'report.txt');
  const originalFolder = path.join(originals, 'project');
  fs.writeFileSync(originalFile, 'important');
  fs.mkdirSync(originalFolder);
  fs.writeFileSync(path.join(originalFolder, 'inside.txt'), 'also important');

  assert.strictEqual(shelf.clear(), false, 'clearing an empty shelf is a no-op');
  assert.strictEqual(changes, 0, 'no change event for nothing');

  await shelf.add([
    { kind: 'path', path: originalFile },
    { kind: 'path', path: originalFolder },
    { kind: 'text', text: 'some text' },
    { kind: 'link', url: 'https://example.com/page' },
    { kind: 'image-bytes', bytes: new Uint8Array(PNG), mime: 'image/png', name: 'pic.png' },
  ]);
  assert.strictEqual(shelf.list().length, 5);
  const image = shelf.list().find((item) => item.kind === 'image');
  assert.ok(image && fs.existsSync(image.path), 'the image copy is in the shelf folder');
  assert.ok(image.path.startsWith(shelfFolder), 'and only there');

  // remove() keeps an image's copy (a drop target may still be reading it): unchanged behaviour.
  const text = shelf.list().find((item) => item.kind === 'text');
  shelf.remove(text.id);
  assert.strictEqual(shelf.list().length, 4);
  assert.ok(fs.existsSync(image.path), 'remove() leaves the copy');

  // clear(): everything goes, the shelf's own copies too, the originals stay.
  changes = 0;
  assert.strictEqual(shelf.clear(), true);
  assert.deepStrictEqual(shelf.list(), []);
  assert.strictEqual(changes, 1, 'one change event, so the renderer empties the count, tint and preview');
  assert.ok(!fs.existsSync(image.path), 'the image copy is deleted');
  assert.ok(!fs.existsSync(shelfFolder), 'the shelf folder is emptied');
  assert.strictEqual(fs.readFileSync(originalFile, 'utf8'), 'important', 'the original file is untouched');
  assert.strictEqual(fs.readFileSync(path.join(originalFolder, 'inside.txt'), 'utf8'), 'also important', 'the original folder is untouched');
  assert.ok(fs.existsSync(originals) && fs.existsSync(tempRoot), 'nothing outside the shelf folder was removed');

  // The shelf works again afterwards (the folder is made when needed), and the byte cap restarted.
  await shelf.add([{ kind: 'image-bytes', bytes: new Uint8Array(PNG), mime: 'image/png', name: 'again.png' }]);
  assert.strictEqual(shelf.list().length, 1);
  assert.ok(fs.existsSync(shelf.list()[0].path));
  assert.strictEqual(shelf.clear(), true);
  assert.strictEqual(shelf.clear(), false);

  // A link planted where the shelf folder goes: only the link is removed, never its target.
  const target = path.join(root, 'precious');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  let linked = false;
  try {
    fs.symlinkSync(target, shelfFolder, 'junction');
    linked = true;
  } catch {
    // No permission to make a link here: that case is skipped.
  }
  if (linked) {
    await shelf.add([{ kind: 'text', text: 'x' }]);
    shelf.clear();
    assert.strictEqual(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep', 'the link target is untouched');
  }

  fs.rmSync(root, { recursive: true, force: true });
  console.log('shelf clear: ok');
})().catch((err) => {
  console.error(err);
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(1);
});
