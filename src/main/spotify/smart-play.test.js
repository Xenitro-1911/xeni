const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createService } = require('./service');
const { fail } = require('./client');
const { registerLocalPlayer, getLocalPlayer, disposeLocalPlayer } = require('./local-player');
const URI = 'spotify:track:1234567890123456789012';
const CONTEXT = 'spotify:playlist:1234567890123456789012';
const phone = { id: 'phone', name: 'My phone', type: 'Smartphone', is_active: true };
function setup(handler, options = {}) {
  const calls = [], remembered = [];
  let lastId = options.lastId || null;
  const service = createService({
    auth: { login: async () => {}, clear() {}, stop() {}, load: () => false,
      getLastDeviceId: () => lastId, rememberDevice: (id) => { remembered.push(id); lastId = id; } },
    api: async (endpoint, method = 'GET', query = {}, body) => {
      calls.push({ endpoint, method, query, body });
      return endpoint === '/me' ? {} : handler(endpoint, method, query, body);
    }, emit() {}, visible: () => false, wait: async () => {}, ...options,
  });
  return { service, calls, remembered };
}
test('smartPlay leaves playing devices alone and resumes paused devices explicitly', async () => {
  for (const playing of [true, false]) {
    const f = setup(async () => ({ device: phone, is_playing: playing, item: { uri: URI } }));
    await f.service.login();
    assert.deepEqual(await f.service.control('smartPlay'), { ok: true, deviceName: 'My phone' });
    const writes = f.calls.filter((c) => c.method !== 'GET');
    assert.equal(writes.length, playing ? 0 : 1);
    if (!playing) assert.deepEqual(writes[0], { endpoint: '/me/player/play', method: 'PUT', query: { device_id: 'phone' }, body: undefined });
    assert.ok(f.remembered.includes('phone')); f.service.stop();
  }
});
test('smartPlay prefers the remembered online device, then non-computer, then available computer', async () => {
  for (const [lastId, devices, selected] of [
    ['computer', [{ id: 'computer', type: 'Computer' }, phone], 'computer'],
    ['offline', [{ id: 'computer', type: 'Computer' }, phone], 'phone'],
    [null, [{ id: 'computer', type: 'Computer' }], 'computer'],
  ]) {
    let target;
    const f = setup(async (endpoint, method, _query, body) => {
      if (method === 'PUT') { target = body.device_ids[0]; return null; }
      if (endpoint === '/me/player/devices') return { devices: devices.map((d) => ({ ...d, is_active: false })) };
      if (endpoint === '/me/player') return target ? { device: { id: target, name: 'Chosen', is_active: true }, is_playing: true } : null;
      return null;
    }, { lastId });
    await f.service.login();
    assert.equal((await f.service.control('smartPlay')).ok, true);
    assert.deepEqual(f.calls.find((c) => c.method === 'PUT').body, { device_ids: [selected], play: true });
    f.service.stop();
  }
});
test('idle transfers use recent context or track, with explicit device targeting', async () => {
  for (const context of [CONTEXT, CONTEXT.replace('playlist', 'album'), CONTEXT.replace('playlist', 'artist'), null]) {
    let transferred = false;
    const f = setup(async (endpoint, method) => {
      if (endpoint === '/me/player/devices') return { devices: [phone] };
      if (endpoint === '/me/player' && method === 'PUT') { transferred = true; return null; }
      if (endpoint === '/me/player') return transferred ? { device: phone, is_playing: false } : null;
      if (endpoint === '/me/player/recently-played') return { items: [{ context: context ? { uri: context } : null, track: { uri: URI } }] };
      return null;
    });
    await f.service.login(); assert.equal((await f.service.control('smartPlay')).ok, true);
    const history = f.calls.find((c) => c.endpoint.endsWith('recently-played'));
    assert.deepEqual(history.query, { limit: 1 });
    const play = f.calls.find((c) => c.endpoint === '/me/player/play');
    assert.deepEqual(play.query, { device_id: 'phone' });
    assert.deepEqual(play.body, context ? { context_uri: context } : { uris: [URI] }); f.service.stop();
  }
});
test('active idle devices seed history, empty history returns EMPTY, and absent devices return NO_DEVICE', async () => {
  const empty = setup(async (endpoint) => endpoint === '/me/player' ? { device: phone } : { items: [] });
  await empty.service.login(); assert.deepEqual(await empty.service.control('smartPlay'), { ok: false, code: 'EMPTY' }); empty.service.stop();
  const missing = setup(async () => null);
  await missing.service.login(); assert.deepEqual(await missing.service.control('smartPlay'), { ok: false, code: 'NO_DEVICE' });
  assert.equal(missing.calls.some((c) => c.method === 'PUT'), false); missing.service.stop();
});
test('a registered adapter is used only when no device exists, and adapter ids are validated', async () => {
  for (const id of ['local-player', 'https://invalid.example/device']) {
    let ensured = 0, transferred = false;
    const f = setup(async (endpoint, method) => {
      if (method === 'PUT') { transferred = true; return null; }
      if (endpoint === '/me/player') return transferred ? { device: { id, name: 'Local' }, is_playing: true } : null;
      return endpoint === '/me/player/devices' ? { devices: [] } : null;
    }, { getLocalPlayer: () => ({ ensureDevice: async () => { ensured++; return id; }, dispose() {} }) });
    await f.service.login(); const result = await f.service.control('smartPlay');
    assert.equal(result.ok, id === 'local-player'); assert.equal(ensured, 1);
    if (id !== 'local-player') { assert.equal(result.code, 'NO_DEVICE'); assert.equal(transferred, false); }
    f.service.stop();
  }
});
test('adapter registration never starts playback and disposal is idempotent', async () => {
  let ensured = 0, disposed = 0;
  const adapter = { ensureDevice: () => { ensured++; }, dispose: () => { disposed++; } };
  assert.throws(() => registerLocalPlayer({}));
  const unregister = registerLocalPlayer(adapter);
  assert.equal(getLocalPlayer(), adapter); assert.equal(ensured, 0);
  assert.throws(() => registerLocalPlayer(adapter));
  await disposeLocalPlayer(); await unregister(); assert.equal(disposed, 1); assert.equal(getLocalPlayer(), null);
});
test('logout during device creation cancels subsequent transfers', async () => {
  let release, entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const f = setup(async (endpoint) => endpoint === '/me/player/devices' ? { devices: [] } : null, { getLocalPlayer: () => ({ ensureDevice: () => { entered(); return new Promise((resolve) => { release = resolve; }); }, dispose() {} }) });
  await f.service.login(); const command = f.service.control('smartPlay'); await started;
  f.service.logout(); release('local-player');
  assert.deepEqual(await command, { ok: false, code: 'AUTH' });
  assert.equal(f.calls.some((c) => c.method === 'PUT'), false); assert.equal(f.service.getStatus().state, 'loggedOut'); f.service.stop();
});

