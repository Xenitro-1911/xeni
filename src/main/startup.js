// Start with Windows: Xeni as a login item of the current user (HKCU Run value "Xeni", written by
// Electron's app.setLoginItemSettings; nothing native of our own).
//
//   storage   settings.json in userData: { startWithWindows, startupDefaultApplied } (booleans),
//             read with a 64 KB limit and validated; missing, unreadable or wrong = defaults;
//             written atomically (temp file + rename)
//   default   on: the first time the packaged app runs (startupDefaultApplied false) it registers
//             and sets the flag. From then on the saved choice wins: a later start only puts the
//             registry in line with it (on: registered if there is no entry at all; off: removed),
//             and never turns an entry back on that was disabled in Task Manager > Startup apps
//   menu      the tick shows what Windows will really do (executableWillLaunchAtLogin, so an
//             entry disabled in Task Manager shows unticked); ticking registers and re-enables it
//   dev       only the packaged app registers (never electron.exe): in dev it is unavailable
//
// The entry starts the installed exe (process.execPath) with no arguments: a normal, quiet start.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { describeError } = require('./errors');

const VALUE_NAME = 'Xeni';
const MAX_FILE_BYTES = 64 * 1024;

let settings = defaults();

function defaults() {
  return { startWithWindows: false, startupDefaultApplied: false };
}

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function load() {
  try {
    const file = settingsFile();
    if (fs.statSync(file).size > MAX_FILE_BYTES) return defaults();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return defaults();
    const result = defaults();
    if (typeof saved.startWithWindows === 'boolean') result.startWithWindows = saved.startWithWindows;
    if (typeof saved.startupDefaultApplied === 'boolean') result.startupDefaultApplied = saved.startupDefaultApplied;
    return result;
  } catch {
    return defaults(); // missing or unreadable: the defaults
  }
}

// One write at a time, each to a temp file renamed over the real one (as placement.json), so a
// crash can't leave a half-written file. A save during a write only queues the latest.
let saving = false;
let queuedSave = null;

function save() {
  queuedSave = JSON.stringify(settings, null, 2);
  if (!saving) flushSaves().catch((err) => console.error('[xeni] could not save settings:', describeError(err)));
}

async function flushSaves() {
  saving = true;
  const file = settingsFile();
  const temp = `${file}.tmp`;
  while (queuedSave !== null) {
    const text = queuedSave;
    queuedSave = null;
    try {
      await fs.promises.writeFile(temp, text);
      await fs.promises.rename(temp, file);
    } catch (err) {
      console.error('[xeni] could not save settings:', describeError(err));
    }
  }
  saving = false;
}

// --- The login item -------------------------------------------------------------------------------

function available() {
  return app.isPackaged && process.platform === 'win32';
}

function loginItem() {
  return app.getLoginItemSettings({ path: process.execPath, args: [] });
}

// Registers (and enables, also an entry disabled in Task Manager) or removes the Run value.
function register(on) {
  app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [], name: VALUE_NAME, enabled: true });
}

// At startup: the default once, then the registry in line with the saved choice.
function init() {
  settings = load();
  if (!available()) return;
  try {
    if (!settings.startupDefaultApplied) {
      settings.startWithWindows = true;
      settings.startupDefaultApplied = true;
      register(true);
      save();
      return;
    }
    const entries = loginItem().launchItems || [];
    if (settings.startWithWindows && entries.length === 0) register(true); // gone (e.g. uninstalled, reinstalled)
    else if (!settings.startWithWindows && entries.length > 0) register(false);
  } catch (err) {
    console.warn('[xeni] start with Windows unavailable:', describeError(err));
  }
}

// For the menu: { available, on }, on = Windows will really start Xeni at login.
function state() {
  if (!available()) return { available: false, on: false };
  try {
    return { available: true, on: loginItem().executableWillLaunchAtLogin === true };
  } catch (err) {
    console.warn('[xeni] could not read the login item:', describeError(err));
    return { available: true, on: false };
  }
}

// The menu's choice: registered (and enabled) or removed, and saved. Returns the new state.
function set(on) {
  if (!available()) return state();
  try {
    register(on);
  } catch (err) {
    console.warn('[xeni] could not change the login item:', describeError(err));
    return state();
  }
  settings.startWithWindows = on;
  settings.startupDefaultApplied = true;
  save();
  return state();
}

module.exports = { init, state, set, VALUE_NAME };
