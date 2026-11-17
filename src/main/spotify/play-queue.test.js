const test = require('node:test');
const assert = require('node:assert/strict');
const { createService } = require('./service');
const { createClient, createTransport, fail } = require('./client');
const URI = 'spotify:track:1234567890123456789012';
const CONTEXT = 'spotify:playlist:1234567890123456789012';
const item = { uri: URI, name: 'Phone track', artists: [], album: { images: [] } };
function fixture(handler) {
  const calls = [];
  const service = createService({ auth: { login: async () => {}, stop() {}, clear() {} }, visible: () => false, emit() {},
    api: async (endpoint, method = 'GET', query, body) => {
      calls.push({ endpoint, method, query, body });
      if (endpoint === '/me') return {};
      if (endpoint === '/me/player' && method === 'GET') return { device: { id: 'phone' }, item, is_playing: true };
      if (endpoint === '/me/library/contains') return [false];
      return handler?.(endpoint, method, query, body);
    } });
  return { service, calls };
}

test('playlist shuffle is targeted and awaited before full-context playback; artist contexts remain contexts', async () => {
  for (const kind of ['playlist', 'album', 'artist']) for (const shuffle of [true, false, undefined]) {
    const f = fixture();
    try {
      await f.service.login();
      const context = CONTEXT.replace('playlist', kind);
      const options = { ...(shuffle === undefined ? {} : { shuffle }), ...(kind === 'artist' ? {} : { offsetUri: URI }) };
      assert.equal((await f.service.control('playContext', context, options)).ok, true);
      const writes = f.calls.filter(c => c.method === 'PUT');
      assert.deepEqual(writes.map(c => c.endpoint), shuffle === undefined ? ['/me/player/play'] : ['/me/player/shuffle', '/me/player/play']);
      assert.deepEqual(writes.at(-1).body, { context_uri: context, ...(kind === 'artist' ? {} : { offset: { uri: URI } }) });
      assert(writes.every(c => c.query.device_id === 'phone'));
      if (shuffle !== undefined) assert.equal(writes[0].query.state, shuffle);
      assert.equal(f.calls.some(c => /recently-played|queue|\/items$/.test(c.endpoint)), false);
    } finally { f.service.stop(); }
  }
});

test('failed shuffle never starts playback, and standalone shuffle targets the current device', async () => {
  const f = fixture(endpoint => { if (endpoint.endsWith('/shuffle')) throw fail('PREMIUM', { status: 403 }); });
  try {
    await f.service.login();
    assert.equal((await f.service.control('playContext', CONTEXT, { shuffle: true })).code, 'PREMIUM_REQUIRED');
    assert.equal(f.calls.some(c => c.endpoint.endsWith('/play')), false);
  } finally { f.service.stop(); }
  const g = fixture();
  try {
    await g.service.login(); await g.service.control('shuffle', true);
    assert.deepEqual(g.calls.find(c => c.endpoint.endsWith('/shuffle')).query, { state: true, device_id: 'phone' });
  } finally { g.service.stop(); }
});

test('queue accepts both field names, caches real empty queues and never mistakes a malformed response for empty', async () => {
  for (const field of ['queue', 'items']) for (const entries of [[], [null, item]]) {
    const f = fixture(() => ({ currently_playing: item, [field]: entries }));
    try {
      await f.service.login(); const value = await f.service.getQueue();
      assert.equal(value.current.uri, URI); assert.equal(value.queue.length, entries.length ? 1 : 0);
      assert.deepEqual(await f.service.getQueue(), value);
      assert.equal(f.calls.filter(c => c.endpoint.endsWith('/queue')).length, 1);
    } finally { f.service.stop(); }
  }
  const f = fixture(() => null);
  try { await f.service.login(); assert.equal((await f.service.getQueue()).ok, false); }
  finally { f.service.stop(); }
});

test('queue failures return structured results, not empty arrays, and failures are not cached', async () => {
  for (const [error, code] of [[fail('NET', { detail: 'TypeError/ECONNRESET' }), 'NETWORK'],
    [fail('RATE', { status: 429, reason: 'Rate limited' }), 'RATE_LIMITED'],
    [fail('PREMIUM', { status: 403, reason: 'Premium required' }), 'PREMIUM_REQUIRED']]) {
    const f = fixture(() => { throw error; });
    try {
      await f.service.login(); const value = await f.service.getQueue();
      assert.equal(value.ok, false); assert.equal(value.code, code); assert.equal(typeof value.reason, 'string');
      assert.equal(value.status, error.status ?? null); assert.equal('queue' in value, false);
      await f.service.getQueue(); assert.equal(f.calls.filter(c => c.endpoint.endsWith('/queue')).length, 2);
    } finally { f.service.stop(); }
  }
});

test('late empty queue reads cannot overwrite a newer post-command queue; overlapping reads share a request', async () => {
  let release, reads = 0;
  const f = fixture(endpoint => endpoint.endsWith('/queue') && (++reads === 1
    ? new Promise(resolve => { release = resolve; }) : { currently_playing: item, items: [item] }));
  try {
    await f.service.login(); const old = f.service.getQueue(), overlap = f.service.getQueue();
    assert.equal(reads, 1);
    await f.service.control('volume', 50);
    const fresh = await f.service.getQueue(); assert.equal(fresh.queue.length, 1);
    release({ currently_playing: null, queue: [] });
    assert.deepEqual(await old, fresh); assert.deepEqual(await overlap, fresh);
    assert.deepEqual(await f.service.getQueue(), fresh); assert.equal(reads, 2);
  } finally { release?.({ queue: [] }); f.service.stop(); }
});

test('queue diagnostics report actual HTTP status and field counts; play logs contain only body kind/count', async () => {
  const saved = process.env.XENI_SPOTIFY_DEBUG, log = console.log, lines = [];
  console.log = (...args) => lines.push(args);
  try {
    process.env.XENI_SPOTIFY_DEBUG = '1';
    for (const status of [200, 403]) for (const field of ['queue', 'items']) {
      const transport = createTransport(async () => new Response(JSON.stringify(status === 200
        ? { currently_playing: item, [field]: [item] } : { error: { message: 'Forbidden' } }), { status }));
      try { await transport('https://api.spotify.com/v1/me/player/queue'); } catch { /* inspect diagnostics */ }
      const entry = JSON.parse(lines.filter(([label]) => label === '[xeni] Spotify queue response').at(-1)[1]);
      assert.deepEqual(entry, { status, currentlyPlaying: status === 200, length: status === 200 ? 1 : null });
    }
    const api = createClient({ accessToken: async () => 'secret-token' }, async () => null);
    for (const body of [{ context_uri: CONTEXT }, { uris: [URI] }, undefined]) await api('/me/player/play', 'PUT', { device_id: 'phone' }, body);
    const plays = lines.filter(([label]) => label === '[xeni] Spotify play body').map(([, json]) => JSON.parse(json));
    assert.deepEqual(plays, [{ kind: 'context_uri' }, { kind: 'uris', count: 1 }, { kind: 'resume' }]);
    assert(!JSON.stringify(plays).includes(URI)); assert(!JSON.stringify(lines).includes('secret-token'));
    const before = lines.length; delete process.env.XENI_SPOTIFY_DEBUG;
    await api('/me/player/play', 'PUT', {}, { context_uri: CONTEXT }); assert.equal(lines.length, before);
  } finally { console.log = log; if (saved === undefined) delete process.env.XENI_SPOTIFY_DEBUG; else process.env.XENI_SPOTIFY_DEBUG = saved; }
});
