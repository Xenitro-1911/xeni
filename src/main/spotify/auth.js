const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CLIENT_ID, REDIRECT_URI, SCOPES } = require('./config');
const { fail } = require('./client');

function createAuth({ app, safeStorage, shell, request }) {
  const file = path.join(app.getPath('userData'), 'spotify-tokens.bin');
  const preferencesFile = path.join(app.getPath('userData'), 'spotify-preferences.bin');
  let playerEnabled;
  function getPlayerEnabled() {
    if (playerEnabled !== undefined) return playerEnabled;
    playerEnabled = true;
    try {
      if (safeStorage.isEncryptionAvailable() && fs.existsSync(preferencesFile)) {
        const preferences = JSON.parse(safeStorage.decryptString(fs.readFileSync(preferencesFile)));
        if (typeof preferences.builtInPlayer === 'boolean') playerEnabled = preferences.builtInPlayer;
      }
    } catch { /* Missing/unreadable preferences use the default. No credentials here. */ }
    return playerEnabled;
  }
  function setPlayerEnabled(value) {
    if (typeof value !== 'boolean' || !safeStorage.isEncryptionAvailable()) return false;
    try {
      fs.writeFileSync(preferencesFile, safeStorage.encryptString(JSON.stringify({ builtInPlayer: value })), { mode: 0o600 });
      playerEnabled = value; return true;
    } catch { return false; }
  }
  let tokens = null;
  let generation = 0;
  let refreshing = null;
  let cancelLogin = null;
  const hasScopes = (value) => Array.isArray(value) && SCOPES.every((scope) => value.includes(scope));
  function persist(value) {
    if (!safeStorage.isEncryptionAvailable()) throw fail('AUTH');
    try { fs.writeFileSync(file, safeStorage.encryptString(JSON.stringify(value)), { mode: 0o600 }); }
    catch { throw fail('AUTH'); }
  }
  function clear() {
    generation++;
    tokens = null;
    cancelLogin?.();
    try { fs.rmSync(file, { force: true }); } catch { throw fail('AUTH'); }
  }
  function load() {
    if (!fs.existsSync(file)) return false;
    try {
      if (!safeStorage.isEncryptionAvailable()) throw fail('AUTH');
      const saved = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
      if (typeof saved.access_token !== 'string' || typeof saved.refresh_token !== 'string' || !Number.isFinite(saved.expiresAt)) throw fail('AUTH');
      tokens = saved;
      if (!hasScopes(saved.scopes)) throw fail('SCOPE');
      return true;
    } catch (error) { if (error.code === 'SCOPE') throw error; clear(); return false; }
  }
  async function exchange(params, epoch) {
    const data = await request('https://accounts.spotify.com/api/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...params }).toString(),
    });
    if (epoch !== generation) throw fail('AUTH');
    if (!data || typeof data.access_token !== 'string' || !(data.expires_in > 0)) throw fail('AUTH');
    const next = { access_token: data.access_token, refresh_token: data.refresh_token || tokens?.refresh_token,
      expiresAt: Date.now() + data.expires_in * 1000,
      scopes: typeof data.scope === 'string' ? [...new Set(data.scope.split(/\s+/).filter(Boolean))] : tokens?.scopes || [],
      ...(tokens?.lastDeviceId ? { lastDeviceId: tokens.lastDeviceId } : {}) };
    if (tokens?.lastPlayback) next.lastPlayback = tokens.lastPlayback;
    if (!next.refresh_token || !safeStorage.isEncryptionAvailable()) throw fail('AUTH');
    persist(next);
    tokens = next;
    if (!hasScopes(next.scopes)) throw fail('SCOPE');
    return next.access_token;
  }
  async function accessToken(force = false) {
    if (!tokens) throw fail('AUTH');
    if (!hasScopes(tokens.scopes)) throw fail('SCOPE');
    if (!force && tokens.expiresAt > Date.now() + 60000) return tokens.access_token;
    if (!refreshing) {
      const epoch = generation;
      refreshing = exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, epoch)
        .catch((error) => { if (epoch === generation && error.code === 'AUTH') clear(); throw error; })
        .finally(() => { refreshing = null; });
    }
    return refreshing;
  }
  async function login() {
    if (!/^[a-f0-9]{32}$/i.test(CLIENT_ID)) throw fail('AUTH');
    clear();
    const epoch = generation;
    const verifier = crypto.randomBytes(64).toString('base64url');
    const state = crypto.randomBytes(32).toString('base64url');
    const url = new URL('https://accounts.spotify.com/authorize');
    url.search = new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT_URI,
      scope: SCOPES.join(' '), state, code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }).toString();
    const code = await new Promise((resolve, reject) => {
      let settled = false;
      const server = http.createServer((req, res) => {
        let callback;
        try { callback = new URL(req.url, REDIRECT_URI); } catch { res.writeHead(400).end(); return; }
        if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:53682' || callback.origin !== 'http://127.0.0.1:53682' || callback.pathname !== '/callback') {
          res.writeHead(404, { Connection: 'close' }).end(); return;
        }
        const received = Buffer.from(callback.searchParams.get('state') || '');
        const expected = Buffer.from(state);
        const valid = received.length === expected.length && crypto.timingSafeEqual(received, expected);
        res.writeHead(valid ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'", Connection: 'close' });
        res.on('finish', () => server.closeAllConnections?.());
        res.end('You can close this tab.');
        finish(valid && !callback.searchParams.has('error') ? callback.searchParams.get('code') : null);
      });
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        cancelLogin = null;
        server.close();
        server.closeIdleConnections?.();
        if (value) resolve(value); else reject(fail('AUTH'));
      };
      const timeout = setTimeout(() => { finish(null); server.closeAllConnections?.(); }, 120000);
      cancelLogin = () => { finish(null); server.closeAllConnections?.(); };
      server.requestTimeout = 5000;
      server.headersTimeout = 5000;
      server.on('error', () => finish(null));
      server.listen(53682, '127.0.0.1', async () => {
        try {
          if (!url.href.startsWith('https://accounts.spotify.com/')) throw fail('AUTH');
          await shell.openExternal(url.href);
        } catch { finish(null); }
      });
    });
    return exchange({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, code_verifier: verifier }, epoch);
  }
  return { load, login, clear, accessToken, getPlayerEnabled, setPlayerEnabled,
    getLastDeviceId: () => tokens?.lastDeviceId || null,
    getLastPlayback: () => tokens?.lastPlayback ? { ...tokens.lastPlayback } : null,
    rememberPlayback: value => {
      if (!tokens || !value || !/^spotify:track:[A-Za-z0-9]{22}$/.test(value.uri)
          || !Number.isSafeInteger(value.positionMs) || value.positionMs < 0 || value.positionMs > 2147483647
          || !Number.isFinite(value.ts)) return false;
      const lastPlayback = { uri: value.uri, positionMs: value.positionMs,
        durationMs: Number.isSafeInteger(value.durationMs) && value.durationMs > 0 ? value.durationMs : 0,
        contextUri: typeof value.contextUri === 'string' && /^spotify:(album|artist|playlist):[A-Za-z0-9]{22}$/.test(value.contextUri) ? value.contextUri : null,
        ts: value.ts, isPlaying: value.isPlaying === true };
      const next = { ...tokens, lastPlayback };
      try { persist(next); tokens = next; return true; } catch { return false; }
    },
    rememberDevice: (id) => {
      if (!tokens || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(id)) return false;
      if (tokens.lastDeviceId === id) return true;
      const next = { ...tokens, lastDeviceId: id };
      try { persist(next); tokens = next; return true; } catch { return false; }
    },
    stop: () => { generation++; cancelLogin?.(); tokens = null; } };
}
module.exports = { createAuth };
