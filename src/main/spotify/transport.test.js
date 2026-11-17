const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createTransport, controlFailure } = require('./client');

const reset = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET', message: 'socket closed' } });
const ok = () => new Response(null, { status: 204 });
test('every 2xx API write succeeds without reading or parsing its optional body; GET/OAuth still parse JSON', async () => {
  for (const method of ['PUT', 'POST', 'DELETE']) {
    for (const status of [200, 201, 202, 204, 206, 299]) {
      for (const raw of ['', 'garbage', '{broken', '{"ignored":true}']) {
        let reads = 0;
        const request = createTransport(async () => ({ status, ok: true, text: async () => { reads++; return raw; },
          body: { cancel: () => Promise.reject(Error('cleanup must not change success')) } }));
        assert.equal(await request('https://api.spotify.com/v1/me/player/pause', { method }), null);
        assert.equal(reads, 0, `${method} ${status}`);
      }
    }
  }
  const valid = createTransport(async () => new Response('{"device":{"id":"phone"}}', { status: 200 }));
  assert.deepEqual(await valid('https://api.spotify.com/v1/me/player'), { device: { id: 'phone' } });
  const invalid = createTransport(async () => new Response('garbage', { status: 200 }));
  await assert.rejects(invalid('https://api.spotify.com/v1/me/player'), { status: 200 });
  await assert.rejects(invalid('https://accounts.spotify.com/api/token', { method: 'POST', body: 'grant_type=refresh_token' }), { status: 200 });
});
function timing() {
  const timers = new Map(), waits = []; let id = 0;
  return { timers, waits, options: { timers: { setTimeout: (fn, ms) => { assert.equal(ms, 10000); timers.set(++id, fn); return id; },
    clearTimeout: key => timers.delete(key) }, wait: async ms => waits.push(ms) } };
}

test('connection retry is exactly once and limited to all GETs and the listed player PUTs', async () => {
  for (const [method, endpoint, retry] of [
    ...['/me/player', '/me/player/devices', '/me/player/queue', '/me/playlists'].map(endpoint => ['GET', endpoint, true]),
    ...['', '/play', '/pause', '/seek', '/volume', '/shuffle', '/repeat'].map(suffix => ['PUT', `/me/player${suffix}`, true]),
    ['POST', '/me/player/next', false], ['POST', '/me/player/previous', false], ['POST', '/me/player/queue', false],
    ['PUT', '/me/library', false], ['DELETE', '/me/library', false],
  ]) {
    let calls = 0; const t = timing();
    const request = createTransport(async () => { calls++; throw reset(); }, t.options);
    await assert.rejects(request(`https://api.spotify.com/v1${endpoint}`, { method }), e => {
      assert.deepEqual(controlFailure(e), { ok: false, code: 'NETWORK', status: null, reason: 'Could not reach Spotify.', detail: 'TypeError/ECONNRESET' });
      return true;
    });
    assert.equal(calls, retry ? 2 : 1, `${method} ${endpoint}`);
    assert.deepEqual(t.waits, retry ? [300] : []);
    assert.equal(t.timers.size, 0);
  }
});

test('Chromium/Node socket failures recover, while HTTP, DNS, certificate and parse errors are not replayed', async () => {
  for (const native of [reset(), Object.assign(new Error('stale socket'), { code: 'UND_ERR_SOCKET' }),
    Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), new DOMException('aborted', 'AbortError'),
    new Error('net::ERR_CONNECTION_RESET')]) {
    let calls = 0; const t = timing();
    const request = createTransport(async () => { if (++calls === 1) throw native; return ok(); }, t.options);
    assert.equal(await request('https://api.spotify.com/v1/me/player'), null);
    assert.equal(calls, 2); assert.deepEqual(t.waits, [300]); assert.equal(t.timers.size, 0);
  }
  for (const [fetcher, expected] of [
    [async () => new Response('{}', { status: 503 }), 'UNKNOWN'],
    [async () => new Response('invalid JSON'), 'UNKNOWN'],
    [async () => { throw Object.assign(new Error('DNS'), { code: 'ENOTFOUND' }); }, 'NETWORK'],
    [async () => { throw new Error('net::ERR_CERT_AUTHORITY_INVALID'); }, 'NETWORK'],
  ]) {
    let calls = 0; const t = timing();
    const request = createTransport(async (...args) => { calls++; return fetcher(...args); }, t.options);
    await assert.rejects(request('https://api.spotify.com/v1/me/player'), e => controlFailure(e).code === expected);
    assert.equal(calls, 1); assert.deepEqual(t.waits, []); assert.equal(t.timers.size, 0);
  }
});

