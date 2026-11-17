// Media service (F3): runs the media helper (XeniMedia.exe, see tools/media-spike/README.md) as a
// child process and turns what it reports into one sanitized state for the renderer, and the
// renderer's few allowed commands into exact protocol lines.
//
// Xeni's only child process, so it is tightly controlled:
//   - before every start the exe must be a regular file (not a link) whose size and SHA-256
//     match src/main/generated/media-helper.json (written by `npm run build:helper`, packaged in
//     app.asar); otherwise the feature is off for this run and one warning is logged. The bytes
//     are hashed and the exe started in one synchronous step (see launchHelper for the limit)
//   - spawn: absolute path, no arguments, no shell, hidden, cwd = userData, a minimal
//     environment whose TEMP/TMP is Xeni's private media folder (%APPDATA%\xeni\media)
//   - it dies with Xeni: stdin closed on quit (the helper exits on EOF), killed after 1 s; if
//     Xeni itself dies, the pipe closes and the helper exits on its own
//   - unexpected exits restart it after 1 s, 3 s and 10 s, at most 3 times per launch; a helper
//     that reports {"type":"fatal"} (no media API) turns the feature off without restarts
//   - output: UTF-8 lines; a line over 64 KB, or over 30 lines a second for 3 seconds in a
//     row, is misbehaviour (killed, counted as a crash, nothing more read from it); every field
//     is validated and cleaned
//   - album art: only a PNG file directly in the helper's art folder inside the private folder
//     (the helper downscales it to about 256 px), at most 512 KB; sent as a data URL, never as a path; the image is not decoded here. Each art
//     has an artId (from its bytes); the data URL goes to the renderer only when the artId
//     changes, and again when the renderer (re)loads
//   - commands: a fixed whitelist, built here; at most 10 a second and 5 unanswered, 3 s timeout
//   - privacy: nothing about the media (titles, artists, app ids, art) is logged or written
//     anywhere except the helper's temporary art files; nothing goes over the network
//
// Event-driven: the only timers are the restart delays, the 1 s quit grace and the command
// timeouts.

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { StringDecoder } = require('string_decoder');
const { app } = require('electron');
const { createOwnSessionFilter } = require('./media-session-filter');
const packageInfo = require('../../package.json');
const OWN_APP_ID = packageInfo.build?.appId || 'com.xenitro.xeni';
const ownSessions = createOwnSessionFilter({ appId: OWN_APP_ID, executablePath: process.execPath,
  executableName: `${packageInfo.productName || 'Xeni'}.exe`, pid: process.pid });
let ownSessionSelected = false;

const RESTART_DELAYS_MS = [1000, 3000, 10000];
const QUIT_GRACE_MS = 1000;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_LINES_PER_SECOND = 30;
const FLOOD_SECONDS = 3;
const MAX_COMMANDS_PER_SECOND = 10;
const MAX_PENDING_COMMANDS = 5;
const COMMAND_TIMEOUT_MS = 3000;
const MAX_ART_BYTES = 512 * 1024; // the helper writes about 256 px; anything bigger is refused
const MAX_TEXT = 300;
const MAX_APP_ID = 200;
const MAX_SECONDS = 86400;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ART_SUBFOLDER = 'xeni-media'; // the helper writes its art to %TEMP%\xeni-media

const COMMANDS = new Set(['play', 'pause', 'toggle', 'next', 'previous', 'restart', 'seek']);

let onState = () => {};
let child = null;
let stdoutDecoder = null;
let pendingText = '';
let restarts = 0;
let restartTimer = null;
let disabled = false;
let warned = false;
let stopping = false;
let commandSeq = 0;
const pending = new Map(); // command id -> timeout
let recentCommands = []; // send times (ms) within the last second
const flood = { second: -1, count: 0, lastOverSecond: -2, streak: 0 };
const misbehavedProcesses = new WeakSet(); // killed for misbehaviour: their output is dropped

let state = emptyState();
let art = { path: null, dataUrl: null, id: null };
let artSeq = 0;
let lastSentArtId = null; // the art the renderer last got the data URL for

