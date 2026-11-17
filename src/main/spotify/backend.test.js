const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { createTransport, createClient, fail } = require('./client');
const { createService, art } = require('./service');

const URI = 'spotify:track:1234567890123456789012';
const CONTEXT = 'spotify:playlist:1234567890123456789012';
const item = { uri: URI, name: 'Track', duration_ms: 10000, artists: [{ name: 'Artist' }], album: { name: 'Album', images: [{ url: 'https://i.scdn.co/image/a' }] } };
function fixture(api, authOverrides = {}) {
  const events = [];
  const auth = { load: () => false, login: async () => {}, clear: () => {}, stop: () => {}, ...authOverrides };
  const service = createService({ auth, api, visible: () => false, emit: (...args) => events.push(args) });
  return { service, events };
}
const response = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

test('transport restricts hosts and redirects; maps failures and honors Retry-After', async () => {
  let calls = 0;
  const request = createTransport(async (url, options) => { calls++; assert.equal(options.redirect, 'error'); return response(429, {}, { 'Retry-After': '120' }); });
  for (const url of ['http://api.spotify.com/v1/me', 'https://api.spotify.com.evil.test/me', 'https://user@api.spotify.com/me', 'https://api.spotify.com:444/me']) {
    await assert.rejects(request(url), { code: 'NET' });
  }
  await assert.rejects(request('https://api.spotify.com/v1/me'), { code: 'RATE' });
  await assert.rejects(request('https://api.spotify.com/v1/me/player'), { code: 'RATE' });
  assert.equal(calls, 1);
  for (const [status, code] of [[401, 'AUTH'], [403, 'PREMIUM'], [404, 'NO_DEVICE'], [500, 'NET']]) {
    await assert.rejects(createTransport(async () => response(status, {}))('https://api.spotify.com/v1/me/player'), { code });
  }
  await assert.rejects(createTransport(async () => { throw new Error('secret body'); })('https://api.spotify.com/v1/me'), { message: 'NET' });
});

test('API refreshes exactly once on 401 and retains request parameters', async () => {
  const refreshes = [], requests = [];
  const api = createClient({ accessToken: async (force) => { refreshes.push(force); return force ? 'new' : 'old'; } }, async (url, options) => {
    requests.push({ url, options }); if (requests.length === 1) throw fail('AUTH'); return null;
  });
  await api('/me/player/seek', 'PUT', { position_ms: 250 });
  assert.deepEqual(refreshes, [false, true]);
  assert.equal(requests[1].options.headers.Authorization, 'Bearer new');
  assert.equal(new URL(requests[1].url).searchParams.get('position_ms'), '250');
});

test('login rejects only explicit free product, retaining unknown subscription sessions', async () => {
  for (const profile of [{ product: 'free' }, { display_name: 'Unknown subscription' }, { product: 'premium' }]) {
    let cleared = 0;
    const { service } = fixture(async () => profile, { clear: () => cleared++ });
    await service.login();
    if (profile.product === 'free') {
      assert.equal(service.getStatus().state, 'notPremium');
      assert.equal(cleared, 1);
      assert.deepEqual(await service.control('play'), { ok: false, code: 'PREMIUM' });
      await assert.rejects(service.getDevices(), { code: 'PREMIUM' });
    } else {
      assert.equal(service.getStatus().state, 'ready');
      assert.equal(service.getStatus().name, profile.display_name || '');
      assert.equal(cleared, 0);
    }
    service.stop();
  }
});

test('restored tokens with missing product become ready without deleting tokens', async () => {
  let cleared = 0;
  const { service } = fixture(async () => ({ display_name: 'Restored' }), { load: () => true, clear: () => cleared++ });
  await service.restore();
  assert.deepEqual(service.getStatus(), { state: 'ready', name: 'Restored' });
  assert.equal(cleared, 0);
  service.stop();
});

test('first control PREMIUM sets status once and retains tokens; new login resets flag', async () => {
  let cleared = 0;
  const { service, events } = fixture(async (endpoint) => {
    if (endpoint === '/me') return { display_name: 'Listener' };
    throw fail('PREMIUM');
  }, { clear: () => cleared++ });
  await service.login();
  for (const cmd of ['play', 'pause', 'next']) assert.deepEqual(await service.control(cmd), { ok: false, code: 'PREMIUM' });
  assert.equal(service.getStatus().state, 'notPremium');
  assert.equal(service.getStatus().name, 'Listener');
  assert.equal(events.filter(([name, value]) => name === 'status' && value.state === 'notPremium').length, 1);
  assert.equal(cleared, 0);
  await service.login();
  assert.equal(service.getStatus().state, 'ready');
  await service.control('play');
  assert.equal(events.filter(([name, value]) => name === 'status' && value.state === 'notPremium').length, 2);
  assert.equal(cleared, 0);
  service.logout(); assert.equal(cleared, 1);
  service.stop();
});

