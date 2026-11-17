const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLocalPlayer, ERRORS } = require('./localPlayer');
const { createService } = require('./service');
const phone = { id: 'phone', name: 'Phone', type: 'Smartphone', is_active: true };

function fixture(options = {}) {
  const ipc = new EventEmitter(); ipc.handlers = new Map();
  ipc.handle = (name, fn) => ipc.handlers.set(name, fn);
  ipc.removeHandler = (name) => ipc.handlers.delete(name);
  const windows = [], timers = new Map(), states = [], calls = [];
  let enabled = true, sequence = 0, componentCalls = 0, tokenCalls = 0;
  const data = { devices: [], playback: null };
  class Window extends EventEmitter {
    constructor(config) {
      super(); this.config = config; this.destroyed = false;
      this.webContents = new EventEmitter(); const wc = this.webContents;
      wc.mainFrame = {}; wc.url = '';
      wc.getURL = () => wc.url;
      wc.session = { setPermissionRequestHandler: (fn) => { wc.permissionRequest = fn; }, setPermissionCheckHandler: (fn) => { wc.permissionCheck = fn; },
        webRequest: { onBeforeRequest: (fn) => { wc.requestCheck = fn; } } };
      wc.setWindowOpenHandler = (fn) => { wc.openCheck = fn; };
      wc.send = (name) => { if (name === 'xeni:spotify-player:disconnect') {
        this.disconnected = true;
        ipc.emit('xeni:spotify-player:disconnected', this.event());
      } };
      windows.push(this);
    }
    event() { return { sender: this.webContents, senderFrame: this.webContents.mainFrame }; }
    isDestroyed() { return this.destroyed; }
    destroy() { assert.equal(this.disconnected, true); this.destroyed = true; }
    async loadURL(url) {
      this.webContents.url = url;
      const id = `local-${windows.length}`;
      queueMicrotask(() => ipc.emit('xeni:spotify-player:event', this.event(), 'ready', id));
    }
  }
  const auth = { getPlayerEnabled: () => enabled, setPlayerEnabled: (value) => { enabled = value; return true; },
    accessToken: async () => { tokenCalls++; return 'private-sdk-token'; } };
  let quitCalls = 0;
  const electron = { BrowserWindow: Window, ipcMain: ipc,
    components: { whenReady: async () => { componentCalls++; } },
    app: Object.assign(new EventEmitter(), { quit: () => { quitCalls++; }, getAppMetrics: () => [{ pid: 1, type: 'Browser', memory: { workingSetSize: 42, privateBytes: 24 }, cpu: { percentCPUUsage: 1 } }] }),
  };
  const api = async (endpoint, method, query, body) => {
    calls.push({ endpoint, method, query, body });
    return endpoint === '/me/player/devices' ? { devices: data.devices } : data.playback;
  };
  const player = createLocalPlayer({ electron, auth, api, metrics: false, emit: (state) => states.push(state),
    timers: { setTimeout: (fn, ms) => { const id = ++sequence; timers.set(id, { fn, ms }); return id; }, clearTimeout: (id) => timers.delete(id) }, ...options });
  return { player, ipc, windows, timers, states, data, calls, auth, electron,
    get componentCalls() { return componentCalls; }, get tokenCalls() { return tokenCalls; },
    get quitCalls() { return quitCalls; },
    report: (name, value) => ipc.emit('xeni:spotify-player:event', windows.at(-1).event(), name, value),
    timer: async (ms) => { const found = [...timers].find(([, timer]) => timer.ms === ms); assert.ok(found, `timer ${ms}`); timers.delete(found[0]); await found[1].fn(); },
  };
}
const flushUntil = async (predicate) => { for (let i = 0; i < 30 && !predicate(); i++) await new Promise(setImmediate); assert.equal(Boolean(predicate()), true); };
const get = (url, headers = {}) => new Promise((resolve, reject) => http.get(url, { headers }, (res) => {
  let body = ''; res.on('data', (chunk) => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
}).on('error', reject));

test('creation is lazy and stock Electron/disabled settings fail without creating a window', async () => {
  const f = fixture(); assert.equal(f.windows.length, 0); assert.equal(f.componentCalls, 0);
  assert.equal(f.calls.length, 0); assert.equal(f.player.getState().state, 'idle');
  f.electron.components = undefined;
  const stock = createLocalPlayer({ electron: f.electron, auth: f.auth, api: async () => ({ devices: [] }) });
  await assert.rejects(stock.ensureDevice(), { code: 'PLAYER_UNAVAILABLE' });
  await f.player.setEnabled(false);
  await assert.rejects(f.player.ensureDevice(), { code: 'PLAYER_DISABLED' });
  assert.equal(f.windows.length, 0);
  assert.deepEqual(await f.player.setEnabled('true'), { ok: false, enabled: false });
});

test('hidden window, loopback page, navigation, permissions and network allowlists are hardened', async () => {
  const f = fixture();
  try {
    assert.equal(await f.player.ensureDevice(), 'local-1');
    const win = f.windows[0], wc = win.webContents, prefs = win.config.webPreferences;
    assert.equal(win.config.show, false); assert.equal(prefs.devTools, false); assert.equal(prefs.backgroundThrottling, false);
    assert.equal(prefs.sandbox, true); assert.equal(prefs.contextIsolation, true); assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.partition, 'persist:xeni-spotify-player');
    assert.equal(wc.openCheck().action, 'deny'); assert.equal(wc.permissionCheck(), false);
    let granted; wc.permissionRequest(null, 'camera', (value) => { granted = value; }); assert.equal(granted, false);
    let prevented = false; wc.emit('will-navigate', { preventDefault: () => { prevented = true; } }); assert.equal(prevented, true);
    for (const [url, cancel] of [['https://api.spotify.com/v1/me', false], ['wss://dealer.spotify.com/', false], ['https://evil.test/', true], ['https://spotify.com.evil.test/', true]]) {
      wc.requestCheck({ url }, (result) => assert.equal(result.cancel, cancel));
    }
    for (const [url, cancel] of [['https://i.scdn.co/image/a', false], ['https://mosaic.scdn.co/300/a', false],
      ['https://image-cdn-ak.spotifycdn.com/image/a', false], ['https://image-cdn-fa.spotifycdn.com/image/a', false],
      ['https://sdk.scdn.co/image/a', true], ['https://unverified.spotifycdn.com/a', true],
      ['https://mosaic.scdn.co.evil.test/a', true], ['https://api.spotify.com/a', true]]) {
      wc.requestCheck({ url, resourceType: 'image' }, (result) => assert.equal(result.cancel, cancel, url));
    }
    const page = await get(wc.url);
    assert.equal(page.status, 200); assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    assert.match(page.body, /sdk.scdn.co\/spotify-player.js/); assert.doesNotMatch(page.body, /private-sdk-token|unsafe-inline|unsafe-eval/);
    assert.equal((await get(wc.url, { Host: 'evil.test' })).status, 404);
    assert.equal((await get(new URL('/missing', wc.url))).status, 404);
  } finally { await f.player.dispose(); }
  assert.equal(f.windows[0].destroyed, true); assert.equal(f.ipc.handlers.size, 0); assert.equal(f.timers.size, 0);
});

