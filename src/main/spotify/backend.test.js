const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { createTransport, createClient, fail, controlFailure, withCommand } = require('./client');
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

test('control errors preserve HTTP evidence, distinguish Premium/scope/unknown 403s, and stop missing-scope controls', async () => {
  for (const [status, reason, message, expected] of [
    [404, 'NO_ACTIVE_DEVICE', 'No active device found', 'NO_ACTIVE_DEVICE'],
    [403, 'PREMIUM_REQUIRED', 'Premium required', 'PREMIUM_REQUIRED'],
    [403, undefined, 'Insufficient client scope', 'INSUFFICIENT_SCOPE'],
    [403, 'RESTRICTION_VIOLATED', 'Player restriction', 'UNKNOWN'],
    [429, undefined, 'Too many requests', 'RATE_LIMITED'],
    [500, undefined, 'Spotify server failed', 'UNKNOWN'],
  ]) {
    let writes = 0, cleared = 0, ensured = 0;
    const auth = { login: async () => {}, stop() {}, clear: () => cleared++, accessToken: async () => 'private-access' };
    const api = createClient(auth, createTransport(async (url, options) => {
      if (options.method === 'PUT') { writes++; return response(status, { error: { reason, message } }); }
      return response(200, new URL(url).pathname === '/v1/me' ? {} : { device: { id: 'phone', is_active: true }, is_playing: true });
    }));
    const service = createService({ auth, api, visible: () => false, emit() {}, getLocalPlayer: () => ({ ensureDevice: () => ensured++, dispose() {} }) });
    try {
      await service.login();
      assert.deepEqual(await service.control('pause'), { ok: false, code: expected, status, reason: reason || message });
      assert.equal(ensured, 0); assert.equal(cleared, 0);
      assert.equal(service.getStatus().state, expected === 'PREMIUM_REQUIRED' ? 'notPremium' : expected === 'INSUFFICIENT_SCOPE' ? 'needsReauth' : 'ready');
      if (expected === 'INSUFFICIENT_SCOPE') {
        assert.equal((await service.control('play')).code, 'INSUFFICIENT_SCOPE'); assert.equal(writes, 1);
      }
    } finally { service.stop(); }
  }
  assert.deepEqual(controlFailure(fail('NET')), { ok: false, code: 'NETWORK', status: null, reason: 'Could not reach Spotify.' });
});

test('debug logs are opt-in and record command/endpoint/device/status with credentials redacted', async () => {
  const saved = process.env.XENI_SPOTIFY_DEBUG, original = console.log, lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  const api = createClient({ accessToken: async () => 'private-access' }, createTransport(async () => response(403,
    { error: { reason: 'RESTRICTION_VIOLATED', message: `failed private-access code=private-code client_id=${'a'.repeat(32)}` } })));
  try {
    delete process.env.XENI_SPOTIFY_DEBUG;
    await assert.rejects(withCommand('pause', () => api('/me/player/pause', 'PUT', { device_id: 'phone' })));
    assert.equal(lines.length, 0);
    process.env.XENI_SPOTIFY_DEBUG = '1';
    await assert.rejects(withCommand('pause', () => api('/me/player/pause', 'PUT', { device_id: 'phone' })));
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
    assert.equal(entry.command, 'pause'); assert.equal(entry.endpoint, '/me/player/pause'); assert.equal(entry.device_id, 'phone');
    assert.equal(entry.status, 403); assert.equal(entry.reason, 'RESTRICTION_VIOLATED');
    assert(lines.every(line => !/private-access|private-code|aaaaaaaa|Bearer|Authorization/.test(line)));
    const network = createClient({ accessToken: async () => 'private-access' }, createTransport(async () => { throw Error('private-access'); }));
    await assert.rejects(withCommand('play', () => network('/me/player/play', 'PUT', { device_id: 'tv' })));
    assert.equal(JSON.parse(lines[1].slice(lines[1].indexOf('{'))).status, null);
  } finally { console.log = original; if (saved === undefined) delete process.env.XENI_SPOTIFY_DEBUG; else process.env.XENI_SPOTIFY_DEBUG = saved; }
});

