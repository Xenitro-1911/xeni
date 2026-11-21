// Screen OCR, the user-facing flow (main process). The launcher's OCR dot calls start():
//   1. Xeni is hidden completely (no mascot, no notch), so it can't be in the screenshot, and the
//      screen settles for HIDE_SETTLE_MS.
//   2. The monitor under the cursor is captured at its physical resolution (desktopCapturer, the
//      source matched to the display by display_id). The picture only ever lives in memory.
//   3. A frameless, always-on-top overlay covers that monitor with the frozen picture, dimmed. The
//      overlay page (src/renderer/ocr/) lets the user drag a box; Esc, a right-click or a box
//      smaller than MIN_SIDE_PX cancels, releasing the mouse confirms. It can only say "selected
//      with this rect" or "cancel" (src/preload/ocr-overlay.js).
//   4. The box is cropped from the picture in physical pixels, the overlay closes at once, Xeni
//      comes back where it was and the previous foreground window gets the focus back (focus.js,
//      no new native calls); only then is the crop read (screen-read.js readRegion, which never
//      throws) and the items handed to onItems.
// Only one run at a time. A watchdog restores Xeni if capture or the overlay stalls before the
// overlay is on screen. Dependencies come in from index.js, so this file knows nothing of Xeni's window.

const path = require('path');
const { BrowserWindow, desktopCapturer, ipcMain, screen } = require('electron');
const { describeError } = require('../errors');

const HIDE_SETTLE_MS = 150; // for the hidden window to be gone from the screen before capturing
const WATCHDOG_MS = 5000; // capture and overlay must be on screen by then, or Xeni is restored
const READ_LIMIT_MS = 30000; // a read that never answers must not block the dot for good
const MIN_SIDE_PX = 8; // physical pixels; a smaller box counts as a cancel
const SAFETY_MS = 300; // after a run ends: leftovers are destroyed, Xeni's bounds checked
const JPEG_QUALITY = 90; // only for what the overlay shows; the crop is taken from the original

