const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { fail } = require('./client');
const uri = 'spotify:track:1234567890123456789012';
const item = { uri, name: 'Phone song', duration_ms: 100000, artists: [{ name: 'Artist' }], album: { name: 'Album', images: [] } };
const phone = { id: 'phone', name: 'Phone', is_active: true };
function fixture() {
  const timers = new Map(), calls = [], emitted = []; let sequence = 0, now = 0, visible = true;
  const state = { data: { item, device: phone, is_playing: true, progress_ms: 0 }, sampled: 0, error: null, sdk: null };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'service.js'), 'utf8'), {
    module, require, Date, URL, console,
    setTimeout: (fn, delay) => { timers.set(++sequence, { fn, due: now + delay }); assert(timers.size <= 1, 'Only one polling wakeup may exist'); return sequence; },
    clearTimeout: id => timers.delete(id),
  });
  const adapter = { isLocalDevice: id => id === 'local', getPlaybackState: () => state.sdk, observePlayback() {} };
  const service = module.exports.createService({ auth: { login: async () => {}, clear() {}, stop() {} }, clock: () => now,
    visible: () => visible, getLocalPlayer: () => adapter, emit: (...args) => emitted.push(args),
    api: async (endpoint, method = 'GET', query, body) => {
      calls.push({ endpoint, method, at: now, query, body });
      if (endpoint === '/me') return {};
      if (endpoint === '/me/library/contains') return [false];
      if (state.error) throw state.error;
      if (endpoint !== '/me/player' || method !== 'GET') return null;
      if (state.readWait) await state.readWait;
      return state.data && { ...state.data, progress_ms: Math.min(state.data.item?.duration_ms || Infinity,
        state.data.progress_ms + (state.data.is_playing ? now - state.sampled : 0)) };
    } });
  return { service, state, calls, timers, emitted,
    delay: () => timers.size ? [...timers.values()][0].due - now : null,
    elapse: ms => { now += ms; },
    set: data => { state.data = data; state.sampled = now; },
    show: value => { visible = value; service.visibilityChanged(); },
    next: async () => { assert.equal(timers.size, 1); const [id, timer] = [...timers][0]; timers.delete(id); now = timer.due; await timer.fn(); },
    sdk: value => { state.sdk = value; service.observeLocalPlayback(value, 'local'); },
  };
}

test('visible remote playing/paused/empty intervals are 3s/10s/30s; hidden windows cancel timers', async () => {
  const f = fixture();
  try {
    await f.service.login(); assert.equal(f.delay(), 0); await f.next(); assert.equal(f.delay(), 3000);
    f.set({ item, device: phone, is_playing: false, progress_ms: 1000 }); await f.next(); assert.equal(f.delay(), 10000);
    f.set(null); await f.next(); assert.equal(f.delay(), 30000);
    f.show(false); assert.equal(f.timers.size, 0);
    f.show(true); assert.equal(f.delay(), 0);
    f.service.logout(); assert.equal(f.timers.size, 0);
  } finally { f.service.stop(); }
});

test('one track-end poll runs at remaining duration plus 600ms and does not repeat for the old track', async () => {
  const f = fixture(); f.set({ item: { ...item, duration_ms: 10000 }, device: phone, is_playing: true, progress_ms: 9000 });
  try {
    await f.service.login(); await f.next(); assert.equal(f.delay(), 1600);
    await f.next(); assert.equal(f.delay(), 3000, 'The track-end deadline is consumed exactly once');
    assert.deepEqual(f.calls.filter(c => c.endpoint === '/me/player').map(c => c.at), [0, 1600]);
    f.set({ item: { ...item, uri: 'spotify:track:abcdefghijklmnopqrstuv', duration_ms: 10000 }, device: phone, is_playing: true, progress_ms: 6500 });
    await f.next(); assert.equal(f.delay(), 1100, 'A new track arms a new end deadline');
  } finally { f.service.stop(); }
});

