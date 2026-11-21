// Agents in the main process: wires the hub (hub.js) to Electron. One registration line in
// index.js: require('./agents').init({ getWindow: () => win, send: sendToXeni }).
//
//   - Checks XeniRelay.exe against src/main/generated/agent-relay.json (SHA-256 and size) at
//     startup. If it is missing or does not match, hooks are not installed or repaired and
//     connecting is refused with an error (the rest of Xeni is unaffected).
//   - IPC (the renderer calls these through the preload API): agents:snapshot, agents:scan,
//     agents:connect, agents:rename, agents:remove, agents:resolve, agents:answer. Every call
//     checks that it comes from Xeni's own window. agents:update is pushed to the renderer.
//   - Nothing runs unless a profile is connected (the listener starts and stops with them).
//   - XENI_AGENTS_DEV=1 (development only) accepts the profile 'dev-mock' for tools/agent-mock.js.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const { createHub } = require('./hub');
const { createStore } = require('./store');

// Adapters are loaded by name; one that does not exist yet (or fails to load) is skipped.
function loadAdapters() {
  const adapters = {};
  for (const name of ['claude', 'codex']) {
    try {
      const adapter = require(`./adapters/${name}`);
      if (adapter && adapter.agent === name) adapters[name] = adapter;
    } catch (err) {
      if (!err || err.code !== 'MODULE_NOT_FOUND') console.warn(`[xeni] agents: adapter ${name} failed to load`);
    }
  }
  return adapters;
}

function relayPathChecked() {
  const exe = app.isPackaged
    ? path.resolve(process.resourcesPath, 'agent', 'XeniRelay.exe')
    : path.resolve(app.getAppPath(), 'tools', 'agent-relay', 'XeniRelay.exe');
  try {
    const expected = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'generated', 'agent-relay.json'), 'utf8'));
    const stat = fs.lstatSync(exe);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== expected.size) throw new Error('size');
    const bytes = fs.readFileSync(exe);
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected.sha256) throw new Error('hash');
    return exe;
  } catch {
    console.warn('[xeni] agents: relay helper missing or failed its integrity check; agent hooks are off');
    return null;
  }
}

// XENI_AGENT_DEBUG=1: the hub's lines go to the same agent-debug.log as the relay's (1 MB, rotated
// once to agent-debug.log.old). Off by default: hub.js gets no function and logs nothing.
function debugLine(text) {
  const file = path.join(app.getPath('appData'), 'Xeni', 'agent-debug.log');
  try {
    try {
      if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, `${file}.old`);
    } catch { /* no file yet */ }
    fs.appendFileSync(file, `${new Date().toISOString()} hub ${text}
`);
  } catch { /* best effort */ }
}

let hub = null;
let store = null;

function init({ getWindow, send }) {
  const fromXeni = (event) => {
    const win = getWindow();
    return Boolean(win) && !win.isDestroyed() && event.sender === win.webContents;
  };
  store = createStore(path.join(app.getPath('userData'), 'agent-profiles.json'));
  hub = createHub({
    adapters: loadAdapters(),
    store,
    relayPath: relayPathChecked(),
    hubFile: path.join(app.getPath('appData'), 'Xeni', 'agent-hub.json'),
    devMode: process.env.XENI_AGENTS_DEV === '1',
    debug: process.env.XENI_AGENT_DEBUG === '1' ? debugLine : null,
    onUpdate: (snapshot) => send('agents:update', snapshot),
  });

  const handle = (channel, fn, fallback) => ipcMain.handle(channel, async (event, arg) => {
    if (!fromXeni(event)) return fallback;
    try { return await fn(arg); } catch { return fallback; }
  });
  handle('agents:snapshot', () => hub.snapshot(), null);
  handle('agents:scan', (arg) => hub.scan(arg), []);
  handle('agents:connect', (arg) => hub.connect(arg), { ok: false, error: 'failed' });
  handle('agents:rename', (arg) => hub.rename(arg), { ok: false });
  handle('agents:remove', (arg) => hub.remove(arg), { ok: false, error: 'failed' });
  handle('agents:resolve', (arg) => hub.resolve(arg), { ok: false });
  handle('agents:answer', (arg) => hub.answer(arg), { ok: false });

  // On quit: held connections are closed (the relays exit silently) and agent-hub.json deleted.
  app.on('before-quit', () => {
    store.flush();
    hub.stop();
  });

  hub.init().catch((err) => console.warn('[xeni] agents: start failed:', err && err.code ? err.code : 'error'));
}

module.exports = { init };