function emptyState() {
  return {
    active: false,
    status: 'none',
    sourceApp: null,
    appName: null,
    title: null,
    artist: null,
    album: null,
    positionSec: 0,
    durationSec: 0,
    receivedAtMs: Date.now(),
    controls: { play: false, pause: false, next: false, previous: false, seek: false },
    artId: null,
    artDataUrl: null,
  };
}

// Turned off for this run. One warning, without paths or media details.
function disable(reason) {
  disabled = true;
  if (!warned) {
    warned = true;
    console.warn(`[xeni] media helper unavailable: ${reason}`);
  }
  publish(emptyState());
}

// --- Where things are ------------------------------------------------------------------------

function helperPath() {
  return app.isPackaged
    ? path.resolve(process.resourcesPath, 'media', 'XeniMedia.exe')
    : path.resolve(app.getAppPath(), 'tools', 'media-spike', 'XeniMedia.exe');
}

// The expected hash, from the json built with the exe (inside app.asar when packaged).
function expectedHelper() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'generated', 'media-helper.json'), 'utf8'));
    if (typeof data.sha256 === 'string' && /^[0-9a-f]{64}$/.test(data.sha256) && Number.isInteger(data.size) && data.size > 0) {
      return data;
    }
  } catch {
    // Missing or unreadable: handled below.
  }
  return null;
}

function privateDir() {
  return path.join(app.getPath('userData'), 'media');
}

// The private folder as a real, empty folder; null (feature off) if it is a link or unusable.
function preparePrivateDir() {
  const dir = privateDir();
  try {
    let stat = null;
    try {
      stat = fs.lstatSync(dir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) return null;
    if (!stat) fs.mkdirSync(dir);
    emptyPrivateDir(dir);
    stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() ? dir : null;
  } catch {
    return null;
  }
}

// Remove everything inside (a link inside is removed as a link, never followed).
function emptyPrivateDir(dir = privateDir()) {
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return;
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  } catch {
    // Missing already, or busy: nothing to do.
  }
}

// --- Integrity ---------------------------------------------------------------------------------

// The first look at the exe: { stat } when it may be checked further, or { reason } why not.
async function inspectHelper(exe, expected) {
  if (!expected) return { reason: 'no expected hash' };
  let stat;
  try {
    stat = await fs.promises.lstat(exe);
  } catch {
    return { reason: 'not found' };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return { reason: 'not a regular file' };
  if (stat.size !== expected.size) return { reason: 'size mismatch' };
  return { stat };
}

// Synchronous: the exe's bytes match the expected hash, and the file is still the one first
// looked at (same size and modified time). null when it may start, or the reason it may not.
function verifyHelperNow(exe, expected, first) {
  let bytes;
  try {
    bytes = fs.readFileSync(exe);
  } catch {
    return 'unreadable';
  }
  if (bytes.length !== expected.size) return 'size mismatch';
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected.sha256) return 'hash mismatch';
  let again;
  try {
    again = fs.lstatSync(exe);
  } catch {
    return 'not found';
  }
  if (again.isSymbolicLink() || !again.isFile() || again.size !== first.size || again.mtimeMs !== first.mtimeMs) {
    return 'changed while being checked';
  }
  return null;
}

// --- Lifecycle ---------------------------------------------------------------------------------

// Once at launch (after the single-instance lock). send(state) delivers the state to the renderer.
function start(send) {
  onState = send;
  launch();
}

// Never throws: any unexpected failure while starting turns the feature off for this run.
function launch() {
  launchHelper().catch(() => disable('could not start'));
}

