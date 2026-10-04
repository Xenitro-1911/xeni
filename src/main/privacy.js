// Mic and camera in use (F11): which apps are using the microphone or the camera right now,
// read from Windows' consent store (where Windows itself keeps this for its privacy indicators),
// polled once a second while the renderer shows the mascot (setWanted) and the screen is neither
// locked nor the system suspended (setPaused). Read-only.
//
// Uses koffi to call exactly these advapi32.dll functions, and nothing else:
//   RegOpenKeyExW   open HKCU\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\
//                   ConsentStore\microphone (and \webcam, the camera), and their NonPackaged
//                   subkeys, KEY_READ
//   RegEnumKeyExW   list the app subkeys
//   RegGetValueW    read an app's LastUsedTimeStart and LastUsedTimeStop (REG_QWORD FILETIMEs)
//   RegCloseKey     every handle opened, on every path
// Nothing is ever written. An app is in use when Start > 0 and Stop == 0, unless that has lasted
// over STALE_MS (left behind by a crash). Xeni itself and Windows' own components are skipped.
// Names: a desktop app's key is its exe path with "\" as "#": its file name without extension;
// a packaged app's key is "<name>_<publisher id>": the name, tidied. Nothing about apps is
// logged; if the store can't be read, nothing is in use (one warning, once).
//
// One state change has to be seen on DEBOUNCE_CHECKS checks in a row before it is sent, so a
// quick on/off doesn't flicker; the renderer gets { mic, camera } (names) only on a change.

const path = require('path');
const { systemDll } = require('./sysdll');
const { describeError } = require('./errors');

const POLL_MS = 1000;
const DEBOUNCE_CHECKS = 2;
const STALE_MS = 12 * 3600 * 1000;
const MAX_NAMES = 5;
const MAX_NAME_CHARS = 40;
const MAX_APPS = 500; // keys looked at per store, at most
const STORE = 'Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore';
const CAPABILITIES = { mic: 'microphone', camera: 'webcam' }; // state field -> consent store key
const HKEY_CURRENT_USER = -2147483647; // (HKEY)(LONG)0x80000001, sign-extended like the SDK's
const KEY_READ = 0x20019;
const RRF_RT_REG_QWORD = 0x40;
const ERROR_SUCCESS = 0;
const ERROR_NO_MORE_ITEMS = 259;
const FILETIME_UNIX_OFFSET_MS = 11644473600000n;
// Windows' own components (packaged), by the start of the key's name.
const SYSTEM_PACKAGES = /^(Microsoft\.Windows\.|MicrosoftWindows\.|Windows\.|Microsoft\.549981C3F5F10|Microsoft\.Win32WebViewHost|Microsoft\.AAD\.|Microsoft\.LockApp|Microsoft\.XboxGameCallableUI|Microsoft\.BioEnrollment|Microsoft\.CredDialogHost)/i;

let api = null;
let failed = false;
let warned = false;
let send = () => {};
let wanted = false;
let paused = false;
let stopped = false;
let timer = null;
const shown = { mic: [], camera: [] }; // what the renderer has
const pending = { mic: null, camera: null }; // { key, names, seen } a change being confirmed