test('commands schedule 400/1200/2500ms burst through one timer, then normal cadence; replacement/hidden cancels stale bursts', async () => {
  const f = fixture();
  try {
    await f.service.login(); await f.next();
    assert.equal((await f.service.control('volume', 70)).ok, true); assert.equal(f.delay(), 400);
    await f.next(); assert.equal(f.delay(), 800);
    await f.next(); assert.equal(f.delay(), 1300);
    await f.next(); assert.equal(f.delay(), 3000);
    assert.deepEqual(f.calls.filter(c => c.endpoint === '/me/player' && c.method === 'GET').map(c => c.at), [0, 0, 400, 1200, 2500]);
    await f.service.control('volume', 60); await f.next();
    await f.service.control('volume', 50); assert.equal(f.delay(), 400, 'The old burst is replaced');
    f.show(false); assert.equal(f.timers.size, 0); f.show(true); await f.next(); assert.equal(f.delay(), 3000);
    assert.equal((await f.service.control('transfer', 'tv')).ok, true);
    assert.equal(f.delay(), 400, 'Transfers use the same replacement burst');
  } finally { f.service.stop(); }
});

test('connection errors back off 2/4/8/16/30s outside startup, and 429 supersedes end/burst deadlines', async () => {
  const f = fixture();
  try {
    await f.service.login(); await f.next();
    f.state.error = fail('NET', { connection: true });
    for (const delay of [2000, 4000, 8000, 16000, 30000]) { await f.next(); assert.equal(f.delay(), delay); }
    f.state.error = null; await f.next(); assert.equal(f.delay(), 3000);
    f.state.error = fail('RATE', { retryAt: f.calls.at(-1).at + 20000 });
    await f.service.control('volume', 30); assert.equal(f.delay(), 20000);
    f.show(false); f.show(true); assert.equal(f.delay(), 20000, 'Visibility changes cannot bypass Retry-After');
  } finally { f.service.stop(); }
});

test('local SDK metadata updates full playback immediately; only 30s sanity polling, no track-end or command burst', async () => {
  const f = fixture();
  try {
    await f.service.login(); await f.next();
    const sdk = { uri, paused: false, stopped: false, position: 9900, duration: 10000, shuffle: false, repeat: 'off', volume: 0.5,
      track: { ...item, name: 'Actual SDK title', album: { name: 'SDK album', images: [{ url: 'https://i.scdn.co/image/sdk' }] } } };
    f.sdk(sdk); assert.equal(f.delay(), 30000);
    f.elapse(1000); f.sdk({ ...sdk, position: 500 });
    assert.equal(f.delay(), 29000, 'SDK events must not postpone an existing sanity check');
    const pushed = f.emitted.filter(([name]) => name === 'playback').at(-1)[1];
    assert.equal(pushed.title, 'Actual SDK title'); assert.equal(pushed.artUrl, 'https://i.scdn.co/image/sdk'); assert.equal(pushed.device.id, 'local');
    f.set({ item, device: { id: 'local', is_active: true }, is_playing: true, progress_ms: 0 });
    await f.service.control('volume', 40); assert.equal(f.delay(), 30000);
    f.service.setActive(true); assert.equal(f.delay(), 30000);
    f.sdk({ ...sdk, paused: true }); assert.equal(f.delay(), 30000);
    f.sdk({ ...sdk, stopped: true, paused: true, uri: null }); assert.equal(f.delay(), 0, 'Stopped SDK performs one discovery poll for a remote takeover');
  } finally { f.service.stop(); }
});

test('visibility and active-page changes while a poll is in flight never create stacked wakeups or requests', async () => {
  const f = fixture(); let release;
  try {
    await f.service.login();
    f.state.readWait = new Promise(resolve => { release = resolve; });
    const ticking = f.next();
    assert.equal(f.timers.size, 0);
    f.show(false); f.show(true); f.service.setActive(true); f.service.setActive(false);
    assert.equal(f.timers.size, 0, 'No wakeup until the existing request finishes');
    assert.equal(f.calls.filter(c => c.endpoint === '/me/player').length, 1);
    release(); await ticking; f.state.readWait = null;
    assert.equal(f.timers.size, 1); assert.equal(f.delay(), 0);
    await f.next(); assert.equal(f.delay(), 3000);
  } finally { release?.(); f.service.stop(); }
});