test('token callback accepts only the hidden main frame and delegates refresh to auth', async () => {
  const f = fixture();
  try {
    await f.player.ensureDevice();
    const token = f.ipc.handlers.get('xeni:spotify-player:token');
    const win = f.windows[0];
    assert.equal(await token(win.event()), 'private-sdk-token'); assert.equal(f.tokenCalls, 1);
    await assert.rejects(token({ sender: win.webContents, senderFrame: {} }), { code: 'PLAYER_AUTH' });
    await assert.rejects(token({ sender: {}, senderFrame: {} }), { code: 'PLAYER_AUTH' });
    await assert.rejects(token(win.event(), 'extra'), { code: 'PLAYER_AUTH' });
    assert.equal(f.tokenCalls, 1);
    f.auth.accessToken = async () => { throw Error('private-token-must-not-escape'); };
    await assert.rejects(token(win.event()), { message: 'PLAYER_AUTH' });
    await f.player.dispose(true); assert.equal(f.windows[0].destroyed, true);
    assert.equal(f.player.getState().code, 'PLAYER_AUTH');
  } finally { await f.player.dispose(true); }
});

test('SDK errors map to safe player states; init/auth/account errors destroy the player', async () => {
  for (const [event, code] of Object.entries(ERRORS)) {
    const f = fixture();
    await f.player.ensureDevice(); f.report(event, { message: 'private-token-must-not-escape' });
    if (event !== 'playback_error') await f.player.dispose(true);
    assert.equal(f.player.getState().state, 'error'); assert.equal(f.player.getState().code, code);
    assert.equal(f.windows[0].destroyed, event !== 'playback_error');
    assert.doesNotMatch(JSON.stringify(f.states), /private-token/); await f.player.dispose();
  }
});