test('play and pause explicitly control the current phone, and remote transfer never starts the SDK', async () => {
  const calls = []; let ensured = 0;
  const service = createService({ auth: { login: async () => {}, stop() {} }, emit() {}, visible: () => false,
    getLocalPlayer: () => ({ ensureDevice: () => ensured++, observePlayback() {} }),
    api: async (endpoint, method, query, body) => {
      calls.push({ endpoint, method, query, body });
      return endpoint === '/me' ? {} : endpoint === '/me/player' && method !== 'PUT' ? { device: { id: 'phone', is_active: true }, is_playing: true } : null;
    } });
  try {
    await service.login();
    for (const cmd of ['play', 'pause']) {
      assert.equal((await service.control(cmd)).ok, true);
      assert.deepEqual(calls.find(c => c.endpoint === `/me/player/${cmd}`).query, { device_id: 'phone' });
    }
    assert.equal(calls.some(c => c.body?.device_ids), false);
    assert.equal((await service.control('transfer', 'tv')).ok, true);
    assert.equal(ensured, 0);
  } finally { service.stop(); }
});

test('failed follow-up reads return their structured error instead of hiding an API failure', async () => {
  let reads = 0, writes = 0;
  const { service } = fixture(async (endpoint, method) => {
    if (endpoint === '/me') return {};
    if (method === 'PUT') { writes++; return null; }
    if (++reads === 1) return { device: { id: 'phone' } };
    throw fail('NET', { status: 503, reason: 'Spotify temporarily unavailable' });
  });
  try {
    await service.login();
    assert.deepEqual(await service.control('pause'), { ok: false, code: 'UNKNOWN', status: 503, reason: 'Spotify temporarily unavailable' });
    assert.equal(writes, 1);
  } finally { service.stop(); }
});

test('local transfer waits for ready, preserves playing/paused state and retries registration 404s only three times', async () => {
  for (const playing of [true, false]) {
    let release, entered, puts = 0;
    const ready = new Promise(resolve => { entered = resolve; });
    const order = [], waits = [];
    const local = { ensureDevice: options => { assert.equal(options.explicit, true); order.push('ensure'); entered(); return new Promise(resolve => { release = resolve; }); },
      waitForPlayback: async () => ({ paused: false, stopped: false }), dispose() {} };
    const service = createService({ auth: { login: async () => {}, stop() {} }, emit() {}, visible: () => false,
      getLocalPlayer: () => local, wait: async ms => waits.push(ms),
      api: async (endpoint, method, query, body) => {
        if (endpoint === '/me') return {};
        if (method === 'PUT') {
          order.push('transfer'); puts++;
          assert.deepEqual(body, { device_ids: ['real-sdk-id'], play: playing });
          if (puts <= 3) throw fail('NO_DEVICE', { status: 404, reason: 'NO_ACTIVE_DEVICE' });
          return null;
        }
        return { device: { id: 'phone' }, is_playing: playing };
      } });
    try {
      await service.login(); const command = service.control('transfer', 'xeni-local'); await ready;
      assert.equal(puts, 0); order.push('ready'); release('real-sdk-id');
      assert.equal((await command).ok, true);
      assert.deepEqual(order, ['ensure', 'ready', 'transfer', 'transfer', 'transfer', 'transfer']);
      assert.deepEqual(waits, [250, 500, 1000]);
    } finally { service.stop(); }
  }
});

test('local transfer awaits SDK confirmation for the expected track and keeps the previous device for rollback', async () => {
  let confirm, entered;
  const verifying = new Promise(resolve => { entered = resolve; });
  let actual = { device: { id: 'phone', is_active: true }, is_playing: true, item };
  const writes = [], events = [];
  const adapter = { ensureDevice: async () => 'local', getPlaybackState: () => ({ sequence: 7 }),
    waitForPlayback: options => { assert.equal(options.uri, URI); assert.equal(options.isPlaying, true);
      assert.equal(options.afterSequence, 7); assert.equal(options.timeoutMs, 8000); entered(); return new Promise(resolve => { confirm = resolve; }); }, dispose() {} };
  const service = createService({ auth: { login: async () => {}, stop() {} }, visible: () => false, emit: (...args) => events.push(args),
    getLocalPlayer: () => adapter, api: async (endpoint, method, query, body) => {
      if (endpoint === '/me') return {};
      if (method === 'PUT') { writes.push(body); actual = { device: { id: 'local' }, is_playing: false }; return null; }
      if (endpoint === '/me/library/contains') return [false];
      return actual;
    } });
  try {
    await service.login(); let done = false;
    const pending = service.control('transfer', 'xeni-local').then(result => { done = true; return result; });
    await verifying; assert.equal(done, false); assert.deepEqual(writes, [{ device_ids: ['local'], play: true }]);
    actual = { device: { id: 'local' }, is_playing: true, item };
    confirm({ paused: false, stopped: false, uri: URI, sequence: 8 });
    assert.equal((await pending).ok, true);
    assert.equal(events.filter(([name]) => name === 'playback').at(-1)[1].device.id, 'local');
  } finally { service.stop(); }
});