function load() {
  if (api || failed) return api;
  try {
    if (process.platform !== 'win32') throw new Error('not Windows');
    const koffi = require('koffi');
    const lib = koffi.load(systemDll('advapi32.dll'));
    api = {
      koffi,
      // LSTATUS RegOpenKeyExW(HKEY, LPCWSTR subKey, DWORD options, REGSAM, PHKEY result)
      // Key handles are passed as pointer-sized integers (intptr_t), so the predefined
      // HKEY_CURRENT_USER and opened keys go through the same way.
      RegOpenKeyExW: lib.func('__stdcall', 'RegOpenKeyExW', 'long', ['intptr_t', 'str16', 'uint32', 'uint32', koffi.out(koffi.pointer('intptr_t'))]),
      // LSTATUS RegEnumKeyExW(HKEY, DWORD index, LPWSTR name, LPDWORD nameChars, LPDWORD reserved,
      //                       LPWSTR class, LPDWORD classChars, PFILETIME lastWrite)
      RegEnumKeyExW: lib.func('__stdcall', 'RegEnumKeyExW', 'long', ['intptr_t', 'uint32', 'void *', koffi.inout(koffi.pointer('uint32')), 'void *', 'void *', 'void *', 'void *']),
      // LSTATUS RegGetValueW(HKEY, LPCWSTR subKey, LPCWSTR value, DWORD flags, LPDWORD type,
      //                      PVOID data, LPDWORD dataBytes)
      RegGetValueW: lib.func('__stdcall', 'RegGetValueW', 'long', ['intptr_t', 'str16', 'str16', 'uint32', 'void *', 'void *', koffi.inout(koffi.pointer('uint32'))]),
      RegCloseKey: lib.func('__stdcall', 'RegCloseKey', 'long', ['intptr_t']),
    };
  } catch (err) {
    failed = true;
    api = null;
    console.warn('[xeni] mic/camera indicators unavailable:', describeError(err));
  }
  return api;
}

// --- Reading the store ------------------------------------------------------------------------------

// An open key, or null (missing: a fresh profile, nothing ever used).
function openKey(lib, parent, subKey) {
  const out = [0];
  return lib.RegOpenKeyExW(parent, subKey, 0, KEY_READ, out) === ERROR_SUCCESS && out[0] ? out[0] : null;
}

function closeKey(lib, key) {
  try {
    lib.RegCloseKey(key);
  } catch {
    // Nothing more to do.
  }
}

// The names of a key's subkeys (at most MAX_APPS).
function subkeys(lib, key) {
  const names = [];
  const buffer = Buffer.alloc(512);
  for (let index = 0; index < MAX_APPS; index++) {
    const chars = [256];
    const status = lib.RegEnumKeyExW(key, index, buffer, chars, null, null, null, null);
    if (status === ERROR_NO_MORE_ITEMS) break;
    if (status !== ERROR_SUCCESS) continue;
    names.push(buffer.toString('utf16le', 0, chars[0] * 2));
  }
  return names;
}

function readTime(lib, key, app, value) {
  const data = Buffer.alloc(8);
  const size = [8];
  if (lib.RegGetValueW(key, app, value, RRF_RT_REG_QWORD, null, data, size) !== ERROR_SUCCESS || size[0] !== 8) return 0n;
  return data.readBigUInt64LE(0);
}

// In use right now: started, not stopped, and not for longer than STALE_MS.
function inUse(lib, key, app, nowMs) {
  const start = readTime(lib, key, app, 'LastUsedTimeStart');
  if (start === 0n) return false;
  if (readTime(lib, key, app, 'LastUsedTimeStop') !== 0n) return false;
  const startedMs = Number(start / 10000n - FILETIME_UNIX_OFFSET_MS);
  return nowMs - startedMs <= STALE_MS;
}

// --- Names ----------------------------------------------------------------------------------------

function tidy(name) {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  const chars = Array.from(clean);
  return chars.length > MAX_NAME_CHARS ? `${chars.slice(0, MAX_NAME_CHARS - 1).join('')}…` : clean;
}

const capitalise = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);

