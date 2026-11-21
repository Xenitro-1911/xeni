// Projects (F6): the user's project folders, each opened in its IDE (VS Code, IntelliJ IDEA or
// PyCharm) from a dot in the panel's first island. The list lives here in the main process;
// the renderer only ever sees display names and shortened paths, and asks for things by id or
// by a one-time folder token, never by path.
//
//   storage   projects.json in userData: { version: 1, lastIde, ides: { vscode, intellij,
//             pycharm }, projects: [{ id, name, ide, path }] }, at most 50 projects, read with a
//             1 MB limit and validated entry by entry, written atomically (temp file + rename)
//   IDEs      a fixed whitelist; each is the stored exe if it still validates, otherwise found
//             in its usual install folders (no shell); an exe is checked before every launch:
//             absolute local path, regular file (not a link), .exe, one of the accepted names
//   launch    the folder is looked up by id and re-validated (exists, directory, real path,
//             local), then the IDE is started detached with the folder as its only argument,
//             no shell, in the home folder, with ELECTRON_*, NODE_* and VSCODE_* removed from its
//             environment; at most one launch a second; failures are fixed codes
//   dialogs   one at a time, the main window as parent; a chosen folder is kept here under a
//             random token for 10 minutes, and the renderer passes only the token back
//
// Nothing about projects (names, paths) is logged; only real failures, through describeError.

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, dialog } = require('electron');
const { describeError } = require('./errors');

const MAX_PROJECTS = 50;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_NAME_CHARS = 40;
const MAX_DISPLAY_PATH = 200;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_TOKENS = 8;
const LAUNCH_MIN_INTERVAL_MS = 1000;
const MISSING_CONCURRENCY = 20;
const MISSING_TIMEOUT_MS = 2000;
const SEARCH_MAX_DEPTH = 6;
const SEARCH_MAX_ENTRIES = 500;

// The IDE whitelist: display name, the accepted exe names (lower case), and for JetBrains IDEs
// the text an install folder's name contains.
const IDES = {
  vscode: { name: 'VS Code', exes: ['code.exe'], folderHint: null },
  intellij: { name: 'IntelliJ IDEA', exes: ['idea64.exe', 'idea.exe'], folderHint: 'idea' },
  pycharm: { name: 'PyCharm', exes: ['pycharm64.exe', 'pycharm.exe'], folderHint: 'pycharm' },
};
const IDE_TYPES = Object.keys(IDES);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let getWindow = () => null;
let onChange = () => {};
let data = emptyData();
let missing = new Map(); // project id -> folder missing (from the last check)
const tokens = new Map(); // token -> { path, expiresAt }
let dialogOpen = false;
let lastLaunchAt = -Infinity;

function emptyData() {
  return { version: 1, lastIde: 'vscode', ides: {}, projects: [] };
}

// --- Validation ---------------------------------------------------------------------------------

// An absolute path on a local drive (C:\...): no UNC (\\host\share), no \\?\ or \\.\.
function isLocalPath(p) {
  return typeof p === 'string' && p.length > 3 && p.length <= 32767 && /^[A-Za-z]:[\\/]/.test(p) && !p.includes('\0');
}

// Control characters stripped, trimmed, 1 to MAX_NAME_CHARS characters; null otherwise.
function cleanName(value) {
  if (typeof value !== 'string' || value.length > 1000) return null;
  // eslint-disable-next-line no-control-regex
  const name = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  const chars = Array.from(name).length;
  return chars >= 1 && chars <= MAX_NAME_CHARS ? name : null;
}

function isIdeExePath(type, p) {
  return isLocalPath(p) && path.extname(p).toLowerCase() === '.exe' && IDES[type].exes.includes(path.basename(p).toLowerCase());
}