test('SDK transfer failure rolls back to the previous device/play state and refreshes reality; rollback errors are explicit', async () => {
  for (const playing of [true, false]) for (const rollbackFails of [true, false]) {
    let actual = { device: { id: 'phone' }, is_playing: playing, item }, disposed = 0;
    const writes = [], events = [];
    const service = createService({ auth: { login: async () => {}, stop() {} }, emit: (...args) => events.push(args), visible: () => false,
      getLocalPlayer: () => ({ ensureDevice: async () => 'local', waitForPlayback: async () => {
        throw fail('TRANSFER_FAILED', { detail: 'autoplay_failed: playback requires activation' }); }, dispose: () => { disposed++; } }),
      api: async (endpoint, method, query, body) => {
        if (endpoint === '/me') return {};
        if (endpoint === '/me/library/contains') return [false];
        if (method === 'PUT') {
          writes.push(body);
          if (body.device_ids[0] === 'phone' && rollbackFails) throw fail('NET', { status: 503 });
          actual = body.device_ids[0] === 'phone' ? { device: { id: 'phone' }, is_playing: playing, item }
            : { device: { id: 'local' }, is_playing: false };
          return null;
        }
        return actual;
      } });
    try {
      await service.login(); const result = await service.control('transfer', 'xeni-local');
      assert.equal(result.code, 'TRANSFER_FAILED'); assert.match(result.detail, /autoplay_failed/);
      assert.deepEqual(writes, [{ device_ids: ['local'], play: playing }, { device_ids: ['phone'], play: playing }]);
      assert.equal(disposed, 0);
      const state = events.filter(([name]) => name === 'playback').at(-1)[1];
      assert.equal(state.device.id, rollbackFails ? 'local' : 'phone'); assert.equal(state.isPlaying, rollbackFails ? false : playing);
      if (rollbackFails) {
        assert.match(result.detail, /Rollback failed/);
        // The next read must not retain the empty snapshot from the failed transfer.
        actual = { device: { id: 'phone' }, is_playing: true, item };
        assert.equal((await service.getPlayback()).device.id, 'phone');
      } else assert.match(result.reason, /previous device/);
    } finally { service.stop(); }
  }
});

test('SDK verification timeout is bounded to eight seconds and rolls back', async () => {
  const timers = new Map(), writes = []; let seq = 0;
  const service = createService({ auth: { login: async () => {}, stop() {} }, emit() {}, visible: () => false,
    playerTimers: { setTimeout: (fn, ms) => { timers.set(++seq, { fn, ms }); return seq; }, clearTimeout: id => timers.delete(id) },
    getLocalPlayer: () => ({ ensureDevice: async () => 'local', waitForPlayback: () => new Promise(() => {}), dispose() {} }),
    api: async (endpoint, method, query, body) => {
      if (endpoint === '/me') return {};
      if (method === 'PUT') { writes.push(body); return null; }
      if (endpoint === '/me/library/contains') return [false];
      return { device: { id: 'phone' }, is_playing: true, item };
    } });
  try {
    await service.login(); const pending = service.control('transfer', 'xeni-local');
    while (![...timers.values()].some(timer => timer.ms === 8000)) await new Promise(setImmediate);
    [...timers.values()].find(timer => timer.ms === 8000).fn();
    const result = await pending;
    assert.equal(result.code, 'TRANSFER_FAILED'); assert.match(result.detail, /8 seconds/);
    assert.equal(writes.at(-1).device_ids[0], 'phone'); assert.equal(timers.size, 0);
  } finally { service.stop(); }
});