// "C:#Program Files#Google#Chrome#Application#chrome.exe" -> "Chrome"; null for Xeni itself and
// for programs inside the Windows folder (svchost, the shell, ...).
function desktopAppName(key) {
  const exe = key.replace(/#/g, '\\');
  const windows = (process.env.SystemRoot || 'C:\\Windows').toLowerCase();
  const lower = exe.toLowerCase();
  if (lower === process.execPath.toLowerCase()) return null;
  if (lower.startsWith(`${windows}\\`)) return null;
  const base = path.win32.basename(exe, path.win32.extname(exe));
  return base ? tidy(capitalise(base)) : null;
}

// "Microsoft.WindowsSoundRecorder_8wekyb3d8bbwe" -> "Windows Sound Recorder": the package name
// (before "_") is "<publisher>.<app>", so its last part is the app (this also drops "Microsoft."),
// with CamelCase split. null for Windows' own components.
function packagedAppName(key) {
  if (SYSTEM_PACKAGES.test(key)) return null;
  const parts = key.split('_')[0].split('.').filter(Boolean);
  const name = (parts[parts.length - 1] || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return name.trim() ? tidy(name) : null;
}

// The apps using one capability now (names, at most MAX_NAMES).
function appsUsing(lib, capability, nowMs) {
  const names = new Set();
  const store = openKey(lib, HKEY_CURRENT_USER, `${STORE}\\${capability}`);
  if (!store) return [];
  try {
    for (const app of subkeys(lib, store)) {
      if (app === 'NonPackaged') continue;
      if (!inUse(lib, store, app, nowMs)) continue;
      const name = packagedAppName(app);
      if (name) names.add(name);
    }
    const desktop = openKey(lib, store, 'NonPackaged');
    if (desktop) {
      try {
        for (const app of subkeys(lib, desktop)) {
          if (!inUse(lib, desktop, app, nowMs)) continue;
          const name = desktopAppName(app);
          if (name) names.add(name);
        }
      } finally {
        closeKey(lib, desktop);
      }
    }
  } finally {
    closeKey(lib, store);
  }
  return [...names].sort((a, b) => a.localeCompare(b)).slice(0, MAX_NAMES);
}

// { mic, camera }: names; empty when nothing can be read.
function read() {
  const lib = load();
  if (!lib) return { mic: [], camera: [] };
  const nowMs = Date.now();
  const result = { mic: [], camera: [] };
  for (const [kind, capability] of Object.entries(CAPABILITIES)) {
    try {
      result[kind] = appsUsing(lib, capability, nowMs);
    } catch (err) {
      if (!warned) {
        warned = true;
        console.warn('[xeni] could not read the mic/camera state:', describeError(err));
      }
      result[kind] = [];
    }
  }
  return result;
}

// --- Polling and debouncing -------------------------------------------------------------------------

const sameNames = (a, b) => a.length === b.length && a.every((name, index) => name === b[index]);

// A change is sent once it has been seen DEBOUNCE_CHECKS times in a row.
function check() {
  const now = read();
  let changed = false;
  for (const kind of Object.keys(CAPABILITIES)) {
    const names = now[kind];
    if (sameNames(names, shown[kind])) {
      pending[kind] = null;
      continue;
    }
    const key = names.join('\n');
    if (pending[kind] && pending[kind].key === key) {
      pending[kind].seen += 1;
    } else {
      pending[kind] = { key, names, seen: 1 };
    }
    if (pending[kind].seen >= DEBOUNCE_CHECKS) {
      shown[kind] = names;
      pending[kind] = null;
      changed = true;
    }
  }
  if (!changed) return;
  try {
    send({ mic: shown.mic.slice(), camera: shown.camera.slice() });
  } catch {
    // The window may be gone.
  }
}

function update() {
  const run = wanted && !paused && !stopped;
  if (run && !timer) {
    pending.mic = null;
    pending.camera = null;
    check(); // at once on (re)start
    timer = setInterval(check, POLL_MS);
  } else if (!run && timer) {
    clearInterval(timer);
    timer = null;
  }
}

// sendState({ mic: string[], camera: string[] }): to the renderer, on a change.
function init(sendState) {
  send = sendState;
}

function setWanted(value) {
  wanted = value === true;
  update();
}

function setPaused(value) {
  paused = value === true;
  update();
}

// The renderer (re)loaded: it gets the current state.
function current() {
  return { mic: shown.mic.slice(), camera: shown.camera.slice() };
}

function stop() {
  stopped = true;
  update();
}

module.exports = { init, setWanted, setPaused, current, stop, read, packagedAppName, desktopAppName };
