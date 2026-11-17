const { app, ipcMain, safeStorage, shell, powerMonitor } = require('electron');
const { createTransport, createClient, fail } = require('./client');
const { createAuth } = require('./auth');
const { createService } = require('./service');
const { registerLocalPlayer, getLocalPlayer, disposeLocalPlayer } = require('./local-player');

// A single registration owns IPC, window visibility, power events and shutdown.
function register({ getWindow, send }) {
  const request = createTransport();
  const auth = createAuth({ app, safeStorage, shell, request });
  const paused = new Set();
  const visible = () => {
    const win = getWindow();
    return !paused.size && win && !win.isDestroyed() && win.isVisible();
  };
  const service = createService({ auth, api: createClient(auth, request), visible, getLocalPlayer,
    emit: (name, value) => send(`xeni:spotify:${name}`, value) });
  const trusted = (event) => {
    const win = getWindow();
    return win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  };
  const handlers = {
    getStatus: () => service.getStatus(), login: () => service.login(),
    logout: async () => { const status = service.logout(); await disposeLocalPlayer(); return status; },
    getPlayback: () => service.getPlayback(), control: (...args) => service.control(...args),
    getDevices: () => service.getDevices(), getQueue: () => service.getQueue(),
    getPlaylists: (...args) => service.getPlaylists(...args), getPlaylistTracks: (...args) => service.getPlaylistTracks(...args),
    setActive: (value) => service.setActive(value),
  };
  const arities = { getStatus: 0, login: 0, logout: 0, getPlayback: 0, control: 3, getDevices: 0, getQueue: 0, getPlaylists: 1, getPlaylistTracks: 2, setActive: 1 };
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
    void disposeLocalPlayer();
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