test('failed play invalidates a cached empty snapshot and immediately reads the phone reality', async () => {
  let actual = null;
  const events = [];
  const service = createService({ auth: { login: async () => {}, stop() {} }, visible: () => false, emit: (...args) => events.push(args),
    api: async (endpoint, method) => {
      if (endpoint === '/me') return {};
      if (endpoint === '/me/library/contains') return [false];
      if (method === 'PUT') throw fail('NET', { status: 503, reason: 'Temporary command failure' });
      return actual;
    } });
  try {
    await service.login(); assert.equal((await service.getPlayback()).uri, '');
    actual = { device: { id: 'phone' }, is_playing: true, item };
    assert.equal((await service.control('play')).ok, false);
    const pushed = events.filter(([name]) => name === 'playback').at(-1)[1];
    assert.equal(pushed.device.id, 'phone'); assert.equal(pushed.isPlaying, true); assert.equal(pushed.uri, URI);
    assert.equal((await service.getPlayback()).device.id, 'phone');
  } finally { service.stop(); }
});

test('logout during local verification cancels rollback and further playback reads', async () => {
  let entered, rejectConfirmation;
  const waiting = new Promise(resolve => { entered = resolve; });
  const writes = [];
  const service = createService({ auth: { login: async () => {}, clear() {}, stop() {} }, visible: () => false, emit() {},
    getLocalPlayer: () => ({ ensureDevice: async () => 'local', waitForPlayback: () => { entered(); return new Promise((_, reject) => { rejectConfirmation = reject; }); }, dispose() {} }),
    api: async (endpoint, method, query, body) => {
      if (endpoint === '/me') return {};
      if (method === 'PUT') { writes.push(body); return null; }
      return { device: { id: 'phone' }, is_playing: true, item };
    } });
  try {
    await service.login(); const command = service.control('transfer', 'xeni-local'); await waiting;
    service.logout(); rejectConfirmation(fail('TRANSFER_FAILED', { detail: 'SDK disconnected.' }));
    assert.equal((await command).ok, false);
    assert.deepEqual(writes, [{ device_ids: ['local'], play: true }]);
    assert.equal(service.getStatus().state, 'loggedOut');
  } finally { service.stop(); }
});

test('local startup timeout/unavailability is explicit, and exhausted registration retries retain the HTTP failure', async () => {
  let timeout, disposed = 0, puts = 0;
  const local = { ensureDevice: () => new Promise(() => {}), dispose: () => { disposed++; } };
  const service = createService({ auth: { login: async () => {}, stop() {} }, emit() {}, visible: () => false,
    getLocalPlayer: () => local, playerTimers: { setTimeout: (fn, ms) => { assert.equal(ms, 10000); timeout = fn; return 1; }, clearTimeout() {} },
    api: async (endpoint, method) => { if (method === 'PUT') puts++; return null; } });
  try {
    await service.login(); const command = service.control('transfer', 'xeni-local');
    while (!timeout) await new Promise(setImmediate);
    timeout(); const result = await command;
    assert.equal(result.code, 'BUILTIN_PLAYER_UNAVAILABLE'); assert.match(result.reason, /10 seconds/); assert.equal(result.status, null);
    assert.equal(disposed, 1); assert.equal(puts, 0);
  } finally { service.stop(); }
  for (const failStartup of [true, false]) {
    let attempts = 0;
    const f = createService({ auth: { login: async () => {}, stop() {} }, emit() {}, visible: () => false, wait: async () => {},
      getLocalPlayer: () => ({ ensureDevice: async () => { if (failStartup) throw fail('PLAYER_UNAVAILABLE'); return 'local'; }, dispose() {} }),
      api: async (endpoint, method) => { if (method === 'PUT') { attempts++; throw fail('NO_DEVICE', { status: 404, reason: 'NO_ACTIVE_DEVICE' }); } return null; } });
    try {
      await f.login(); const result = await f.control('transfer', 'xeni-local');
      assert.equal(result.code, failStartup ? 'BUILTIN_PLAYER_UNAVAILABLE' : 'NO_ACTIVE_DEVICE');
      assert.equal(attempts, failStartup ? 0 : 4);
    } finally { f.stop(); }
  }
});