const OVERLAY_PAGE = path.join(__dirname, '../../renderer/ocr/overlay.html');
const OVERLAY_PRELOAD = path.join(__dirname, '../../preload/ocr-overlay.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const finite = (...values) => values.every((v) => typeof v === 'number' && Number.isFinite(v));

// deps: { hideXeni, showXeni, waitForCollapsed, focus (returns focus.js), readRegion, onItems, onEnded, getXeniBounds, checkXeni }
function createScreenOcrFlow(deps) {
  let busy = false; // a run is under way, up to the end of its reading
  let run = null; // { overlay, image, display, shown, focused, done, timer, cleanups }
  let xeniHidden = false;
  const overlays = new Set(); // every overlay created, so none can outlive its run

  async function captureDisplay(display) {
    const scale = display.scaleFactor || 1;
    const thumbnailSize = {
      width: Math.max(1, Math.round(display.size.width * scale)),
      height: Math.max(1, Math.round(display.size.height * scale)),
    };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize, fetchWindowIcons: false });
    let source = sources.find((s) => s.display_id === String(display.id));
    if (!source) {
      // A driver that gives no display_id: fall back to the same order as the display list.
      const displays = screen.getAllDisplays();
      const index = displays.findIndex((d) => d.id === display.id);
      if (sources.length === 1) source = sources[0];
      else if (sources.length === displays.length && index >= 0) source = sources[index];
    }
    const image = source && source.thumbnail;
    return image && !image.isEmpty() ? image : null;
  }

  async function start() {
    if (busy) return false;
    busy = true;
    const mine = { overlay: null, image: null, display: null, shown: false, focused: false, done: false, timer: null, cleanups: [] };
    run = mine;
    mine.timer = setTimeout(() => finish(mine, 'watchdog'), WATCHDOG_MS);
    try {
      await deps.waitForCollapsed(); // the panel has folded away
      if (mine.done) return true;
      mine.xeniBounds = deps.getXeniBounds();
      deps.hideXeni();
      xeniHidden = true;
      await sleep(HIDE_SETTLE_MS);
      if (mine.done) return true;
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      mine.display = display;
      mine.image = await captureDisplay(display);
      if (mine.done) return true;
      if (!mine.image) {
        finish(mine, 'no-capture');
        return true;
      }
      openOverlay(mine);
    } catch (err) {
      console.warn('[xeni] screen ocr: could not start:', describeError(err));
      finish(mine, 'error');
    }
    return true;
  }

  function openOverlay(mine) {
    const { display } = mine;
    const bounds = display.bounds;
    const overlay = new BrowserWindow({
      ...bounds,
      frame: false,
      show: false,
      transparent: false,
      backgroundColor: '#000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      webPreferences: {
        preload: OVERLAY_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        devTools: false,
        backgroundThrottling: false,
      },
    });
    mine.overlay = overlay;
    overlays.add(overlay);
    overlay.once('closed', () => overlays.delete(overlay));
    overlay.setAlwaysOnTop(true, 'screen-saver');
    overlay.setBounds(bounds); // on mixed-DPI setups the first size can come out scaled by the wrong monitor
    const contents = overlay.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key).toLowerCase();
      if (key === 'escape') {
        event.preventDefault();
        finish(mine, 'esc');
      } else if (key === 'f5' || key === 'f12' || ((input.control || input.meta) && (key === 'r' || (input.shift && (key === 'i' || key === 'j'))))) {
        event.preventDefault();
      }
    });
    contents.on('render-process-gone', () => finish(mine, 'crash'));
    contents.on('did-fail-load', () => finish(mine, 'load-failed'));
    contents.once('did-finish-load', () => {
      if (mine.done || overlay.isDestroyed()) return;
      try {
        const jpeg = mine.image.toJPEG(JPEG_QUALITY);
        contents.send('xeni:ocr-image', { jpeg, width: bounds.width, height: bounds.height });
      } catch (err) {
        console.warn('[xeni] screen ocr: could not show the picture:', describeError(err));
        finish(mine, 'error');
      }
    });
    overlay.on('closed', () => finish(mine, 'closed'));
    overlay.on('focus', () => {
      mine.focused = true;
    });
    // It lost the focus after having it (alt-tab, another window): the selection is over.
    overlay.on('blur', () => {
      if (mine.focused && mine.shown) finish(mine, 'blur');
    });
    const onDisplayChange = () => finish(mine, 'display');
    screen.on('display-removed', onDisplayChange);
    screen.on('display-metrics-changed', onDisplayChange);
    mine.cleanups.push(() => {
      screen.removeListener('display-removed', onDisplayChange);
      screen.removeListener('display-metrics-changed', onDisplayChange);
    });
    overlay.loadFile(OVERLAY_PAGE).catch(() => finish(mine, 'load-failed'));
  }

  // The page has decoded the picture: show the overlay now (no black flash), take the focus (for
  // Esc) after remembering who had it.
  function onReady(mine) {
    if (mine.done || mine.shown || !mine.overlay || mine.overlay.isDestroyed()) return;
    mine.shown = true;
    clearTimeout(mine.timer);
    mine.timer = null;
    try {
      mine.handle = mine.overlay.getNativeWindowHandle();
      deps.focus().rememberForeground(mine.handle);
    } catch {
      /* no hand-back available: the user's window just isn't re-focused */
    }
    mine.overlay.show();
    mine.overlay.focus();
    mine.overlay.webContents.focus();
  }

  // rect: the box in the overlay's CSS px (= the display's DIP), converted to the picture's pixels.
  function onSelect(mine, rect) {
    if (mine.done || !mine.shown) return;
    const { bounds } = mine.display;
    if (rect === null || typeof rect !== 'object' || !finite(rect.x, rect.y, rect.width, rect.height)) {
      finish(mine, 'invalid');
      return;
    }
    const size = mine.image.getSize();
    const fx = size.width / bounds.width;
    const fy = size.height / bounds.height;
    const left = Math.min(size.width, Math.max(0, Math.round(rect.x * fx)));
    const top = Math.min(size.height, Math.max(0, Math.round(rect.y * fy)));
    const right = Math.min(size.width, Math.max(0, Math.round((rect.x + rect.width) * fx)));
    const bottom = Math.min(size.height, Math.max(0, Math.round((rect.y + rect.height) * fy)));
    if (right - left < MIN_SIDE_PX || bottom - top < MIN_SIDE_PX) {
      finish(mine, 'too-small');
      return;
    }
    let cropped = null;
    try {
      cropped = mine.image.crop({ x: left, y: top, width: right - left, height: bottom - top });
    } catch (err) {
      console.warn('[xeni] screen ocr: could not crop:', describeError(err));
    }
    if (cropped && !cropped.isEmpty()) finish(mine, 'confirm', cropped);
    else finish(mine, 'error');
  }

  // The one way out of a run, whatever the reason (confirm, cancel, esc, blur, too-small, watchdog,
  // crash, ...): it runs once per run (mine.done), so a second event from the same run (a blur
  // after Esc, a late message from the destroyed overlay) does nothing. The overlay goes first,
  // then Xeni is back as it was (index.js showXeni re-applies its click-through), then the focus,
  // then the page is told the session is over (deps.onEnded), on every path.
  function finish(mine, reason, cropped = null) {
    if (mine.done) return;
    mine.done = true;
    clearTimeout(mine.timer);
    mine.timer = null;
    for (const cleanup of mine.cleanups) cleanup();
    mine.cleanups = [];
    mine.image = null; // the screenshot is released here; only the crop lives on
    const { overlay } = mine;
    mine.overlay = null;
    // Order, on every path: the overlay stops taking input and hides, the focus goes back to the
    // window that had it, and only then is the overlay destroyed, in a later turn (never inside
    // its own key or button event), so Windows is never left with a destroyed active window.
    quiet(overlay);
    if (run === mine) run = null;
    if (xeniHidden) {
      xeniHidden = false;
      try {
        deps.showXeni();
      } catch (err) {
        console.warn('[xeni] screen ocr: could not show Xeni:', describeError(err));
      }
    }
    try {
      if (mine.shown) deps.focus().restoreForeground(); // false when it is gone, hidden or minimized: nothing to hand back
      else deps.focus().forgetForeground();
    } catch {
      /* nothing to hand back */
    }
    setTimeout(() => {
      killOverlay(overlay);
    }, 0).unref?.();
    setTimeout(() => safetyNet(mine, reason), SAFETY_MS).unref?.();
    try {
      deps.onEnded(reason);
    } catch {
      /* the page is gone */
    }
    if (!cropped) {
      busy = false;
      return;
    }
    read(cropped);
  }

  // The overlay stops taking mouse events and disappears at once (not destroyed yet).
  function quiet(overlay) {
    if (!overlay || overlay.isDestroyed()) return;
    try {
      overlay.setIgnoreMouseEvents(true);
      overlay.hide();
    } catch {
      /* destroyed next */
    }
  }

  // The overlay can never keep covering the screen: it stops taking mouse events and is hidden
  // first (should destroy stall, e.g. inside its own event), then destroyed.
  function killOverlay(overlay) {
    if (!overlay || overlay.isDestroyed()) return;
    try {
      overlay.setIgnoreMouseEvents(true);
      overlay.hide();
    } catch {
      /* going away anyway */
    }
    overlay.destroy();
  }

  // SAFETY_MS after a run ended: any overlay still alive is destroyed (tracked ones, and any window
  // showing the overlay page), and Xeni's window must be where it was before the capture.
  function safetyNet(mine, reason) {
    try {
      for (const overlay of overlays) killOverlay(overlay);
      overlays.clear();
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed()) continue;
        let url = '';
        try {
          url = window.webContents.getURL();
        } catch {
          /* no page */
        }
        if (url.endsWith('/ocr/overlay.html')) killOverlay(window);
      }
      if (reason !== 'confirm') deps.checkXeni(mine.xeniBounds); // a confirm may be resized for the eating on purpose
    } catch (err) {
      console.warn('[xeni] screen ocr: safety net failed:', describeError(err));
    }
  }

  function read(cropped) {
    let image = cropped;
    let timer = null;
    const limit = new Promise((resolve) => {
      timer = setTimeout(() => resolve([]), READ_LIMIT_MS);
    });
    Promise.race([Promise.resolve().then(() => deps.readRegion(image)), limit])
      .then((items) => {
        const found = Array.isArray(items) ? items.filter(validItem) : [];
        if (found.length) deps.onItems(found); // nothing found: nothing at all happens
      })
      .catch((err) => console.warn('[xeni] screen ocr: reading failed:', describeError(err)))
      .finally(() => {
        clearTimeout(timer);
        image = null;
        busy = false;
      });
  }

  const validItem = (item) =>
    item !== null && typeof item === 'object' &&
    ((item.kind === 'text' && typeof item.text === 'string' && item.text.trim() !== '') ||
      (item.kind === 'link' && typeof item.url === 'string' && item.url.trim() !== ''));

  const fromOverlay = (event) => run !== null && run.overlay !== null && !run.overlay.isDestroyed() && event.sender === run.overlay.webContents;

  ipcMain.on('xeni:ocr-overlay-ready', (event) => {
    if (fromOverlay(event)) onReady(run);
  });
  ipcMain.on('xeni:ocr-overlay-select', (event, rect) => {
    if (fromOverlay(event)) onSelect(run, rect);
  });
  ipcMain.on('xeni:ocr-overlay-cancel', (event) => {
    if (fromOverlay(event)) finish(run, 'cancel');
  });

  return {
    start,
    isBusy: () => busy,
    // Xeni is hidden by this flow right now (nothing else may show or raise it meanwhile).
    xeniHidden: () => xeniHidden,
    // Xeni is quitting: drop the run without touching the window.
    stop() {
      xeniHidden = false;
      if (run) finish(run, 'quit');
    },
  };
}

module.exports = { createScreenOcrFlow };