test('paused/stopped cleanup uses one ten-minute timer; playing clears it; transfer-away destroys immediately', async () => {
  const f = fixture();
  await f.player.ensureDevice();
  f.report('state', { paused: false, stopped: false });
  assert.equal([...f.timers.values()].some((t) => t.ms === 600000), false);
  f.report('state', { paused: true, stopped: false });
  const timer = [...f.timers.keys()][0]; f.report('state', { paused: true, stopped: false });
  assert.equal([...f.timers.keys()][0], timer);
  await f.timer(600000); await f.player.dispose(); assert.equal(f.windows[0].destroyed, true);
  await f.player.ensureDevice();
  f.player.observePlayback({ device: { id: 'local-2', is_active: true }, is_playing: true });
  f.player.observePlayback({ device: phone, is_playing: true });
  await f.player.dispose(); assert.equal(f.windows[1].destroyed, true);
});

test('disabling the player disconnects and destroys it; re-enabling remains lazy', async () => {
  const f = fixture(); await f.player.ensureDevice();
  assert.deepEqual(await f.player.setEnabled(false), { ok: true, enabled: false });
  assert.equal(f.windows[0].destroyed, true);
  assert.deepEqual(await f.player.setEnabled(true), { ok: true, enabled: true });
  assert.equal(f.windows.length, 1); await f.player.dispose();
});

