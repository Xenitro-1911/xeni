'use strict';
// Isolated spike: Spotify Web Playback SDK inside castLabs ECS (Widevine).
// Tokens live in memory only; nothing is written to disk; tokens are never logged.
const { app, BrowserWindow, components, shell, ipcMain } = require('electron');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const { CLIENT_ID } = require('../../src/main/spotify/config.js'); // read-only use of the public Client ID

const REDIRECT_URI = 'http://127.0.0.1:53682/callback';
const SCOPES = ['streaming', 'user-read-playback-state', 'user-modify-playback-state', 'user-read-email', 'user-read-private'];
const argv = process.argv.slice(2);
const AUTO = argv.includes('--auto');
const URI_ARG = (argv.find((a) => a.startsWith('--uri=')) || '').slice(6) || null;

const ts = () => new Date().toISOString().slice(11, 23);
const scrub = (s) => String(s).replace(/\b(BQ|AQ)[A-Za-z0-9_-]{30,}/g, '[redacted]');
const log = (...a) => console.log(`[${ts()}]`, ...a.map((x) => (typeof x === 'string' ? scrub(x) : scrub(JSON.stringify(x)))));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- state ----------
let tokens = { access: null, refresh: null, expiresAt: 0 };
let win = null;
let pageServer = null;
let deviceId = null;
let connected = false;
let sdkLoaded = false;
const errors = [];
let playingSince = null;
let playedMs = 0;
let firstPlayStarted = false;
let lastState = null;
let resolveReady = null;

// ---------- metrics ----------
async function snapshot(label) {
  app.getAppMetrics(); // primes the CPU counters
  await sleep(2000);
  const m = app.getAppMetrics();
  log(`=== METRICS: ${label} ===`);
  let ws = 0, priv = 0, cpu = 0;
  for (const p of m) {
    const w = p.memory.workingSetSize, pb = p.memory.privateBytes || 0;
    ws += w; priv += pb; cpu += p.cpu.percentCPUUsage;
    console.log(`  pid ${String(p.pid).padEnd(6)} ${(p.type + (p.name ? `(${p.name})` : '')).padEnd(28)} ws ${(w / 1024).toFixed(1).padStart(8)} MB  private ${(pb / 1024).toFixed(1).padStart(8)} MB  cpu ${p.cpu.percentCPUUsage.toFixed(1).padStart(5)}%`);
  }
  console.log(`  TOTAL ${m.length} processes: workingSet ${(ws / 1024).toFixed(1)} MB, private ${(priv / 1024).toFixed(1)} MB, cpu ${cpu.toFixed(1)}%`);
}

// ---------- OAuth PKCE ----------
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function tokenRequest(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`token endpoint ${r.status}: ${j.error || ''} ${j.error_description || ''}`);
  tokens.access = j.access_token;
  if (j.refresh_token) tokens.refresh = j.refresh_token;
  tokens.expiresAt = Date.now() + (j.expires_in - 60) * 1000;
}

async function getAccessToken() {
  if (!tokens.access) throw new Error('not logged in');
  if (Date.now() >= tokens.expiresAt && tokens.refresh) {
    await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
    log('access token refreshed');
  }
  return tokens.access;
}

