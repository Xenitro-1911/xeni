// Keeps Xeni above other windows, without churning its window state.
//
// 1. Safety net: every CHECK_MS, read Xeni's own window style and report when Windows has
//    dropped its topmost flag (onLost); only then does main call setAlwaysOnTop again.
// 2. Every ABOVE_MS (and on demand, checkAboveNow), look for real windows above Xeni. If there
//    are any, main raises Xeni (onRaise: moveTop only, never focusing it), at most once per
//    RAISE_MIN_INTERVAL_MS. This also catches a window that grows over Xeni without becoming
//    the foreground (e.g. an app being maximized). Nothing happens unless main says Xeni is
//    idle (isIdle): not expanded, not animating, no collapse pending, cursor not over it. The
//    next check retries, so a covered Xeni is raised as soon as it goes idle.
// 3. If the same window is still above Xeni on the next two checks after a raise, the raise
//    didn't work for it: log it, try SetWindowPos(HWND_TOPMOST) on Xeni's own window once, log
//    the result, and leave that window alone until it is no longer above Xeni.
//
// A window counts as "above Xeni" only if it is above it in z-order, visible, not cloaked,
// not minimized, not topmost, and overlaps Xeni. That rules out the always-present system shell
// windows (Start, Search, input experience), which are topmost or cloaked.
//
// Calls (the only window ever changed is Xeni's own):
//   user32  GetWindowLongW (window style), GetWindow (GW_HWNDPREV), IsWindowVisible, IsIconic,
//           GetWindowRect, SetWindowPos (Xeni's own window only, never activating it)
//   dwmapi  DwmGetWindowAttribute (DWMWA_CLOAKED)
// For other apps' windows only their style, visibility, cloaked state and rectangle are read,
// plus (TEMP DIAG) the class name and title of the window a raise is for (the "raised Xeni"
// line) or failed against (the "raise ineffective" line). If koffi or user32 is unavailable,
// nothing runs.

const CHECK_MS = 2000;
const ABOVE_MS = 500;
const RAISE_MIN_INTERVAL_MS = 1000;
const INEFFECTIVE_AFTER_CHECKS = 2;
const GWL_EXSTYLE = -20;
const WS_EX_TOPMOST = 0x8;
const GW_HWNDPREV = 3; // the window above, in z-order
const DWMWA_CLOAKED = 14;
const HWND_TOPMOST = -1;
const SWP_NOSIZE = 0x1;
const SWP_NOMOVE = 0x2;
const SWP_NOACTIVATE = 0x10;
const ABOVE_WALK_LIMIT = 1000; // windows inspected per check, at most
const ABOVE_MAX_ENTRIES = 15; // windows above Xeni collected per check, at most
const DIAG_TEXT_BUFFER_CHARS = 256; // TEMP DIAG
const DIAG_TITLE_CHARS = 60; // TEMP DIAG

let user32 = null;
let getCloaked = null;

try {
  if (process.platform === 'win32') {
    const koffi = require('koffi');
    const lib = koffi.load('user32.dll');
    // Handles are passed as plain pointers (BigInt values in koffi 3).
    const RECT = koffi.struct('XeniOnTopRect', { left: 'int', top: 'int', right: 'int', bottom: 'int' });
    user32 = {
      GetWindowLongW: lib.func('__stdcall', 'GetWindowLongW', 'int', ['void *', 'int']),
      GetWindow: lib.func('__stdcall', 'GetWindow', 'void *', ['void *', 'uint']),
      IsWindowVisible: lib.func('__stdcall', 'IsWindowVisible', 'int', ['void *']),
      IsIconic: lib.func('__stdcall', 'IsIconic', 'int', ['void *']),
      GetWindowRect: lib.func('__stdcall', 'GetWindowRect', 'int', ['void *', koffi.out(koffi.pointer(RECT))]),
      // Xeni's own window only. hWndInsertAfter is a pseudo-handle (HWND_TOPMOST = -1).
      SetWindowPos: lib.func('__stdcall', 'SetWindowPos', 'int', ['void *', 'intptr_t', 'int', 'int', 'int', 'int', 'uint']),
      // TEMP DIAG: only for the "raise ineffective" log line.
      GetClassNameW: lib.func('__stdcall', 'GetClassNameW', 'int', ['void *', '_Out_ uint16_t *', 'int']),
      GetWindowTextW: lib.func('__stdcall', 'GetWindowTextW', 'int', ['void *', '_Out_ uint16_t *', 'int']),
    };
    try {
      const dwm = koffi.load('dwmapi.dll');
      const DwmGetWindowAttribute = dwm.func('__stdcall', 'DwmGetWindowAttribute', 'long',
        ['void *', 'uint', koffi.out(koffi.pointer('uint32')), 'uint']);
      getCloaked = (hwnd) => {
        const value = [0];
        return DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, value, 4) === 0 && value[0] !== 0;
      };
    } catch {
      getCloaked = null; // no DWM: treat nothing as cloaked
    }
  }
} catch (err) {
  console.warn('[xeni] topmost check unavailable:', err.message);
  user32 = null;
}

