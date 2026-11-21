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
// The drop prompt has a guarded Alt down/up foreground handoff and a mouse-only click
// helper inside Xeni. Neither sends Enter or types text into the external drop target.

const { EventEmitter } = require('events');
const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

const POLL_MS = 100;
const VK_LBUTTON = 0x01;
const KEY_DOWN = 0x8000; // high bit of GetAsyncKeyState's result: the key is down now
function refuse(attempt, reason) {
  if (attempt && !attempt.reason) attempt.reason = reason;
  return false;
}
let captureFailure = null;
function createPasteAttempt(target) {
  return { reason: target ? null : captureFailure || 'APP_UNREADABLE', anywhere: false, blocked: false,
    executablePath: target?.executablePath || null };
}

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

// Main can supply its authoritative visible-shape test without exposing layout to IPC.
// Other visible windows retain their rectangular bounds. On uncertainty refuse input.
const windowHitTests = new WeakMap();
function setOwnWindowHitTest(window, containsPoint) {
  if (!window || typeof containsPoint !== 'function') throw new TypeError('Expected a window and hit test');
  windowHitTests.set(window, containsPoint);
}

function isPointInsideXeni(point, onError = true) {
  try {
    const { BrowserWindow } = require('electron');
    return BrowserWindow.getAllWindows().some((window) => {
      if (window.isDestroyed()) return false;
      if (!(typeof window.isVisible === 'function' ? window.isVisible() : true)) return false;
      const b = window.getBounds();
      if (!(point.x >= b.x && point.x < b.x + b.width && point.y >= b.y && point.y < b.y + b.height)) return false;
      const hitTest = windowHitTests.get(window);
      return hitTest ? Boolean(hitTest(point)) : true;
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
  const held = [91, 92, 160, 161, 162, 163, 164, 165].filter((key) => (getAsyncKeyState(key) & KEY_DOWN) !== 0);
  return held.length > 0;
}

function clipboardSequence() {
  try { return nativePaste()?.GetClipboardSequenceNumber() || null; }
  catch { return null; }
}

function editableControl(native, hwnd, allowUnverified = false, attempt) {
  const enabled = Boolean(native.IsWindowEnabled(hwnd)), visible = Boolean(native.IsWindowVisible(hwnd));
  if (!enabled) return refuse(attempt, 'DISABLED');
  if (!visible) return refuse(attempt, 'HIDDEN');
  const name = Buffer.alloc(512);
  const length = native.GetClassNameW(hwnd, name, 256);
  const cls = name.toString('utf16le', 0, Math.max(0, length) * 2);
  // Custom/browser controls cannot be verified safely by their HWND; leave those clipboard-only.
  if (!length) return refuse(attempt, 'APP_UNREADABLE');
  if (!/^(Edit|RichEdit\w*|WindowsForms10\.(?:EDIT|RichEdit)\..*)$/i.test(cls)) {
    return allowUnverified || refuse(attempt, attempt?.pathUnreadable || !attempt?.executablePath ? 'APP_UNREADABLE' : 'NOT_TEXTBOX');
  }
  const style = native.GetWindowLongW(hwnd, -16); // GWL_STYLE
  const ok = style !== 0 && !(style & (0x0800 | 0x0020)); // ES_READONLY | ES_PASSWORD
  return ok || refuse(attempt, style & 0x0800 ? 'READ_ONLY' : style & 0x0020 ? 'PASSWORD' : 'NOT_EDITABLE');
}

function capturePasteTarget(point) {
  captureFailure = null;
  try {
    const native = nativePaste();
    const validPoint = point && Number.isFinite(point.x) && Number.isFinite(point.y);
    const inside = validPoint ? isPointInsideXeni(point) : null;
    if (!native || !validPoint || inside) { captureFailure = 'APP_UNREADABLE'; return null; }
    const physical = require('electron').screen.dipToScreenPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    const hwnd = native.WindowFromPoint(physical);
    if (!hwnd) { captureFailure = 'APP_UNREADABLE'; return null; }
    const focus = require('./focus');
    const control = focus.windowIdentity(hwnd);
    const root = focus.windowIdentity(native.GetAncestor(hwnd, 2)); // GA_ROOT
    if (!control || !root || root.pid === process.pid || control.pid === process.pid) { captureFailure = 'APP_UNREADABLE'; return null; }
    const policy = require('./pasteSettings');
    const executablePath = policy.windowExecutable(root.hwnd, root.pid);
    const controlPath = control.pid === root.pid ? executablePath : policy.windowExecutable(control.hwnd, control.pid);
    if (control.pid !== root.pid && (!controlPath || policy.pathKey(controlPath) !== policy.pathKey(executablePath))) {
      captureFailure = controlPath ? 'TARGET_CHANGED' : 'APP_UNREADABLE'; return null;
    }
    if (!focus.matchesIdentity(control) || !focus.matchesIdentity(root)) { captureFailure = 'TARGET_CHANGED'; return null; }
    // Keep unverified controls for clipboard feedback. Every paste rechecks policy,
    // including changes made after drop or while the snippet input prompt was open.
    return Object.freeze({ control, root, executablePath, controlPath, x: physical.x, y: physical.y });
  } catch {
    captureFailure = 'APP_UNREADABLE';
    return null;
  }
}

function validatePasteTarget(target, point, foreground = false, attempt = createPasteAttempt(target)) {
  try {
    const native = nativePaste();
    if (!native || !target) return refuse(attempt, attempt.reason || 'APP_UNREADABLE');
    // Check target policy before any other safeguard short-circuits it.
    const policy = require('./pasteSettings');
    attempt.anywhere = policy.get().anywhere;
    const executable = policy.windowExecutable(target.root.hwnd, target.root.pid);
    attempt.pathUnreadable = !executable;
    attempt.executablePath = executable || target.executablePath;
    attempt.blocked = policy.isBlocked(executable);
    const samePath = Boolean(executable && target.executablePath && policy.pathKey(executable) === policy.pathKey(target.executablePath));
    if (!executable || !target.executablePath) return refuse(attempt, 'APP_UNREADABLE');
    if (attempt.blocked) return refuse(attempt, 'BLOCKLIST');
    if (modifiersHeld()) return refuse(attempt, getAsyncKeyState ? 'MODIFIER' : 'UNAVAILABLE');
    const physical = require('electron').screen.dipToScreenPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    if (physical.x !== target.x || physical.y !== target.y ||
        BigInt(native.WindowFromPoint(physical) || 0) !== target.control.hwnd ||
        BigInt(native.GetAncestor(target.control.hwnd, 2) || 0) !== target.root.hwnd) return refuse(attempt, 'TARGET_CHANGED');
    const focus = require('./focus');
    if (!focus.matchesIdentity(target.control) || !focus.matchesIdentity(target.root)) return refuse(attempt, 'TARGET_CHANGED');
    if (target.control.pid !== target.root.pid) {
      const childPath = policy.windowExecutable(target.control.hwnd, target.control.pid);
      if (!childPath) return refuse(attempt, 'APP_UNREADABLE');
      if (policy.isBlocked(childPath)) { attempt.executablePath = childPath; attempt.blocked = true; return refuse(attempt, 'BLOCKLIST'); }
      if (!attempt.anywhere || policy.pathKey(childPath) !== policy.pathKey(executable)) return refuse(attempt, 'TARGET_CHANGED');
    }
    if (target.executablePath && executable && !samePath) return refuse(attempt, 'TARGET_CHANGED');
    if (!editableControl(native, target.control.hwnd, attempt.anywhere, attempt)) return false;
    if (!focus.matchesIdentity(target.control) || !focus.matchesIdentity(target.root)) return refuse(attempt, 'TARGET_CHANGED');
    if (!foreground) return true;
    const info = Buffer.alloc(72); // x64 GUITHREADINFO
    info.writeUInt32LE(info.length);
    // Xeni may own the foreground during its prompt; check only after the deliberate
    // target click, never demand that drop-time and current foreground HWNDs match.
    const isForeground = focus.isForegroundWindow(target.root);
    if (!isForeground) return refuse(attempt, 'FOCUS');
    const read = native.GetGUIThreadInfo(target.control.tid, info);
    const focused = read ? info.readBigUInt64LE(16) : 0n;
    const ownWindow = (hwnd) => {
      try {
        return require('electron').BrowserWindow.getAllWindows().some((win) => {
          if (win.isDestroyed()) return false;
          const handle = win.getNativeWindowHandle();
          return (handle.length >= 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE())) === hwnd;
        });
      } catch { return true; } // Cannot rule out Xeni: never authorize input.
    };
    if (!read || !focused || ownWindow(focused)) return refuse(attempt, 'FOCUS');
    const identity = focus.windowIdentity(focused);
    const sameProcess = identity && identity.pid === target.control.pid && identity.pid !== process.pid;
    const sameThread = identity && identity.tid === target.control.tid;
    const sameRoot = BigInt(native.GetAncestor(focused, 2) || 0) === target.root.hwnd;
    if (!sameProcess || !sameThread || !sameRoot || !focus.matchesIdentity(identity)) return refuse(attempt, 'FOCUS');

    let rule = focused === target.control.hwnd ? 'captured-control' : null;
    if (!rule && focused === target.root.hwnd && target.root.pid === target.control.pid && target.root.tid === target.control.tid) {
      const name = Buffer.alloc(512);
      const length = native.GetClassNameW(target.control.hwnd, name, 256);
      const cls = name.toString('utf16le', 0, Math.max(0, length) * 2);
      if (/^(Chrome_RenderWidgetHost|Chrome_WidgetWin)/.test(cls)) rule = 'chromium-root';
    }
    if (!rule) {
      let ancestor = focused;
      for (let i = 0; i < 64 && ancestor; i++) {
        ancestor = BigInt(native.GetAncestor(ancestor, 1) || 0); // GA_PARENT
        if (ancestor === target.control.hwnd) { rule = 'captured-descendant'; break; }
        if (ancestor === target.root.hwnd) break;
      }
    }
    if (!rule) return refuse(attempt, 'FOCUS');
    if (rule === 'captured-descendant') {
      const focusedPath = policy.windowExecutable(focused, identity.pid);
      if (focusedPath && policy.isBlocked(focusedPath)) { attempt.executablePath = focusedPath; attempt.blocked = true; return refuse(attempt, 'BLOCKLIST'); }
      if (!focusedPath || policy.pathKey(focusedPath) !== policy.pathKey(executable)) return refuse(attempt, 'FOCUS');
      if (!editableControl(native, focused, attempt.anywhere, attempt)) return false;
    }
    // Process/path checks can take time. Require the same focused HWND and target
    // foreground immediately afterward, including for the new Chromium root rule.
    const recheck = Buffer.alloc(72); recheck.writeUInt32LE(recheck.length);
    const stable = focus.matchesIdentity(target.control) && focus.matchesIdentity(target.root) && focus.matchesIdentity(identity)
      && focus.isForegroundWindow(target.root) && !ownWindow(focused)
      && native.GetGUIThreadInfo(target.control.tid, recheck) !== 0 && recheck.readBigUInt64LE(16) === focused;
    if (!stable) return refuse(attempt, 'FOCUS');
    return true;
  } catch {
    return refuse(attempt, 'APP_UNREADABLE');
  }
}

async function waitForPasteFocus(target, point, sequence, attempt) {
  const deadline = Date.now() + 150;
  for (let poll = 0; poll <= 10; poll++) {
    if (clipboardSequence() !== sequence) return refuse(attempt, 'CLIPBOARD_CHANGED');
    // A transient FOCUS result must not become the final fallback reason if a
    // later poll succeeds or encounters a real modifier/identity/policy refusal.
    const probe = { ...attempt, reason: null };
    const valid = validatePasteTarget(target, point, true, probe);
    if (valid) { Object.assign(attempt, probe); return true; }
    const remaining = deadline - Date.now();
    if (probe.reason !== 'FOCUS' || remaining <= 0 || poll === 10) { Object.assign(attempt, probe); return false; }
    await new Promise((resolve) => setTimeout(resolve, Math.min(15, remaining)));
  }
  return refuse(attempt, 'FOCUS');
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

// A drag-out cancelled with Esc must not paste: dragReset() at the start of a drag clears "Esc pressed
// since the last look" (the low bit of GetAsyncKeyState), dragCancelled() at its end is true if Esc
// was pressed (or is down) since, or the left button is still held (the drag was cancelled, not
// dropped: a real drop has already released it). Reads only those two keys' state.
const VK_ESCAPE = 0x1b;
function dragReset() {
  try { if (getAsyncKeyState) getAsyncKeyState(VK_ESCAPE); } catch { /* nothing to clear */ }
}
function dragCancelled() {
  if (!getAsyncKeyState) return false;
  try {
    return (getAsyncKeyState(VK_ESCAPE) & (KEY_DOWN | 1)) !== 0 || isLeftButtonDown();
  } catch {
    return false;
  }
}

let promptClickRunning = false;
let promptFocusRunning = false;
let foregroundNative;

function nativeForeground() {
  if (foregroundNative !== undefined) return foregroundNative;
  foregroundNative = null;
  try {
    if (process.platform !== 'win32') return null;
    const koffi = require('koffi');
    const user = koffi.load(systemDll('user32.dll'));
    const kernel = koffi.load(systemDll('kernel32.dll'));
    // Get/SetForegroundWindow and GetWindowThreadProcessId already exist in focus.js.
    // AttachThreadInput is the one new user32 API: a synchronous last-resort handoff,
    // always detached in finally. GetCurrentThreadId avoids guessing the caller's queue.
    foregroundNative = {
      GetForegroundWindow: user.func('__stdcall', 'GetForegroundWindow', 'void *', []),
      SetForegroundWindow: user.func('__stdcall', 'SetForegroundWindow', 'int', ['void *']),
      GetWindowThreadProcessId: user.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', ['void *', koffi.out(koffi.pointer('uint32'))]),
      AttachThreadInput: user.func('__stdcall', 'AttachThreadInput', 'int', ['uint32', 'uint32', 'int']),
      GetCurrentThreadId: kernel.func('__stdcall', 'GetCurrentThreadId', 'uint32', []),
    };
  } catch { foregroundNative = null; }
  return foregroundNative;
}

// Main-only: resolves the handle to a live Electron BrowserWindow before using it.
// The caller must have made it focusable for its active prompt. This does not change
// the remembered external target, clipboard, blocklist, or paste validation at all.
// Result: {ok:true,reason:''} or {ok:false,reason:<stable code>} for caller feedback.
async function bringOwnWindowToForeground(ownHandle) {
  if (promptFocusRunning) return { ok: false, reason: 'BUSY' };
  promptFocusRunning = true;
  const failed = (reason) => ({ ok: false, reason });
  const success = () => ({ ok: true, reason: '' });
  try {
    const native = nativeForeground(), input = nativePaste();
    if (!native || !input) return failed('NATIVE_UNAVAILABLE');
    const { BrowserWindow } = require('electron');
    if (!Buffer.isBuffer(ownHandle) || ![4, 8].includes(ownHandle.length)) return failed('NOT_XENI_WINDOW');
    const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed()
      && candidate.getNativeWindowHandle().equals(ownHandle));
    const handle = () => {
      if (!window || !BrowserWindow.getAllWindows().includes(window) || window.isDestroyed()
          || !(typeof window.isVisible === 'function' ? window.isVisible() : true)
          || !(typeof window.isFocusable === 'function' ? window.isFocusable() : true)) return null;
      const buffer = window.getNativeWindowHandle();
      const hwnd = buffer.length >= 8 ? buffer.readBigUInt64LE() : BigInt(buffer.readUInt32LE());
      const pid = [0];
      if (!hwnd || !native.GetWindowThreadProcessId(hwnd, pid) || pid[0] !== process.pid) return null;
      return hwnd;
    };
    const own = handle();
    if (!own) return failed('NOT_XENI_WINDOW');
    const stillOwn = () => handle() === own;
    const foreground = () => BigInt(native.GetForegroundWindow() || 0);
    if (foreground() === own) return success();
    if (modifiersHeld()) return failed('MODIFIER_HELD');

    // Release only our injected Alt if SendInput accepted its down but not its up.
    let altMayBeDown = true, count = 0, released = true;
    try {
      count = input.SendInput(2, Buffer.concat([keyEvent(0x12, false), keyEvent(0x12, true)]), INPUT_SIZE);
      altMayBeDown = count !== 0 && count !== 2;
    } catch { count = 0; }
    finally {
      if (altMayBeDown) {
        released = false;
        for (let retry = 0; retry < 3 && !released; retry++) {
          try { released = input.SendInput(1, keyEvent(0x12, true), INPUT_SIZE) === 1; } catch { /* bounded release retry */ }
        }
      }
    }
    if (!released) return failed('ALT_RELEASE_FAILED');
    if (count !== 2) return failed('INPUT_BLOCKED');
    if (!stillOwn()) return failed('WINDOW_CHANGED');
    native.SetForegroundWindow(own);
    if (foreground() === own) return success();

    await new Promise((resolve) => setTimeout(resolve, 50));
    if (!stillOwn()) return failed('WINDOW_CHANGED');
    if (modifiersHeld()) return failed('MODIFIER_HELD');
    if (foreground() === own) return success();
    native.SetForegroundWindow(own); // One delayed retry, without another Alt injection.
    if (foreground() === own) return success();

    const current = native.GetCurrentThreadId();
    const foregroundWindow = foreground();
    const owner = [0];
    const other = foregroundWindow ? native.GetWindowThreadProcessId(foregroundWindow, owner) : 0;
    if (!current || !other || current === other) return failed('FOREGROUND_REFUSED');
    if (!stillOwn()) return failed('WINDOW_CHANGED');
    let attempted = false, attached = false, detached = false, failure = null;
    try {
      attempted = true;
      attached = Boolean(native.AttachThreadInput(current, other, 1));
      if (!attached) failure = 'ATTACH_FAILED';
      else if (!stillOwn()) failure = 'WINDOW_CHANGED';
      else native.SetForegroundWindow(own);
    } catch { failure = 'NATIVE_ERROR'; }
    finally {
      // Never await while queues are attached. Attempt detachment even when attach
      // or SetForegroundWindow throws, since the native call may have partly run.
      if (attempted) for (let retry = 0; retry < 3 && !detached; retry++) {
        try { detached = Boolean(native.AttachThreadInput(current, other, 0)); } catch { /* bounded detach retry */ }
      }
    }
    if (!detached && attached) return failed('DETACH_FAILED');
    if (failure) return failed(failure);
    return stillOwn() && foreground() === own ? success() : failed('FOREGROUND_REFUSED');
  } catch { return failed('NATIVE_ERROR'); }
  finally { promptFocusRunning = false; }
}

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

async function pasteAtPoint(point, target, sequence, attempt = createPasteAttempt(target)) {
  return inputAtPoint(point, false, target, sequence, attempt);
}

function sendNative(native, count, bytes, attempt) {
  try {
    const inserted = native.SendInput(count, bytes, INPUT_SIZE);
    if (inserted !== count) refuse(attempt, 'BLOCKED');
    return inserted;
  } catch {
    refuse(attempt, 'BLOCKED');
    return 0;
  }
}

async function inputAtPoint(point, ownPrompt, pasteTarget, sequence, attempt = {}) {
  const native = nativePaste();
  if (!native || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y) ||
      isPointInsideXeni(point, !ownPrompt) !== ownPrompt) return refuse(attempt, 'UNAVAILABLE');
  let restore = null;
  let result = false;
  const held = new Map();
  const insert = (items) => {
    const count = sendNative(native, items.length, Buffer.concat(items), attempt);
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
    if (!ownPrompt) {
      if (!sequence || clipboardSequence() !== sequence) return refuse(attempt, 'CLIPBOARD_CHANGED');
      if (!validatePasteTarget(pasteTarget, point, false, attempt)) return false;
    }
    const { screen } = require('electron');
    const target = screen.dipToScreenPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    // Convert each display independently: multiplying a global DIP coordinate by one display's
    // scale factor is incorrect for mixed DPI and negative desktop origins.
    const displays = screen.getAllDisplays().map((display) => screen.dipToScreenRect(null, display.bounds));
    if (!displays.length || !displays.every((b) => [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0)) return refuse(attempt, 'UNAVAILABLE');
    if (!displays.some((b) => target.x >= b.x && target.x < b.x + b.width && target.y >= b.y && target.y < b.y + b.height)) return refuse(attempt, 'TARGET_CHANGED');
    const bounds = { x: Math.min(...displays.map((b) => b.x)), y: Math.min(...displays.map((b) => b.y)) };
    bounds.width = Math.max(...displays.map((b) => b.x + b.width)) - bounds.x;
    bounds.height = Math.max(...displays.map((b) => b.y + b.height)) - bounds.y;
    const cursor = {};
    if (!native.GetCursorPos(cursor)) return refuse(attempt, 'UNAVAILABLE');
    const original = absolutePoint(cursor, bounds);
    restore = mouseEvent(ABSOLUTE_MOVE, original.x, original.y);
    const at = absolutePoint(target, bounds);
    // Recheck immediately before insertion, after coordinate and cursor preparation.
    if (!ownPrompt) {
      if (clipboardSequence() !== sequence) return refuse(attempt, 'CLIPBOARD_CHANGED');
      if (!validatePasteTarget(pasteTarget, point, false, attempt)) return false;
    }
    if (!insert([mouseEvent(ABSOLUTE_MOVE, at.x, at.y), mouseEvent(0x0002), mouseEvent(0x0004)])) return false;
    if (ownPrompt) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      result = true;
    } else {
      if (!await waitForPasteFocus(pasteTarget, point, sequence, attempt)) return false;
      result = insert([keyEvent(0x11, false), keyEvent(0x56, false), keyEvent(0x56, true), keyEvent(0x11, true)]);
    }
  } catch {
    refuse(attempt, 'UNAVAILABLE');
    result = false;
  } finally {
    // Release only downs confirmed inserted by SendInput; retry boundedly if Windows is busy.
    for (const release of [...held.values()].reverse()) {
      let released = false;
      for (let retry = 0; retry < 3 && !released; retry++) {
        released = sendNative(native, 1, release, attempt) === 1;
      }
      if (!released) console.warn('[xeni] input release was blocked by Windows');
      result = false;
    }
    if (restore) {
      try {
        if (sendNative(native, 1, restore, attempt) !== 1) result = false;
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
  dragReset,
  dragCancelled,
  isPointInsideXeni,
  setOwnWindowHitTest,
  pasteAtPoint,
  capturePasteTarget,
  validatePasteTarget,
  createPasteAttempt,
  clipboardSequence,
  clickSnippetPrompt,
  bringOwnWindowToForeground,
  on: (name, listener) => events.on(name, listener),
};