async function launchHelper() {
  restartTimer = null;
  if (disabled || stopping || child) return;
  const exe = helperPath();
  const expected = expectedHelper();
  const first = await inspectHelper(exe, expected);
  if (disabled || stopping || child) return;
  if (first.reason) {
    disable(first.reason);
    return;
  }
  const dir = preparePrivateDir();
  if (!dir) {
    disable('private folder unusable');
    return;
  }
  const env = {
    SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || '',
    windir: process.env.windir || process.env.WINDIR || '',
    USERNAME: process.env.USERNAME || '',
    TEMP: dir,
    TMP: dir,
  };
  // From here to spawn everything is synchronous: the bytes are read and hashed and the exe is
  // started with no await in between, and the file is re-checked (size, modified time) right
  // before. The remaining limit: Windows starts the exe by path, so another process running as
  // the same user could still swap the file in that short moment. The proper fix is a
  // per-machine install (Program Files, which users can't write) or an Authenticode signature
  // verified before starting it.
  const reason = verifyHelperNow(exe, expected, first.stat);
  if (reason) {
    disable(reason);
    return;
  }
  let spawned;
  try {
    spawned = childProcess.spawn(exe, [], {
      shell: false,
      windowsHide: true,
      cwd: app.getPath('userData'),
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch {
    crashed();
    return;
  }
  child = spawned;
  stdoutDecoder = new StringDecoder('utf8');
  pendingText = '';
  Object.assign(flood, { second: -1, count: 0, lastOverSecond: -2, streak: 0 });

  spawned.stdin.on('error', () => {}); // EPIPE once it has gone
  spawned.stdout.on('error', () => {});
  spawned.stdout.on('data', (chunk) => {
    if (child === spawned && !misbehavedProcesses.has(spawned)) onOutput(chunk);
  });
  spawned.on('error', () => {
    if (child === spawned) ended(spawned);
  });
  // 'close' (not 'exit'): all of its output has been read by then, so a last line such as
  // {"type":"fatal"} is handled before the exit counts as a crash.
  spawned.on('close', () => ended(spawned));
}

// The helper process ended (or never started).
function ended(proc) {
  if (child !== proc) return;
  child = null;
  failPending();
  if (stopping) return;
  publish(emptyState());
  crashed();
}

function crashed() {
  if (disabled || stopping) return;
  if (restarts >= RESTART_DELAYS_MS.length) {
    disable('stopped after repeated failures');
    return;
  }
  const delay = RESTART_DELAYS_MS[restarts++];
  clearTimeout(restartTimer);
  restartTimer = setTimeout(launch, delay);
}

// Misbehaviour: killed, counted as a crash (via its exit), and nothing more it writes is read.
function misbehaved() {
  const proc = child;
  if (!proc) return;
  misbehavedProcesses.add(proc);
  try {
    proc.kill();
  } catch {
    // Already gone.
  }
}

// Quit: close stdin (the helper exits on EOF), kill it if it is still there after
// QUIT_GRACE_MS. Resolves once it is gone. Also empties the private folder.
function stop() {
  stopping = true;
  clearTimeout(restartTimer);
  restartTimer = null;
  failPending();
  const proc = child;
  if (!proc) {
    emptyPrivateDir();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      child = null;
      emptyPrivateDir();
      resolve();
    };
    const timer = setTimeout(() => {
      killNow();
      finish();
    }, QUIT_GRACE_MS);
    proc.once('exit', finish);
    try {
      proc.stdin.end();
    } catch {
      // Already closed.
    }
  });
}

// Right now, no grace (main-process failure, or the grace ran out).
function killNow() {
  const proc = child;
  if (!proc) return;
  try {
    proc.kill();
  } catch {
    // Already gone.
  }
}

function isRunning() {
  return child !== null;
}

// --- Output ------------------------------------------------------------------------------------

function onOutput(chunk) {
  pendingText += stdoutDecoder.write(chunk);
  let index;
  while ((index = pendingText.indexOf('\n')) >= 0) {
    const line = pendingText.slice(0, index);
    pendingText = pendingText.slice(index + 1);
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES || flooding()) {
      misbehaved();
      return;
    }
    handleLine(line.trim());
  }
  if (Buffer.byteLength(pendingText, 'utf8') > MAX_LINE_BYTES) misbehaved();
}

// More than MAX_LINES_PER_SECOND lines in FLOOD_SECONDS consecutive seconds.
function flooding() {
  const second = Math.floor(Date.now() / 1000);
  if (second !== flood.second) {
    flood.second = second;
    flood.count = 0;
  }
  flood.count += 1;
  if (flood.count !== MAX_LINES_PER_SECOND + 1) return false;
  flood.streak = flood.lastOverSecond === second - 1 ? flood.streak + 1 : 1;
  flood.lastOverSecond = second;
  return flood.streak >= FLOOD_SECONDS;
}