test('restricted playlist contents return a cached note without changing subscription status', async () => {
  let reads = 0;
  const { service } = fixture(async (endpoint) => {
    if (endpoint === '/me') return {};
    reads++; throw fail('PREMIUM');
  });
  await service.login();
  const result = { items: [], next: false, note: 'RESTRICTED' };
  assert.deepEqual(await service.getPlaylistTracks('1234567890123456789012'), result);
  assert.deepEqual(await service.getPlaylistTracks('1234567890123456789012'), result);
  assert.equal(reads, 1); assert.equal(service.getStatus().state, 'ready');
  await assert.rejects(service.getPlaylistTracks('liked'), { code: 'PREMIUM' });
  assert.equal(service.getStatus().state, 'ready');
  service.stop();
});

test('Liked Songs uses the first saved page as URI-list playback, honoring shuffle and offsets', async () => {
  const saved = Array.from({ length: 50 }, (_, i) => ({ track: { ...item, uri: `spotify:track:${String(i).padStart(22, '0')}` } }));
  const calls = [];
  const { service } = fixture(async (endpoint, method, query, body) => {
    calls.push({ endpoint, method, query, body });
    if (endpoint === '/me') return {};
    if (endpoint === '/me/playlists') return { items: [] };
    if (endpoint === '/me/tracks') return { items: saved, total: 100, next: 'next-page' };
    return null;
  });
  await service.login();
  const liked = (await service.getPlaylists()).items[0];
  assert.equal(liked.uri, 'spotify:collection:tracks');
  for (const shuffle of [true, false]) {
    calls.length = 0;
    assert.deepEqual(await service.control('playContext', liked.uri, { shuffle, offsetUri: saved[5].track.uri }), { ok: true });
    const play = calls.find((c) => c.endpoint === '/me/player/play');
    assert.equal(play.body.uris.length, 50);
    assert.equal(play.body.uris[0], saved[5].track.uri);
    assert.equal(play.body.context_uri, undefined);
    assert.equal(play.body.offset, undefined);
    assert.ok(calls.some((c) => c.endpoint === '/me/player/shuffle' && c.query.state === shuffle));
    assert.ok(calls.filter((c) => c.endpoint === '/me/tracks').every((c) => c.query.limit === 50 && c.query.offset === 0));
  }
  assert.deepEqual(await service.control('playContext', liked.uri, { offsetUri: URI }), { ok: false, code: 'RESTRICTED' });
  assert.equal(service.getStatus().state, 'ready');
  for (const legacy of ['', 'liked']) assert.deepEqual(await service.control('playContext', legacy), { ok: true });
  service.stop();
});

test('Liked Songs empty library returns EMPTY and never resumes unrelated playback', async () => {
  const calls = [];
  const { service } = fixture(async (endpoint) => {
    calls.push(endpoint);
    return endpoint === '/me' ? {} : { items: [{ track: null }, { track: { ...item, is_local: true } }] };
  });
  await service.login();
  assert.deepEqual(await service.control('playContext', 'spotify:collection:tracks'), { ok: false, code: 'EMPTY' });
  assert.equal(calls.includes('/me/player/play'), false);
  service.stop();
});

