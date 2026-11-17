function sdkTrack(value) {
  if (!value || typeof value.uri !== 'string' || !/^spotify:track:[A-Za-z0-9]{22}$/.test(value.uri)) return null;
  const text = input => typeof input === 'string' ? input.slice(0, 300) : '';
  return { uri: value.uri, name: text(value.name), duration_ms: Number.isSafeInteger(value.duration_ms) ? value.duration_ms : 0,
    artists: Array.isArray(value.artists) ? value.artists.slice(0, 12).map(artist => ({ name: text(artist?.name) })) : [],
    album: { name: text(value.album?.name), images: Array.isArray(value.album?.images)
      ? value.album.images.slice(0, 4).filter(image => typeof image?.url === 'string').map(image => ({ url: image.url.slice(0, 2048), width: image.width, height: image.height })) : [] } };
}
// This file doubles as the sandboxed hidden window's minimal preload. That branch
// requires only Electron; all Node/server/window ownership stays in the main branch.
if (process.type === 'renderer') {
  const { contextBridge, ipcRenderer } = require('electron');
  contextBridge.exposeInMainWorld('xeniPlayer', {
    token: () => ipcRenderer.invoke('xeni:spotify-player:token'),
    report: (event, value) => {
      if (event === 'ready' || event === 'not_ready') ipcRenderer.send('xeni:spotify-player:event', event, typeof value === 'string' ? value.slice(0, 256) : null);
      else if (event === 'state') ipcRenderer.send('xeni:spotify-player:event', event,
        value && typeof value.paused === 'boolean' && typeof value.stopped === 'boolean' ? { paused: value.paused, stopped: value.stopped,
          uri: typeof value.uri === 'string' ? value.uri.slice(0, 64) : null,
          position: Number.isSafeInteger(value.position) && value.position >= 0 ? value.position : null,
          duration: Number.isSafeInteger(value.duration) && value.duration >= 0 ? value.duration : 0,
          shuffle: value.shuffle === true, repeat: ['off', 'context', 'track'].includes(value.repeat) ? value.repeat : 'off',
          volume: typeof value.volume === 'number' && value.volume >= 0 && value.volume <= 1 ? value.volume : null, track: sdkTrack(value.track),
          context: typeof value.context?.uri === 'string' && /^spotify:[A-Za-z0-9:_-]{1,200}$/.test(value.context.uri)
            ? { uri: value.context.uri, type: String(value.context.type || '').slice(0, 32) } : null } : null);
      else if (event === 'lifecycle' && ['create', 'reuse', 'connect'].includes(value?.action))
        ipcRenderer.send('xeni:spotify-player:event', event, { action: value.action, reason: String(value.reason || '').slice(0, 80) });
      else if (['initialization_error', 'authentication_error', 'account_error', 'playback_error', 'autoplay_failed'].includes(event))
        ipcRenderer.send('xeni:spotify-player:event', event, { message: typeof value?.message === 'string' ? value.message.slice(0, 500) : '' });
    },
    onDisconnect: (callback) => {
      if (typeof callback !== 'function') return;
      ipcRenderer.on('xeni:spotify-player:disconnect', () => {
        try { callback(); } finally { ipcRenderer.send('xeni:spotify-player:disconnected'); }
      });
    },
    onPrepareTransfer: callback => {
      if (typeof callback === 'function') ipcRenderer.on('xeni:spotify-player:prepare-transfer', () => callback());
    },
  });
} else {
  const http = require('node:http');
  const crypto = require('node:crypto');
  const { fail, safeText } = require('./client');
  const { imageSources, imageUrl } = require('./images');
  const { createStateCoalescer } = require('./state-events');
  const ERRORS = { initialization_error: 'PLAYER_INIT', authentication_error: 'PLAYER_AUTH',
    account_error: 'PLAYER_ACCOUNT', playback_error: 'PLAYER_PLAYBACK', autoplay_failed: 'PLAYER_PLAYBACK' };
  const MESSAGES = { PLAYER_UNAVAILABLE: 'The built-in Spotify player requires castLabs Electron with Widevine.',
    PLAYER_DISABLED: 'The built-in Spotify player is disabled.', PLAYER_INIT: 'The Spotify player could not initialize. Log in again or restart Xeni.',
    PLAYER_AUTH: 'The Spotify player could not authorize. Log in again.', PLAYER_ACCOUNT: 'Spotify Premium is required for the built-in player.',
    PLAYER_PLAYBACK: 'The Spotify player could not play this item.' };
  const CSP = `default-src 'none'; script-src 'self' https://sdk.scdn.co; connect-src https://*.spotify.com wss://*.spotify.com https://*.scdn.co https://*.spotifycdn.com; frame-src https://sdk.scdn.co; media-src blob: https://*.scdn.co https://*.spotifycdn.com; worker-src blob:; img-src ${imageSources.join(' ') || "'none'"}; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'`;
  const PAGE = `<!doctype html><meta charset="utf-8"><title>Xeni Spotify Player</title><script src="page.js" defer></script><script src="https://sdk.scdn.co/spotify-player.js" defer></script>`;
  const SCRIPT = `(() => {
    if (window.__xeniSpotifyPlayerSession) return;
    window.__xeniSpotifyPlayerSession = true;
    const bridge = window.xeniPlayer;
    let player, created = false, volume = 0.5, volumeTask = null;
    const coalesce = (${createStateCoalescer.toString()})({emit: value => bridge.report('state', value)});
    bridge.onPrepareTransfer && bridge.onPrepareTransfer(() => coalesce.reset());
    bridge.onDisconnect(() => { coalesce.stop(); if (player) player.disconnect(); });
    window.onSpotifyWebPlaybackSDKReady = () => {
      if (created) { bridge.report('lifecycle', {action:'reuse', reason:'duplicate-sdk-ready-callback'}); return; }
      created = true;
      try {
        bridge.report('lifecycle', {action:'create', reason:'first-sdk-ready-callback'});
        player = new Spotify.Player({ name: 'Xeni', volume: 0.5, enableMediaSession: false, getOAuthToken: callback => {
          bridge.token().then(callback).catch(() => bridge.report('authentication_error'));
        }});
        for (const event of ['initialization_error','authentication_error','account_error','playback_error'])
          player.addListener(event, value => bridge.report(event, {message: value && value.message}));
        player.addListener('ready', value => bridge.report('ready', value.device_id));
        player.addListener('not_ready', value => bridge.report('not_ready', value && value.device_id));
        player.addListener('autoplay_failed', () => bridge.report('autoplay_failed'));
        player.addListener('player_state_changed', value => {
          const next = {paused: !value || value.paused, stopped: !value,
            uri: value && value.track_window && value.track_window.current_track && value.track_window.current_track.uri,
            position: value && value.position, duration: value && (value.duration ?? value.track_window?.current_track?.duration_ms),
            track: value && value.track_window && value.track_window.current_track,
            shuffle: !!(value && value.shuffle), repeat: ['off','context','track'][value && value.repeat_mode || 0] || 'off',
            context: value && value.context ? {uri:value.context.uri, type:value.context.type || value.context.uri?.split(':')[1] || ''} : null};
          if (!volumeTask) volumeTask = Promise.resolve(player.getVolume ? player.getVolume() : volume)
            .then(v => { if (typeof v === 'number') volume = Math.round(v * 100) / 100; }).catch(() => {}).finally(() => { volumeTask = null; });
          volumeTask.then(() => coalesce.push({...next, volume}));
        });
        bridge.report('lifecycle', {action:'connect', reason:'initial-connect-only'});
        const connected = player.connect();
        Promise.resolve(player.activateElement()).catch(() => bridge.report('autoplay_failed'));
        connected.then(ok => { if (!ok) bridge.report('initialization_error'); }).catch(() => bridge.report('initialization_error'));
      } catch { bridge.report('initialization_error'); }
    };
  })();`;

  function createLocalPlayer({ electron = require('electron'), auth, api, emit = () => {},
    timers = { setTimeout, clearTimeout }, metrics = process.env.XENI_PLAYER_METRICS === '1', clock = () => Date.now(), onPlayback = () => {} }) {
    const { BrowserWindow, components, ipcMain, app } = electron;
    let win = null, server = null, origin = null, pagePath = null;
    let deviceId = null, starting = null, readyResolve = null, readyReject = null;
    let readyTimer = null, metricTimer = null, disconnectResolve = null, readyTask = null;
    let state = { state: 'idle' }, active = false, playing = false, generation = 0, closing = null, playedMetric = false, terminalFailure = false;
    const knownIds = new Set();
    const playbackWaiters = new Set();
    const accessTokensForRedaction = new Set(); // Current SDK session only; never persisted/logged.
    let sdkPlayback = null, sdkSequence = 0, sdkError = null, transferPending = false;
    const debugSdk = (event, detail = {}) => {
      if (process.env.XENI_SPOTIFY_DEBUG === '1') console.log('[xeni] Spotify SDK event', JSON.stringify({ event, ...detail }));
    };
    const notifyPlayback = () => { for (const listener of [...playbackWaiters]) listener(); };
    function waitForPlayback({ uri = null, isPlaying = true, afterSequence = -1, timeoutMs = 8000 } = {}) {
      return new Promise((resolve, reject) => {
        let timer;
        const finish = (error) => { playbackWaiters.delete(check); clearTimer(timer); error ? reject(error) : resolve({ ...sdkPlayback }); };
        const check = () => {
          if (sdkError) return finish(fail('TRANSFER_FAILED', { detail: sdkError }));
          if (!win || !deviceId) return finish(fail('TRANSFER_FAILED', { detail: 'SDK device disconnected before playback was confirmed.' }));
          if (sdkPlayback && sdkPlayback.sequence > afterSequence && !sdkPlayback.stopped && sdkPlayback.paused === !isPlaying
              && (!uri || sdkPlayback.uri === uri)) finish();
        };
        timer = timers.setTimeout(() => finish(fail('TRANSFER_FAILED', { detail: sdkError || 'SDK did not report the expected track/play state within 8 seconds.' })), Math.min(8000, Math.max(1, timeoutMs)));
        playbackWaiters.add(check); check();
      });
    }
    const enabled = () => auth.getPlayerEnabled?.() !== false;
    let lastPublished = null, lastReadyId = null;
    const stateSnapshot = () => ({ ...state, deviceId, playback: deviceId && sdkPlayback ? { ...sdkPlayback } : null });
    const publishState = () => { const value = stateSnapshot(), key = JSON.stringify(value); if (key !== lastPublished) { lastPublished = key; emit(value); } };
    const setState = next => { state = next; publishState(); };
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
    function observePlayback(data) {
      if (!win || !deviceId) return;
      if (data?.device?.id && data.device.id !== deviceId && (data.device.is_active || data.is_playing)) {
        // During a Connect handoff, Web API state can still describe the previous
        // device. Do not tear down the SDK before its bounded verification finishes.
        if (active && !transferPending) { active = false; onPlaying(false); debugSdk('lifecycle', { action: 'retain', reason: 'playback-moved-to-another-device' }); } return;
      }
      if (data?.device?.id === deviceId) {
        active = data.device.is_active !== false;
        onPlaying(data.is_playing === true);
      } else if (!data) onPlaying(false);
    }
    function onPlaying(value) {
      if (playing && !value && sdkPlayback && !sdkPlayback.paused && sdkPlayback.position !== null) {
        sdkPlayback = { ...sdkPlayback, position: Math.min(sdkPlayback.duration || Infinity,
          sdkPlayback.position + Math.max(0, clock() - sdkPlayback.observedAt)), observedAt: clock() };
      }
      if (playing && !value) debugSdk('lifecycle', { action: 'retain', reason: 'paused-or-stopped' });
      playing = value;
      if (value) {
        if (metrics && !playedMetric && metricTimer === null) metricTimer = timers.setTimeout(() => { metricTimer = null; if (playing) { playedMetric = true; snapshotMetrics('30s-playback'); } }, 30000);
      } else {
        clearTimer(metricTimer); metricTimer = null;
      }
    }
    const token = async (event, ...args) => {
      if (!trusted(event) || args.length || !enabled() || closing) throw fail('PLAYER_AUTH');
      const epoch = generation;
      try {
        const value = await auth.accessToken(); // Auth refreshes automatically below 60 seconds.
        accessTokensForRedaction.add(value);
        if (epoch !== generation || !trusted(event) || !enabled()) throw fail('PLAYER_AUTH');
        return value;
      } catch { void fatal('PLAYER_AUTH'); throw fail('PLAYER_AUTH'); }
    };
    const disconnected = (event) => { if (trusted(event)) disconnectResolve?.(); };
    const stateEvents = createStateCoalescer({ now: clock, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
      emit: value => {
        sdkPlayback = { ...value, sequence: ++sdkSequence, observedAt: clock() };
        debugSdk('player_state_changed', { paused: value.paused, uri: value.uri, position: sdkPlayback.position });
        if (!value.paused && !value.stopped) {
          sdkError = null;
          if (state.state === 'error' && state.code === 'PLAYER_PLAYBACK') setState({ state: 'ready' });
        }
        notifyPlayback();
        if (!value.paused && !value.stopped) active = true;
        onPlaying(!value.paused && !value.stopped);
        publishState();
        onPlayback({ ...sdkPlayback }, deviceId);
      },
    });
    const report = (event, name, value, ...extra) => {
      if (!trusted(event) || extra.length || closing) return;
      if (name === 'ready' && typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value)) {
        if (deviceId === value && state.state === 'ready') return;
        debugSdk('ready', { device_id: value });
        if (lastReadyId) debugSdk('lifecycle', { action: 'sdk-reconnect', reason: 'SDK-ready-without-app-recreation', previousDeviceId: lastReadyId, deviceId: value });
        deviceId = value; sdkError = null; lastReadyId = value; knownIds.add(value); stateEvents.reset(); setState({ state: 'ready' });
        clearTimer(readyTimer); readyTimer = null; snapshotMetrics('ready'); readyResolve?.(value);
      } else if (name === 'state' && value && typeof value.paused === 'boolean' && typeof value.stopped === 'boolean') {
        const uri = typeof value.uri === 'string' && /^spotify:(track|episode):[A-Za-z0-9]{22}$/.test(value.uri) ? value.uri : null;
        const context = typeof value.context?.uri === 'string' && /^spotify:[A-Za-z0-9:_-]{1,200}$/.test(value.context.uri)
          ? { uri: value.context.uri, type: String(value.context.type || '').slice(0, 32) } : null;
        stateEvents.push({ paused: value.paused, stopped: value.stopped, uri,
          position: Number.isSafeInteger(value.position) && value.position >= 0 ? value.position : null,
          duration: Number.isSafeInteger(value.duration) && value.duration >= 0 ? value.duration : 0,
          shuffle: value.shuffle === true, repeat: ['off', 'context', 'track'].includes(value.repeat) ? value.repeat : 'off',
          volume: typeof value.volume === 'number' && value.volume >= 0 && value.volume <= 1 ? value.volume : null,
          track: value.track?.uri === uri ? sdkTrack(value.track) : null, context });
      } else if (ERRORS[name]) {
        sdkError = `${name}: ${safeText(value?.message, [...accessTokensForRedaction]) || MESSAGES[ERRORS[name]]}`;
        debugSdk(name, { detail: sdkError }); notifyPlayback();
        if (['playback_error', 'autoplay_failed'].includes(name)) setState({ state: 'error', code: ERRORS[name], message: MESSAGES[ERRORS[name]] });
        else void fatal(ERRORS[name]);
      } else if (name === 'lifecycle' && ['create', 'reuse', 'connect'].includes(value?.action)) {
        debugSdk('lifecycle', { action: value.action, reason: safeText(value.reason, [...accessTokensForRedaction]) });
      } else if (name === 'not_ready') {
        debugSdk('not_ready', { device_id: deviceId });
        sdkError = 'not_ready: SDK device became unavailable.'; notifyPlayback();
        active = false; onPlaying(false); deviceId = null;
        setState({ state: 'starting', message: 'Spotify device is offline; waiting for the existing SDK connection.' });
        debugSdk('lifecycle', { action: 'retain', reason: 'not-ready-no-app-reconnect' });
      }
    };
    async function dispose(preserveError = false, reason = 'explicit-dispose') {
      if (closing) { if (!preserveError) { generation++; setState({ state: 'idle' }); } return closing; }
      generation++;
      stateEvents.reset();
      if (win) debugSdk('lifecycle', { action: 'destroy', reason, deviceId });
      const oldWin = win, oldServer = server;
      clearTimer(readyTimer); clearTimer(metricTimer);
      readyTimer = metricTimer = null;
      readyReject?.(fail('PLAYER_INIT')); readyResolve = readyReject = null;
      active = playing = false; deviceId = null;
      sdkPlayback = null; accessTokensForRedaction.clear(); transferPending = false; notifyPlayback();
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
      terminalFailure = Boolean(win);
      problem(code);
      readyReject?.(fail(code));
      await dispose(true, `fatal-${code}`);
    }
    let quitting = false;
    app.on?.('before-quit', (event) => {
      if (quitting || (!win && !starting && !closing)) return;
      quitting = true;
      event?.preventDefault?.();
      void dispose(false, 'app-quit').finally(() => app.quit?.());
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
    function waitReady() {
      if (deviceId) return Promise.resolve(deviceId);
      if (readyTask) return readyTask;
      const task = new Promise((resolve, reject) => {
        readyResolve = resolve; readyReject = reject;
        readyTimer = timers.setTimeout(() => reject(fail('PLAYER_INIT')), 10000);
      });
      readyTask = task;
      return task.finally(() => {
        if (readyTask === task) { readyTask = null; clearTimer(readyTimer); readyTimer = null; readyResolve = readyReject = null; }
      });
    }
    let startingExplicit = false;
    function ensureDevice({ explicit = false } = {}) {
      if (starting) return explicit === startingExplicit ? starting : starting.then(async id => { await remoteOnline(explicit); return id; });
      const epoch = generation;
      const check = () => { if (epoch !== generation || !enabled()) throw fail('PLAYER_DISABLED'); };
      const task = (async () => {
        if (!enabled()) throw problem('PLAYER_DISABLED');
        if (terminalFailure) throw fail('PLAYER_INIT', { reason: 'The SDK session ended. Log in again or restart Xeni.' });
        if (!components || typeof components.whenReady !== 'function') throw problem('PLAYER_UNAVAILABLE');
        if (closing) await closing;
        check(); await remoteOnline(explicit, !win); check();
        if (win && !win.isDestroyed()) {
          debugSdk('lifecycle', { action: 'reuse', reason: deviceId ? 'ensure-existing-device' : 'await-existing-offline-device' });
          return deviceId || waitReady();
        }
        setState({ state: 'starting' });
        try {
          await components.whenReady(); check();
          sdkError = null; sdkPlayback = null;
          await remoteOnline(explicit, true); check();
          await startServer(epoch); check();
          playedMetric = false;
          debugSdk('lifecycle', { action: 'window-create', reason: 'first-lazy-start' });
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
            terminalFailure = true;
            debugSdk('lifecycle', { action: 'no-reconnect', reason: 'window-crash-restart-required' });
            void fatal('PLAYER_INIT');
          });
          let navigated = false;
          page.on('did-navigate', () => {
            if (!navigated) { navigated = true; return; }
            page.stop?.(); terminalFailure = true;
            debugSdk('lifecycle', { action: 'no-reconnect', reason: 'unexpected-main-page-reload' });
            void fatal('PLAYER_INIT');
          });
          ipcMain.handle('xeni:spotify-player:token', token);
          ipcMain.on('xeni:spotify-player:event', report);
          ipcMain.on('xeni:spotify-player:disconnected', disconnected);
          const ready = waitReady();
          // Attach rejection handling before navigation; error events can arrive during loadURL.
          const loading = win.loadURL(`${origin}${pagePath}`);
          const [, id] = await Promise.all([loading, ready]); check();
          await remoteOnline(explicit); check();
          return id;
        } catch (e) {
          const apiFailure = Number.isInteger(e.status) || ['AUTH', 'SCOPE', 'RATE', 'NET', 'PREMIUM'].includes(e.code);
          const code = ['NO_DEVICE', 'PLAYER_DISABLED', 'PLAYER_AUTH', 'PLAYER_ACCOUNT'].includes(e.code) ? e.code
            : ['AUTH', 'SCOPE'].includes(e.code) ? 'PLAYER_AUTH' : e.code === 'PREMIUM' ? 'PLAYER_ACCOUNT' : 'PLAYER_INIT';
          if (epoch === generation) {
            if (win && deviceId && (apiFailure || code === 'NO_DEVICE')) {
              debugSdk('lifecycle', { action: 'retain', reason: 'post-ready-api-or-device-guard-failure' });
              setState({ state: 'ready' });
            } else {
              terminalFailure = Boolean(win); await dispose(true, 'startup-failed');
              if (code !== 'NO_DEVICE') problem(code); else setState({ state: 'idle' });
            }
          }
          throw apiFailure ? e : fail(code);
        }
      })();
      // Set the mutex before the first await returns to another caller.
      startingExplicit = explicit; starting = task;
      return task.finally(() => { if (starting === task) starting = null; });
    }
    return { ensureDevice, dispose, observePlayback, waitForPlayback,
      hasInstance: () => Boolean(win && !win.isDestroyed()),
      getPlaybackState: () => sdkPlayback && ({ ...sdkPlayback, position: sdkPlayback.position === null ? null
        : Math.min(sdkPlayback.duration || Infinity, sdkPlayback.position + (playing ? Math.max(0, clock() - sdkPlayback.observedAt) : 0)),
        isPlaying: playing, sampledAt: clock() }),
      getState: stateSnapshot, beginSession: () => { if (!win && !starting) { terminalFailure = false; lastReadyId = null; knownIds.clear(); } },
      setTransferPending: value => { transferPending = value === true;
        if (transferPending) { sdkError = null; stateEvents.reset();
          try { win?.webContents.send('xeni:spotify-player:prepare-transfer'); } catch { /* Closing window. */ }
        }
      },
      isLocalDevice: (id) => Boolean(deviceId && id === deviceId), getDeviceId: () => deviceId,
      setEnabled: async (value) => { if (typeof value !== 'boolean') return { ok: false, enabled: enabled() };
        const ok = auth.setPlayerEnabled(value); if (ok && !value) await dispose(false, 'disabled'); if (ok && value) terminalFailure = false; return { ok, enabled: enabled() }; },
    };
  }
  module.exports = { createLocalPlayer, CSP, ERRORS };
}