function handleLine(line) {
  if (!line) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return;
  if (message.type === 'state') {
    onHelperState(message);
  } else if (message.type === 'result') {
    onResult(message);
  } else if (message.type === 'fatal') {
    // The Windows media API can't be used: no point restarting. (Its error text is not logged.)
    disable('media API missing');
  }
  // 'error' (a command line it could not read) needs nothing; anything else is ignored.
}

// --- Sanitizing --------------------------------------------------------------------------------

function text(value, max = MAX_TEXT) {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim().slice(0, max);
  return cleaned || null;
}

function seconds(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(MAX_SECONDS, Math.max(0, value)) : 0;
}

// A readable app name from the session's app id ("Spotify.exe", "chrome.exe",
// "AppleInc.AppleMusicWin_xxx!App", ...). Known players get their proper name; any other id is
// tidied (package suffix, ".exe", camelCase) so something sensible always shows.
const KNOWN_APPS = new Map([
  ['spotify', 'Spotify'],
  ['spotifymusic', 'Spotify'],
  ['chrome', 'Chrome'],
  ['msedge', 'Edge'],
  ['microsoftedge', 'Edge'],
  ['firefox', 'Firefox'],
  ['brave', 'Brave'],
  ['opera', 'Opera'],
  ['vivaldi', 'Vivaldi'],
  ['vlc', 'VLC'],
  ['itunes', 'iTunes'],
  ['applemusicwin', 'Apple Music'],
  ['applemusic', 'Apple Music'],
  ['zunemusic', 'Media Player'],
  ['zunevideo', 'Movies & TV'],
  ['mediaplayer', 'Media Player'],
  ['wmplayer', 'Windows Media Player'],
  ['tidal', 'TIDAL'],
  ['deezer', 'Deezer'],
  ['musicbee', 'MusicBee'],
  ['foobar2000', 'foobar2000'],
  ['potplayermini64', 'PotPlayer'],
  ['potplayermini', 'PotPlayer'],
  ['mpc-hc64', 'MPC-HC'],
  ['mpc-hc', 'MPC-HC'],
  ['mpv', 'mpv'],
]);

function friendlyAppName(id) {
  if (!id) return null;
  let base = id.split('!')[0].split('_')[0]; // package family suffix and app entry point
  base = base.replace(/\.exe$/i, '');
  const known = KNOWN_APPS.get(base.toLowerCase()) || KNOWN_APPS.get(base.split('.').pop().toLowerCase());
  if (known) return known;
  const last = base.split('.').pop() || base;
  const spaced = last.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_]+/g, ' ').trim();
  return text(spaced.charAt(0).toUpperCase() + spaced.slice(1), 60);
}

const HELPER_STATUSES = new Set(['closed', 'opened', 'changing', 'stopped', 'playing', 'paused']);

function onHelperState(message) {
  ownSessionSelected = ownSessions.own(message.session);
  message = ownSessions.filter(message);
  const session = message.session;
  if (session === null || typeof session !== 'object' || Array.isArray(session)) {
    clearArt();
    publish(emptyState());
    return;
  }
  const helperStatus = HELPER_STATUSES.has(session.status) ? session.status : 'closed';
  let status;
  if (helperStatus === 'playing' || helperStatus === 'paused' || helperStatus === 'stopped') {
    status = helperStatus;
  } else if (helperStatus === 'changing' && state.active) {
    status = state.status; // between tracks: keep what it was
  } else if (helperStatus === 'opened') {
    status = 'stopped';
  } else {
    status = 'none';
  }
  const controls = session.controls !== null && typeof session.controls === 'object' ? session.controls : {};
  const start = seconds(session.start);
  const end = seconds(session.end);
  const positionNow = seconds(typeof session.positionNow === 'number' ? session.positionNow : session.position);
  const next = {
    active: true,
    status,
    sourceApp: text(session.app, MAX_APP_ID),
    appName: friendlyAppName(text(session.app, MAX_APP_ID)),
    title: text(session.title),
    artist: text(session.artist),
    album: text(session.album),
    positionSec: seconds(positionNow - start),
    durationSec: seconds(end - start),
    receivedAtMs: Date.now(),
    controls: {
      play: controls.play === true,
      pause: controls.pause === true,
      next: controls.next === true,
      previous: controls.previous === true,
      seek: controls.seek === true,
    },
    artId: null,
    artDataUrl: null,
  };
  const artPath = typeof session.art === 'string' ? session.art : null;
  if (artPath && artPath === art.path) {
    next.artId = art.id;
    next.artDataUrl = art.dataUrl;
    publish(next);
    return;
  }
  clearArt();
  publish(next);
  if (artPath) loadArt(artPath, next);
}

