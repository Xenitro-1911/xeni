const electron = require('electron');
const { app, ipcMain, safeStorage, shell, powerMonitor } = electron;
const { createTransport, createClient, fail } = require('./client');
const { createAuth } = require('./auth');
const { createService } = require('./service');
const { registerLocalPlayer, getLocalPlayer, disposeLocalPlayer } = require('./local-player');
const { createLocalPlayer } = require('./localPlayer');

// A single registration owns IPC, window visibility, power events and shutdown.
function register({ getWindow, send }) {
  const chromiumFetch = typeof electron.net?.fetch === 'function' ? electron.net.fetch.bind(electron.net) : undefined;
  const request = createTransport(undefined, { apiFetch: chromiumFetch,
    apiTransport: chromiumFetch ? 'electron.net.fetch' : 'globalThis.fetch' });
  const auth = createAuth({ app, safeStorage, shell, request });
  const api = createClient(auth, request);
  const paused = new Set();
  const visible = () => {
    const win = getWindow();
    return !paused.size && win && !win.isDestroyed() && win.isVisible();
  };
  const service = createService({ auth, api, visible, getLocalPlayer,
    emit: (name, value) => send(`xeni:spotify:${name}`, value) });
  const player = createLocalPlayer({ electron, auth, api, emit: (value) => send('xeni:spotify:playerState', value),
    onPlayback: (value, id) => service.observeLocalPlayback(value, id) });
  const registerPlayer = () => { if (!getLocalPlayer()) registerLocalPlayer(player); };
  registerPlayer(); // Registers only an adapter; no window, server or SDK is created here.
  const trusted = (event) => {
    const win = getWindow();
    return win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  };
  const handlers = {
    getStatus: () => ({ ...service.getStatus(), localDeviceId: player.getDeviceId?.() || null }),
    login: async () => { await player.dispose(false, 'new-login'); player.beginSession?.(); registerPlayer(); return service.login(); },
    logout: async () => { const status = service.logout(); await disposeLocalPlayer('logout'); return status; },
    getPlayback: () => service.getPlayback(), control: (...args) => service.control(...args),
    getDevices: () => service.getDevices(), getQueue: () => service.getQueue(),
    getPlaylists: (...args) => service.getPlaylists(...args), getPlaylistTracks: (...args) => service.getPlaylistTracks(...args),
    setActive: (value) => service.setActive(value),
    getPlayerEnabled: () => { send('xeni:spotify:playerState', player.getState()); return auth.getPlayerEnabled(); },
    setPlayerEnabled: (value) => player.setEnabled(value),
  };
  const arities = { getStatus: 0, login: 0, logout: 0, getPlayback: 0, control: 3, getDevices: 0, getQueue: 0, getPlaylists: 1, getPlaylistTracks: 2, setActive: 1, getPlayerEnabled: 0, setPlayerEnabled: 1 };
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`xeni:spotify:${name}`, async (event, ...args) => {
      if (!trusted(event)) throw fail('AUTH');
      if (args.length > arities[name]) throw fail('NET');
      const session = service.getSession();
      try { return await handler(...args); }
      catch (e) { if (session === service.getSession()) service.handleError(e); throw fail(e.code === 'SCOPE' ? 'AUTH' : ['NO_DEVICE', 'PREMIUM', 'RATE', 'AUTH', 'NET'].includes(e.code) ? e.code : 'NET'); }
    });
  }
  const win = getWindow();
  const changed = () => service.visibilityChanged();
  const navigated = () => { service.setActive(false); };
  win.on('show', changed);
  win.on('hide', changed);
  win.webContents.on('did-start-loading', navigated);
  win.webContents.on('render-process-gone', navigated);
  const powerListeners = [];
  for (const [name, key, on] of [['suspend', 'sleep', true], ['resume', 'sleep', false], ['lock-screen', 'lock', true], ['unlock-screen', 'lock', false]]) {
    const listener = () => { if (on) paused.add(key); else paused.delete(key); changed(); };
    powerMonitor.on(name, listener); powerListeners.push([name, listener]);
  }
  let disposed = false;
  const stop = () => {
    if (disposed) return;
    disposed = true;
    service.stop();
    void disposeLocalPlayer('app-quit');
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(`xeni:spotify:${name}`);
    for (const [name, listener] of powerListeners) powerMonitor.removeListener(name, listener);
    win.removeListener('show', changed); win.removeListener('hide', changed);
    win.webContents.removeListener('did-start-loading', navigated);
    win.webContents.removeListener('render-process-gone', navigated);
    app.removeListener('before-quit', stop);
  };
  app.once('before-quit', stop);
  win.once('closed', stop);
  void service.restore();
  return service;
}
module.exports = { register, registerLocalPlayer };