test('smartPlay with no advertised devices waits for the SDK and preserves false in its transfer', async () => {
  let ensured = 0, transfers = 0;
  const waits = [];
  const service = createService({ auth: { login: async () => {}, stop() {} }, emit() {}, visible: () => false,
    getLocalPlayer: () => ({ ensureDevice: async () => { ensured++; return 'local'; }, observePlayback() {}, dispose() {} }),
    wait: async ms => waits.push(ms), api: async (endpoint, method, query, body) => {
      if (endpoint === '/me') return {};
      if (endpoint === '/me/player/devices') return { devices: [] };
      if (method === 'PUT') {
        assert.equal(ensured, 1); assert.deepEqual(body, { device_ids: ['local'], play: false });
        if (++transfers === 1) throw fail('NO_DEVICE', { status: 404, reason: 'NO_ACTIVE_DEVICE' });
        return null;
      }
      return transfers >= 2 ? { device: { id: 'local', name: 'Xeni' }, is_playing: true } : null;
    } });
  try {
    await service.login(); assert.equal((await service.control('smartPlay')).ok, true);
    assert.equal(ensured, 1); assert.equal(transfers, 2); assert.deepEqual(waits, [250, 350]);
  } finally { service.stop(); }
});

test('local recent-track resume uses saved position and the matching context offset; artist contexts use explicit track URIs', async () => {
  for (const context of [CONTEXT, CONTEXT.replace('playlist', 'album'), CONTEXT.replace('playlist', 'artist'), null]) {
    const writes = [];
    // The production adapter identifies by the actual current SDK ID, never its name.
    const localService = createService({ auth: { login: async () => {}, stop() {}, getLastPlayback: () => ({ uri: URI, positionMs: 12345, durationMs: 60000, ts: 100 }) },
      visible: () => false, emit() {}, getLocalPlayer: () => ({ isLocalDevice: id => id === 'local' }),
      api: async (endpoint, method, query, body) => {
        if (endpoint === '/me') return {};
        if (endpoint === '/me/player/devices') return { devices: [{ id: 'local', is_active: true }] };
        if (endpoint === '/me/player/recently-played') return { items: [{ track: { uri: URI }, context: context ? { uri: context } : null }] };
        if (method === 'PUT') { writes.push(body); return null; }
        return { device: { id: 'local', is_active: true }, is_playing: false };
      } });
    try {
      await localService.login(); assert.equal((await localService.control('smartPlay')).ok, true);
      assert.deepEqual(writes[0], { ...(context && !context.includes(':artist:') ? { context_uri: context, offset: { uri: URI } } : { uris: [URI] }), position_ms: 12345 });
      assert.equal((await localService.getPlayback()).device.id, 'local');
    } finally { localService.stop(); }
  }
});

test('latest paused SDK position wins over an older persisted position and is clamped below duration', async () => {
  let play;
  const service = createService({ auth: { login: async () => {}, stop() {}, getLastPlayback: () => ({ uri: URI, positionMs: 10, ts: 1 }) },
    visible: () => false, emit() {}, getLocalPlayer: () => ({ isLocalDevice: () => true,
      getPlaybackState: () => ({ uri: URI, position: 9000, duration: 5000, observedAt: 2, paused: true, isPlaying: false }) }),
    api: async (endpoint, method, query, body) => {
      if (endpoint === '/me') return {};
      if (endpoint === '/me/player/devices') return { devices: [{ id: 'local' }] };
      if (endpoint === '/me/player/recently-played') return { items: [{ track: { uri: URI } }] };
      if (method === 'PUT') { play = body; return null; }
      return { device: { id: 'local', is_active: true }, is_playing: false };
    } });
  try {
    await service.login();
    for (const cmd of ['smartPlay', 'play']) {
      assert.equal((await service.control(cmd)).ok, true);
      assert.deepEqual(play, { uris: [URI], position_ms: 4999 });
    }
  } finally { service.stop(); }
});

test('resuming an intact local context sends its paused SDK position without resetting the queue or transferring', async () => {
  for (const cmd of ['play', 'smartPlay']) {
    const writes = [];
    const service = createService({ auth: { login: async () => {}, stop() {} }, visible: () => false, emit() {},
      getLocalPlayer: () => ({ isLocalDevice: id => id === 'local',
        getPlaybackState: () => ({ uri: URI, paused: true, position: 29000, duration: 60000 }) }),
      api: async (endpoint, method, query, body) => {
        if (endpoint === '/me') return {};
        if (endpoint === '/me/player/devices') return { devices: [{ id: 'local' }] };
        if (endpoint === '/me/library/contains') return [false];
        if (method === 'PUT') { writes.push({ endpoint, query, body }); return null; }
        return { device: { id: 'local', is_active: true }, is_playing: false, progress_ms: 27000, item: { ...item, duration_ms: 60000 }, context: { uri: CONTEXT } };
      } });
    try {
      await service.login(); assert.equal((await service.control(cmd)).ok, true);
      assert.deepEqual(writes, [{ endpoint: '/me/player/play', query: { device_id: 'local' }, body: { position_ms: 29000 } }]);
    } finally { service.stop(); }
  }
});