test('app quit waits for disconnect and destruction before quitting again', async () => {
  const f = fixture(); await f.player.ensureDevice();
  let prevented = false;
  f.electron.app.emit('before-quit', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  await flushUntil(() => f.quitCalls === 1);
  assert.equal(f.windows[0].disconnected, true); assert.equal(f.windows[0].destroyed, true);
});

test('unknown device lists never authorize automatic player creation', async () => {
  const f = fixture({ api: async () => null });
  await assert.rejects(f.player.ensureDevice(), { code: 'NO_DEVICE' });
  assert.equal(f.windows.length, 0); assert.equal(f.componentCalls, 0);
});

test('an active crash restarts once, then reports an error without a restart loop', async () => {
  let recovered = 0;
  const f = fixture({ onRecovered: () => { recovered++; } }); await f.player.ensureDevice();
  f.player.observePlayback({ device: { id: 'local-1', is_active: true }, is_playing: true });
  f.windows[0].webContents.emit('render-process-gone');
  await flushUntil(() => f.windows.length === 2 && f.player.getState().state === 'ready');
  await flushUntil(() => recovered === 1);
  f.player.observePlayback({ device: { id: 'local-2', is_active: true }, is_playing: true });
  f.windows[1].webContents.emit('render-process-gone');
  await flushUntil(() => f.player.getState().state === 'error');
  assert.equal(f.windows.length, 2); assert.equal(f.player.getState().code, 'PLAYER_INIT'); await f.player.dispose();
});

test('logout/disposal during crash cleanup cancels the pending restart', async () => {
  const f = fixture(); await f.player.ensureDevice();
  f.player.observePlayback({ device: { id: 'local-1', is_active: true }, is_playing: true });
  f.windows[0].webContents.emit('render-process-gone');
  await f.player.dispose(); await new Promise(setImmediate);
  assert.equal(f.windows.length, 1); assert.equal(f.player.getState().state, 'idle');
});

test('hard rule: an online remote device prevents automatic ensure, but explicit This PC selection permits it', async () => {
  const f = fixture(); f.data.devices = [phone];
  await assert.rejects(f.player.ensureDevice(), { code: 'NO_DEVICE' });
  assert.equal(f.windows.length, 0); assert.equal(f.componentCalls, 0);
  await f.player.ensureDevice({ explicit: true }); assert.equal(f.windows.length, 1); await f.player.dispose();
});

test('hard rule is rechecked after components become ready', async () => {
  const f = fixture(); f.electron.components.whenReady = async () => { f.data.devices = [phone]; };
  await assert.rejects(f.player.ensureDevice(), { code: 'NO_DEVICE' });
  assert.equal(f.windows.length, 0); await f.player.dispose();
});

test('metrics are opt-in and contain only process memory/CPU at ready, 30s and destruction', async (t) => {
  const logs = []; t.mock.method(console, 'log', (...args) => logs.push(args));
  const f = fixture({ metrics: true }); await f.player.ensureDevice();
  f.report('state', { paused: false, stopped: false }); await f.timer(30000); await f.player.dispose();
  const records = logs.map((args) => JSON.parse(args[1]));
  assert.deepEqual(records.map((r) => r.phase), ['ready', '30s-playback', 'destroyed']);
  assert.equal(records[0].processes[0].workingSetKiB, 42);
  assert.doesNotMatch(JSON.stringify(logs), /private-sdk-token/);
});

test('hard rule: smartPlay never ensures/transfers to local while another device is online; explicit selection can', async () => {
  for (const race of [false, true]) {
    let lists = 0, ensured = 0, disposed = 0;
    const writes = [];
    const adapter = { isLocalDevice: (id) => id === 'local', observePlayback() {}, ensureDevice: async () => { ensured++; return 'local'; }, dispose: async () => { disposed++; } };
    const service = createService({ auth: { login: async () => {}, clear() {}, stop() {} }, visible: () => false, emit() {}, wait: async () => {}, getLocalPlayer: () => adapter,
      api: async (endpoint, method, query, body) => {
        if (endpoint === '/me') return {};
        if (endpoint === '/me/player/devices') return { devices: race && lists++ === 0 ? [] : [phone] };
        if (method === 'PUT') writes.push(body); return null;
      } });
    await service.login(); await service.control('smartPlay');
    assert.equal(ensured, race ? 1 : 0); assert.equal(writes.some((body) => body?.device_ids?.includes('local')), false);
    if (race) assert.equal(disposed, 1);
    const explicit = await service.control('transfer', 'xeni-local');
    assert.equal(explicit.ok, true); assert.ok(writes.some((body) => body?.device_ids?.includes('local'))); service.stop();
  }
});

test('main integration exposes settings/state and disposes the adapter on logout and quit', async () => {
  const handlers = new Map(), emitted = [];
  const app = new EventEmitter(), powerMonitor = new EventEmitter(), win = new EventEmitter();
  win.isDestroyed = () => false; win.isVisible = () => false;
  win.webContents = new EventEmitter(); win.webContents.mainFrame = {};
  let adapter, disposed = 0, stopped = 0, factoryOptions;
  const player = { dispose: async () => { disposed++; }, getState: () => ({ state: 'idle' }), setEnabled: async (enabled) => ({ ok: typeof enabled === 'boolean', enabled }) };
  const service = { restore: async () => {}, getSession: () => 0, getStatus: () => ({ state: 'ready' }), login: async () => {},
    logout: () => ({ state: 'loggedOut' }), stop: () => { stopped++; }, setActive() {} };
  const electron = { app, powerMonitor, ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8'), { module, require: (name) => {
    if (name === 'electron') return electron;
    if (name === './client') return { createTransport() {}, createClient() {} };
    if (name === './auth') return { createAuth: () => ({ getPlayerEnabled: () => true }) };
    if (name === './service') return { createService: () => service };
    if (name === './localPlayer') return { createLocalPlayer: (options) => { factoryOptions = options; return player; } };
    if (name === './local-player') return { getLocalPlayer: () => adapter, registerLocalPlayer: (value) => { adapter = value; },
      disposeLocalPlayer: async () => { const current = adapter; adapter = null; await current?.dispose(); } };
    throw Error('unexpected require');
  } });
  module.exports.register({ getWindow: () => win, send: (...args) => emitted.push(args) });
  assert.equal(adapter, player);
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  assert.equal(await handlers.get('xeni:spotify:getPlayerEnabled')(event), true);
  factoryOptions.emit({ state: 'error', code: 'PLAYER_INIT' });
  assert.equal(emitted.at(-1)[0], 'xeni:spotify:playerState');
  await handlers.get('xeni:spotify:logout')(event); assert.equal(disposed, 1);
  await handlers.get('xeni:spotify:login')(event); assert.equal(adapter, player);
  app.emit('before-quit'); await Promise.resolve();
  assert.equal(disposed, 2); assert.equal(stopped, 1); assert.equal(handlers.size, 0);
});

test('sandboxed preload exposes only narrow player methods and never forwards raw IPC events', async () => {
  let bridge; const listeners = new Map(), sent = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'localPlayer.js'), 'utf8'), { process: { type: 'renderer' }, require: (name) => {
    assert.equal(name, 'electron'); return { contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, ipcRenderer: {
      invoke: async (name) => name, send: (...args) => sent.push(args), on: (name, fn) => listeners.set(name, fn),
    } };
  } });
  assert.equal(await bridge.token(), 'xeni:spotify-player:token');
  bridge.report('ready', 'device'); bridge.report('state', { paused: true, stopped: false, extra: 'discard' }); bridge.report('evil', 'ignored');
  assert.equal(sent.length, 2); assert.equal(sent[1][2].extra, undefined);
  bridge.onDisconnect(() => sent.push(['disconnect-called']));
  listeners.get('xeni:spotify-player:disconnect')({ sender: 'must not escape' });
  assert.equal(sent.at(-1)[0], 'xeni:spotify-player:disconnected');
});
