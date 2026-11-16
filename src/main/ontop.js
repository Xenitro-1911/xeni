// Keeps Xeni above other windows, without churning its window state.
//
// 1. Safety net: every CHECK_MS, read Xeni's own window style and report when Windows has
//    dropped its topmost flag (onLost); only then does main call setAlwaysOnTop again.
// 2. Look for real windows above Xeni: right away when the foreground window changes (read
//    every FOREGROUND_MS, one cheap call), and every ABOVE_MS regardless (a window can grow over
//    Xeni without becoming the foreground, e.g. an app being maximized). If there are any, main
//    raises Xeni (onRaise: moveTop only, never focusing it), at most once per
//    RAISE_MIN_INTERVAL_MS, whatever Xeni is doing (expanded, animating, hovered).
// 3. If the same window is still above Xeni on the next two checks after a raise, the raise
//    didn't work for it: try SetWindowPos(HWND_TOPMOST) on Xeni's own window once, and leave
//    that window alone until it is no longer above Xeni.
//
// A window counts as "above Xeni" only if it is above it in z-order, visible, not cloaked,
// not minimized, not topmost, and overlaps Xeni. That rules out the always-present system shell
// windows (Start, Search, input experience), which are topmost or cloaked.
//
// Calls (the only window ever changed is Xeni's own):
//   user32  GetWindowLongW (window style), GetForegroundWindow, GetWindow (GW_HWNDPREV),
//           IsWindowVisible, IsIconic, GetWindowRect, SetWindowPos (Xeni's own window only,
//           never activating it)
//   dwmapi  DwmGetWindowAttribute (DWMWA_CLOAKED)
// For other apps' windows only their style, visibility, cloaked state and rectangle are read;
// never their class names, titles or contents. If koffi or user32 is unavailable, nothing runs.

const CHECK_MS = 2000;
const ABOVE_MS = 500;
const FOREGROUND_MS = 100;
const RAISE_MIN_INTERVAL_MS = 300;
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

const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

let user32 = null;
let getCloaked = null;

