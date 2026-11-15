// Hands keyboard focus back to the exact window that had it before Xeni took it (for the
// context menu or a text field), instead of letting Windows pick the next window in z-order.
//
// Uses koffi to call exactly five user32.dll functions, and nothing else:
//   GetForegroundWindow  which window has focus right now (only its handle is kept)
//   IsWindow             whether that window still exists
//   IsWindowVisible      whether it is visible
//   IsIconic             whether it is minimized (then it is left alone)
//   SetForegroundWindow  give it focus back
// It never reads window contents, titles or processes, and never moves, resizes or closes
// any window. If koffi or user32 is unavailable, every call here quietly does nothing.

const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

let user32 = null;

try {
  if (process.platform === 'win32') {
    const koffi = require('koffi');
    const lib = koffi.load(systemDll('user32.dll'));
    // HWND is a pointer-sized handle; koffi 3 passes pointers around as BigInt values.
    const HWND = koffi.pointer('HWND', koffi.opaque());
    user32 = {
      GetForegroundWindow: lib.func('__stdcall', 'GetForegroundWindow', HWND, []),
      IsWindow: lib.func('__stdcall', 'IsWindow', 'int', [HWND]),
      IsWindowVisible: lib.func('__stdcall', 'IsWindowVisible', 'int', [HWND]),
      IsIconic: lib.func('__stdcall', 'IsIconic', 'int', [HWND]),
      SetForegroundWindow: lib.func('__stdcall', 'SetForegroundWindow', 'int', [HWND]),
    };
  }
} catch (err) {
  console.warn('[xeni] focus hand-back unavailable:', describeError(err));
  user32 = null;
}

let previous = null; // HWND (BigInt) of the window that had focus before Xeni took it

// Xeni's own HWND from BrowserWindow.getNativeWindowHandle() (a Buffer).
function handleValue(buffer) {
  return buffer.length >= 8 ? buffer.readBigUInt64LE(0) : BigInt(buffer.readUInt32LE(0));
}

// Call right before Xeni takes focus. Ignores Xeni's own window.
function rememberForeground(ownHandle) {
  previous = null;
  if (!user32) return;
  try {
    const hwnd = user32.GetForegroundWindow();
    if (hwnd && BigInt(hwnd) !== handleValue(ownHandle)) previous = BigInt(hwnd);
  } catch {
    previous = null;
  }
}

// Give focus back to the remembered window if it still exists, is visible and is not
// minimized (a minimized window would be activated without being shown). Returns whether it
// was handed back. Forgets the window either way.
function restoreForeground() {
  const target = previous;
  previous = null;
  if (!user32 || target === null) return false;
  try {
    if (!user32.IsWindow(target) || !user32.IsWindowVisible(target) || user32.IsIconic(target)) return false;
    return user32.SetForegroundWindow(target) !== 0;
  } catch {
    return false;
  }
}

// TEMP-DIAG: handles only, never titles, process names or field contents.
function foregroundSnapshot(ownHandle) {
  try {
    if (!user32) return { available: false };
    const hwnd = user32.GetForegroundWindow();
    return { available: true, hwnd: String(hwnd || 0), own: String(handleValue(ownHandle)),
      isOwn: Boolean(hwnd) && BigInt(hwnd) === handleValue(ownHandle) };
  } catch {
    return { available: false };
  }
}

function forgetForeground() {
  previous = null;
}

// Fail closed when native focus cannot be checked. No additional native functions.
function isForegroundOutsideXeni() {
  if (!user32) return false;
  try {
    const foreground = user32.GetForegroundWindow();
    if (!foreground) return false;
    const { BrowserWindow } = require('electron');
    return BrowserWindow.getAllWindows().every((window) =>
      window.isDestroyed() || handleValue(window.getNativeWindowHandle()) !== BigInt(foreground));
  } catch {
    return false;
  }
}

module.exports = { rememberForeground, restoreForeground, forgetForeground, isForegroundOutsideXeni, foregroundSnapshot };
