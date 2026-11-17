// Snippet paste policy: default-on anywhere switch plus exact executable blocklist.
const fs = require('fs');
const path = require('path');
const winPath = path.win32;
const MAX_APPS = 20;
const APPS_KEY = 'snippets.blockedPasteApps';
const ANYWHERE_KEY = 'snippets.pasteAnywhere';

function normalizePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return null;
  let text = value.replace(/\//g, '\\');
  // Windows' local extended path prefix is equivalent; device and UNC paths are not.
  if (/^\\\\\?\\[a-z]:\\/i.test(text)) text = text.slice(4);
  if (/[\x00-\x1f<>"|?*]/.test(text)) return null;
  if (!/^[a-z]:\\/i.test(text) || text.slice(2).includes(':') || text.endsWith('\\')) return null;
  if (text.split('\\').slice(1).some((part) => /[. ]$/.test(part) && part !== '.' && part !== '..')) return null;
  const result = winPath.normalize(text);
  return /\.exe$/i.test(result) ? result : null;
}
const pathKey = (value) => normalizePath(value)?.toLowerCase() || null;

function validatePath(value, disk = fs) {
  const normalized = normalizePath(value);
  if (!normalized) return { error: 'INVALID_PATH' };
  try {
    // Resolve junctions, symlinks and mapped drives before trusting the location. UNC
    // destinations (including local-looking links to network files) fail normalization.
    const real = normalizePath(disk.realpathSync.native(normalized));
    if (!real) return { error: 'INVALID_PATH' };
    if (!disk.statSync(real).isFile()) return { error: 'NOT_FILE' };
    return { path: real, name: winPath.basename(real) };
  } catch { return { error: 'NOT_FOUND' }; }
}

function discover(disk = fs, env = process.env) {
  const candidates = [];
  const add = (base, suffix, name) => { if (base) candidates.push({ path: winPath.join(base, suffix), name }); };
  for (const base of [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)']]) {
    add(base, '1Password\\app\\8\\1Password.exe', '1Password');
    add(base, 'Programs\\Bitwarden\\Bitwarden.exe', 'Bitwarden');
    add(base, 'Bitwarden\\Bitwarden.exe', 'Bitwarden');
    add(base, 'KeePass Password Safe 2\\KeePass.exe', 'KeePass');
    add(base, 'KeePass Password Safe\\KeePass.exe', 'KeePass');
    add(base, 'KeePassXC\\KeePassXC.exe', 'KeePassXC');
  }
  const found = new Map();
  for (const candidate of candidates) {
    const validated = validatePath(candidate.path, disk);
    if (!validated.error) found.set(pathKey(validated.path), { path: validated.path, name: candidate.name });
  }
  return [...found.values()].slice(0, MAX_APPS);
}

function createPasteSettings({ settings, disk = fs, env = process.env }) {
  let apps = [];
  const save = () => settings.write(APPS_KEY, apps.map((entry) => ({ ...entry })));
  const list = () => apps.map((entry) => ({ ...entry }));
  for (const entry of settings.read(APPS_KEY) || []) {
    const checked = validatePath(entry?.path, disk);
    if (!checked.error && !apps.some((app) => pathKey(app.path) === pathKey(checked.path)) && apps.length < MAX_APPS) {
      apps.push({ path: checked.path, name: typeof entry.name === 'string' && entry.name.length <= 260 ? entry.name : checked.name });
    }
  }
  save(); // Prune invalid stored entries. Suggestions are never seeded or added automatically.
  return {
    list,
    get: () => ({ anywhere: settings.read(ANYWHERE_KEY) !== false, blocked: list() }),
    setAnywhere: (value) => {
      if (typeof value !== 'boolean') return { ok: false, anywhere: settings.read(ANYWHERE_KEY) !== false };
      const ok = settings.write(ANYWHERE_KEY, value);
      return { ok, anywhere: settings.read(ANYWHERE_KEY) !== false };
    },
    isBlocked: (value) => {
      const checked = validatePath(value, disk);
      const entries = apps.map((app) => {
        const canonical = validatePath(app.path, disk);
        return canonical.error ? null : pathKey(canonical.path);
      });
      const matched = !checked.error && entries.some((key) => key === pathKey(checked.path));
      return matched;
    },
    add: (value) => {
      const checked = validatePath(value, disk);
      if (checked.error) return { ok: false, error: checked.error };
      if (apps.some((app) => pathKey(app.path) === pathKey(checked.path))) return { ok: false, error: 'DUPLICATE' };
      if (apps.length >= MAX_APPS) return { ok: false, error: 'LIMIT' };
      const next = [...apps, checked];
      if (!settings.write(APPS_KEY, next)) return { ok: false, error: 'STORE' };
      apps = next;
      return { ok: true, list: list() };
    },
    remove: (value) => {
      const key = pathKey(value);
      if (!key) return { ok: false };
      // Removal must work even after the app has been uninstalled.
      const checked = validatePath(value, disk);
      const keys = new Set([key, checked.error ? key : pathKey(checked.path)]);
      const next = apps.filter((app) => !keys.has(pathKey(app.path)));
      if (next.length === apps.length || !settings.write(APPS_KEY, next)) return { ok: false, list: list() };
      apps = next;
      return { ok: true, list: list() };
    },
    suggested: () => discover(disk, env).filter((entry) => !apps.some((app) => pathKey(app.path) === pathKey(entry.path))),
  };
}

let native;
function nativePathReader() {
  if (native !== undefined) return native;
  native = null;
  if (process.platform !== 'win32') return null;
  try {
    const koffi = require('koffi');
    const { systemDll } = require('./sysdll');
    const user = koffi.load(systemDll('user32.dll'));
    const kernel = koffi.load(systemDll('kernel32.dll'));
    // QueryFullProcessImageNameW enforces blocklisting by full process image path.
    // The other three process/window APIs already exist in focus.js. No injection here.
    native = {
      GetWindowThreadProcessId: user.func('__stdcall', 'GetWindowThreadProcessId', 'uint32', ['void *', koffi.out(koffi.pointer('uint32'))]),
      OpenProcess: kernel.func('__stdcall', 'OpenProcess', 'void *', ['uint32', 'int', 'uint32']),
      QueryFullProcessImageNameW: kernel.func('__stdcall', 'QueryFullProcessImageNameW', 'int', ['void *', 'uint32', 'void *', koffi.inout(koffi.pointer('uint32'))]),
      CloseHandle: kernel.func('__stdcall', 'CloseHandle', 'int', ['void *']),
    };
  } catch { native = null; }
  return native;
}
function windowExecutable(hwnd, expectedPid) {
  let handle;
  const api = nativePathReader();
  try {
    if (!api || !hwnd || !Number.isInteger(expectedPid) || expectedPid <= 0) return null;
    const pid = [0];
    const tid = api.GetWindowThreadProcessId(hwnd, pid);
    if (!tid || pid[0] !== expectedPid) return null;
    handle = api.OpenProcess(0x1000, 0, pid[0]); // PROCESS_QUERY_LIMITED_INFORMATION only.
    if (!handle) return null;
    const buffer = Buffer.alloc(32768 * 2), size = [32768];
    const queried = api.QueryFullProcessImageNameW(handle, 0, buffer, size);
    if (!queried || size[0] <= 0 || size[0] >= 32768) return null;
    const again = [0];
    const againTid = api.GetWindowThreadProcessId(hwnd, again);
    const sameOwner = againTid === tid && again[0] === expectedPid;
    if (!sameOwner) return null;
    const normalized = normalizePath(buffer.toString('utf16le', 0, size[0] * 2));
    // Resolve 8.3 names/junctions before comparing drop and paste identities too,
    // rather than comparing a raw process path with an already canonical stored path.
    const canonical = normalized ? validatePath(normalized).path : null;
    return canonical || normalized;
  } catch { return null; }
  finally { if (handle) { try { api.CloseHandle(handle); } catch { /* fail closed */ } } }
}

let current = null;
function init(settings) {
  if (current) return;
  current = createPasteSettings({ settings });
  const { ipcMain, BrowserWindow, dialog } = require('electron');
  const { pathToFileURL } = require('url');
  const page = pathToFileURL(path.join(__dirname, '../renderer/index.html')).href;
  const trusted = (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed() && event.senderFrame === event.sender.mainFrame && event.sender.getURL() === page;
  };
  let picking = false;
  const methods = {
    getPasteSettings: { count: 0, call: () => current.get() },
    setPasteAnywhere: { count: 1, type: 'boolean', call: (_event, value) => current.setAnywhere(value) },
    addBlockedApp: { count: 1, type: 'string', call: (_event, value) => current.add(value) },
    removeBlockedApp: { count: 1, type: 'string', call: (_event, value) => current.remove(value) },
    getSuggestedBlockedApps: { count: 0, call: () => current.suggested() },
    pickAndAddBlockedApp: { count: 0, call: async (event) => {
      if (picking) return { ok: false, error: 'BUSY' };
      picking = true;
      try {
        const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
          title: 'Never paste snippets into an app', properties: ['openFile'], filters: [{ name: 'Windows applications', extensions: ['exe'] }],
        });
        if (!trusted(event)) return { ok: false, error: 'INVALID_REQUEST' };
        return result.canceled ? { ok: false, error: 'CANCELLED' } : current.add(result.filePaths?.[0]);
      } catch { return { ok: false, error: 'PICKER' }; }
      finally { picking = false; }
    } },
  };
  for (const [name, method] of Object.entries(methods)) {
    ipcMain.handle(`xeni:snippets:${name}`, (event, ...args) => {
      try {
        if (!trusted(event) || args.length !== method.count || (method.count && typeof args[0] !== method.type)) {
          return name === 'setPasteAnywhere' ? { ok: false, anywhere: current.get().anywhere } : { ok: false, error: 'INVALID_REQUEST' };
        }
        return method.call(event, ...args);
      } catch { return { ok: false, error: 'UNAVAILABLE' }; }
    });
  }
}
module.exports = { init, normalizePath, pathKey, validatePath, discover, createPasteSettings, windowExecutable,
  get: () => current ? current.get() : { anywhere: false, blocked: [] }, // Before initialization, fail closed.
  isBlocked: (value) => {
    if (!current) return false;
    return current.isBlocked(value);
  } };