let checkTimer = null;
let aboveTimer = null;
let ownHwnd = null;
let checkTopmost = () => {};
let checkAbove = () => {};

// Xeni's own HWND from BrowserWindow.getNativeWindowHandle() (a Buffer).
function handleValue(buffer) {
  return buffer.length >= 8 ? buffer.readBigUInt64LE(0) : BigInt(buffer.readUInt32LE(0));
}

function isTopmost(hwnd) {
  return (user32.GetWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOPMOST) !== 0;
}

function windowRect(hwnd) {
  const rect = {};
  return user32.GetWindowRect(hwnd, rect) ? rect : null;
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const rectText = (r) => (r ? `${r.left},${r.top} ${r.right - r.left}x${r.bottom - r.top}` : '?');

// The real windows above Xeni (see the rules at the top), as BigInt handles. [] if unknown.
function windowsAboveHandles() {
  if (!user32 || ownHwnd === null) return [];
  try {
    const own = windowRect(ownHwnd);
    if (!own) return [];
    const found = [];
    let hwnd = user32.GetWindow(ownHwnd, GW_HWNDPREV);
    for (let walked = 0; hwnd && walked < ABOVE_WALK_LIMIT && found.length < ABOVE_MAX_ENTRIES; walked++) {
      if (user32.IsWindowVisible(hwnd) && !user32.IsIconic(hwnd) && !isTopmost(hwnd)) {
        const rect = windowRect(hwnd);
        if (rect && overlaps(rect, own) && !(getCloaked && getCloaked(hwnd))) found.push(BigInt(hwnd));
      }
      hwnd = user32.GetWindow(hwnd, GW_HWNDPREV);
    }
    return found;
  } catch {
    return [];
  }
}

function windowsAbove() {
  return windowsAboveHandles().length;
}

// --- TEMP DIAG -----------------------------------------------------------------------------------

const diag = (...args) => console.log('[xeni-diag]', new Date().toISOString(), ...args);

let lastState = null;

function logStateIfChanged(win, topmost, label) {
  const b = win.getBounds();
  const key = JSON.stringify({
    topmost,
    visible: win.isVisible(),
    minimized: win.isMinimized(),
    alwaysOnTop: win.isAlwaysOnTop(),
    bounds: `${b.x},${b.y} ${b.width}x${b.height}`,
  });
  if (key === lastState) return;
  lastState = key;
  diag(label, key);
}

function readText(fn, hwnd) {
  const buffer = Buffer.alloc(DIAG_TEXT_BUFFER_CHARS * 2);
  const length = fn(hwnd, buffer, DIAG_TEXT_BUFFER_CHARS);
  return length > 0 ? buffer.toString('utf16le', 0, length * 2) : '';
}

function describeWindow(hwnd) {
  try {
    const className = readText(user32.GetClassNameW, hwnd);
    const title = readText(user32.GetWindowTextW, hwnd).slice(0, DIAG_TITLE_CHARS);
    return `class=${JSON.stringify(className)} title=${JSON.stringify(title)}`;
  } catch {
    return '(window details unreadable)';
  }
}

function logIneffective(hwnd) {
  diag(`raise ineffective: ${describeWindow(hwnd)} rect=${rectText(windowRect(hwnd))}`);
}

// --- Polls ---------------------------------------------------------------------------------------

// win: Xeni's BrowserWindow.
// onLost: called when its topmost style is missing (2 s check, or checkNow()).
// onRaise(count, covering): called when real windows are above Xeni; main raises it (moveTop).
//   covering: TEMP DIAG description of the nearest one.
// isIdle(): whether Xeni may be raised now (main logs why not).
function start(win, { onLost, onRaise, isIdle }) {
  if (checkTimer || !user32) return;
  ownHwnd = handleValue(win.getNativeWindowHandle());

  checkTopmost = () => {
    if (win.isDestroyed()) return;
    let topmost;
    try {
      topmost = isTopmost(ownHwnd);
    } catch {
      return; // unreadable: try again next time
    }
    if (!topmost) onLost();
    try {
      logStateIfChanged(win, topmost, 'state changed'); // TEMP DIAG
    } catch {
      // Diagnostics only.
    }
  };

  // Per window above Xeni: how many checks it has stayed above since Xeni was raised for it.
  const checksSinceRaise = new Map(); // handle (string) -> count
  const gaveUp = new Set(); // handles a raise doesn't work against, until they leave
  let lastRaiseAt = -Infinity;

  checkAbove = () => {
    if (win.isDestroyed() || !isIdle()) return; // busy: the next check retries
    const above = windowsAboveHandles();
    const aboveKeys = new Set(above.map(String));
    for (const key of [...checksSinceRaise.keys()]) if (!aboveKeys.has(key)) checksSinceRaise.delete(key);
    for (const key of [...gaveUp]) if (!aboveKeys.has(key)) gaveUp.delete(key);

    // Raised for it twice-checked ago and still above: the raise isn't working for this one.
    for (const hwnd of above) {
      const key = String(hwnd);
      if (!checksSinceRaise.has(key)) continue;
      const checks = checksSinceRaise.get(key) + 1;
      checksSinceRaise.set(key, checks);
      if (checks < INEFFECTIVE_AFTER_CHECKS) continue;
      checksSinceRaise.delete(key);
      gaveUp.add(key);
      logIneffective(hwnd); // TEMP DIAG
      let result;
      try {
        result = user32.SetWindowPos(ownHwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
      } catch (err) {
        result = `failed: ${err.message}`;
      }
      diag(`SetWindowPos(Xeni, HWND_TOPMOST) returned ${result}`); // TEMP DIAG
    }

    const toRaiseFor = above.filter((hwnd) => !gaveUp.has(String(hwnd)));
    if (!toRaiseFor.length) return;
    const now = performance.now();
    if (now - lastRaiseAt < RAISE_MIN_INTERVAL_MS) return;
    lastRaiseAt = now;
    onRaise(toRaiseFor.length, describeWindow(toRaiseFor[0]));
    for (const hwnd of toRaiseFor) {
      const key = String(hwnd);
      if (!checksSinceRaise.has(key)) checksSinceRaise.set(key, 0);
    }
  };

  try {
    logStateIfChanged(win, isTopmost(ownHwnd), 'startup state'); // TEMP DIAG
  } catch {
    // Diagnostics only.
  }

  checkTimer = setInterval(checkTopmost, CHECK_MS);
  aboveTimer = setInterval(checkAbove, ABOVE_MS);
}

// Run the topmost style check now (e.g. Electron reported always-on-top turned off).
function checkNow() {
  checkTopmost();
}

// Look for windows above Xeni now (e.g. after a display change); same rules and rate limit.
function checkAboveNow() {
  checkAbove();
}

function stop() {
  clearInterval(checkTimer);
  clearInterval(aboveTimer);
  checkTimer = aboveTimer = null;
}

module.exports = { start, stop, checkNow, checkAboveNow, windowsAbove };