// Before every launch: the exe path is right for the type and is a regular file, not a link.
async function ideExeValid(type, p) {
  if (!isIdeExePath(type, p)) return false;
  try {
    const stat = await fs.promises.lstat(p);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

// A folder the user chose or stored: exists, is a directory, and its real path is local.
// Resolves to the real path, or null.
async function realFolder(p) {
  if (!isLocalPath(p)) return null;
  try {
    const real = await fs.promises.realpath(p);
    if (!isLocalPath(real)) return null;
    const stat = await fs.promises.stat(real);
    return stat.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

// --- Storage ------------------------------------------------------------------------------------

function dataFile() {
  return path.join(app.getPath('userData'), 'projects.json');
}

let writeBlocked = false; // an unusable file could not be set aside: never write over it

// An unusable projects.json is renamed to projects.json.bad-<time> (never overwritten unseen) and
// the list starts empty.
function setAside(file, why) {
  const moved = require('./quarantine').quarantine(file);
  if (moved) console.warn(`[xeni] projects: projects.json ${why}; kept as ${path.basename(moved)}`);
  else writeBlocked = true;
  return emptyData();
}

function load() {
  const file = dataFile();
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return setAside(file, 'is too large');
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err instanceof SyntaxError) return setAside(file, 'is not valid JSON');
      throw err;
    }
    if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return setAside(file, 'is not a projects file');
    const result = emptyData();
    if (IDE_TYPES.includes(saved.lastIde)) result.lastIde = saved.lastIde;
    if (saved.ides !== null && typeof saved.ides === 'object') {
      for (const type of IDE_TYPES) {
        if (isIdeExePath(type, saved.ides[type])) result.ides[type] = saved.ides[type];
      }
    }
    const seen = new Set();
    for (const entry of Array.isArray(saved.projects) ? saved.projects : []) {
      if (result.projects.length >= MAX_PROJECTS) break;
      if (entry === null || typeof entry !== 'object') continue;
      const name = cleanName(entry.name);
      if (typeof entry.id !== 'string' || !UUID.test(entry.id) || seen.has(entry.id.toLowerCase())) continue;
      if (!name || !IDE_TYPES.includes(entry.ide) || !isLocalPath(entry.path)) continue;
      seen.add(entry.id.toLowerCase());
      result.projects.push({ id: entry.id, name, ide: entry.ide, path: entry.path });
    }
    return result;
  } catch (err) {
    if (err.code === 'ENOENT') return emptyData(); // missing: no projects
    return setAside(file, 'could not be read');
  }
}

// One write at a time, each to a temp file renamed over the real one (as placement.json), so a
// crash can't leave a half-written file. A save during a write only queues the latest.
let saving = false;
let queuedSave = null;
// version counts changes, savedVersion the last one known to be in the renamed file: a failed write
// leaves the data unsaved, so stop() writes it.
let version = 0;
let savedVersion = 0;
let stopped = false;

function save() {
  if (writeBlocked || stopped) return;
  version++;
  queuedSave = JSON.stringify(data, null, 2);
  if (!saving) flushSaves().catch((err) => console.error('[xeni] could not save projects:', describeError(err)));
}

async function flushSaves() {
  saving = true;
  const file = dataFile();
  const temp = `${file}.tmp`;
  while (queuedSave !== null && !stopped) {
    const text = queuedSave;
    const writing = version;
    queuedSave = null;
    try {
      await fs.promises.writeFile(temp, text);
      if (stopped) break; // the quit's synchronous write has the latest
      await fs.promises.rename(temp, file);
      savedVersion = writing;
    } catch (err) {
      console.error('[xeni] could not save projects:', describeError(err));
    }
  }
  saving = false;
}

// Quitting (or a crash): unsaved data is written now, synchronously, the same way (temp file, then
// rename). Nothing is written if nothing changed; a write still running does not rename after it.
// Safe to call more than once.
function stop() {
  stopped = true;
  queuedSave = null;
  if (writeBlocked || savedVersion === version) return;
  const file = dataFile();
  try {
    fs.writeFileSync(`${file}.quit.tmp`, JSON.stringify(data, null, 2));
    fs.renameSync(`${file}.quit.tmp`, file);
    savedVersion = version;
  } catch (err) {
    console.error('[xeni] could not save projects on quit:', describeError(err));
  }
}

// --- Finding the IDEs -----------------------------------------------------------------------------

// The newest (by modified time) of the given candidate exe paths that validates, or null.
async function newestValid(type, candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!(await ideExeValid(type, candidate))) continue;
    try {
      const { mtimeMs } = await fs.promises.stat(candidate);
      if (!best || mtimeMs > best.mtimeMs) best = { path: candidate, mtimeMs };
    } catch {
      // Gone meanwhile.
    }
  }
  return best ? best.path : null;
}

// The bin folders under root (at most SEARCH_MAX_DEPTH levels down, SEARCH_MAX_ENTRIES entries
// examined, links never followed) whose path below root mentions the IDE's folder hint.
async function findBinFolders(root, hint, budget) {
  const found = [];
  const walk = async (dir, depth, trail) => {
    if (depth > SEARCH_MAX_DEPTH || budget.left <= 0) return;
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (budget.left-- <= 0) return;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const nextTrail = `${trail}/${entry.name.toLowerCase()}`;
      if (entry.name.toLowerCase() === 'bin') {
        if (nextTrail.includes(hint)) found.push(full);
        continue;
      }
      await walk(full, depth + 1, nextTrail);
    }
  };
  await walk(root, 1, '');
  return found;
}