function startup(handler) {
  const timers = new Map(), calls = [];
  let now = 0, seq = 0, shown = true, cleared = 0;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'service.js'), 'utf8'), {
    module, require, URL, Date,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; }, clearTimeout: (id) => timers.delete(id),
  });
  const service = module.exports.createService({ auth: { load: () => true, clear: () => cleared++, stop() {} },
    api: async (endpoint) => { calls.push(endpoint); return handler(endpoint); }, visible: () => shown, clock: () => now, emit() {} });
  return { service, timers, calls, get cleared() { return cleared; },
    show: (value) => { shown = value; service.visibilityChanged(); },
    tick: async () => { assert.equal(timers.size, 1); const [id, timer] = timers.entries().next().value; timers.delete(id); now += timer.ms; await timer.fn(); },
    delay: () => timers.values().next().value?.ms };
}
test('startup begins visible playback immediately, retries 2/4/8/16/30 seconds, then returns to adaptive polling', async () => {
  let errors = 6;
  const f = startup(async (endpoint) => { if (endpoint === '/me') return {}; if (errors-- > 0) throw fail('NET'); return null; });
  await f.service.restore(); assert.equal(f.calls[0], '/me/player'); assert.equal(f.delay(), 0);
  await f.tick();
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) { assert.equal(f.delay(), delay); await f.tick(); }
  assert.equal(f.delay(), 10000); assert.equal(f.cleared, 0);
  f.service.setActive(true); await f.tick(); assert.equal(f.delay(), 3000); f.service.stop();
});
test('startup retry preserves tokens across offline profile, pauses hidden, and honors Retry-After', async () => {
  let profiles = 0, players = 0;
  const f = startup(async (endpoint) => {
    if (endpoint === '/me') { if (profiles++ === 0) throw fail('NET'); return {}; }
    if (players++ === 1) throw Object.assign(fail('RATE'), { retryAt: 47000 });
    return null;
  });
  await f.service.restore(); assert.equal(f.delay(), 2000); assert.equal(f.cleared, 0);
  f.show(false); assert.equal(f.timers.size, 0); const before = f.calls.length;
  f.service.setActive(true); assert.equal(f.calls.length, before);
  f.show(true); assert.equal(f.delay(), 2000); await f.tick(); assert.equal(f.delay(), 45000);
  await f.tick(); assert.equal(f.delay(), 3000); f.service.stop();
});
test('scope migration sets the exact loggedOut prompt without a startup API call', async () => {
  const f = setup(async () => assert.fail('API must not run'), { auth: { load: () => { throw fail('SCOPE'); }, clear() {}, stop() {} } });
  await f.service.restore(); assert.deepEqual(f.service.getStatus(), { state: 'loggedOut', message: 'Spotify needs a new permission. Log in again.' }); f.service.stop();
});

test('a hidden startup begins playback pickup on show even while the profile is still pending', async () => {
  let release;
  const f = startup(async (endpoint) => endpoint === '/me' ? new Promise((resolve) => { release = resolve; }) : null);
  f.show(false);
  const restoring = f.service.restore();
  assert.equal(f.calls.includes('/me/player'), false);
  f.show(true);
  assert.equal(f.calls.filter((endpoint) => endpoint === '/me/player').length, 1);
  release({}); await restoring; assert.equal(f.delay(), 0);
  await f.tick(); assert.equal(f.calls.filter((endpoint) => endpoint === '/me/player').length, 1);
  f.service.stop();
});
