// Watches the left mouse button, for drag-and-drop only: while it is held near Xeni (an item
// being dragged in or out), main keeps the window able to receive the drag (drop hover, the
// mascot's eating, the hover guard), and when it is released main finishes a drag-out. Other
// code listens for 'hold' (every poll while the button is down) and 'release' (once, when it
// comes back up). Hover, clicks, moving Xeni and the menu don't depend on it.
//
// The existing drag watcher uses:
//   GetAsyncKeyState(VK_LBUTTON)  whether the left mouse button is down right now
// The watcher reads only that button. The paste path also checks modifiers and target identity.
// The watcher reads nothing about the cursor: main reads the
// cursor position itself (screen.getCursorScreenPoint), in its cursor watch and hit poll.
// While an elevated window is active, Windows reports the button as up to Xeni.
// If koffi or user32 is unavailable, nothing is polled and the button reads as up.
// Snippet delivery additionally binds input, hit-test, control-state and clipboard-sequence APIs.
// It sends one left click, one Ctrl+V and a cursor restore; never arbitrary keys or text.
// The drop prompt also reuses the mouse-only sequence for one guarded click inside Xeni.

const { EventEmitter } = require('events');
const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

const POLL_MS = 100;
const VK_LBUTTON = 0x01;
const KEY_DOWN = 0x8000; // high bit of GetAsyncKeyState's result: the key is down now

let getAsyncKeyState = null;

try {
  if (process.platform === 'win32') {
    const koffi = require('koffi');
    const lib = koffi.load(systemDll('user32.dll'));
    getAsyncKeyState = lib.func('__stdcall', 'GetAsyncKeyState', 'short', ['int']);
  }
} catch (err) {
  console.warn('[xeni] left-button watch unavailable:', describeError(err));
  getAsyncKeyState = null;
}

const events = new EventEmitter();
let timer = null;
let down = false;
let started = false;
let paused = false;
let stopped = false;

function isLeftButtonDown() {
  if (!getAsyncKeyState) return false;
  try {
    return (getAsyncKeyState(VK_LBUTTON) & KEY_DOWN) !== 0;
  } catch {
    return false;
  }
}

function poll() {
  const now = isLeftButtonDown();
  if (now) {
    events.emit('hold');
  } else if (down) {
    events.emit('release');
  }
  down = now;
}

// One cheap call every POLL_MS; nothing else runs while the button is up.
function start() {
  if (started || !getAsyncKeyState) return;
  started = true;
  if (!paused && !stopped) timer = setInterval(poll, POLL_MS);
}

// Screen locked or system suspended: the poll rests. A button seen as down is released first, so
// nothing waiting for the release (drop hover, a drag-out) stays stuck across the lock. Idempotent.
function pause() {
  paused = true;
  clearInterval(timer);
  timer = null;
  if (down) {
    down = false;
    events.emit('release');
  }
}

function resume() {
  paused = false;
  if (!started || stopped || timer) return;
  timer = setInterval(poll, POLL_MS);
}

function stop() {
  stopped = true;
  clearInterval(timer);
  timer = null;
  down = false;
}

let pasteNative;

function nativePaste() {
  if (pasteNative !== undefined) return pasteNative;
  pasteNative = null;
  try {
    if (process.platform !== 'win32') return null;
    const koffi = require('koffi');
    // Windows x64/ARM64 INPUT: DWORD type, 4 bytes padding, 32-byte union.
    // MOUSEINPUT.dwExtraInfo is pointer-sized at union offset 24; KEYBDINPUT's at 16.
    // Use a zero-filled Buffer for the union to avoid implicit JS union conversions.
    if (koffi.sizeof('void *') !== 8) return null;
    const point = koffi.struct({ x: 'int32_t', y: 'int32_t' });
    const lib = koffi.load(systemDll('user32.dll'));
    pasteNative = {
      SendInput: lib.func('__stdcall', 'SendInput', 'uint32_t', ['uint32_t', 'void *', 'int']),
      GetCursorPos: lib.func('__stdcall', 'GetCursorPos', 'int', [koffi.out(koffi.pointer(point))]),
      WindowFromPoint: lib.func('__stdcall', 'WindowFromPoint', 'void *', [point]),
      GetAncestor: lib.func('__stdcall', 'GetAncestor', 'void *', ['void *', 'uint32']),
      GetClassNameW: lib.func('__stdcall', 'GetClassNameW', 'int', ['void *', 'void *', 'int']),
      IsWindowEnabled: lib.func('__stdcall', 'IsWindowEnabled', 'int', ['void *']),
      IsWindowVisible: lib.func('__stdcall', 'IsWindowVisible', 'int', ['void *']),
      GetWindowLongW: lib.func('__stdcall', 'GetWindowLongW', 'int32', ['void *', 'int']),
      GetGUIThreadInfo: lib.func('__stdcall', 'GetGUIThreadInfo', 'int', ['uint32', 'void *']),
      GetClipboardSequenceNumber: lib.func('__stdcall', 'GetClipboardSequenceNumber', 'uint32', []),
    };
  } catch (err) {
    console.warn('[xeni] snippet paste unavailable:', describeError(err));
  }
  return pasteNative;
}

