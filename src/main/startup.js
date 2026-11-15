// Start with Windows: Xeni as a login item of the current user (HKCU Run value "Xeni", written by
// Electron's app.setLoginItemSettings; nothing native of our own).
//
//   storage   settings.json in userData, through settings.js (its one owner, which validates,
//             debounces and writes it atomically): startWithWindows (the saved choice) and
//             startupDefaultApplied (booleans); missing, unreadable or wrong = defaults (false)
//   default   on: the first time the packaged app runs (startupDefaultApplied false) it registers
//             and sets the flag. From then on the saved choice wins: a later start only puts the
//             registry in line with it (on: registered if there is no entry at all; off: removed),
//             and never turns an entry back on that was disabled in Task Manager > Startup apps
//   menu      the tick shows what Windows will really do, read each time the menu opens: a Run
//             entry for this exe that isn't disabled in Task Manager (see loginItem); ticking
//             registers and re-enables it. The Settings panel's toggle is the same setting
//             (settings key startWithWindows, defined in index.js on state() and set())
//   dev       only the packaged app registers (never electron.exe): in dev it is unavailable
//
// The entry starts the installed exe (process.execPath) with no arguments: a normal, quiet start.
// settings.init() must have run first (index.js).

const { app } = require('electron');
const { describeError } = require('./errors');
const store = require('./settings');

const VALUE_NAME = 'Xeni';

// The Run value's name: always VALUE_NAME in the app; a test can use a throwaway name instead,
// so it never touches the real entry.
let valueName = VALUE_NAME;

// --- The login item -------------------------------------------------------------------------------

function available() {
  return app.isPackaged && process.platform === 'win32';
}

// Xeni's own login entries (Run values that start this exe), and whether Windows will start one.
// Electron writes the path in quotes ("C:\Program Files\Xeni\Xeni.exe"), but reading it back
// finds the entry only when the path asked about is quoted too if it has a space (as the
// installed one does); without a space only the plain path matches. So both are asked, only
// entries whose path really is this exe are kept, and one that is startup approved (not
// disabled in Task Manager) means on.
function loginItem() {
  const exe = process.execPath;
  const isExe = (entry) =>
    entry !== null && typeof entry === 'object' && typeof entry.path === 'string' &&
    entry.path.replace(/^"(.*)"$/, '$1').toLowerCase() === exe.toLowerCase();
  const entries = new Map(); // name + scope -> entry
  for (const asked of [exe, `"${exe}"`]) {
    const answer = app.getLoginItemSettings({ path: asked, args: [] });
    for (const entry of (answer && Array.isArray(answer.launchItems) ? answer.launchItems : []).filter(isExe)) {
      entries.set(`${entry.scope}:${entry.name}`, entry);
    }
  }
  const items = [...entries.values()];
  return { items, on: items.some((entry) => entry.enabled === true) };
}

// Registers (and enables, also an entry disabled in Task Manager) or removes the Run value.
function register(on) {
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [], name: valueName, enabled: true });
}

// At startup: the default once, then the registry in line with the saved choice.
function init() {
  if (!available()) return;
  try {
    if (!store.read('startupDefaultApplied')) {
      register(true);
      store.write('startWithWindows', true);
      store.write('startupDefaultApplied', true);
      return;
    }
    const wanted = store.read('startWithWindows');
    const entries = loginItem().items;
    if (wanted && entries.length === 0) register(true); // gone (e.g. uninstalled, reinstalled)
    else if (!wanted && entries.length > 0) register(false);
  } catch (err) {
    console.warn('[xeni] start with Windows unavailable:', describeError(err));
  }
}

// For the menu: { available, on }, on = Windows will really start Xeni at login.
function state() {
  if (!available()) return { available: false, on: false };
  try {
    return { available: true, on: loginItem().on };
  } catch (err) {
    console.warn('[xeni] could not read the login item:', describeError(err));
    return { available: true, on: false };
  }
}

// The menu's (or the Settings panel's) choice: registered (and enabled) or removed, and saved. Returns the new state.
function set(on) {
  if (!available()) return state();
  try {
    register(on);
  } catch (err) {
    console.warn('[xeni] could not change the login item:', describeError(err));
    return state();
  }
  store.write('startWithWindows', on);
  store.write('startupDefaultApplied', true);
  return state();
}

// Tests only: a throwaway Run value name (never called by the app).
function useValueNameForTests(name) {
  valueName = name;
}

module.exports = { init, state, set, VALUE_NAME, useValueNameForTests };