test('a paused local SDK track takes precedence when recently-played history still names the previous track', async () => {
  const nextUri = 'spotify:track:abcdefghijklmnopqrstuv'; let body;
  const service = createService({ auth: { login: async () => {}, stop() {} }, visible: () => false, emit() {},
    getLocalPlayer: () => ({ isLocalDevice: () => true,
      getPlaybackState: () => ({ uri: nextUri, paused: true, stopped: false, position: 17000, duration: 60000, observedAt: Date.now() }) }),
    api: async (endpoint, method, query, data) => {
      if (endpoint === '/me') return {};
      if (endpoint === '/me/player/devices') return { devices: [{ id: 'local' }] };
      if (endpoint === '/me/player/recently-played') return { items: [{ track: { uri: URI } }] };
      if (method === 'PUT') { body = data; return null; }
      return { device: { id: 'local', is_active: true }, is_playing: false };
    } });
  try {
    await service.login(); assert.equal((await service.control('play')).ok, true);
    assert.deepEqual(body, { uris: [nextUri], position_ms: 17000 });
  } finally { service.stop(); }
});

test('Web API errors during SDK startup retain status/reason and missing-scope status', async () => {
  const service = createService({ auth: { login: async () => {}, stop() {} }, emit() {}, visible: () => false,
    getLocalPlayer: () => ({ ensureDevice: async () => { throw fail('SCOPE', { status: 403, reason: 'Insufficient client scope' }); }, dispose() {} }),
    api: async () => null });
  try {
    await service.login();
    assert.deepEqual(await service.control('transfer', 'xeni-local'), { ok: false, code: 'INSUFFICIENT_SCOPE', status: 403, reason: 'Insufficient client scope' });
    assert.equal(service.getStatus().state, 'needsReauth');
  } finally { service.stop(); }
});

