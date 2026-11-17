// This file doubles as the sandboxed hidden window's minimal preload. That branch
// requires only Electron; all Node/server/window ownership stays in the main branch.
if (process.type === 'renderer') {
  const { contextBridge, ipcRenderer } = require('electron');
  contextBridge.exposeInMainWorld('xeniPlayer', {
    token: () => ipcRenderer.invoke('xeni:spotify-player:token'),
    report: (event, value) => {
      if (event === 'ready') ipcRenderer.send('xeni:spotify-player:event', event, typeof value === 'string' ? value.slice(0, 256) : null);
      else if (event === 'state') ipcRenderer.send('xeni:spotify-player:event', event,
        value && typeof value.paused === 'boolean' && typeof value.stopped === 'boolean' ? { paused: value.paused, stopped: value.stopped } : null);
      else if (['initialization_error', 'authentication_error', 'account_error', 'playback_error', 'not_ready'].includes(event)) ipcRenderer.send('xeni:spotify-player:event', event);
    },
    onDisconnect: (callback) => {
      if (typeof callback !== 'function') return;
      ipcRenderer.on('xeni:spotify-player:disconnect', () => {
        try { callback(); } finally { ipcRenderer.send('xeni:spotify-player:disconnected'); }
      });
    },
  });
} else {
  const http = require('node:http');
  const crypto = require('node:crypto');
  const { fail } = require('./client');
  const { imageSources, imageUrl } = require('./images');
  const ERRORS = { initialization_error: 'PLAYER_INIT', authentication_error: 'PLAYER_AUTH',
    account_error: 'PLAYER_ACCOUNT', playback_error: 'PLAYER_PLAYBACK' };
  const MESSAGES = { PLAYER_UNAVAILABLE: 'The built-in Spotify player requires castLabs Electron with Widevine.',
    PLAYER_DISABLED: 'The built-in Spotify player is disabled.', PLAYER_INIT: 'The Spotify player could not initialize.',
    PLAYER_AUTH: 'The Spotify player could not authorize. Log in again.', PLAYER_ACCOUNT: 'Spotify Premium is required for the built-in player.',
    PLAYER_PLAYBACK: 'The Spotify player could not play this item.' };
  const CSP = `default-src 'none'; script-src 'self' https://sdk.scdn.co; connect-src https://*.spotify.com wss://*.spotify.com https://*.scdn.co https://*.spotifycdn.com; frame-src https://sdk.scdn.co; media-src blob: https://*.scdn.co https://*.spotifycdn.com; worker-src blob:; img-src ${imageSources.join(' ') || "'none'"}; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'`;
  const PAGE = `<!doctype html><meta charset="utf-8"><title>Xeni Spotify Player</title><script src="page.js" defer></script><script src="https://sdk.scdn.co/spotify-player.js" defer></script>`;
  const SCRIPT = `(() => {
    const bridge = window.xeniPlayer;
    let player;
    bridge.onDisconnect(() => { if (player) { player.disconnect(); player = null; } });
    window.onSpotifyWebPlaybackSDKReady = () => {
      try {
        player = new Spotify.Player({ name: 'Xeni', volume: 0.5, getOAuthToken: callback => {
          bridge.token().then(callback).catch(() => bridge.report('authentication_error'));
        }});
        for (const event of ['initialization_error','authentication_error','account_error','playback_error'])
          player.addListener(event, () => bridge.report(event));
        player.addListener('ready', value => bridge.report('ready', value.device_id));
        player.addListener('not_ready', () => bridge.report('not_ready'));
        player.addListener('autoplay_failed', () => bridge.report('playback_error'));
        player.addListener('player_state_changed', value => bridge.report('state', {paused: !value || value.paused, stopped: !value}));
        player.connect().then(ok => { if (!ok) bridge.report('initialization_error'); }).catch(() => bridge.report('initialization_error'));
      } catch { bridge.report('initialization_error'); }
    };
  })();`;

  function createLocalPlayer({ electron = require('electron'), auth, api, emit = () => {},
    timers = { setTimeout, clearTimeout }, metrics = process.env.XENI_PLAYER_METRICS === '1', onRecovered = () => {} }) {
    const { BrowserWindow, components, ipcMain, app } = electron;
    let win = null, server = null, origin = null, pagePath = null;
    let deviceId = null, starting = null, readyResolve = null, readyReject = null;
    let idleTimer = null, readyTimer = null, metricTimer = null, disconnectResolve = null;
    let state = { state: 'idle' }, active = false, playing = false, restartUsed = false, generation = 0, closing = null, playedMetric = false;
    const knownIds = new Set();
    const enabled = () => auth.getPlayerEnabled?.() !== false;
    const setState = (next) => { state = next; emit({ ...next }); };
    const problem = (code) => { setState({ state: 'error', code, message: MESSAGES[code] || MESSAGES.PLAYER_INIT }); return fail(code); };
    const clearTimer = (timer) => { if (timer !== null) timers.clearTimeout(timer); };
    const snapshotMetrics = (phase) => {
      if (!metrics) return;
      try {
        console.log('[xeni-player-metrics]', JSON.stringify({ phase, processes: app.getAppMetrics().map((p) => ({
          pid: p.pid, type: p.type, workingSetKiB: p.memory?.workingSetSize, privateKiB: p.memory?.privateBytes,
          cpuPercent: p.cpu?.percentCPUUsage,
        })) }));
      } catch { /* Metrics must never affect playback. */ }
    };
    const trusted = (event) => Boolean(win && !win.isDestroyed() && event.sender === win.webContents
      && event.senderFrame === win.webContents.mainFrame && event.sender.getURL() === `${origin}${pagePath}`);
    const remoteOnline = async (explicit = false, creating = false) => {
      const result = await api('/me/player/devices');
      if (!Array.isArray(result?.devices)) throw fail('NO_DEVICE');
      const devices = result.devices;
      if (!explicit && devices.some((d) => !knownIds.has(d.id))) throw fail('NO_DEVICE');
      // A new device may be created automatically only from an empty real list.
      if (!explicit && creating && devices.length) throw fail('NO_DEVICE');
      return devices;
    };
    const armIdle = () => {
      if (idleTimer !== null) return;
      idleTimer = timers.setTimeout(() => { idleTimer = null; void dispose(); }, 10 * 60 * 1000);
    };
    function observePlayback(data) {
      if (!win || !deviceId) return;
      if (data?.device?.id && data.device.id !== deviceId && (data.device.is_active || data.is_playing)) {
        if (active) { active = false; void dispose(); } return;
      }
      if (data?.device?.id === deviceId) {
        active = data.device.is_active !== false;
        onPlaying(data.is_playing === true);
      } else if (!data) onPlaying(false);
    }
    function onPlaying(value) {
      playing = value;
      if (value) {
        clearTimer(idleTimer); idleTimer = null;
        if (metrics && !playedMetric && metricTimer === null) metricTimer = timers.setTimeout(() => { metricTimer = null; if (playing) { playedMetric = true; snapshotMetrics('30s-playback'); } }, 30000);
      } else {
        clearTimer(metricTimer); metricTimer = null; armIdle();
      }
    }
    const token = async (event, ...args) => {
      if (!trusted(event) || args.length || !enabled() || closing) throw fail('PLAYER_AUTH');
      const epoch = generation;
      try {
        const value = await auth.accessToken(); // Auth refreshes automatically below 60 seconds.
        if (epoch !== generation || !trusted(event) || !enabled()) throw fail('PLAYER_AUTH');
        return value;
      } catch { void fatal('PLAYER_AUTH'); throw fail('PLAYER_AUTH'); }
    };
    const disconnected = (event) => { if (trusted(event)) disconnectResolve?.(); };
    const report = (event, name, value, ...extra) => {
      if (!trusted(event) || extra.length || closing) return;
      if (name === 'ready' && typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value)) {
        deviceId = value; knownIds.add(value); setState({ state: 'ready' });
        clearTimer(readyTimer); readyTimer = null; armIdle(); snapshotMetrics('ready'); readyResolve?.(value);
      } else if (name === 'state' && value && typeof value.paused === 'boolean' && typeof value.stopped === 'boolean') {
        const wasPlaying = playing;
        if (!value.paused && !value.stopped) active = true;
        onPlaying(!value.paused && !value.stopped);
        if ((wasPlaying && !playing) || (value.stopped && active)) {
          const epoch = generation;
          void api('/me/player').then((data) => { if (epoch === generation) observePlayback(data); }).catch(() => {});
        }
      } else if (ERRORS[name]) {
        if (name === 'playback_error') setState({ state: 'error', code: ERRORS[name], message: MESSAGES[ERRORS[name]] });
        else void fatal(ERRORS[name]);
      } else if (name === 'not_ready') {
        active = false; void dispose();
      }
    };
    async function dispose(preserveError = false) {
      if (closing) { if (!preserveError) { generation++; setState({ state: 'idle' }); } return closing; }
      generation++;
      const oldWin = win, oldServer = server;
      clearTimer(idleTimer); clearTimer(readyTimer); clearTimer(metricTimer);
      idleTimer = readyTimer = metricTimer = null;
      readyReject?.(fail('PLAYER_INIT')); readyResolve = readyReject = null;
      active = playing = false; deviceId = null;
      closing = (async () => {
        if (oldWin && !oldWin.isDestroyed()) {
          await new Promise((resolve) => {
            const timeout = timers.setTimeout(resolve, 250);
            disconnectResolve = () => { clearTimer(timeout); resolve(); };
            try { oldWin.webContents.send('xeni:spotify-player:disconnect'); } catch { disconnectResolve(); }
          });
          if (!oldWin.isDestroyed()) oldWin.destroy();
        }
        disconnectResolve = null;
        try { oldServer?.close(); oldServer?.closeAllConnections?.(); } catch { /* Already closed. */ }
        ipcMain.removeHandler('xeni:spotify-player:token');
        ipcMain.removeListener('xeni:spotify-player:event', report);
        ipcMain.removeListener('xeni:spotify-player:disconnected', disconnected);
        if (win === oldWin) win = null;
        if (server === oldServer) server = null;
        snapshotMetrics('destroyed');
        if (!preserveError) setState({ state: 'idle' });
      })();
      try { await closing; } finally { closing = null; }
    }
    async function fatal(code) {
      problem(code);
      readyReject?.(fail(code));
      await dispose(true);
    }
    let quitting = false;
    app.on?.('before-quit', (event) => {
      if (quitting || (!win && !starting && !closing)) return;
      quitting = true;
      event?.preventDefault?.();
      void dispose().finally(() => app.quit?.());
    });
    function startServer(epoch) {
      pagePath = `/${crypto.randomBytes(24).toString('hex')}/`;
      return new Promise((resolve, reject) => {
        const listener = http.createServer((req, res) => {
          const valid = req.method === 'GET' && req.headers.host === new URL(origin).host;
          const body = valid && req.url === pagePath ? PAGE : valid && req.url === `${pagePath}page.js` ? SCRIPT : null;
          if (!body) { res.writeHead(404).end(); return; }
          res.writeHead(200, { 'Content-Type': req.url.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
            'Content-Security-Policy': CSP, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' }); res.end(body);
        });
        server = listener;
        listener.on('error', () => reject(fail('PLAYER_INIT')));
        listener.listen(0, '127.0.0.1', () => {
          if (epoch !== generation) { listener.close(); reject(fail('PLAYER_DISABLED')); return; }
          origin = `http://127.0.0.1:${listener.address().port}`; resolve();
        });
      });
    }
    async function ensureDevice({ explicit = false, recovery = false } = {}) {
      if (!enabled()) throw problem('PLAYER_DISABLED');
      if (!components || typeof components.whenReady !== 'function') throw problem('PLAYER_UNAVAILABLE');
      await remoteOnline(explicit, !win);
      if (closing) await closing;
      if (win && deviceId && !win.isDestroyed()) return deviceId;
      if (starting) return starting;
      const epoch = generation;
      if (!recovery) restartUsed = false;
      setState({ state: 'starting' });
      const check = () => { if (epoch !== generation || !enabled()) throw fail('PLAYER_DISABLED'); };
      starting = (async () => {
        try {
          await components.whenReady(); check();
          await remoteOnline(explicit, true); check();
          await startServer(epoch); check();
          playedMetric = false;
          win = new BrowserWindow({ show: false, webPreferences: { preload: __filename,
            partition: 'persist:xeni-spotify-player', devTools: false, backgroundThrottling: false,
            sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
            autoplayPolicy: 'no-user-gesture-required' } });
          const page = win.webContents, session = page.session;
          session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
          session.setPermissionCheckHandler(() => false);
          session.webRequest.onBeforeRequest((details, callback) => {
            try {
              if (details.resourceType === 'image') { callback({ cancel: !imageUrl(details.url) }); return; }
              const u = new URL(details.url);
              const local = u.origin === origin && [pagePath, `${pagePath}page.js`].includes(u.pathname);
              const spotify = ['https:', 'wss:'].includes(u.protocol) && ['spotify.com', 'scdn.co', 'spotifycdn.com'].some((host) => u.hostname === host || u.hostname.endsWith(`.${host}`));
              callback({ cancel: !(local || spotify || u.protocol === 'blob:') });
            } catch { callback({ cancel: true }); }
          });
          page.setWindowOpenHandler(() => ({ action: 'deny' }));
          for (const event of ['will-navigate', 'will-redirect']) page.on(event, (e) => e.preventDefault());
          page.on('render-process-gone', () => {
            if (closing || win?.webContents !== page) return;
            const restart = active && !restartUsed;
            restartUsed = true;
            const cleanup = dispose(true), recoveryGeneration = generation;
            void cleanup.then(async () => {
              if (recoveryGeneration !== generation || quitting || !enabled()) return;
              if (!restart) { problem('PLAYER_INIT'); return; }
              try {
                // A crashed device may linger briefly in Connect. Do not create a
                // replacement until its real list is empty; never displace another app.
                for (let retry = 0; retry < 5; retry++) {
                  const devices = (await api('/me/player/devices'))?.devices || [];
                  if (recoveryGeneration !== generation || quitting || !enabled()) return;
                  if (devices.some((d) => !knownIds.has(d.id))) throw fail('NO_DEVICE');
                  if (!devices.length) { const id = await ensureDevice({ recovery: true }); await onRecovered(id); return; }
                  await new Promise((resolve) => timers.setTimeout(resolve, 250));
                }
                throw fail('PLAYER_INIT');
              } catch { problem('PLAYER_INIT'); }
            });
          });
          ipcMain.handle('xeni:spotify-player:token', token);
          ipcMain.on('xeni:spotify-player:event', report);
          ipcMain.on('xeni:spotify-player:disconnected', disconnected);
          const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject;
            readyTimer = timers.setTimeout(() => { void fatal('PLAYER_INIT'); }, 30000); });
          // Attach rejection handling before navigation; error events can arrive during loadURL.
          const loading = win.loadURL(`${origin}${pagePath}`);
          const [, id] = await Promise.all([loading, ready]); check();
          await remoteOnline(explicit); check();
          return id;
        } catch (e) {
          const code = ['NO_DEVICE', 'PLAYER_DISABLED', 'PLAYER_AUTH', 'PLAYER_ACCOUNT'].includes(e.code) ? e.code : 'PLAYER_INIT';
          if (epoch === generation) { await dispose(true); if (code !== 'NO_DEVICE') problem(code); else setState({ state: 'idle' }); }
          throw fail(code);
        }
      })();
      const task = starting;
      try { return await task; } finally { if (starting === task) starting = null; }
    }
    return { ensureDevice, dispose, observePlayback, getState: () => ({ ...state }),
      isLocalDevice: (id) => knownIds.has(id), getDeviceId: () => deviceId,
      setEnabled: async (value) => { if (typeof value !== 'boolean') return { ok: false, enabled: enabled() };
        const ok = auth.setPlayerEnabled(value); if (ok && !value) await dispose(); return { ok, enabled: enabled() }; },
    };
  }
  module.exports = { createLocalPlayer, CSP, ERRORS };
}