function login() {
  return new Promise((resolve, reject) => {
    const verifier = b64url(crypto.randomBytes(64));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, REDIRECT_URI);
      if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const finish = (msg, err) => {
        res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<h3>${msg}</h3>You can close this tab.`);
        clearTimeout(timer); srv.close();
        err ? reject(err) : resolve();
      };
      if (u.searchParams.get('state') !== state) return finish('State mismatch', new Error('OAuth state mismatch'));
      if (u.searchParams.get('error')) return finish('Login denied', new Error(`OAuth error: ${u.searchParams.get('error')}`));
      try {
        await tokenRequest({ grant_type: 'authorization_code', code: u.searchParams.get('code'), redirect_uri: REDIRECT_URI, code_verifier: verifier });
        finish('Xeni Spike: logged in');
      } catch (e) { finish('Token exchange failed', e); }
    });
    const timer = setTimeout(() => { srv.close(); reject(new Error('login timed out (3 min)')); }, 180000);
    srv.on('error', (e) => { clearTimeout(timer); reject(new Error(`cannot listen on 53682 (is Xeni running?): ${e.message}`)); });
    srv.listen(53682, '127.0.0.1', () => {
      const url = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
        client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT_URI,
        scope: SCOPES.join(' '), code_challenge_method: 'S256', code_challenge: challenge, state,
      });
      log('opening browser for Spotify login; if nothing opens, visit:', url);
      shell.openExternal(url);
    });
  });
}

// ---------- Web API ----------
async function api(method, pathAndQuery, body) {
  const r = await fetch('https://api.spotify.com/v1' + pathAndQuery, {
    method,
    headers: { Authorization: `Bearer ${await getAccessToken()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!r.ok) throw new Error(`${method} ${pathAndQuery} -> ${r.status} ${text.slice(0, 200)}`);
  return json;
}

async function listDevices() {
  const d = await api('GET', '/me/player/devices');
  const names = d.devices.map((x) => `${x.name}${x.is_active ? ' (active)' : ''}`);
  const found = d.devices.some((x) => x.name === 'Xeni Spike' && (!deviceId || x.id === deviceId));
  log(`GET /me/player/devices -> [${names.join(', ')}]  "Xeni Spike" present: ${found}`);
  return found;
}

async function transferAndPlay(uri) {
  if (!deviceId) throw new Error('no device yet (login + connect first)');
  if (uri) {
    await api('PUT', `/me/player/play?device_id=${deviceId}`, { uris: [uri] });
    log('play requested for', uri);
    return;
  }
  await api('PUT', '/me/player', { device_ids: [deviceId], play: true });
  log('transfer requested (play:true)');
  await sleep(4000);
  if (!firstPlayStarted) {
    log('Nothing is playing after the transfer. Re-run with --uri=spotify:track:<id> (or use `play spotify:track:<id>`).');
    if (AUTO) { await shutdown(2); }
  }
}

// ---------- window / page server ----------
function startPageServer() {
  return new Promise((resolve) => {
    pageServer = http.createServer((req, res) => {
      const f = { '/': ['index.html', 'text/html'], '/page.js': ['page.js', 'text/javascript'] }[req.url.split('?')[0]];
      if (!f) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': f[1] + '; charset=utf-8' }).end(fs.readFileSync(path.join(__dirname, 'page', f[0])));
    });
    pageServer.listen(0, '127.0.0.1', () => resolve(pageServer.address().port));
  });
}

async function createWindow() {
  const port = await startPageServer();
  win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'page', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      devTools: false, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.webContents.on('console-message', (e) => { if (e.level === 'error' || e.level === 'warning') log('[page console]', e.message); });
  await win.loadURL(`http://127.0.0.1:${port}/`);
  log(`hidden window loaded http://127.0.0.1:${port}/ (secure context: ${await win.webContents.executeJavaScript('window.isSecureContext')})`);
  log('EME Widevine probe:', await win.webContents.executeJavaScript('window.spike.probeEme()'));
}

const page = (expr) => win.webContents.executeJavaScript(expr);

// ---------- events from the page ----------
const FATAL = ['initialization_error', 'authentication_error', 'account_error', 'playback_error', 'sdk_script_error'];
ipcMain.handle('spike:token', () => getAccessToken());
ipcMain.on('spike:report', (_e, event, data) => {
  if (event === 'sdk_loaded') sdkLoaded = true;
  if (event === 'ready') { deviceId = data.device_id; connected = true; if (resolveReady) resolveReady(); }
  if (event === 'player_state_changed') onState(data);
  if (FATAL.includes(event)) { errors.push({ event, ...data }); log(`!! ${event}:`, data); if (AUTO) abort(`${event}: ${data && data.message}`); return; }
  if (event !== 'player_state_changed') log(`event ${event}`, event === 'ready' || event === 'not_ready' ? '(device id received)' : data);
});

function onState(s) {
  lastState = s;
  if (!s) { log('player_state_changed: null (no playback)'); return; }
  log(`state: ${s.paused ? 'PAUSED' : s.loading ? 'LOADING' : 'PLAYING'} ${s.track || '-'} ${Math.round(s.position / 1000)}s/${Math.round(s.duration / 1000)}s`);
  const playing = !s.paused && !s.loading;
  if (playing && !playingSince) playingSince = Date.now();
  if (!playing && playingSince) { playedMs += Date.now() - playingSince; playingSince = null; }
  if (playing && !firstPlayStarted) {
    firstPlayStarted = true;
    log('playback started; metrics at +30s, verdict at +60s');
    setTimeout(() => snapshot('30 s into playback').catch(() => {}), 30000);
    setTimeout(() => verdict().catch((e) => log('verdict error', e.message)), 60000);
  }
}

async function verdict() {
  const total = playedMs + (playingSince ? Date.now() - playingSince : 0);
  const st = await page('window.spike.state()');
  log(`=== 60 s CHECK === played ${(total / 1000).toFixed(0)} s, errors: ${errors.length}, position now ${st ? Math.round(st.position / 1000) : '?'}s, ` +
      `still playing: ${!!st && !st.paused}. Audibility must be confirmed by ear.`);
  if (AUTO) await shutdown(errors.length ? 1 : 0);
}

// ---------- lifecycle ----------
let closing = false;
async function shutdown(code = 0) {
  if (closing) return; closing = true;
  try { if (win && !win.isDestroyed()) { await page('window.spike.pause()').catch(() => {}); await page('window.spike.disconnect()').catch(() => {}); } } catch { /* ignore */ }
  await sleep(1500);
  if (win && !win.isDestroyed()) win.destroy();
  win = null;
  if (pageServer) pageServer.close();
  await sleep(1500);
  await snapshot('after disconnect + window destroy').catch(() => {});
  log(`summary: played ${(playedMs / 1000).toFixed(0)} s (excl. current), errors: ${errors.length}`);
  errors.forEach((e) => log('  error:', e));
  app.exit(code);
}
function abort(reason) { log(`STOPPING (no workaround attempted): ${reason}`); shutdown(2); }

async function connect() {
  if (!tokens.access) throw new Error('login first');
  if (!sdkLoaded) throw new Error('SDK script not loaded yet');
  await snapshot('before connecting');
  const ready = new Promise((r) => { resolveReady = r; });
  const ok = await page('window.spike.connect()');
  if (!ok) throw new Error('player.connect() returned false');
  await Promise.race([ready, sleep(20000).then(() => { throw new Error('no "ready" event within 20 s'); })]);
  await sleep(1500); // let the device register server-side
  await listDevices();
}

async function runAuto() {
  await login(); log('logged in');
  for (let i = 0; i < 50 && !sdkLoaded; i++) await sleep(200);
  await connect();
  await transferAndPlay(URI_ARG);
}

const COMMANDS = 'commands: login | connect | devices | play [spotify:track:..] | pause | resume | volume <0-100> | metrics | quit';
async function handle(line) {
  const [cmd, arg] = line.trim().split(/\s+/);
  try {
    switch (cmd) {
      case 'login': await login(); log('logged in'); break;
      case 'connect': await connect(); break;
      case 'devices': await listDevices(); break;
      case 'play': await transferAndPlay(arg || URI_ARG); break;
      case 'pause': await page('window.spike.pause()'); break;
      case 'resume': await page('window.spike.resume()'); break;
      case 'volume': await page(`window.spike.setVolume(${Math.max(0, Math.min(100, Number(arg) || 0)) / 100})`); break;
      case 'metrics': await snapshot('manual'); break;
      case 'quit': case 'exit': await shutdown(errors.length ? 1 : 0); break;
      case '': break;
      default: console.log(COMMANDS);
    }
  } catch (e) { log('error:', e.message); }
}

app.whenReady().then(async () => {
  if (!components) { console.error('Not running on castLabs ECS (no `components` API). Aborting.'); app.exit(3); return; }
  log('waiting for Widevine CDM (components.whenReady)...');
  await components.whenReady();
  log('components ready:', components.status());
  log(`versions: electron ${process.versions.electron}, chrome ${process.versions.chrome}`);
  await createWindow();
  if (AUTO) {
    runAuto().catch((e) => abort(e.message));
  } else {
    console.log(COMMANDS);
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', handle);
    rl.on('close', () => { if (!closing) log('stdin closed; use --auto or run from an interactive terminal'); });
  }
});
app.on('window-all-closed', () => { /* hidden-window app: stay alive until shutdown() */ });