test('explicit AbortController deadline covers request/body and clears its timer on every outcome', async () => {
  const t = timing(); let signal;
  const request = createTransport(async (_url, options) => {
    signal = options.signal;
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      queueMicrotask(() => [...t.timers.values()][0]());
    });
  }, t.options);
  await assert.rejects(request('https://api.spotify.com/v1/me/player/next', { method: 'POST' }), e => {
    assert.equal(e.native.ownTimeout, true); assert.match(controlFailure(e).detail, /^AbortError/); return true;
  });
  assert.equal(signal.aborted, true); assert.equal(t.timers.size, 0); assert.deepEqual(t.waits, []);
  let reads = 0;
  const stream = createTransport(async () => ({ ok: true, status: 200, text: async () => { if (++reads === 1) throw reset(); return ''; } }), t.options);
  assert.equal(await stream('https://api.spotify.com/v1/me/player'), null);
  assert.equal(reads, 2); assert.equal(t.timers.size, 0);
});

test('failed GET diagnostics contain native cause/timing without queries or credentials', async () => {
  const original = console.log, saved = process.env.XENI_SPOTIFY_DEBUG, lines = [];
  let calls = 0, elapsed = 100;
  const t = timing();
  const request = createTransport(async () => {
    if (++calls > 1) return ok();
    throw Object.assign(new TypeError('fetch failed private-access'), { code: 'ERR_TEST',
      cause: { code: 'ECONNRESET', message: 'socket closed https://api.spotify.com/?client_id=private-id' } });
  }, { ...t.options, now: () => { const value = elapsed; elapsed += 45; return value; } });
  try {
    process.env.XENI_SPOTIFY_DEBUG = '1'; console.log = (...args) => lines.push(args.join(' '));
    await request('https://api.spotify.com/v1/me/playlists?client_id=private-id&code=private-code', { headers: { Authorization: 'Bearer private-access' } });
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
    assert.equal(entry.command, null); assert.equal(entry.method, 'GET'); assert.equal(entry.endpoint, '/me/playlists');
    assert.equal(entry.errorName, 'TypeError'); assert.equal(entry.errorCode, 'ERR_TEST'); assert.equal(entry.causeCode, 'ECONNRESET');
    assert.equal(entry.elapsedMs, 45); assert.equal(entry.ownTimeout, false);
    assert(!/private-access|private-id|private-code|Authorization|Bearer|https:/.test(lines.join('')));
    delete process.env.XENI_SPOTIFY_DEBUG;
    calls = 0; await request('https://api.spotify.com/v1/me/player/devices'); assert.equal(lines.length, 1);
  } finally { console.log = original; if (saved === undefined) delete process.env.XENI_SPOTIFY_DEBUG; else process.env.XENI_SPOTIFY_DEBUG = saved; }
});

test('API requests select Chromium fetch; OAuth keeps the injected Node transport and is not retried', async () => {
  const calls = [], t = timing();
  const request = createTransport(async (_url, options) => { calls.push(['oauth', options]); return ok(); },
    { ...t.options, apiFetch: async (_url, options) => { calls.push(['chromium', options]); return ok(); }, apiTransport: 'electron.net.fetch' });
  await request('https://api.spotify.com/v1/me/player/pause', { method: 'PUT' });
  await request('https://accounts.spotify.com/api/token', { method: 'POST', body: 'grant_type=refresh_token' });
  assert.deepEqual(calls.map(call => call[0]), ['chromium', 'oauth']);
  assert.equal(calls[0][1].body.byteLength, 0); assert.equal(calls[0][1].redirect, 'error');
  let attempts = 0;
  const oauth = createTransport(async () => { attempts++; throw reset(); }, t.options);
  await assert.rejects(oauth('https://accounts.spotify.com/api/token', { method: 'POST', body: 'grant_type=refresh_token' }));
  assert.equal(attempts, 1);
});

test('body-less PUT and POST finish with Content-Length zero on a real local HTTP wire fixture', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let bytes = 0;
    req.on('data', data => { bytes += data.length; });
    req.on('end', () => { seen.push({ method: req.method, length: req.headers['content-length'], bytes, type: req.headers['content-type'] }); res.writeHead(204).end(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // Only the test delegate redirects to loopback; production still enforces Spotify HTTPS.
  const request = createTransport((_url, options) => fetch(`http://127.0.0.1:${server.address().port}/`, options));
  try {
    await request('https://api.spotify.com/v1/me/player/pause', { method: 'PUT' });
    await request('https://api.spotify.com/v1/me/player/next', { method: 'POST' });
    // Check the original omitted-body form too: Node fetch already finalizes it.
    for (const method of ['PUT', 'POST']) await fetch(`http://127.0.0.1:${server.address().port}/`, { method });
    assert.deepEqual(seen, [
      { method: 'PUT', length: '0', bytes: 0, type: undefined }, { method: 'POST', length: '0', bytes: 0, type: undefined },
      { method: 'PUT', length: '0', bytes: 0, type: undefined }, { method: 'POST', length: '0', bytes: 0, type: undefined },
    ]);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