// --- Album art ---------------------------------------------------------------------------------

function clearArt() {
  const old = art.path;
  art = { path: null, dataUrl: null, id: null };
  artSeq += 1;
  if (old) deleteArtFile(old);
}

// Only files directly inside the helper's art folder in the private folder are ever deleted.
async function deleteArtFile(file) {
  try {
    const real = await fs.promises.realpath(file);
    if (path.dirname(real) === (await artDir())) await fs.promises.unlink(real);
  } catch {
    // Gone already, or not ours.
  }
}

async function artDir() {
  return fs.promises.realpath(path.join(privateDir(), ART_SUBFOLDER));
}

// Read the art file if it is a small PNG directly in the art folder; then publish it with the
// state it belongs to (unless that state has been replaced meanwhile).
async function loadArt(file, forState) {
  const seq = ++artSeq;
  let dataUrl = null;
  let id = null;
  try {
    const real = await fs.promises.realpath(file);
    if (path.dirname(real) !== (await artDir())) return;
    const stat = await fs.promises.lstat(real);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_ART_BYTES) return;
    const bytes = await fs.promises.readFile(real);
    if (bytes.length > MAX_ART_BYTES || bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return;
    dataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
    id = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  } catch {
    return;
  }
  if (seq !== artSeq || state !== forState) return;
  art = { path: file, dataUrl, id };
  publish({ ...forState, artId: id, artDataUrl: dataUrl });
}

// --- State to the renderer ---------------------------------------------------------------------

function publish(next) {
  state = next;
  try {
    onState(stateForRenderer(false));
  } catch {
    // The window may be gone.
  }
}

// The state as the renderer gets it: artDataUrl only when the art changed since the last state
// sent (or always, with withArt: when the page has just loaded); otherwise null, and the
// renderer keeps what it has for that artId.
function stateForRenderer(withArt = true) {
  const include = withArt || state.artId !== lastSentArtId;
  if (include) lastSentArtId = state.artId;
  return { ...state, artDataUrl: include ? state.artDataUrl : null };
}

// --- Commands ----------------------------------------------------------------------------------

// From the renderer (already checked by main's IPC handler, checked again here). Returns
// whether it was sent.
function command(name, value) {
  if (!child || disabled || stopping || ownSessionSelected || !COMMANDS.has(name)) return false;
  let secondsValue = null;
  if (name === 'seek') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_SECONDS) return false;
    secondsValue = value;
  }
  const now = Date.now();
  recentCommands = recentCommands.filter((at) => now - at < 1000);
  if (recentCommands.length >= MAX_COMMANDS_PER_SECOND || pending.size >= MAX_PENDING_COMMANDS) return false;
  recentCommands.push(now);

  const id = ++commandSeq;
  const line = name === 'seek' ? JSON.stringify({ cmd: 'seek', seconds: secondsValue, id }) : JSON.stringify({ cmd: name, id });
  pending.set(id, setTimeout(() => pending.delete(id), COMMAND_TIMEOUT_MS));
  try {
    child.stdin.write(`${line}\n`, () => {});
  } catch {
    clearTimeout(pending.get(id));
    pending.delete(id);
    return false;
  }
  return true;
}

function onResult(message) {
  if (!Number.isInteger(message.id) || !pending.has(message.id)) return;
  clearTimeout(pending.get(message.id));
  pending.delete(message.id);
}

function failPending() {
  for (const timer of pending.values()) clearTimeout(timer);
  pending.clear();
}

module.exports = { start, stop, killNow, isRunning, command, stateForRenderer, COMMANDS, MAX_SECONDS, OWN_APP_ID };
