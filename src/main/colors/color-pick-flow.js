'use strict';

const path = require('path');
const { BrowserWindow, desktopCapturer, ipcMain, screen, powerMonitor } = require('electron');
const { describeError } = require('../errors');

const PAGE = path.join(__dirname, '../../renderer/colorpick/overlay.html');
const PRELOAD = path.join(__dirname, '../../preload/colorpick-overlay.js');
const PREFIX = 'xeni:colorpick-';
let active = null;
let stopped = false; // Xeni is quitting: no more sessions

// The OCR flow exports no capture/overlay helpers. Keep its hide delay, display matching,
// decoded-image handshake and deferred destruction here without changing that flow.
function start(mode, deps) {
  if (stopped || active || !['single', 'palette'].includes(mode)) return Promise.resolve([]);
  return new Promise(resolve => {
    const run = { done: false, shown: false, focused: false, hidden: false, overlay: null,
      image: null, pixels: null, display: null, size: null, picked: [], cleanups: [] };
    active = run;
    run.cancel = () => finish(); // for stop(): the one finish(), as a cancel
    const focus = () => typeof deps.focus === 'function' ? deps.focus() : deps.focus;
    const quiet = overlay => {
      if (!overlay || overlay.isDestroyed()) return;
      try { overlay.setIgnoreMouseEvents(true); } catch { /* still hide it */ }
      try { overlay.hide(); } catch { /* destruction follows */ }
    };
    const destroy = overlay => {
      if (!overlay || overlay.isDestroyed()) return;
      quiet(overlay);
      try { overlay.destroy(); } catch { /* 300 ms safety net retries */ }
    };
    function finish(keep = false) {
      if (run.done) return;
      run.done = true;
      clearTimeout(run.watchdog);
      clearTimeout(run.settle);
      for (const cleanup of run.cleanups) { try { cleanup(); } catch { /* best effort */ } }
      run.cleanups = [];
      run.image = null;
      run.pixels = null;
      const overlay = run.overlay;
      run.overlay = null;
      quiet(overlay);
      if (run.hidden) {
        run.hidden = false;
        try { deps.show(); } catch (error) { console.warn('[xeni] color pick: show failed:', describeError(error)); }
      }
      try {
        if (run.shown) focus()?.restoreForeground();
        else focus()?.forgetForeground();
      } catch { /* previous window may have gone away */ }
      setTimeout(() => destroy(overlay), 0).unref?.();
      // Only this run's window: an old safety timer must never destroy a new session.
      setTimeout(() => destroy(overlay), 300).unref?.();
      if (active === run) active = null;
      resolve(keep ? run.picked.slice() : []);
    }
    const end = () => finish(mode === 'palette');
    const fromOverlay = event => {
      const overlay = run.overlay;
      return !run.done && overlay && !overlay.isDestroyed() && event.sender === overlay.webContents &&
        event.senderFrame === overlay.webContents.mainFrame;
    };
    function listen(emitter, name, callback) {
      emitter.on(name, callback);
      run.cleanups.push(() => emitter.removeListener(name, callback));
    }
    function ready() {
      if (run.done || run.shown || !run.overlay || run.overlay.isDestroyed()) return;
      try {
        focus()?.rememberForeground(run.overlay.getNativeWindowHandle());
        run.shown = true;
        run.overlay.show();
        run.overlay.focus();
        run.overlay.webContents.focus();
        clearTimeout(run.watchdog);
      } catch (error) {
        console.warn('[xeni] color pick: overlay failed:', describeError(error));
        finish();
      }
    }
    function pick(point) {
      if (!run.shown || !point || typeof point !== 'object' ||
          !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
      const bounds = run.display.bounds;
      if (point.x < 0 || point.y < 0 || point.x >= bounds.width || point.y >= bounds.height) return;
      if (run.picked.length >= 24) { run.overlay.webContents.send(PREFIX + 'limit'); return; }
      // Points are local DIPs. Sample the original physical BGRA bitmap, never a resized image
      // or a renderer-supplied hex. The renderer uses the identical physical coordinate mapping.
      const x = Math.min(run.size.width - 1, Math.floor(point.x * run.display.scaleFactor));
      const y = Math.min(run.size.height - 1, Math.floor(point.y * run.display.scaleFactor));
      const at = (y * run.size.width + x) * 4;
      const hex = '#' + [run.pixels[at + 2], run.pixels[at + 1], run.pixels[at]]
        .map(value => value.toString(16).padStart(2, '0')).join('').toUpperCase();
      run.picked.push(hex);
      if (mode === 'single') finish(true);
      else run.overlay.webContents.send(PREFIX + 'picked', run.picked.slice());
    }
    function openOverlay() {
      const bounds = run.display.bounds;
      const overlay = new BrowserWindow({
        ...bounds, frame: false, show: false, transparent: false, backgroundColor: '#000000',
        resizable: false, movable: false, minimizable: false, maximizable: false,
        fullscreenable: false, skipTaskbar: true, hasShadow: false, alwaysOnTop: true,
        webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false,
          sandbox: true, devTools: false, backgroundThrottling: false, zoomFactor: 1 },
      });
      run.overlay = overlay;
      overlay.setAlwaysOnTop(true, 'screen-saver');
      overlay.setBounds(bounds); // correct the initial monitor's mixed-DPI placement
      const contents = overlay.webContents;
      contents.setZoomFactor(1);
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', event => event.preventDefault());
      contents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const key = String(input.key).toLowerCase();
        if (key === 'escape') { event.preventDefault(); end(); }
        else if (key === 'f5' || key === 'f12' || ((input.control || input.meta) &&
          (['r', '+', '-', '=', '0'].includes(key) || (input.shift && ['i', 'j'].includes(key))))) event.preventDefault();
      });
      contents.on('render-process-gone', () => finish());
      contents.on('did-fail-load', () => finish());
      contents.once('did-finish-load', () => {
        if (run.done || overlay.isDestroyed()) return;
        try {
          const png = run.image.toPNG({ scaleFactor: 1 });
          run.image = null;
          const cursor = screen.getCursorScreenPoint();
          contents.send(PREFIX + 'image', { png, mode, scaleFactor: run.display.scaleFactor,
            width: run.size.width, height: run.size.height,
            cursor: { x: cursor.x - bounds.x, y: cursor.y - bounds.y } });
        } catch (error) {
          console.warn('[xeni] color pick: image failed:', describeError(error));
          finish();
        }
      });
      overlay.on('focus', () => { run.focused = true; });
      overlay.on('blur', () => { if (run.focused && run.shown) end(); });
      overlay.on('closed', end);
      overlay.loadFile(PAGE).catch(() => finish());
    }
    run.watchdog = setTimeout(() => finish(), 5000);
    // Install and remove these per session; stale IPC cannot affect a later run.
    try {
    for (const [name, action] of [['ready', ready], ['pick', pick], ['finish', end], ['cancel', () => finish()]]) {
      listen(ipcMain, PREFIX + name, (event, ...args) => {
        try {
          if (!fromOverlay(event) || args.length !== (name === 'pick' ? 1 : 0)) return;
          action(...args);
        } catch (error) {
          console.warn('[xeni] color pick: input failed:', describeError(error));
          finish();
        }
      });
    }
    for (const name of ['display-added', 'display-removed', 'display-metrics-changed']) listen(screen, name, end);
    for (const name of ['suspend', 'lock-screen']) listen(powerMonitor, name, end);
    } catch (error) {
      console.warn('[xeni] color pick: setup failed:', describeError(error));
      finish();
      return;
    }
    (async () => {
      try {
        run.hidden = true;
        await deps.hideWindow();
        if (run.done) return;
        await new Promise(resolveSettle => { run.settle = setTimeout(resolveSettle, 150); });
        if (run.done) return;
        const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        const scale = display.scaleFactor;
        const thumbnailSize = { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) };
        run.display = display;
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false });
        if (run.done) return;
        const image = sources.find(source => source.display_id === String(display.id))?.thumbnail;
        if (!image || image.isEmpty()) { finish(); return; }
        const size = image.getSize(1);
        if (size.width !== thumbnailSize.width || size.height !== thumbnailSize.height) { finish(); return; }
        run.image = image;
        run.size = size;
        run.pixels = image.toBitmap({ scaleFactor: 1 });
        if (run.pixels.length !== size.width * size.height * 4) { finish(); return; }
        openOverlay();
      } catch (error) {
        console.warn('[xeni] color pick: capture failed:', describeError(error));
        finish();
      }
    })();
  });
}

// Quit: a session in progress ends through finish() as a cancel (its start() resolves with []); later
// starts are refused.
function stop() {
  stopped = true;
  if (active && !active.done && typeof active.cancel === 'function') active.cancel();
}

module.exports = { start, stop };