// The usual install locations, searched without any shell.
async function searchIde(type) {
  const local = process.env.LOCALAPPDATA;
  const programFiles = process.env.ProgramFiles;
  const roots = (list) => list.filter(isLocalPath);
  if (type === 'vscode') {
    const dirs = roots([local && path.join(local, 'Programs', 'Microsoft VS Code'), programFiles && path.join(programFiles, 'Microsoft VS Code')]);
    return newestValid(type, dirs.map((dir) => path.join(dir, 'Code.exe')));
  }
  const { folderHint, exes } = IDES[type];
  const budget = { left: SEARCH_MAX_ENTRIES };
  const binFolders = [];
  // %ProgramFiles%\JetBrains\*\bin and %LOCALAPPDATA%\Programs\*\bin: one level of folders.
  for (const root of roots([programFiles && path.join(programFiles, 'JetBrains'), local && path.join(local, 'Programs')])) {
    try {
      for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
        if (budget.left-- <= 0) break;
        if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name.toLowerCase().includes(folderHint)) {
          binFolders.push(path.join(root, entry.name, 'bin'));
        }
      }
    } catch {
      // Not installed there.
    }
  }
  // %LOCALAPPDATA%\JetBrains\Toolbox\apps\**\bin.
  for (const root of roots([local && path.join(local, 'JetBrains', 'Toolbox', 'apps')])) {
    binFolders.push(...(await findBinFolders(root, folderHint, budget)));
  }
  return newestValid(type, binFolders.flatMap((bin) => exes.map((exe) => path.join(bin, exe))));
}

// The IDE's exe: the stored one if it still validates, otherwise one found (and stored). null
// when there is none.
async function resolveIde(type) {
  if (!IDE_TYPES.includes(type)) return null;
  const stored = data.ides[type];
  if (stored && (await ideExeValid(type, stored))) return stored;
  const found = await searchIde(type);
  if (found && data.ides[type] !== found) {
    data.ides[type] = found;
    save();
  }
  return found;
}

// --- The list for the renderer ---------------------------------------------------------------------

// Long paths keep their start and end.
function shortenPath(p, max = MAX_DISPLAY_PATH) {
  return p.length <= max ? p : `${p.slice(0, Math.ceil((max - 1) / 2))}…${p.slice(p.length - Math.floor((max - 1) / 2))}`;
}

function list() {
  return {
    lastIde: data.lastIde,
    projects: data.projects.map((project) => ({
      id: project.id,
      name: project.name,
      ide: project.ide,
      ideName: IDES[project.ide].name,
      displayPath: shortenPath(project.path),
      missing: missing.get(project.id) === true,
    })),
  };
}

function changed() {
  try {
    onChange(list());
  } catch {
    // The window may be gone.
  }
}

// Whether each project's folder still exists: at most MISSING_CONCURRENCY at a time, and the
// whole check gives up after MISSING_TIMEOUT_MS (unchecked ones keep their last answer). Run
// when the projects layer opens.
async function checkMissing() {
  const result = new Map(missing);
  const queue = [...data.projects];
  const worker = async () => {
    while (queue.length) {
      const project = queue.shift();
      try {
        result.set(project.id, !(await fs.promises.stat(project.path)).isDirectory());
      } catch {
        result.set(project.id, true);
      }
    }
  };
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, MISSING_TIMEOUT_MS);
  });
  const workers = Array.from({ length: Math.min(MISSING_CONCURRENCY, queue.length) }, worker);
  await Promise.race([Promise.all(workers), timeout]);
  clearTimeout(timer);
  missing = result;
}

// --- Dialogs ---------------------------------------------------------------------------------------

async function showDialog(options) {
  if (dialogOpen) return { error: 'busy' };
  const win = getWindow();
  if (!win) return { error: 'busy' };
  dialogOpen = true;
  try {
    const result = await dialog.showOpenDialog(win, options);
    return result.canceled || !result.filePaths.length ? { cancelled: true } : { file: result.filePaths[0] };
  } finally {
    dialogOpen = false;
  }
}

function pruneTokens() {
  const now = Date.now();
  for (const [token, entry] of tokens) if (entry.expiresAt <= now) tokens.delete(token);
  while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value);
}

// Choose a project folder. Resolves to { token, displayName, displayPath }, { cancelled }, or
// { error }.
async function pickFolder() {
  const chosen = await showDialog({ properties: ['openDirectory'] });
  if (!chosen.file) return chosen;
  const real = await realFolder(chosen.file);
  if (!real) return { error: 'invalid-folder' };
  pruneTokens();
  const token = crypto.randomUUID();
  tokens.set(token, { path: real, expiresAt: Date.now() + TOKEN_TTL_MS });
  return { token, displayName: path.basename(real), displayPath: shortenPath(real) };
}