// Check all app windows in DIP, including transparent areas. On uncertainty refuse input.
function isPointInsideXeni(point, onError = true) {
  try {
    const { BrowserWindow } = require('electron');
    return BrowserWindow.getAllWindows().some((window) => {
      if (window.isDestroyed()) return false;
      const b = window.getBounds();
      return point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height;
    });
  } catch {
    return onError;
  }
}

const INPUT_SIZE = 40;
const ABSOLUTE_MOVE = 0x0001 | 0x8000 | 0x4000; // MOVE | ABSOLUTE | VIRTUALDESK

function modifiersHeld() {
  if (!getAsyncKeyState) return true;
  // Check both sides of every modifier; no automatic paste while any is down.
  return [0xa0, 0xa1, 0xa2, 0xa3, 0xa4, 0xa5, 0x5b, 0x5c]
    .some((key) => (getAsyncKeyState(key) & KEY_DOWN) !== 0);
}

function clipboardSequence() {
  try { return nativePaste()?.GetClipboardSequenceNumber() || null; } catch { return null; }
}

function editableControl(native, hwnd) {
  if (!native.IsWindowEnabled(hwnd) || !native.IsWindowVisible(hwnd)) return false;
  const name = Buffer.alloc(512);
  const length = native.GetClassNameW(hwnd, name, 256);
  const cls = name.toString('utf16le', 0, Math.max(0, length) * 2);
  // Custom/browser controls cannot be verified safely by their HWND; leave those clipboard-only.
  if (!/^(Edit|RichEdit\w*|WindowsForms10\.(?:EDIT|RichEdit)\..*)$/i.test(cls)) return false;
  const style = native.GetWindowLongW(hwnd, -16); // GWL_STYLE
  return style !== 0 && !(style & (0x0800 | 0x0020)); // ES_READONLY | ES_PASSWORD
}

function capturePasteTarget(point) {
  try {
    const native = nativePaste();
    if (!native || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y) || isPointInsideXeni(point)) return null;
    const physical = require('electron').screen.dipToScreenPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    const hwnd = native.WindowFromPoint(physical);
    if (!hwnd || !editableControl(native, hwnd)) return null;
    const focus = require('./focus');
    const control = focus.windowIdentity(hwnd);
    const root = focus.windowIdentity(native.GetAncestor(hwnd, 2)); // GA_ROOT
    if (!control || !root || root.pid === process.pid || control.pid !== root.pid) return null;
    return Object.freeze({ control, root, x: physical.x, y: physical.y });
  } catch {
    return null;
  }
}

function validatePasteTarget(target, point, foreground = false) {
  try {
    const native = nativePaste();
    if (!native || !target || modifiersHeld()) return false;
    const physical = require('electron').screen.dipToScreenPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    if (physical.x !== target.x || physical.y !== target.y ||
        BigInt(native.WindowFromPoint(physical) || 0) !== target.control.hwnd ||
        BigInt(native.GetAncestor(target.control.hwnd, 2) || 0) !== target.root.hwnd ||
        !editableControl(native, target.control.hwnd)) return false;
    const focus = require('./focus');
    if (!focus.matchesIdentity(target.control) || !focus.matchesIdentity(target.root)) return false;
    if (!foreground) return true;
    const info = Buffer.alloc(72); // x64 GUITHREADINFO
    info.writeUInt32LE(info.length);
    return focus.isForegroundWindow(target.root) && native.GetGUIThreadInfo(target.control.tid, info) !== 0 &&
      info.readBigUInt64LE(16) === target.control.hwnd; // hwndFocus
  } catch {
    return false;
  }
}

function mouseEvent(flags, x = 0, y = 0) {
  const buffer = Buffer.alloc(INPUT_SIZE);
  buffer.writeInt32LE(x, 8);
  buffer.writeInt32LE(y, 12);
  buffer.writeUInt32LE(flags, 20);
  return buffer;
}

function keyEvent(key, up) {
  const buffer = Buffer.alloc(INPUT_SIZE);
  buffer.writeUInt32LE(1, 0); // INPUT_KEYBOARD
  buffer.writeUInt16LE(key, 8);
  buffer.writeUInt32LE(up ? 2 : 0, 12); // KEYEVENTF_KEYUP
  return buffer;
}

