// No Electron launch and no native input: exercise the real modules with mock boundaries.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function load(name, dependencies, extra = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main', name), 'utf8'), {
    module, Buffer, process: { platform: 'win32' }, console,
    setTimeout, setInterval, clearInterval,
    require: (id) => id in dependencies ? dependencies[id] : require(id), ...extra,
  }, { filename: name });
  return module.exports;
}

function fixture() {
  const state = { calls: [], inside: false, foreground: true, fail: 0, throwNative: false, cursorOK: true, delay: null };
  const electron = {
    BrowserWindow: { getAllWindows: () => state.inside ? [{ isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }) }] : [] },
    screen: {
      dipToScreenPoint: (p) => ({ x: p.x * 1.5, y: p.y * 1.5 }),
      getAllDisplays: () => [{ bounds: { x: -1280, y: 0, width: 1280, height: 720 } }, { bounds: { x: 0, y: 0, width: 1280, height: 720 } }],
      dipToScreenRect: (_, b) => ({ x: b.x * 1.5, y: b.y, width: b.width * 1.5, height: b.height * 1.5 }),
    },
  };
  const native = {
    GetAsyncKeyState: () => 0,
    WindowFromPoint: () => 10n, GetAncestor: () => 20n,
    IsWindowEnabled: () => 1, IsWindowVisible: () => 1,
    GetClassNameW: (_hwnd, buffer) => { buffer.write('Edit', 'utf16le'); return 4; },
    GetWindowLongW: () => 1,
    GetClipboardSequenceNumber: () => 1,
    GetGUIThreadInfo: (_tid, info) => { info.writeBigUInt64LE(10n, 16); return 1; },
    GetCursorPos: (p) => { Object.assign(p, { x: -100, y: 200 }); return state.cursorOK ? 1 : 0; },
    SendInput: (count, data, size) => {
      if (state.throwNative) throw Error('native failure');
      state.calls.push({ count, data, size });
      return state.calls.length === state.fail ? 0 : count;
    },
  };
  const koffi = { sizeof: () => 8, struct: (s) => s, pointer: (s) => s, out: (s) => s, load: () => ({ func: (_, name) => native[name] }) };
  const input = load('input.js', {
    electron, koffi, './sysdll': { systemDll: (name) => name }, './errors': { describeError: String },
    './focus': { isForegroundOutsideXeni: () => state.foreground,
      windowIdentity: (hwnd) => ({ hwnd, pid: 99, tid: 5, created: 1n }), matchesIdentity: () => true,
      isForegroundWindow: () => state.foreground },
    './pasteSettings': { windowExecutable: () => 'C:\\Apps\\Editor.exe', pathKey: (v) => v, isBlocked: () => false, get: () => ({ anywhere: false }) },
  }, { setTimeout: (resolve, delay) => { state.delay = delay; resolve(); } });
  return { state, input, paste: (point) => input.pasteAtPoint(point, input.capturePasteTarget(point), 1) };
}