try {
  if (process.platform === 'win32') {
    const koffi = require('koffi');
    const lib = koffi.load(systemDll('user32.dll'));
    // Handles are passed as plain pointers (BigInt values in koffi 3).
    const RECT = koffi.struct('XeniOnTopRect', { left: 'int', top: 'int', right: 'int', bottom: 'int' });
    user32 = {
      GetWindowLongW: lib.func('__stdcall', 'GetWindowLongW', 'int', ['void *', 'int']),
      GetForegroundWindow: lib.func('__stdcall', 'GetForegroundWindow', 'void *', []),
      GetWindow: lib.func('__stdcall', 'GetWindow', 'void *', ['void *', 'uint']),
      IsWindowVisible: lib.func('__stdcall', 'IsWindowVisible', 'int', ['void *']),
      IsIconic: lib.func('__stdcall', 'IsIconic', 'int', ['void *']),
      GetWindowRect: lib.func('__stdcall', 'GetWindowRect', 'int', ['void *', koffi.out(koffi.pointer(RECT))]),
      // Xeni's own window only. hWndInsertAfter is a pseudo-handle (HWND_TOPMOST = -1).
      SetWindowPos: lib.func('__stdcall', 'SetWindowPos', 'int', ['void *', 'intptr_t', 'int', 'int', 'int', 'int', 'uint']),
    };
    try {
      const dwm = koffi.load(systemDll('dwmapi.dll'));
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
  console.warn('[xeni] topmost check unavailable:', describeError(err));
  user32 = null;
}

let checkTimer = null;
let aboveTimer = null;
let foregroundTimer = null;
let ownHwnd = null;
let checkTopmost = () => {};
let checkAbove = () => {};
let pollForeground = () => {};
let resyncForeground = () => {};
let started = false;
let paused = false; // locked or suspended: the three intervals rest
let stopped = false;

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

function readForeground() {
  const fg = user32.GetForegroundWindow();
  return fg ? BigInt(fg) : null;
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

// The real windows above Xeni (see the rules at the top), nearest first, as BigInt handles.
// [] if unknown.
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

// --- Polls ---------------------------------------------------------------------------------------

// win: Xeni's BrowserWindow.
// onLost: called when its topmost style is missing (2 s check, or checkNow()).
// onRaise(count): called when real windows are above Xeni; main raises it (moveTop).
function start(win, { onLost, onRaise }) {
  if (started || !user32) return;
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
  };

  // Per window above Xeni: how many checks it has stayed above since Xeni was raised for it.
  const checksSinceRaise = new Map(); // handle (string) -> count
  const gaveUp = new Set(); // handles a raise doesn't work against, until they leave
  let lastRaiseAt = -Infinity;

  // The walk comes first; everything after is decided from what it found.
  checkAbove = () => {
    if (win.isDestroyed()) return;
    const above = windowsAboveHandles();
    const aboveKeys = new Set(above.map(String));
    for (const key of [...checksSinceRaise.keys()]) if (!aboveKeys.has(key)) checksSinceRaise.delete(key);
    for (const key of [...gaveUp]) if (!aboveKeys.has(key)) gaveUp.delete(key);
    if (!above.length) return;

    // Raised for it, and still above two checks later: the raise isn't working for this one.
    for (const hwnd of above) {
      const key = String(hwnd);
      if (!checksSinceRaise.has(key)) continue;
      const checks = checksSinceRaise.get(key) + 1;
      checksSinceRaise.set(key, checks);
      if (checks < INEFFECTIVE_AFTER_CHECKS) continue;
      checksSinceRaise.delete(key);
      gaveUp.add(key);
      try {
        user32.SetWindowPos(ownHwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
      } catch {
        // Nothing more to try for this window.
      }
    }

    const toRaiseFor = above.filter((hwnd) => !gaveUp.has(String(hwnd)));
    if (!toRaiseFor.length) return;
    const now = performance.now();
    if (now - lastRaiseAt < RAISE_MIN_INTERVAL_MS) return;
    lastRaiseAt = now;
    onRaise(toRaiseFor.length);
    for (const hwnd of toRaiseFor) {
      const key = String(hwnd);
      if (!checksSinceRaise.has(key)) checksSinceRaise.set(key, 0);
    }
  };

  let lastForeground = null;
  const readLastForeground = () => {
    try {
      lastForeground = readForeground();
    } catch {
      // Unreadable: the first foreground poll will set it.
    }
  };
  readLastForeground();

  pollForeground = () => {
    if (win.isDestroyed()) return;
    let fg;
    try {
      fg = readForeground();
    } catch {
      return;
    }
    if (fg === lastForeground) return;
    lastForeground = fg;
    checkAbove(); // another window came forward: check now, not on the next 500 ms tick
  };
  resyncForeground = readLastForeground;

  started = true;
  if (!paused && !stopped) armIntervals();
}

function armIntervals() {
  if (checkTimer) return;
  checkTimer = setInterval(() => checkTopmost(), CHECK_MS);
  aboveTimer = setInterval(() => checkAbove(), ABOVE_MS);
  foregroundTimer = setInterval(() => pollForeground(), FOREGROUND_MS);
}

function clearIntervals() {
  clearInterval(checkTimer);
  clearInterval(aboveTimer);
  clearInterval(foregroundTimer);
  checkTimer = aboveTimer = foregroundTimer = null;
}

// Screen locked or system suspended: the intervals rest (checkNow / checkAboveNow still work as
// one-shots). Idempotent.
function pause() {
  paused = true;
  clearIntervals();
}

// Unlock or resume: the same intervals again, with the foreground re-read and one topmost check.
function resume() {
  paused = false;
  if (!started || stopped || checkTimer) return;
  resyncForeground();
  armIntervals();
  checkTopmost();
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
  stopped = true;
  clearIntervals();
}

module.exports = { start, stop, pause, resume, checkNow, checkAboveNow };