// Physical pixel centres mapped into SendInput's normalized virtual desktop coordinates.
function absolutePoint(point, bounds) {
  return {
    x: Math.max(0, Math.min(65535, Math.floor((point.x - bounds.x + 0.5) * 65536 / bounds.width))),
    y: Math.max(0, Math.min(65535, Math.floor((point.y - bounds.y + 0.5) * 65536 / bounds.height))),
  };
}

let promptClickRunning = false;

// Only main's token-checked drop prompt handler calls this. No keys, and the inverse
// window-boundary guard from paste: a prompt click must be inside Xeni.
async function clickSnippetPrompt(point) {
  if (promptClickRunning) return false;
  promptClickRunning = true;
  try {
    return await inputAtPoint(point, true);
  } finally {
    promptClickRunning = false;
  }
}

async function pasteAtPoint(point, target, sequence) {
  return inputAtPoint(point, false, target, sequence);
}

async function inputAtPoint(point, ownPrompt, pasteTarget, sequence) {
  const native = nativePaste();
  if (!native || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
      isPointInsideXeni(point, !ownPrompt) !== ownPrompt) return false;
  let restore = null;
  let result = false;
  const held = new Map();
  const insert = (items) => {
    const count = native.SendInput(items.length, Buffer.concat(items), INPUT_SIZE);
    for (const event of items.slice(0, Math.max(0, Math.min(items.length, count)))) {
      if (event.readUInt32LE(0) === 1) {
        const key = event.readUInt16LE(8);
        if (event.readUInt32LE(12) & 2) held.delete(`key:${key}`);
        else held.set(`key:${key}`, keyEvent(key, true));
      } else {
        const flags = event.readUInt32LE(20);
        if (flags & 2) held.set('left', mouseEvent(4));
        if (flags & 4) held.delete('left');
      }
    }
    return count === items.length;
  };
  try {
    if (!ownPrompt && (!sequence || clipboardSequence() !== sequence || !validatePasteTarget(pasteTarget, point))) return false;
    const { screen } = require('electron');
    const target = screen.dipToScreenPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    // Convert each display independently: multiplying a global DIP coordinate by one display's
    // scale factor is incorrect for mixed DPI and negative desktop origins.
    const displays = screen.getAllDisplays().map((display) => screen.dipToScreenRect(null, display.bounds));
    if (!displays.length || !displays.every((b) => [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0)) return false;
    if (!displays.some((b) => target.x >= b.x && target.x < b.x + b.width && target.y >= b.y && target.y < b.y + b.height)) return false;
    const bounds = { x: Math.min(...displays.map((b) => b.x)), y: Math.min(...displays.map((b) => b.y)) };
    bounds.width = Math.max(...displays.map((b) => b.x + b.width)) - bounds.x;
    bounds.height = Math.max(...displays.map((b) => b.y + b.height)) - bounds.y;
    const cursor = {};
    if (!native.GetCursorPos(cursor)) return false;
    const original = absolutePoint(cursor, bounds);
    restore = mouseEvent(ABSOLUTE_MOVE, original.x, original.y);
    const at = absolutePoint(target, bounds);
    // Recheck immediately before insertion, after coordinate and cursor preparation.
    if (!ownPrompt && (clipboardSequence() !== sequence || !validatePasteTarget(pasteTarget, point))) return false;
    if (!insert([mouseEvent(ABSOLUTE_MOVE, at.x, at.y), mouseEvent(0x0002), mouseEvent(0x0004)])) return false;
    await new Promise((resolve) => setTimeout(resolve, 80));
    if (ownPrompt) {
      result = true;
    } else {
      if (clipboardSequence() !== sequence || !validatePasteTarget(pasteTarget, point, true)) return false;
      result = insert([keyEvent(0x11, false), keyEvent(0x56, false), keyEvent(0x56, true), keyEvent(0x11, true)]);
    }
  } catch {
    result = false;
  } finally {
    // Release only downs confirmed inserted by SendInput; retry boundedly if Windows is busy.
    for (const release of [...held.values()].reverse()) {
      let released = false;
      for (let attempt = 0; attempt < 3 && !released; attempt++) {
        try { released = native.SendInput(1, release, INPUT_SIZE) === 1; } catch { /* retry */ }
      }
      if (!released) console.warn('[xeni] input release was blocked by Windows');
      result = false;
    }
    if (restore) {
      try {
        if (native.SendInput(1, restore, INPUT_SIZE) !== 1) result = false;
      } catch {
        result = false;
      }
    }
  }
  return result;
}

module.exports = {
  start,
  stop,
  pause,
  resume,
  isLeftButtonDown,
  isPointInsideXeni,
  pasteAtPoint,
  capturePasteTarget,
  validatePasteTarget,
  clipboardSequence,
  clickSnippetPrompt,
  on: (name, listener) => events.on(name, listener),
};