// Locate an IDE's exe by hand. Resolves to { ok }, { cancelled } or { error }.
async function pickIde(type) {
  if (!IDE_TYPES.includes(type)) return { error: 'invalid-ide' };
  const chosen = await showDialog({ properties: ['openFile'], filters: [{ name: IDES[type].name, extensions: ['exe'] }] });
  if (!chosen.file) return chosen;
  if (!(await ideExeValid(type, chosen.file))) return { error: 'wrong-ide' };
  data.ides[type] = chosen.file;
  save();
  return { ok: true };
}

// A folder token's path (one use), or null when unknown or expired.
function takeToken(token) {
  const entry = tokens.get(token);
  tokens.delete(token);
  return entry && entry.expiresAt > Date.now() ? entry.path : null;
}

// --- Save, remove, open ------------------------------------------------------------------------------

// input { id?, token?, name, ide }. Resolves to { ok }, { needIdePath: type } or { error }.
async function saveProject({ id, token, name, ide }) {
  const cleaned = cleanName(name);
  if (!cleaned) return { error: 'invalid-name' };
  if (!IDE_TYPES.includes(ide)) return { error: 'invalid-ide' };
  const existing = id ? data.projects.find((project) => project.id === id) : null;
  if (id && !existing) return { error: 'not-found' };
  if (!existing && !token) return { error: 'invalid-folder' };
  if (!existing && data.projects.length >= MAX_PROJECTS) return { error: 'too-many' };
  // The IDE must be usable before anything is saved (the token stays valid meanwhile).
  if (!(await resolveIde(ide))) return { needIdePath: ide };
  let folder = existing ? existing.path : null;
  if (token) {
    folder = takeToken(token);
    if (!folder) return { error: 'token-expired' };
  }
  if (existing) {
    Object.assign(existing, { name: cleaned, ide, path: folder });
    missing.set(existing.id, false);
  } else {
    const project = { id: crypto.randomUUID(), name: cleaned, ide, path: folder };
    data.projects.push(project);
    missing.set(project.id, false);
  }
  data.lastIde = ide;
  save();
  changed();
  return { ok: true };
}

function removeProject(id) {
  const before = data.projects.length;
  data.projects = data.projects.filter((project) => project.id !== id);
  if (data.projects.length === before) return { error: 'not-found' };
  missing.delete(id);
  save();
  changed();
  return { ok: true };
}

// The IDE's environment: Xeni's, without ELECTRON_*, NODE_* and VSCODE_* (an IDE started with,
// say, ELECTRON_RUN_AS_NODE from a VS Code terminal would run as plain Node).
function sanitizedEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(ELECTRON_|NODE_|VSCODE_)/i.test(key)) env[key] = value;
  }
  return env;
}

// Open a project in its IDE. Resolves to { ok, ideName } or { error } with a fixed code:
// folder-missing, ide-missing, launch-failed, rate-limited.
async function openProject(id) {
  const now = Date.now();
  if (now - lastLaunchAt < LAUNCH_MIN_INTERVAL_MS) return { error: 'rate-limited' };
  lastLaunchAt = now;
  const project = data.projects.find((entry) => entry.id === id);
  if (!project) return { error: 'folder-missing' };
  const folder = await realFolder(project.path);
  if (!folder) {
    missing.set(project.id, true);
    changed();
    return { error: 'folder-missing' };
  }
  const exe = await resolveIde(project.ide);
  if (!exe || !(await ideExeValid(project.ide, exe))) return { error: 'ide-missing' };
  try {
    await new Promise((resolve, reject) => {
      const child = childProcess.spawn(exe, [folder], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: false,
        cwd: os.homedir(),
        env: sanitizedEnv(),
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.removeListener('error', reject);
        child.on('error', () => {}); // anything later is the IDE's own business
        child.unref();
        resolve();
      });
    });
  } catch (err) {
    console.warn('[xeni] projects: could not start the IDE:', describeError(err));
    return { error: 'launch-failed' };
  }
  if (missing.get(project.id)) {
    missing.set(project.id, false);
    changed();
  }
  return { ok: true, ideName: IDES[project.ide].name };
}

// The projects layer opened: check the folders, then return the list.
async function refresh() {
  await checkMissing();
  return list();
}

// getWin: () => the main window (dialog parent); send(list): pushes the list to the renderer.
function init(getWin, send) {
  getWindow = getWin;
  onChange = send;
  data = load();
}

module.exports = {
  IDE_TYPES,
  MAX_NAME_CHARS,
  init,
  stop,
  list,
  refresh,
  pickFolder,
  pickIde,
  saveProject,
  removeProject,
  openProject,
};