async function main() {
  // Check the Windows ABI with the installed koffi type system, without loading a DLL.
  const k = require('koffi');
  const mi = k.struct({ dx: 'int32_t', dy: 'int32_t', mouseData: 'uint32_t', dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const ki = k.struct({ wVk: 'uint16_t', wScan: 'uint16_t', dwFlags: 'uint32_t', time: 'uint32_t', dwExtraInfo: 'uintptr_t' });
  const inputType = k.struct({ type: 'uint32_t', u: k.union({ mi, ki }) });
  assert.equal(k.sizeof(inputType), 40);
  assert.equal(k.offsetof(inputType, 'u'), 8);
  assert.equal(k.offsetof(mi, 'dwFlags'), 12);
  assert.equal(k.offsetof(ki, 'dwFlags'), 4);

  const { state, input, paste: pasteInput } = fixture();
  assert.equal(await pasteInput({ x: -200, y: 200 }), true);
  assert.equal(state.delay, null); // Immediate verified focus needs no post-click sleep.
  assert.deepEqual(state.calls.map((c) => c.count), [3, 4, 1]);
  state.calls.forEach((c) => { assert.equal(c.size, 40); assert.equal(c.data.length, c.count * 40); });
  const click = state.calls[0].data;
  assert.equal(click.readUInt32LE(20), 0xc001);
  assert.equal(click.readInt32LE(8), Math.floor((-300 + 1920 + 0.5) * 65536 / 3840));
  assert.equal(click.readInt32LE(12), Math.floor((300 + 0.5) * 65536 / 1080));
  assert.equal(click.readUInt32LE(60), 2); assert.equal(click.readUInt32LE(100), 4);
  const keys = state.calls[1].data;
  assert.deepEqual([0, 1, 2, 3].map((i) => [keys.readUInt32LE(i * 40), keys.readUInt16LE(i * 40 + 8), keys.readUInt32LE(i * 40 + 12)]), [[1, 17, 0], [1, 86, 0], [1, 86, 2], [1, 17, 2]]);
  assert.equal(state.calls[2].data.readUInt32LE(20), 0xc001);
  assert.equal(input.isLeftButtonDown(), false); // Existing watcher API is retained.

  for (const mode of ['foreground', 'click', 'keys', 'restore', 'cursor', 'throw', 'inside', 'offscreen']) {
    const f = fixture();
    if (mode === 'foreground') f.state.foreground = false;
    if (mode === 'click') f.state.fail = 1;
    if (mode === 'keys') f.state.fail = 2;
    if (mode === 'restore') f.state.fail = 3;
    if (mode === 'cursor') f.state.cursorOK = false;
    if (mode === 'throw') f.state.throwNative = true;
    if (mode === 'inside') f.state.inside = true;
    assert.equal(await f.paste(mode === 'offscreen' ? { x: 99999, y: 0 } : { x: 50, y: 50 }), false, mode);
    if (mode === 'foreground' || mode === 'click') assert.deepEqual(f.state.calls.map((c) => c.count), [3, 1]);
    if (mode === 'inside' || mode === 'offscreen' || mode === 'cursor') assert.equal(f.state.calls.length, 0);
  }

  for (const mode of ['success', 'outside', 'restore', 'click', 'cursor']) {
    const f = fixture();
    f.state.inside = mode !== 'outside';
    if (mode === 'restore') f.state.fail = 2;
    if (mode === 'click') f.state.fail = 1;
    if (mode === 'cursor') f.state.cursorOK = false;
    assert.equal(await f.input.clickSnippetPrompt({ x: 50, y: 50 }), mode === 'success', mode);
    assert(f.state.calls.every(c => c.count === 3 || c.count === 1), 'Prompt must never send keys');
    if (mode === 'success' || mode === 'restore' || mode === 'click') assert.deepEqual(f.state.calls.map(c => c.count), [3, 1]);
    else assert.equal(f.state.calls.length, 0);
  }

  // The foreground check uses the existing binding and checks every Xeni HWND, not just the
  // primary overlay. Native failure / no foreground must never authorize Ctrl+V.
  let foreground = 99n;
  const hwnd = Buffer.alloc(8); hwnd.writeBigUInt64LE(42n);
  const focus = load('focus.js', {
    electron: { BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, getNativeWindowHandle: () => hwnd }] } },
    './sysdll': { systemDll: (name) => name }, './errors': { describeError: String },
    koffi: { opaque: () => ({}), pointer: () => ({}), out: (value) => value, load: () => ({ func: (_, name) => name === 'GetForegroundWindow' ? () => { if (foreground === -1n) throw Error('native error'); return foreground; } : () => 1 }) },
  });
  assert.equal(focus.isForegroundOutsideXeni(), true);
  for (const value of [42n, 0n, -1n]) { foreground = value; assert.equal(focus.isForegroundOutsideXeni(), false); }

  let now = 0, resolvePaste, inside = false, clipboard = 'old', throws = false;
  const paste = load('paste.js', {
    electron: { ClipboardItem: class {}, clipboard: { read: async () => [], clear: () => { clipboard = ''; }, writeText: (text) => { clipboard = text; } } },
    perf_hooks: { performance: { now: () => now } },
    './input': { clipboardSequence: () => 1, validatePasteTarget: () => true, isPointInsideXeni: () => inside, pasteAtPoint: () => { if (throws) throw Error('unavailable'); return new Promise((resolve) => { resolvePaste = resolve; }); } },
  });
  const point = { x: 10, y: 20 };
  for (const [text, p] of [[null, point], ['x'.repeat(10001), point], ['a', { x: Infinity, y: 0 }]]) assert.equal((await paste.deliverSnippetText(text, p)).ok, false);
  inside = true; assert.equal((await paste.deliverSnippetText('inside', point)).ok, false); assert.equal(clipboard, 'old'); inside = false;
  const first = paste.deliverSnippetText('first', point);
  await new Promise(setImmediate);
  assert.equal((await paste.deliverSnippetText('overlap', point)).ok, false); assert.equal(clipboard, 'first');
  resolvePaste(true); assert.equal((await first).method, 'paste'); assert.equal(clipboard, 'first'); // an empty snapshot is never answered with clipboard.clear()
  now = 499; assert.equal((await paste.deliverSnippetText('early', point)).ok, false); assert.equal(clipboard, 'first');
  now = 500; const fallback = paste.deliverSnippetText('fallback', point); await new Promise(setImmediate); resolvePaste(false); assert.equal((await fallback).method, 'clipboard'); assert.equal(clipboard, 'fallback');
  now = 1000; throws = true; const failed = await paste.deliverSnippetText('native error', point); assert.equal(failed.ok, true); assert.equal(failed.method, 'clipboard'); assert.equal(clipboard, 'native error');
  console.log('snippet paste: ABI, exact input sequence, DPI/negative desktop, restore/failure paths, validation, clipboard fallback and throttling passed');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