test('playback normalization, local interpolation, on-demand caches and new endpoints', async () => {
  const calls = [];
  const { service } = fixture(async (endpoint, method, query, body) => {
    calls.push({ endpoint, method, query, body });
    if (endpoint === '/me') return { product: 'premium', display_name: 'Listener' };
    if (endpoint === '/me/player') return { item, is_playing: true, progress_ms: 100, repeat_state: 'context', device: { id: 'device', supports_volume: true, volume_percent: 42 } };
    if (endpoint === '/me/library/contains') return [true];
    if (endpoint === '/me/player/queue') return { currently_playing: item, queue: [null, item] };
    if (endpoint === '/me/playlists') return { items: [{ id: '1234567890123456789012', uri: CONTEXT, name: 'Playlist', items: { total: 7 } }] };
    if (endpoint.endsWith('/items')) return { items: [{ item }, { item: null }] };
    return null;
  });
  await service.login();
  assert.deepEqual(calls.map((c) => c.endpoint), ['/me']);
  const state = await service.getPlayback();
  assert.equal(state.title, 'Track'); assert.equal(state.liked, true); assert.equal(state.device.canVolume, true);
  const before = calls.length;
  await service.getPlayback(); assert.equal(calls.length, before);
  await service.getQueue(); await service.getQueue();
  assert.equal(calls.filter((c) => c.endpoint === '/me/player/queue').length, 1);
  const playlists = await service.getPlaylists();
  assert.equal(playlists.items[0].id, 'liked'); assert.equal(playlists.items[1].trackCount, 7);
  assert.equal((await service.getPlaylistTracks('1234567890123456789012')).items.length, 1);
  assert.deepEqual(await service.control('like', false), { ok: true });
  assert.ok(calls.some((c) => c.endpoint === '/me/library' && c.method === 'DELETE' && c.query.uris === URI));
  assert.deepEqual(await service.control('playContext', CONTEXT, { shuffle: false, offsetUri: URI }), { ok: true });
  assert.ok(calls.some((c) => c.body?.offset?.uri === URI));
  for (const [cmd, arg, options] of [['seek', NaN], ['volume', 101], ['shuffle', 1], ['repeat', 'smart'], ['addToQueue', 'https://evil.test'], ['transfer', '../bad'], ['playContext', CONTEXT, { bad: true }]]) {
    assert.deepEqual(await service.control(cmd, arg, options), { ok: false, code: 'NET' });
  }
  assert.throws(() => service.getPlaylistTracks('../bad', 0), { code: 'NET' });
  assert.equal(art([{ url: 'https://i.scdn.co.evil.test/a' }]), null);
  service.stop();
});

test('logout prevents a late playback response from repopulating state', async () => {
  let release;
  const { service, events } = fixture(async (endpoint) => {
    if (endpoint === '/me') return { product: 'premium' };
    return new Promise((resolve) => { release = resolve; });
  });
  await service.login();
  const reading = service.getPlayback();
  await Promise.resolve();
  service.logout(); release(null); await reading;
  assert.equal(service.getStatus().state, 'loggedOut');
  assert.equal(events.at(-1)[0], 'status');
  service.stop();
});

