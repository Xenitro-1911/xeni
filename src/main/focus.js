// Hands keyboard focus back to the exact window that had it before Xeni took it (for the
// context menu or a text field), instead of letting Windows pick the next window in z-order.
//
// Uses user32 for window state and identity, and kernel32 for process creation time.
//   GetForegroundWindow  which window has focus right now (only its handle is kept)
//   IsWindow             whether that window still exists
//   IsWindowVisible      whether it is visible
//   IsIconic             whether it is minimized (then it is left alone)
//   SetForegroundWindow  give it focus back
// It never reads window contents or titles, and never moves, resizes or closes
// any window. If koffi or user32 is unavailable, every call here quietly does nothing.

const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

let user32 = null;
let kernel32 = null;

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
      GetWindowThreadProcessId: lib.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', [HWND, koffi.out(koffi.pointer('uint32'))]),
    };
    const kernel = koffi.load(systemDll('kernel32.dll'));
    kernel32 = {
      OpenProcess: kernel.func('__stdcall', 'OpenProcess', 'void *', ['uint32', 'int', 'uint32']),
      GetProcessTimes: kernel.func('__stdcall', 'GetProcessTimes', 'int', ['void *', 'void *', 'void *', 'void *', 'void *']),
      CloseHandle: kernel.func('__stdcall', 'CloseHandle', 'int', ['void *']),
    };
  }
} catch (err) {
  console.warn('[xeni] focus hand-back unavailable:', describeError(err));
  user32 = null;
}

let previous = null; // { hwnd, pid, tid, created } of the original foreground window

function windowIdentity(hwnd) {
  let processHandle = null;
  try {
    if (!user32 || !kernel32 || !hwnd || !user32.IsWindow(hwnd)) return null;
    const pid = [0];
    const tid = user32.GetWindowThreadProcessId(hwnd, pid);
    if (!tid || !pid[0]) return null;
    processHandle = kernel32.OpenProcess(0x1000, 0, pid[0]); // QUERY_LIMITED_INFORMATION
    if (!processHandle) return null;
    const created = Buffer.alloc(8);
    if (!kernel32.GetProcessTimes(processHandle, created, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return null;
    const again = [0];
    if (user32.GetWindowThreadProcessId(hwnd, again) !== tid || again[0] !== pid[0]) return null;
    return Object.freeze({ hwnd: BigInt(hwnd), pid: pid[0], tid, created: created.readBigUInt64LE() });
  } catch {
    return null;
  } finally {
    if (processHandle) {
      try { kernel32.CloseHandle(processHandle); } catch { /* process handle already unavailable */ }
    }
  }
}

function matchesIdentity(target) {
  if (!target) return false;
  const now = windowIdentity(target.hwnd);
  return Boolean(now && now.pid === target.pid && now.tid === target.tid && now.created === target.created);
}

function isForegroundWindow(target) {
  try {
    return matchesIdentity(target) && BigInt(user32.GetForegroundWindow() || 0) === target.hwnd;
  } catch {
    return false;
  }
}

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
    if (hwnd && BigInt(hwnd) !== handleValue(ownHandle)) previous = windowIdentity(hwnd);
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
    if (!matchesIdentity(target) || !user32.IsWindowVisible(target.hwnd) || user32.IsIconic(target.hwnd)) return false;
    return user32.SetForegroundWindow(target.hwnd) !== 0;
  } catch {
    return false;
  }
}

// Handles only, never titles, process names or field contents.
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

module.exports = { rememberForeground, restoreForeground, forgetForeground, isForegroundOutsideXeni, foregroundSnapshot,
  windowIdentity, matchesIdentity, isForegroundWindow };