test('a partial OAuth grant is encrypted and retained, reports needsReauth, and cannot issue controls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeni-spotify-grant-'));
  const config = { CLIENT_ID: 'a'.repeat(32), REDIRECT_URI: 'http://127.0.0.1:53682/callback', SCOPES: ['user-read-private', 'user-modify-playback-state'] };
  const storage = { isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(value).map(byte => byte ^ 0xaa),
    decryptString: value => Buffer.from(value).map(byte => byte ^ 0xaa).toString() };
  let callbackTask, apiCalls = 0;
  const auth = loadAuth(config)({ app: { getPath: () => dir }, safeStorage: storage,
    shell: { openExternal: async url => { const state = new URL(url).searchParams.get('state');
      callbackTask = callback(`${config.REDIRECT_URI}?code=example&state=${state}`); } },
    request: async () => ({ access_token: 'private', refresh_token: 'refresh', expires_in: 3600, scope: 'user-read-private' }) });
  const service = createService({ auth, api: async () => { apiCalls++; }, visible: () => false, emit() {} });
  try {
    assert.equal((await service.login()).state, 'needsReauth'); await callbackTask;
    const encrypted = fs.readFileSync(path.join(dir, 'spotify-tokens.bin'));
    assert.equal(encrypted.includes('private'), false);
    assert.deepEqual(JSON.parse(storage.decryptString(encrypted)).scopes, ['user-read-private']);
    assert.equal((await service.control('pause')).code, 'INSUFFICIENT_SCOPE');
    assert.equal(apiCalls, 0); assert.throws(() => auth.load(), { code: 'SCOPE' });
  } finally { service.stop(); auth.clear(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('transport restricts hosts and redirects; maps failures and honors Retry-After', async () => {
  let calls = 0;
  const request = createTransport(async (url, options) => { calls++; assert.equal(options.redirect, 'error'); return response(429, {}, { 'Retry-After': '120' }); });
  for (const url of ['http://api.spotify.com/v1/me', 'https://api.spotify.com.evil.test/me', 'https://user@api.spotify.com/me', 'https://api.spotify.com:444/me']) {
    await assert.rejects(request(url), { code: 'NET' });
  }
  await assert.rejects(request('https://api.spotify.com/v1/me'), { code: 'RATE' });
  await assert.rejects(request('https://api.spotify.com/v1/me/player'), { code: 'RATE' });
  assert.equal(calls, 1);
  for (const [status, code] of [[401, 'AUTH'], [403, 'NET'], [404, 'NO_DEVICE'], [500, 'NET']]) {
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
      assert.deepEqual(await service.control('play'), controlFailure(fail('PREMIUM')));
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
  for (const cmd of ['play', 'pause', 'next']) assert.deepEqual(await service.control(cmd), controlFailure(fail('PREMIUM')));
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
  assert.deepEqual(await service.control('playContext', liked.uri, { offsetUri: URI }), controlFailure(fail('RESTRICTED')));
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
  assert.deepEqual(await service.control('playContext', 'spotify:collection:tracks'), controlFailure(fail('EMPTY')));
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
  assert.equal(state.title, 'Track'); assert.equal(state.liked, true); assert.equal(state.device.canVolume, true); assert.equal(state.device.id, 'device');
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
    assert.deepEqual(await service.control(cmd, arg, options), controlFailure(fail('INVALID', { reason: 'Invalid Spotify command arguments.' })));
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
    assert.equal(auth.rememberPlayback({ uri: URI, positionMs: 12345, durationMs: 60000, contextUri: CONTEXT, ts: Date.now(), isPlaying: false }), true);
    await Promise.all([auth.accessToken(), auth.accessToken()]);
    assert.equal(calls.filter((p) => p.get('grant_type') === 'refresh_token').length, 1);
    assert.equal(auth.getLastDeviceId(), 'phone-1');
    assert.equal(auth.getLastPlayback().positionMs, 12345);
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
      assert.equal(fs.existsSync(file), true); assert.throws(() => auth.load(), { code: 'SCOPE' });
      await assert.rejects(auth.accessToken(), { code: 'SCOPE' });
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
    return endpoint === '/me' ? { product: 'premium' } : endpoint === '/me/player' && method !== 'PUT' ? { device: { id: 'phone' }, is_playing: false } : null;
  });
  await service.login();
  for (const [cmd, arg, method, endpoint, query, body] of [
    ['play', undefined, 'PUT', '/me/player/play', { device_id: 'phone' }],
    ['pause', undefined, 'PUT', '/me/player/pause', { device_id: 'phone' }],
    ['next', undefined, 'POST', '/me/player/next', {}],
    ['previous', undefined, 'POST', '/me/player/previous', {}],
    ['seek', 1234, 'PUT', '/me/player/seek', { position_ms: 1234 }],
    ['volume', 73, 'PUT', '/me/player/volume', { volume_percent: 73 }],
    ['shuffle', true, 'PUT', '/me/player/shuffle', { state: true }],
    ['repeat', 'track', 'PUT', '/me/player/repeat', { state: 'track' }],
    ['addToQueue', URI, 'POST', '/me/player/queue', { uri: URI }],
    ['transfer', 'device-1', 'PUT', '/me/player', {}, { device_ids: ['device-1'], play: false }],
  ]) {
    calls.length = 0;
    assert.deepEqual(await service.control(cmd, arg), { ok: true });
    const write = calls.findIndex(call => call.method === method && call.endpoint === endpoint);
    assert.deepEqual(calls[write], { endpoint, method, query: Object.keys(query).length ? query : body ? {} : undefined, body });
    assert.equal(calls[write + 1].endpoint, '/me/player');
  }
  service.stop();
});

test('IPC rejects foreign senders and subframes, validates args, and disposes handlers', async () => {
  const { EventEmitter } = require('node:events');
  const win = new EventEmitter();
  win.webContents = new EventEmitter(); win.webContents.mainFrame = {};
  win.isDestroyed = () => false; win.isVisible = () => false;
  const app = new EventEmitter(), powerMonitor = new EventEmitter(), handlers = new Map();
  let transportOptions;
  const electron = { app, powerMonitor, net: { fetch() { assert.equal(this, electron.net); return 'chromium'; } },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8'), {
    module, require: (id) => {
      if (id === 'electron') return electron;
      if (id === './client') return { ...require('./client'), createTransport: (fetcher, options) => {
        transportOptions = options; return createTransport(fetcher, options);
      } };
      if (id === './auth') return { createAuth: () => ({ load: () => false, clear() {}, stop() {} }) };
      return require(id);
    },
  });
  const service = module.exports.register({ getWindow: () => win, send() {} });
  assert.equal(transportOptions.apiTransport, 'electron.net.fetch');
  assert.equal(transportOptions.apiFetch(), 'chromium');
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