function loadAuth(config) {
  const source = fs.readFileSync(path.join(__dirname, 'auth.js'), 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(source, { require: (id) => id === './config' ? config : require(id), module,
    Buffer, URL, URLSearchParams, setTimeout, clearTimeout });
  return module.exports.createAuth;
}
function callback(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => { let body = ''; res.on('data', (data) => { body += data; }); res.on('end', () => resolve({ status: res.statusCode, body })); }).on('error', reject);
  });
}
test('PKCE loopback callback, encrypted persistence, refresh and logout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeni-spotify-test-'));
  const config = { CLIENT_ID: 'a'.repeat(32), REDIRECT_URI: 'http://127.0.0.1:53682/callback', SCOPES: ['user-read-private'] };
  const createAuth = loadAuth(config);
  const calls = [];
  let callbackTask;
  let challenge;
  const auth = createAuth({ app: { getPath: () => dir }, safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value).map((byte) => byte ^ 0xaa),
    decryptString: (value) => Buffer.from(value).map((byte) => byte ^ 0xaa).toString(),
  }, shell: { openExternal: async (url) => {
    const login = new URL(url);
    assert.equal(login.origin, 'https://accounts.spotify.com');
    challenge = login.searchParams.get('code_challenge');
    callbackTask = callback(`${config.REDIRECT_URI}?code=example&state=${login.searchParams.get('state')}`);
  } }, request: async (_url, options) => {
    const params = new URLSearchParams(options.body); calls.push(params);
    if (params.has('code_verifier')) assert.equal(require('node:crypto').createHash('sha256').update(params.get('code_verifier')).digest('base64url'), challenge);
    return { access_token: 'private-access', refresh_token: 'private-refresh', expires_in: 1,
      ...(calls.length === 1 ? { scope: config.SCOPES.join(' ') } : {}) };
  } });
  try {
    await auth.login();
    assert.deepEqual(await callbackTask, { status: 200, body: 'You can close this tab.' });
    const stored = fs.readFileSync(path.join(dir, 'spotify-tokens.bin'));
    assert.equal(stored.includes('private-access'), false);
    assert.equal(auth.rememberDevice('phone-1'), true);
    await Promise.all([auth.accessToken(), auth.accessToken()]);
    assert.equal(calls.filter((p) => p.get('grant_type') === 'refresh_token').length, 1);
    assert.equal(auth.getLastDeviceId(), 'phone-1');
    assert.equal(auth.load(), true); // Refresh without a scope field preserved the grant.
    assert.equal(auth.getPlayerEnabled(), true);
    assert.equal(auth.setPlayerEnabled(false), true);
    assert.equal(auth.setPlayerEnabled('true'), false);
    const preferenceBytes = fs.readFileSync(path.join(dir, 'spotify-preferences.bin'));
    assert.equal(preferenceBytes.includes('builtInPlayer'), false);
    auth.clear(); assert.equal(fs.existsSync(path.join(dir, 'spotify-tokens.bin')), false);
    assert.equal(auth.getPlayerEnabled(), false); // Logout preserves the encrypted preference.
  } finally { auth.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('scope migration requests one re-login, while a complete encrypted grant restores normally', async () => {
  for (const scope of ['streaming', 'user-read-email', 'user-read-private']) assert.ok(require('./config').SCOPES.includes(scope));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeni-spotify-scope-'));
  const file = path.join(dir, 'spotify-tokens.bin');
  const config = { CLIENT_ID: 'a'.repeat(32), SCOPES: ['user-read-private', 'user-read-recently-played'] };
  const encrypt = (value) => Buffer.from(JSON.stringify(value)).map((byte) => byte ^ 0xaa);
  const auth = loadAuth(config)({ app: { getPath: () => dir }, shell: {}, request: async () => assert.fail('unneeded refresh'),
    safeStorage: { isEncryptionAvailable: () => true,
      decryptString: (value) => Buffer.from(value).map((byte) => byte ^ 0xaa).toString(),
      encryptString: (value) => Buffer.from(value).map((byte) => byte ^ 0xaa) } });
  const saved = { access_token: 'private', refresh_token: 'refresh', expiresAt: Date.now() + 3600000 };
  try {
    for (const scopes of [undefined, ['user-read-private']]) {
      fs.writeFileSync(file, encrypt({ ...saved, scopes }));
      assert.throws(() => auth.load(), { code: 'SCOPE' });
      assert.equal(fs.existsSync(file), false); assert.equal(auth.load(), false);
    }
    fs.writeFileSync(file, encrypt({ ...saved, scopes: config.SCOPES }));
    assert.equal(auth.load(), true); assert.equal(await auth.accessToken(), 'private');
  } finally { auth.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('wrong or multibyte callback state fails closed without token exchange', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeni-spotify-state-'));
  const config = { CLIENT_ID: 'a'.repeat(32), REDIRECT_URI: 'http://127.0.0.1:53682/callback', SCOPES: [] };
  let task;
  const auth = loadAuth(config)({ app: { getPath: () => dir }, safeStorage: {},
    shell: { openExternal: async () => { task = callback(`${config.REDIRECT_URI}?code=example&state=${encodeURIComponent('é'.repeat(43))}`); } },
    request: async () => { assert.fail('token exchange must not happen'); } });
  try { await assert.rejects(auth.login(), { code: 'AUTH' }); assert.equal((await task).status, 400); }
  finally { auth.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('polling uses 3/10 seconds, stops while hidden, and restarts immediately', async () => {
  const module = { exports: {} };
  const timers = new Map();
  let sequence = 0;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'service.js'), 'utf8'), {
    require, module, URL, Date,
    setTimeout: (callback, delay) => { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
  });
  let visible = true;
  let reads = 0;
  const service = module.exports.createService({ auth: { login: async () => {}, clear() {}, stop() {} },
    api: async (endpoint) => { if (endpoint === '/me') return { product: 'premium' }; reads++; return null; },
    emit() {}, visible: () => visible });
  const tick = async () => {
    assert.equal(timers.size, 1);
    const [id, timer] = timers.entries().next().value;
    timers.delete(id); await timer.callback();
  };
  await service.login();
  assert.equal([...timers.values()][0].delay, 0);
  await tick(); assert.equal(reads, 1); assert.equal([...timers.values()][0].delay, 10000);
  service.setActive(true); await tick(); assert.equal([...timers.values()][0].delay, 3000);
  visible = false; service.visibilityChanged(); assert.equal(timers.size, 0);
  visible = true; service.visibilityChanged(); assert.equal([...timers.values()][0].delay, 0);
  await tick(); service.setActive(false); assert.equal([...timers.values()][0].delay, 10000);
  service.logout(); assert.equal(timers.size, 0);
  service.stop();
});

test('all player controls use documented verbs and parameters, with a follow-up read', async () => {
  const calls = [];
  const { service } = fixture(async (endpoint, method, query, body) => {
    calls.push({ endpoint, method, query, body });
    return endpoint === '/me' ? { product: 'premium' } : null;
  });
  await service.login();
  for (const [cmd, arg, method, endpoint, query, body] of [
    ['play', undefined, 'PUT', '/me/player/play', {}],
    ['pause', undefined, 'PUT', '/me/player/pause', {}],
    ['next', undefined, 'POST', '/me/player/next', {}],
    ['previous', undefined, 'POST', '/me/player/previous', {}],
    ['seek', 1234, 'PUT', '/me/player/seek', { position_ms: 1234 }],
    ['volume', 73, 'PUT', '/me/player/volume', { volume_percent: 73 }],
    ['shuffle', true, 'PUT', '/me/player/shuffle', { state: true }],
    ['repeat', 'track', 'PUT', '/me/player/repeat', { state: 'track' }],
    ['addToQueue', URI, 'POST', '/me/player/queue', { uri: URI }],
    ['transfer', 'device-1', 'PUT', '/me/player', {}, { device_ids: ['device-1'] }],
  ]) {
    calls.length = 0;
    assert.deepEqual(await service.control(cmd, arg), { ok: true });
    assert.deepEqual(calls[0], { endpoint, method, query: Object.keys(query).length ? query : body ? {} : undefined, body });
    assert.equal(calls[1].endpoint, '/me/player');
  }
  service.stop();
});

test('IPC rejects foreign senders and subframes, validates args, and disposes handlers', async () => {
  const { EventEmitter } = require('node:events');
  const win = new EventEmitter();
  win.webContents = new EventEmitter(); win.webContents.mainFrame = {};
  win.isDestroyed = () => false; win.isVisible = () => false;
  const app = new EventEmitter(), powerMonitor = new EventEmitter(), handlers = new Map();
  const electron = { app, powerMonitor, ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8'), {
    module, require: (id) => {
      if (id === 'electron') return electron;
      if (id === './auth') return { createAuth: () => ({ load: () => false, clear() {}, stop() {} }) };
      return require(id);
    },
  });
  const service = module.exports.register({ getWindow: () => win, send() {} });
  const invoke = (method, event, ...args) => handlers.get(`xeni:spotify:${method}`)(event, ...args);
  const trusted = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  assert.equal((await invoke('getStatus', trusted)).state, 'loggedOut');
  await assert.rejects(invoke('getStatus', { sender: {}, senderFrame: {} }), { code: 'AUTH' });
  await assert.rejects(invoke('getStatus', { sender: win.webContents, senderFrame: {} }), { code: 'AUTH' });
  await assert.rejects(invoke('getStatus', trusted, 'extra'), { code: 'NET' });
  await assert.rejects(invoke('setActive', trusted, 'true'), { code: 'NET' });
  await assert.rejects(invoke('getPlaylistTracks', trusted, '../bad'), { code: 'NET' });
  app.emit('before-quit');
  assert.equal(handlers.size, 0); assert.equal(powerMonitor.eventNames().length, 0);
  service.stop();
});

test('preload exposes only narrow Spotify wrappers and removable data-only listeners', async () => {
  let bridge;
  const listeners = new Map();
  const ipcRenderer = { on: (name, fn) => listeners.set(name, fn), removeListener: (name) => listeners.delete(name),
    invoke: async (...args) => args, send() {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../preload/index.js'), 'utf8'), {
    require: () => ({ ipcRenderer, webUtils: {}, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } } }),
  });
  assert.equal(bridge.spotify.ipcRenderer, undefined);
  const result = await bridge.spotify.control('playContext', CONTEXT, { shuffle: true, offsetUri: URI, unexpected: 'discard' });
  assert.equal(result[0], 'xeni:spotify:control'); assert.equal(result[3].unexpected, undefined);
  const seen = [];
  const unsubscribe = bridge.spotify.onStatus((...args) => seen.push(args));
  listeners.get('xeni:spotify:status')({ sender: 'privileged' }, { state: 'ready' });
  assert.equal(seen[0].length, 1); assert.equal(seen[0][0].state, 'ready');
  unsubscribe(); assert.equal(listeners.has('xeni:spotify:status'), false);
});
