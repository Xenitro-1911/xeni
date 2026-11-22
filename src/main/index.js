const { app, BrowserWindow, Menu, Notification, clipboard, ipcMain, powerMonitor, screen, session } = require('electron');
const fs = require('fs');
const path = require('path');
const G = require('../shared/geometry');
const shelf = require('./shelf');
const media = require('./media');
const projects = require('./projects');
const timers = require('./timers');
const reminders = require('./reminders');
const system = require('./system');
const zip = require('./zip');
const wallpapers = require('./wallpapers');
const privacy = require('./privacy');
const startup = require('./startup');
const settings = require('./settings');
const skins = require('./skins');
const skinModes = require('./skin-modes');
const snippets = require('./snippets');
const snippetRules = require('../shared/snippet-text');
const { createScreenOcrFlow } = require('./ocr/screen-ocr-flow');
const colorStore = require('./colors/color-store');
const colorPickFlow = require('./colors/color-pick-flow');
const { createSnippetFlow } = require('./snippet-flow');
const { createPromptFocus } = require('./snippet-focus');
const { deliverSnippetText } = require('./paste');
const { describeError } = require('./errors');

// Failures: an unhandled rejection is logged (without paths) and Xeni carries on. An uncaught
// exception may have left things half done, so Xeni stops the media helper and relaunches
// itself cleanly, at most once a minute: the new process gets --relaunched-at=<ms>, and an
// uncaught exception within RELAUNCH_MIN_MS of that just exits, so it can never loop. The media
// helper is also killed whenever this process exits.
const RELAUNCH_FLAG = '--relaunched-at=';
const RELAUNCH_MIN_MS = 60000;
const relaunchedAt = Number((process.argv.find((arg) => arg.startsWith(RELAUNCH_FLAG)) || '').slice(RELAUNCH_FLAG.length)) || 0;
let failing = false;

process.on('unhandledRejection', (reason) => console.error('[xeni] unhandled rejection:', describeError(reason)));
// Stops the media helper, writes what is waiting to be saved (each store on its own, so one that
// fails does not stop the others), lets go of the single-instance lock (so the relaunched process
// is not turned away by this one), relaunches unless one just happened, and exits.
function emergencyExit() {
  if (failing) return;
  failing = true;
  media.killNow();
  for (const store of [reminders, settings, snippets, projects]) {
    try {
      if (typeof store.stop === 'function') store.stop();
    } catch (err) {
      console.error('[xeni] could not save before exiting:', describeError(err));
    }
  }
  const now = Date.now();
  if (!relaunchedAt || now - relaunchedAt >= RELAUNCH_MIN_MS) {
    const args = process.argv.slice(1).filter((arg) => !arg.startsWith(RELAUNCH_FLAG));
    try {
      app.releaseSingleInstanceLock();
    } catch {
      // (nothing to release)
    }
    app.relaunch({ args: [...args, `${RELAUNCH_FLAG}${now}`] });
  }
  app.exit(1);
}

process.on('uncaughtException', (err) => {
  console.error('[xeni] uncaught exception:', describeError(err));
  emergencyExit();
});
process.on('exit', () => media.killNow());

// Chromium stops rendering a window it calculates as covered by other windows (native window
// occlusion). For an always-on-top, mostly transparent overlay that guess can be wrong and
// stall Xeni's animations, so turn it off (merged into any existing disable-features value).
// Must run before the app is ready.
{
  const existing = app.commandLine.getSwitchValue('disable-features');
  const features = new Set(existing ? existing.split(',').filter(Boolean) : []);
  features.add('CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-features', [...features].join(','));
}

const R = G.radius;

// UI scale (Settings > Appearance > "Large size"): 1 or 1.15 (UI_SCALE_LARGE). The page is zoomed with
// webContents.setZoomFactor(S), so every CSS px in the renderer (and every design unit of
// shared/geometry.js, the view fields sent to it, the sizes it reports) stays the same, and only the
// DIP geometry in this file is multiplied: the window bounds, the margins around it, the hit and drop
// zones and the travel targets. S is the one place that does it. A length in design units / CSS px
// becomes DIP by * S (and by * view.scale too when the layout was shrunk to fit a small work area),
// and a rectangle or size the page reports (CSS px) becomes DIP by * S before main uses it.
const UI_SCALE_LARGE = 1.15;
const UI_SCALES = [1, UI_SCALE_LARGE];
let S = 1;

// Notch: the panel hangs from the top edge, with overshoot headroom on the sides and below.
const NOTCH_SIDE_PAD = 12;
const NOTCH_BOTTOM_PAD = 16;
// Docked top/left/right: the window is sized once, when docking, for the expanded panel plus
// this headroom (the far side travels far, so its overshoot needs room). There is none on the
// side touching the screen edge (the panel never overshoots toward it). Hover never resizes
// or moves the window.
const DOCK_PAD = 20;
// Dragging, travelling and docked at the bottom (never expands): just the circle (lifted to
// 1.06) and its glow, plus padding.
const DRAG_WINDOW = 84;

const EDGE_MARGIN = 8;
const EDGES = ['left', 'right', 'top', 'bottom'];
// Dropping within this distance of a display's top centre restores the notch.
const NOTCH_SNAP_X = 150;
const NOTCH_SNAP_Y = 80;
// Snap travel: longer trips take a little longer so they don't look like a jump.
const SNAP_MS = 240;
const SNAP_MAX_MS = 420;
const SNAP_MS_PER_PX = 0.15;
// Sample faster than the display so a late timer tick doesn't show as a stalled frame;
// unchanged positions are skipped.
const TICK_MS = 8;
// Resize handshake: if the renderer hasn't confirmed it is ready by then, resize anyway. The
// renderer's own fallback (RENDERER_SWAP_FALLBACK_MS, 160) is longer, so it normally shows
// its content again only after main has confirmed the resize.
const MAIN_SWAP_FALLBACK_MS = 80;
// Click-through follows the real cursor, checked this often while it matters, and for this
// long after the window moves, resizes or changes layout (it may now be under the cursor).
const HIT_POLL_MS = 60;
const HIT_GRACE_MS = 300;
// Context menu at the bottom dock: the window grows to fit it above the circle.
const MENU_MARGIN = 8;
const MENU_GAP = 6;
// The focus helper is loaded this long after startup (see focusRestore()).
const FOCUS_PRELOAD_MS = 2000;
// Shelf: while the left button is held within this distance of the notch pill, the open panel
// or the docked circle (something may be dragged onto Xeni), the window is kept able to receive
// the drag.
const DROP_MARGIN = 40;

let win = null;
let quitting = false;
let placement = { mode: 'notch' }; // or { mode: 'dock', displayId, edge, along }
let view = null; // layout last sent to the renderer
let circleInWindow = null; // circle centre in window coords while dragging and snapping
let drag = null; // { x, y, width, height }: the drag window's current bounds
let tween = null;
let layoutSeq = 0;
let pendingLayout = null; // a resize waiting for the renderer: { id, bounds, timer, onCommit, onCancel }
// Reported by the renderer. animating: an expand/collapse animation is running;
// collapsePending: the panel's collapse timer is waiting.
let ui = { expanded: false, menu: null, pressed: false, dragOut: false, animating: false, collapsePending: false };
let clickable = null;
let hitPoll = null;
let hitGraceUntil = 0;
let dropHover = false; // left button held near the drop target (see input.js)
let leftButtonDown = false; // the physical left button, as last sent to the renderer
let holdOnXeni = false; // the left button went down over Xeni's visible shape (a press, not a drop)
let shelfDragOutId = null; // a file/folder/image being dragged out with startDrag

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Launched again: Xeni stays where it is and the mascot wakes up.
  app.on('second-instance', () => {
    if (win) win.webContents.send('xeni:wake');
  });
  app.whenReady().then(() => {
    // Xeni needs no web permissions (camera, notifications, ...): deny every request.
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    // No application menu, so none of its shortcuts (reload, DevTools, ...) exist.
    Menu.setApplicationMenu(null);
    // Settings (settings.js): settings.json, read before anything that keeps a value in it.
    settings.init();
    S = readUiScale(); // before the first layout
    // Mascot skins (skins.js): loaded from assets/skins once, before the page asks for one.
    skins.init((skin) => sendToXeni('xeni:skin-changed', skin));
    skinModes.init((value) => sendToXeni('xeni:skin-modes-changed', value));
    defineSettings();
    // Start with Windows (startup.js): off by default; the saved choice (the menu and Settings change it).
    startup.init();
    createWindow();
    // The media helper (media.js): Xeni's only child process.
    media.start(sendMediaState);
    // Projects (projects.js): the list, the IDE launcher and its dialogs.
    projects.init(() => (win && !win.isDestroyed() ? win : null), sendProjects);
    // Eyedropper colours (colors/color-store.js): colors.json in userData, written at once on every change.
    colorStore.init(path.join(app.getPath('userData'), 'colors.json'));
    // Timers (timers.js): the countdown timer and the pomodoro.
    timers.init(sendTimers, sendTimerEnded);
    // Reminders (reminders.js): the store and the scheduler (one timeout, never a poll).
    reminders.init({ changed: sendRemindersChanged, due: sendReminderDue, missed: sendRemindersMissed });
    watchClockChanges();
    // Agents (agents/index.js): status and permission requests for Claude Code and Codex hooks.
    require('./agents').init({ getWindow: () => win, send: sendToXeni });
    // Text snippets (snippets.js): the saved list; snippet-flow.js takes them out (copy, drop).
    snippets.init((list) => sendToXeni('xeni:snippets', list));
    // Wallpapers (wallpapers.js): the stored pictures and the desktop wallpaper.
    wallpapers.init(() => (win && !win.isDestroyed() ? win : null), sendWallpapers, sendWallpaperConversion);
    // System glance (system.js): network, CPU and RAM, sampled only while the renderer shows them.
    system.init(sendSystem);
    // Mic and camera indicators (privacy.js): polled only while the renderer shows the mascot.
    privacy.init(sendPrivacy);
    // Load the focus helper (koffi + user32) in the background, so the first context menu
    // doesn't pause on it. focusRestore() still loads it on demand if this hasn't run yet.
    setTimeout(() => {
      if (!quitting) focusRestore();
    }, FOCUS_PRELOAD_MS);
    shelf.init(sendShelf);
    // Zip mode (zip.js): its temp folder is emptied now (left over from a crash) and on quit.
    zip.init(sendZipStatus);
    startInputWatch();
    screen.on('display-added', reflow);
    screen.on('display-removed', reflow);
    screen.on('display-metrics-changed', reflow);
    // Always on top: after display changes and resume/unlock, raise Xeni if (and only if) a real
    // window ended up above it; plus the topmost style safety net (ontop.js).
    for (const name of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(name, raiseIfCovered);
    powerMonitor.on('resume', raiseIfCovered);
    powerMonitor.on('unlock-screen', raiseIfCovered);
    // Displays may have changed while asleep or locked.
    powerMonitor.on('resume', reflow);
    powerMonitor.on('unlock-screen', reflow);
    // Timers are end timestamps: after sleep or unlock, show where they are now.
    powerMonitor.on('resume', () => timers.checkNow());
    powerMonitor.on('unlock-screen', () => timers.checkNow());
    // Reminders are moments too: re-checked and re-armed against the new now.
    powerMonitor.on('resume', () => reminders.checkNow());
    powerMonitor.on('unlock-screen', () => reminders.checkNow());
    // The cursor watch rests while the system sleeps or the screen is locked.
    powerMonitor.on('suspend', () => setSystemPaused('suspended', true));
    powerMonitor.on('resume', () => setSystemPaused('suspended', false));
    powerMonitor.on('lock-screen', () => setSystemPaused('locked', true));
    powerMonitor.on('unlock-screen', () => setSystemPaused('locked', false));
    startTopmostCheck();
    startCursorWatch();
  }).catch((err) => console.error('[xeni] startup failed:', describeError(err)));
  app.on('before-quit', shutdown);
  // The media helper must be gone before Xeni is: wait for it (at most its 1 s grace) once.
  let mediaStopped = false;
  app.on('will-quit', (event) => {
    if (mediaStopped || !media.isRunning()) return;
    event.preventDefault();
    media.stop().finally(() => {
      mediaStopped = true;
      app.quit();
    });
  });
  app.on('window-all-closed', () => app.quit());
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

// Integers for native window and screen APIs. `|| 0` matters: Math.round(-0.4) is -0, and V8
// won't convert -0 to an int, so Electron throws "conversion failure".
const toInt = (value) => Math.round(value) || 0;
const allFinite = (...values) => values.every(Number.isFinite);

// Bounds compare with 1px tolerance: at fractional display scaling, getBounds() can come
// back a pixel off from what was set.
function sameBounds(a, b) {
  return ['x', 'y', 'width', 'height'].every((key) => Math.abs(toInt(a[key]) - toInt(b[key])) <= 1);
}

function setWindowPosition(x, y) {
  if (!allFinite(x, y)) {
    console.warn('[xeni] ignored non-finite window position:', x, y);
    return;
  }
  win.setPosition(toInt(x), toInt(y));
  noteWindowChanged();
}

// The window must end exactly at the requested bounds: at fractional display scaling setBounds
// can land a pixel off (e.g. 196x613 for 196x612), so a difference is corrected once with a
// second setBounds that compensates for it.
function setWindowBounds({ x, y, width, height }) {
  if (!allFinite(x, y, width, height)) {
    console.warn('[xeni] ignored non-finite window bounds:', { x, y, width, height });
    return;
  }
  const target = { x: toInt(x), y: toInt(y), width: toInt(width), height: toInt(height) };
  win.setBounds(target);
  const got = win.getBounds();
  if (!exactBounds(got, target)) {
    // Within a pixel: rounding, so ask for the same bounds again. Further off: compensate.
    const close = ['x', 'y', 'width', 'height'].every((key) => Math.abs(got[key] - target[key]) <= 1);
    win.setBounds(
      close
        ? target
        : {
            x: 2 * target.x - got.x,
            y: 2 * target.y - got.y,
            width: 2 * target.width - got.width,
            height: 2 * target.height - got.height,
          },
    );
  }
  noteWindowChanged();
}

const exactBounds = (a, b) => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

function displayNearest(point) {
  return screen.getDisplayNearestPoint({ x: toInt(point.x), y: toInt(point.y) });
}

function fromXeni(event) {
  return win !== null && event.sender === win.webContents;
}

function panelSize(vertical) {
  return vertical ? { w: G.panelHeight, h: G.panelWidth } : { w: G.panelWidth, h: G.panelHeight };
}

// --- Layouts: window bounds plus the view the renderer lays itself out from -----------
// view: panelLeft/Top and cx/cy (the circle centre in the panel) are in design units; the
// renderer scales its content by `scale` (a fit-to-work-area shrink, 1 normally) and the page zoom
// S, so window px (DIP) = design units x scale x S. The bounds below are DIP.

function notchLayout(display) {
  const { w, h } = panelSize(false);
  const width = toInt((w + 2 * NOTCH_SIDE_PAD) * S);
  const height = toInt((h + NOTCH_BOTTOM_PAD) * S);
  const bounds = { x: toInt(display.bounds.x + (display.bounds.width - width) / 2), y: display.bounds.y, width, height };
  const view = {
    mode: 'notch',
    panelLeft: NOTCH_SIDE_PAD,
    panelTop: 0,
    cx: w / 2,
    cy: R,
    edge: null,
    vertical: false,
    flat: null,
    scale: 1,
  };
  // Where the circle sits just before it stretches back into the pill.
  return { bounds, circle: { x: toInt(bounds.x + (view.panelLeft + view.cx) * S), y: toInt(bounds.y + view.cy * S) }, view };
}

// The Settings panel (docs/settings-contract.md): one big panel hanging from the top centre of
// the display, in place of the expanded notch panel. Its size, in one place: SETTINGS_PANEL_SCALE
// times the expanded panel (572 x 176 -> 1716 x 528 design units), but at the UI scale S it must
// still fit: at most SETTINGS_MAX_WORK_WIDTH of the work area's width and SETTINGS_MAX_WORK_HEIGHT of
// its height (a small margin). At S = 1 the original rule (each side capped on its own, never below
// the expanded panel); at a larger S, only when the full size does not fit, shrunk as one (the panel
// keeps its proportions, never below half the expanded panel).
const SETTINGS_PANEL_SCALE = 3;
const SETTINGS_MAX_WORK_WIDTH = 0.85;
const SETTINGS_MAX_WORK_HEIGHT = 0.8;
const SETTINGS_RESIZE_MAX_MS = 3000; // the open / close answer comes by then whatever happens

function settingsSize(display) {
  const wa = display.workArea;
  const maxW = wa.width * SETTINGS_MAX_WORK_WIDTH;
  const maxH = wa.height * SETTINGS_MAX_WORK_HEIGHT;
  const fullW = G.panelWidth * SETTINGS_PANEL_SCALE;
  const fullH = G.panelHeight * SETTINGS_PANEL_SCALE;
  // What the work area allows, in design units / CSS px (the page's own units): the page lays the
  // Settings content out (and scrolls it) inside this.
  const available = { maxW: Math.floor(maxW / S), maxH: Math.floor(maxH / S) };
  const size = (w, h) => ({ w, h, ...available, capped: w < fullW || h < fullH });
  // The normal size, and at S = 1 always the original rule: width and height each capped on their own.
  if (S === 1 || (fullW * S <= maxW && fullH * S <= maxH)) {
    return size(
      Math.max(G.panelWidth, Math.floor(Math.min(fullW, maxW / S))),
      Math.max(G.panelHeight, Math.floor(Math.min(fullH, maxH / S))),
    );
  }
  // A larger scale on a work area it does not fit: shrunk as one, so the panel keeps its proportions.
  const k = Math.max(0.5, Math.min(SETTINGS_PANEL_SCALE, maxW / (G.panelWidth * S), maxH / (G.panelHeight * S)));
  return size(Math.floor(G.panelWidth * k), Math.floor(G.panelHeight * k));
}

// The notch layout, with the Settings panel's size: the same window shape (side and bottom room),
// centred at the top, so the collapsed pill stays exactly where it is. view.settings tells the renderer
// (and the hit test here) which panel this is: { w, h } its size, { maxW, maxH } the most the work area
// allows (design units, so the page can lay out and scroll inside it) and capped (it is smaller than
// its full size).
function settingsLayout(display) {
  const { w, h, maxW, maxH, capped } = settingsSize(display);
  const width = toInt((w + 2 * NOTCH_SIDE_PAD) * S);
  const height = toInt((h + NOTCH_BOTTOM_PAD) * S);
  const bounds = { x: toInt(display.bounds.x + (display.bounds.width - width) / 2), y: display.bounds.y, width, height };
  return {
    bounds,
    view: {
      mode: 'notch',
      panelLeft: NOTCH_SIDE_PAD,
      panelTop: 0,
      cx: w / 2,
      cy: R,
      edge: null,
      vertical: false,
      flat: null,
      scale: 1,
      settings: { w, h, maxW, maxH, capped },
    },
  };
}

// The panel's width in design units (the Settings panel's when it is up).
const panelWidthOf = (v) => (v && v.settings ? v.settings.w : G.panelWidth);

// The display the window is on (its top centre: the notch and the Settings panel hang there).
function windowDisplay() {
  const b = win.getBounds();
  return displayNearest({ x: b.x + b.width / 2, y: b.y + 1 });
}

// `along` is the circle centre's distance from the work area's left (top/bottom edges) or
// top (left/right edges).
//   left/right: the vertical panel, flush against the edge (that side is flat), centred
//               vertically on the circle and clamped inside the work area
//   top:        the horizontal top panel, centred on the circle where it fits
//   bottom:     never expands, so just the small circle window
// If the work area is too small for the panel, everything (circle included) is scaled down.
function dockLayout(display, edge, along) {
  const wa = display.workArea;
  const right = wa.x + wa.width;
  const bottom = wa.y + wa.height;
  const vertical = edge === 'left' || edge === 'right';

  if (edge === 'bottom') {
    const inset = (EDGE_MARGIN + R) * S;
    const circle = { x: toInt(clamp(wa.x + along, wa.x + inset, right - inset)), y: toInt(bottom - inset) };
    const small = dragLayout(circle);
    return { ...small, circle, along: circle.x - wa.x, view: { ...small.view, edge } };
  }

  const { w, h } = panelSize(vertical);
  const margin = EDGE_MARGIN * S;
  // The window (panel plus its headroom on both ends of the long side) and the margins must fit.
  const needed = ((vertical ? h : w) + 2 * DOCK_PAD) * S + 2 * margin;
  const available = vertical ? wa.height : wa.width;
  const scale = Math.min(1, available / needed); // the fit-to-work-area shrink (the view's scale)
  const k = scale * S; // design units -> DIP
  const panelW = w * k;
  const panelH = h * k;
  const inset = margin + R * k;

  const circle = vertical
    ? { x: edge === 'left' ? wa.x + inset : right - inset, y: clamp(wa.y + along, wa.y + inset, bottom - inset) }
    : { x: clamp(wa.x + along, wa.x + inset, right - inset), y: wa.y + inset };
  circle.x = toInt(circle.x);
  circle.y = toInt(circle.y);

  const panelX = toInt(
    vertical
      ? edge === 'left' ? wa.x : right - panelW
      : clamp(circle.x - panelW / 2, wa.x + margin, right - margin - panelW)
  );
  const panelY = toInt(
    vertical ? clamp(circle.y - panelH / 2, wa.y + margin, bottom - margin - panelH) : wa.y + margin
  );

  // Headroom, except on the side against the screen edge.
  const pad = toInt(DOCK_PAD * k);
  const padLeft = edge === 'left' ? 0 : pad;
  const padRight = edge === 'right' ? 0 : pad;
  const padTop = edge === 'top' ? 0 : pad;

  return {
    bounds: {
      x: panelX - padLeft,
      y: panelY - padTop,
      width: toInt(panelW) + padLeft + padRight,
      height: toInt(panelH) + padTop + pad,
    },
    circle,
    along: vertical ? circle.y - wa.y : circle.x - wa.x,
    view: {
      mode: 'circle',
      panelLeft: padLeft / k,
      panelTop: padTop / k,
      cx: (circle.x - panelX) / k,
      cy: (circle.y - panelY) / k,
      edge,
      vertical,
      flat: vertical ? edge : null,
      scale,
    },
  };
}

function dragLayout(circle) {
  const size = toInt(DRAG_WINDOW * S);
  const half = size / 2;
  return {
    bounds: { x: toInt(circle.x - half), y: toInt(circle.y - half), width: size, height: size },
    circleInWindow: { x: half, y: half },
    view: {
      mode: 'circle',
      panelLeft: DRAG_WINDOW / 2 - R,
      panelTop: DRAG_WINDOW / 2 - R,
      cx: R,
      cy: R,
      edge: null,
      vertical: false,
      flat: null,
      scale: 1,
    },
  };
}

function placementLayout() {
  const display = screen.getAllDisplays().find((d) => d.id === placement.displayId);
  if (!display) return notchLayout(screen.getPrimaryDisplay());
  return placement.mode === 'dock' ? dockLayout(display, placement.edge, placement.along) : notchLayout(display);
}

// settle: null (instant), or 'dock' / 'notch' after moving Xeni there: the renderer reveals the
// final layout with a short fade once the window has its final bounds.
//
// Resize handshake, so the page and the window never disagree for a frame: main sends the
// layout for the new bounds; the renderer hides the page and replies ready once a hidden frame
// is on screen; main resizes the window and says so; the renderer waits for the resize event
// with the new size plus one frame, then applies the layout (the mascot keeps its screen
// position) and reveals the page in that same frame. onCommit runs once the window has its
// new bounds. If the resize is cancelled instead (a newer layout that
// needs no resize replaced it), onCommit never runs and onCancel runs, so the caller can
// recover rather than wait forever.
function applyLayout(layout, settle = null, onCommit = null, onCancel = null) {
  view = layout.view;
  const id = ++layoutSeq;
  const current = win.getBounds();
  noteWindowChanged();
  if (sameBounds(current, layout.bounds)) {
    // A newer layout that needs no resize replaces any resize still pending: that one is
    // dropped (the renderer drops its settle animation too), so only the latest animates.
    cancelPendingLayout();
    win.webContents.send('xeni:layout', { ...view, settle, id, swap: false });
    onCommit?.();
    updateHitTest();
    return;
  }
  commitPendingLayout(); // never leave an older resize hanging
  const resize =
    Math.abs(current.width - toInt(layout.bounds.width)) > 1 || Math.abs(current.height - toInt(layout.bounds.height)) > 1;
  pendingLayout = {
    id,
    bounds: layout.bounds,
    onCommit,
    onCancel,
    timer: setTimeout(() => commitPendingLayout(id), MAIN_SWAP_FALLBACK_MS),
  };
  win.webContents.send('xeni:layout', {
    ...view,
    settle,
    id,
    swap: true,
    resize,
    // The page confirms the resize against window.innerWidth/Height, which are CSS px (DIP / S).
    size: { width: toInt(layout.bounds.width) / S, height: toInt(layout.bounds.height) / S },
  });
}

// Apply the pending resize (only the one with this id, when given).
function commitPendingLayout(id) {
  if (!pendingLayout || (id !== undefined && pendingLayout.id !== id)) return;
  const { id: committedId, bounds, timer, onCommit } = pendingLayout;
  pendingLayout = null;
  clearTimeout(timer);
  // While dragging, the window follows the cursor: use where the drag has got to.
  setWindowBounds(drag ? { ...bounds, x: drag.x, y: drag.y } : bounds);
  win.webContents.send('xeni:bounds-applied', committedId);
  onCommit?.();
  updateHitTest();
  runPendingReflow();
}

// Drop the pending resize without applying it. Its onCommit is explicitly rejected: it does
// not run, and onCancel runs instead.
function cancelPendingLayout() {
  if (!pendingLayout) return;
  const { timer, onCancel } = pendingLayout;
  clearTimeout(timer);
  pendingLayout = null;
  onCancel?.();
  runPendingReflow();
}

ipcMain.on('xeni:layout-ready', (event, id) => {
  if (fromXeni(event) && Number.isInteger(id)) commitPendingLayout(id);
});

// Only when the bounds actually change: a no-op re-layout would still cut any running
// animation short (layouts are applied without transitions). Also brings Xeni back to its
// saved spot when that display is reconnected.
function reflow() {
  if (!win || quitting || view?.menuSpace) return;
  if (drag || tween || pendingLayout) {
    reflowPending = true; // run again once that move, snap or resize is done
    return;
  }
  reflowPending = false;
  // The Settings panel stays up: sized again for the display it is on (one that changed).
  if (view?.settings) {
    const next = settingsLayout(windowDisplay());
    if (!sameBounds(win.getBounds(), next.bounds)) applyLayout(next);
    return;
  }
  const layout = placementLayout();
  if (!sameBounds(win.getBounds(), layout.bounds)) applyLayout(layout);
}

// A display change came in during a move, snap or resize. Run it after the code that just
// finished (not inside it), as a microtask: reflow() waits again if something else started.
let reflowPending = false;

function runPendingReflow() {
  if (!reflowPending) return;
  queueMicrotask(() => {
    if (reflowPending) reflow();
  });
}

// --- Click-through follows the real cursor ------------------------------------------------
// The window is clickable only while the cursor is over what Xeni actually shows (pill,
// circle, open panel, open menu); everywhere else it is click-through with mouse moves
// forwarded, so hover still works. Checked when the renderer reports the cursor arriving or
// its state changing, and every HIT_POLL_MS only while the cursor is inside the window, a
// button is held on Xeni, a drag is running, or for HIT_GRACE_MS after the window moved,
// resized or changed layout. With the cursor outside the window there is no polling; the
// next forwarded move over the window starts it again (also for an open or locked panel), and
// so does main's own cursor watch (below), which needs no forwarded input at all: Windows
// withholds forwarded moves from Xeni while an elevated (administrator) window is active.

function setClickable(value) {
  if (value === clickable) return;
  clickable = value;
  if (value) {
    win.setIgnoreMouseEvents(false);
  } else {
    win.setIgnoreMouseEvents(true, { forward: true });
  }
}

function cursorInWindow() {
  const cursor = screen.getCursorScreenPoint();
  const b = win.getBounds();
  const x = cursor.x - b.x;
  const y = cursor.y - b.y;
  return { inside: x >= 0 && y >= 0 && x < b.width && y < b.height, x, y };
}

// design units -> window px (DIP) for the current view
const viewK = () => (view.scale || 1) * S;

// x, y in window px (DIP) -> panel coords in design units.
function toPanel(x, y) {
  const k = viewK();
  return { x: x / k - view.panelLeft, y: y / k - view.panelTop };
}

// margin: grow the shape by this many window px (only the cursor watch uses one).
function overPanel(x, y, margin = 0) {
  const p = toPanel(x, y);
  const m = margin / viewK();
  const { w, h } = view.settings || panelSize(view.vertical); // the Settings panel: all of it
  return p.x >= -m && p.y >= -m && p.x <= w + m && p.y <= h + m;
}

function overVisibleShape(x, y, margin = 0) {
  const menu = ui.menu;
  if (menu && x >= menu.x - margin && y >= menu.y - margin && x <= menu.x + menu.width + margin && y <= menu.y + menu.height + margin) {
    return true;
  }
  if (ui.expanded) return overPanel(x, y, margin);
  const p = toPanel(x, y);
  const m = margin / viewK();
  if (view.mode === 'notch') {
    const left = (panelWidthOf(view) - G.pillWidth) / 2;
    return p.x >= left - m && p.x <= left + G.pillWidth + m && p.y >= -m && p.y <= G.pillHeight + m;
  }
  return Math.hypot(p.x - view.cx, p.y - view.cy) <= R + m;
}

// A press or drag in progress keeps the window clickable no matter where the cursor is: going
// click-through mid-press makes Windows drop the mouse capture, which ends the drag.
// The same goes for a shelf item being dragged in (dropHover) or out (ui.dragOut for text and
// links, shelfDragOutId for files, folders and images): the window must take the drag.
function forcedClickable() {
  return Boolean(drag) || ui.pressed || ui.dragOut || shelfDragOutId !== null || dropHover;
}

// Lost-mouseleave watchdog. The page's mouseleave on the open panel can go missing (e.g. when
// click-through turns on just as the cursor leaves, and the window is reordered right after),
// leaving the panel open. When main has seen the cursor away from Xeni's visible shape (outside
// the window, or over its transparent area) for CURSOR_AWAY_MS without a break, it tells the
// page once; the page then runs its normal mouse-leave handling, with all its guards. One
// timeout, started when the cursor leaves and cancelled when it comes back.
// Skipped when the cursor is away on purpose: the left button is held, a shelf item is being
// dragged out, or a drop is hovering. Then nothing is sent until the cursor has come back and
// left again.
// A departure skipped that way is remembered (cursorAwaySkipped): once the reason clears and the
// cursor is still away from the shape, the timeout is started then (rearmCursorAway). Still one
// message per departure.
const CURSOR_AWAY_MS = 400;
let cursorAway = true; // until the cursor is first seen over Xeni
let cursorAwayTimer = null;
let cursorAwaySkipped = false;

function cursorAwayOnPurpose() {
  return Boolean(inputWatch?.isLeftButtonDown()) || ui.dragOut || shelfDragOutId !== null || dropHover;
}

function trackCursorAway(away) {
  if (away === cursorAway) return;
  cursorAway = away;
  clearTimeout(cursorAwayTimer);
  cursorAwayTimer = null;
  cursorAwaySkipped = false;
  if (!away) return;
  if (cursorAwayOnPurpose()) {
    cursorAwaySkipped = true;
    return;
  }
  startCursorAwayTimer();
}

function startCursorAwayTimer() {
  clearTimeout(cursorAwayTimer);
  cursorAwayTimer = setTimeout(() => {
    cursorAwayTimer = null;
    if (!win || win.isDestroyed() || quitting || !cursorAway) return;
    if (cursorAwayOnPurpose()) {
      cursorAwaySkipped = true;
      return;
    }
    win.webContents.send('xeni:cursor-outside');
  }, CURSOR_AWAY_MS);
}

// The reason a departure was skipped may have cleared (button released, drag-out finished,
// drop hover ended): if the cursor is still away from Xeni's visible shape, start the timeout
// now. If it is back over the shape, nothing to do.
function rearmCursorAway() {
  if (!cursorAwaySkipped || cursorAwayTimer || !win || win.isDestroyed() || quitting || cursorAwayOnPurpose()) return;
  const { inside, x, y } = cursorInWindow();
  if (inside && overVisibleShape(x, y)) {
    cursorAwaySkipped = false;
    return;
  }
  cursorAwaySkipped = false;
  cursorAway = true;
  startCursorAwayTimer();
}

function updateHitTest() {
  if (!win || quitting) return;
  const { inside, x, y } = cursorInWindow();
  const over = inside && overVisibleShape(x, y);
  setClickable(forcedClickable() || over);
  trackCursorAway(!over);
  if (forcedClickable() || inside || performance.now() < hitGraceUntil) {
    startHitPolling();
  } else {
    stopHitPolling();
  }
}

function startHitPolling() {
  if (!hitPoll && win && !quitting) hitPoll = setInterval(updateHitTest, HIT_POLL_MS);
}

// The window moved, resized or changed layout: it may now be under (or away from) a cursor
// that isn't moving, so keep checking for a moment.
function noteWindowChanged() {
  hitGraceUntil = performance.now() + HIT_GRACE_MS;
  startHitPolling();
}

function stopHitPolling() {
  if (!hitPoll) return;
  clearInterval(hitPoll);
  hitPoll = null;
  // The renderer reports the cursor again on its next forwarded mouse move (and main's cursor
  // watch notices it too).
  if (win && !quitting) win.webContents.send('xeni:pointer-away');
}

// --- Cursor watch ------------------------------------------------------------------------------
// Main's own look at the cursor (screen.getCursorScreenPoint only), so Xeni wakes up even when
// no forwarded mouse move arrives: while an elevated window is active, Windows withholds those
// from Xeni. When the cursor is within CURSOR_SHAPE_MARGIN px of Xeni's visible shape and the
// hit poll isn't running, it starts it the same way pointerIn does (updateHitTest); the poll
// then makes the window interactive, and the page gets real mouse events directly.
// One unref'd timeout chain: every CURSOR_WATCH_MS, or CURSOR_WATCH_NEAR_MS while the cursor
// is within CURSOR_NEAR_PX of the window. Rests while the window is hidden, the screen is
// locked or the system is suspended; nothing to do when the cursor hasn't moved and the poll
// already matches.
const CURSOR_WATCH_MS = 150;
const CURSOR_WATCH_NEAR_MS = 50;
const CURSOR_NEAR_PX = 120;
const CURSOR_SHAPE_MARGIN = 6;
const systemPaused = { suspended: false, locked: false };

// The screen locked or the system suspended (or back): the cursor watch and the system glance's
// sampling rest meanwhile, and the renderer is told (xeni:power) so the media wave and timers
// stop too.
function setSystemPaused(key, value) {
  const before = systemPaused.suspended || systemPaused.locked;
  systemPaused[key] = value;
  const after = systemPaused.suspended || systemPaused.locked;
  system.setPaused(after);
  privacy.setPaused(after);
  if (after !== before && !quitting) {
    // The topmost pollers and the left-button poll rest too (and wake on unlock or resume).
    if (after) {
      topmostCheck?.pause();
      inputWatch?.pause();
    } else {
      topmostCheck?.resume();
      inputWatch?.resume();
    }
  }
  if (after !== before && win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    win.webContents.send('xeni:power', after);
  }
}
let cursorWatchTimer = null;
let cursorWatchLast = null; // { x, y } at the last check

function startCursorWatch() {
  scheduleCursorWatch(CURSOR_WATCH_MS);
}

function scheduleCursorWatch(delay) {
  clearTimeout(cursorWatchTimer);
  cursorWatchTimer = null;
  if (quitting) return;
  cursorWatchTimer = setTimeout(cursorWatchTick, delay);
  cursorWatchTimer.unref?.();
}

function cursorWatchTick() {
  cursorWatchTimer = null;
  let delay = CURSOR_WATCH_MS;
  try {
    if (win && !win.isDestroyed() && win.isVisible() && view && !systemPaused.suspended && !systemPaused.locked) {
      const cursor = screen.getCursorScreenPoint();
      const b = win.getBounds();
      const dx = Math.max(b.x - cursor.x, 0, cursor.x - (b.x + b.width));
      const dy = Math.max(b.y - cursor.y, 0, cursor.y - (b.y + b.height));
      if (Math.hypot(dx, dy) <= CURSOR_NEAR_PX) delay = CURSOR_WATCH_NEAR_MS;
      const moved = !cursorWatchLast || cursor.x !== cursorWatchLast.x || cursor.y !== cursorWatchLast.y;
      cursorWatchLast = cursor;
      if (moved || !hitPoll) {
        const over = overVisibleShape(cursor.x - b.x, cursor.y - b.y, CURSOR_SHAPE_MARGIN);
        if (over && !hitPoll) updateHitTest();
      }
    }
  } catch {
    // Never let a failed read stop the watch.
  }
  scheduleCursorWatch(delay);
}

const isRect = (r) => r !== null && typeof r === 'object' && allFinite(r.x, r.y, r.width, r.height);

// A rectangle in window px (DIP), clamped to the window. (The page reports CSS px: multiply by S first.)
function clampToWindow(r) {
  const { width, height } = win.getBounds();
  const x = clamp(r.x, 0, width);
  const y = clamp(r.y, 0, height);
  return { x, y, width: clamp(r.width, 0, width - x), height: clamp(r.height, 0, height - y) };
}

ipcMain.on('xeni:ui-state', (event, state) => {
  if (!fromXeni(event) || state === null || typeof state !== 'object') return;
  if (typeof state.expanded !== 'boolean' || typeof state.pressed !== 'boolean') return;
  if (typeof state.dragOut !== 'boolean' || (state.menu !== null && !isRect(state.menu))) return;
  if (typeof state.animating !== 'boolean' || typeof state.collapsePending !== 'boolean') return;
  const dragOutEnded = ui.dragOut && !state.dragOut;
  ui = {
    expanded: state.expanded,
    // the page's rectangle is in CSS px: DIP = x S
    menu: state.menu === null ? null : clampToWindow({ x: state.menu.x * S, y: state.menu.y * S, width: state.menu.width * S, height: state.menu.height * S }),
    pressed: state.pressed,
    dragOut: state.dragOut,
    animating: state.animating,
    collapsePending: state.collapsePending,
  };
  updateHitTest();
  if (dragOutEnded) rearmCursorAway();
});

ipcMain.on('xeni:pointer-in', (event) => {
  if (fromXeni(event)) updateHitTest();
});

ipcMain.handle('xeni:cursor-over-panel', (event) => {
  if (!fromXeni(event)) return false;
  const { inside, x, y } = cursorInWindow();
  return inside && overPanel(x, y);
});

// --- Keyboard focus on demand ---------------------------------------------------------------
// focus.js (koffi + user32) is loaded only in the instance holding the single-instance lock:
// in the background shortly after startup, or here on first use if that hasn't happened yet.
// A second launch, which exits straight away, never loads native code.
let focusHelper = null;

function focusRestore() {
  if (!focusHelper) focusHelper = require('./focus');
  return focusHelper;
}

// The window is created non-focusable, so clicks never take focus from the user's app. The
// renderer asks for the keyboard (context menu, fields marked data-needs-keyboard) and gives
// it back when done. Right before taking focus, the window that had it is remembered (see
// focus.js); giving it back focuses exactly that window again, and only if Xeni still has
// focus. If the user already clicked another app, Xeni just becomes non-focusable again.
// Never blur(): Windows would pick the next window in z-order, often not the previous app.

ipcMain.on('xeni:keyboard', (event, wanted) => {
  if (!fromXeni(event) || typeof wanted !== 'boolean') return;
  if (wanted) {
    if (!win.isFocused()) focusRestore().rememberForeground(win.getNativeWindowHandle());
    win.setFocusable(true);
    win.focus();
    reapplyClickThrough();
    raiseIfCovered();
    return;
  }
  if (!win.isFocusable()) return;
  const hadFocus = win.isFocused();
  win.setFocusable(false);
  if (hadFocus) {
    focusRestore().restoreForeground();
  } else {
    focusRestore().forgetForeground();
  }
  reapplyClickThrough();
  raiseIfCovered();
});

// A write that really happens: the cache is dropped and the window is made clickable first, so
// the setting that follows (click-through or not, from the cursor) is a genuine change.
function forceClickThroughWrite() {
  if (!win || win.isDestroyed() || quitting || !win.isVisible()) return;
  win.setIgnoreMouseEvents(false);
  clickable = null;
  updateHitTest();
}

// setFocusable rewrites the window's extended style; the click-through setting is applied again
// right after (not just from the cached value), so the window can never be left ignoring the
// mouse, or taking it, against what the cursor says.
function reapplyClickThrough() {
  if (!win || win.isDestroyed()) return;
  clickable = null;
  updateHitTest();
}

// --- Placement persistence ---------------------------------------------------------------

function placementFile() {
  return path.join(app.getPath('userData'), 'placement.json');
}

function loadPlacement() {
  try {
    const saved = JSON.parse(fs.readFileSync(placementFile(), 'utf8'));
    if (!Number.isFinite(saved.displayId)) return { mode: 'notch' };
    if (saved.mode === 'notch') return { mode: 'notch', displayId: saved.displayId };
    if (saved.mode === 'dock' && EDGES.includes(saved.edge) && Number.isFinite(saved.along)) {
      return { mode: 'dock', displayId: saved.displayId, edge: saved.edge, along: saved.along };
    }
  } catch {
    // Missing or unreadable: start at the notch.
  }
  return { mode: 'notch' };
}

// One write at a time, each to a temp file renamed over the real one, so a crash or two
// quick drops can't leave a half-written file. A save during a write only queues the latest.
let saving = false;
let queuedSave = null;

function savePlacement() {
  queuedSave = JSON.stringify(placement);
  if (!saving) flushSaves().catch((err) => console.error('[xeni] could not save placement:', describeError(err)));
}

async function flushSaves() {
  saving = true;
  const file = placementFile();
  const temp = `${file}.tmp`;
  while (queuedSave !== null) {
    const data = queuedSave;
    queuedSave = null;
    try {
      await fs.promises.writeFile(temp, data);
      await fs.promises.rename(temp, file);
    } catch (err) {
      console.error('[xeni] could not save placement:', describeError(err));
    }
  }
  saving = false;
}

// --- Drag, drop and snap -----------------------------------------------------------------
// The renderer signals drag start/move/end from its pointer events; main reads the real
// cursor (consistent across monitors with different scaling) and moves the window, keeping
// the circle centred under the cursor. Moves use setPosition and only when the rounded spot
// changes; the exact size is re-applied by the layout that ends every drag and snap.

function stopTween() {
  clearInterval(tween);
  tween = null;
}

// Travel at the small circle size, timed by elapsed time with an ease-out curve, so a late
// tick only skips ahead instead of slowing the move. No IPC, disk writes or resizes on the way.
function tweenCircleTo(circle, done) {
  const [fromX, fromY] = win.getPosition();
  const toX = toInt(circle.x - circleInWindow.x);
  const toY = toInt(circle.y - circleInWindow.y);
  const distance = Math.hypot(toX - fromX, toY - fromY);
  const duration = clamp(SNAP_MS + distance * SNAP_MS_PER_PX, SNAP_MS, SNAP_MAX_MS);
  const start = performance.now();
  let lastX = fromX;
  let lastY = fromY;
  stopTween();
  tween = setInterval(() => {
    const t = Math.min(1, (performance.now() - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3); // ease-out cubic
    const x = toInt(fromX + (toX - fromX) * eased);
    const y = toInt(fromY + (toY - fromY) * eased);
    if (x !== lastX || y !== lastY) {
      lastX = x;
      lastY = y;
      setWindowPosition(x, y);
    }
    if (t === 1) {
      stopTween();
      done();
      runPendingReflow();
    }
  }, TICK_MS);
}

function nearNotch(display, circle) {
  const { x, y, width } = display.bounds;
  return Math.abs(circle.x - (x + width / 2)) <= NOTCH_SNAP_X * S && circle.y - y <= NOTCH_SNAP_Y * S;
}

function nearestEdge(wa, circle) {
  const distance = {
    left: circle.x - wa.x,
    right: wa.x + wa.width - circle.x,
    top: circle.y - wa.y,
    bottom: wa.y + wa.height - circle.y,
  };
  return EDGES.reduce((best, edge) => (distance[edge] < distance[best] ? edge : best));
}

ipcMain.on('xeni:drag-start', (event) => {
  if (!fromXeni(event)) return;
  if (drag || quitting) {
    // Turned down: hand the current layout back, marked cancelled, so the renderer drops the
    // drag instead of staying a lone circle.
    win.webContents.send('xeni:layout', { ...view, settle: null, id: ++layoutSeq, swap: false, cancelled: true });
    return;
  }
  stopTween();
  // A drag ends a visit to the notch (a reminder alert's; the zip prompt blocks drags): Xeni
  // stays where it is put, and the visit's way back is skipped (for every owner).
  zipTrip = null;
  tripOwners.clear();
  // The press that moves Xeni is never a drop: no drop hover until it is released.
  holdOnXeni = true;
  setDropHover(false);
  // The window shrinks to the drag size once, here, with the circle under the cursor.
  const layout = dragLayout(screen.getCursorScreenPoint());
  circleInWindow = layout.circleInWindow;
  drag = { ...layout.bounds };
  updateHitTest(); // clickable for the whole drag, starting now
  applyLayout(layout);
});

ipcMain.on('xeni:drag-move', (event) => {
  if (!fromXeni(event) || !drag) return;
  const cursor = screen.getCursorScreenPoint();
  const x = toInt(cursor.x - circleInWindow.x);
  const y = toInt(cursor.y - circleInWindow.y);
  if (x === drag.x && y === drag.y) return;
  drag.x = x;
  drag.y = y;
  if (!pendingLayout) setWindowPosition(x, y);
});

ipcMain.on('xeni:drag-end', (event) => {
  if (!fromXeni(event) || !drag) return;
  commitPendingLayout(); // a very short flick can end before the drag window is in place
  const dropped = { x: drag.x + circleInWindow.x, y: drag.y + circleInWindow.y };
  drag = null;

  // workArea keeps the dock clear of the taskbar.
  const display = displayNearest(dropped);
  let next;
  let target;
  if (nearNotch(display, dropped)) {
    next = { mode: 'notch', displayId: display.id };
    target = notchLayout(display);
  } else {
    const wa = display.workArea;
    const edge = nearestEdge(wa, dropped);
    const along = edge === 'left' || edge === 'right' ? dropped.y - wa.y : dropped.x - wa.x;
    target = dockLayout(display, edge, along);
    next = { mode: 'dock', displayId: display.id, edge, along: target.along };
  }

  settleAt(target, next);
});

// Snap the circle to its target, then save the placement and settle into it.
function settleAt(target, next) {
  tweenCircleTo(target.circle, () => {
    placement = next;
    savePlacement(); // the only disk write, once per drop or return home
    applyLayout(target, next.mode);
  });
}

// Click on the bottom-docked circle: back to the notch at the top centre of the current
// display. The bottom dock is already the small circle window, so it travels as is, and only
// resizes to the notch window (then fades in as the pill) after it arrives.
ipcMain.on('xeni:go-home', (event) => {
  if (!fromXeni(event) || drag || tween || placement.mode !== 'dock') return;
  const bounds = win.getBounds();
  const k = viewK();
  circleInWindow = { x: (view.panelLeft + view.cx) * k, y: (view.panelTop + view.cy) * k };
  const circle = { x: bounds.x + circleInWindow.x, y: bounds.y + circleInWindow.y };
  const display = displayNearest(circle);
  const goHome = () => settleAt(notchLayout(display), { mode: 'notch', displayId: display.id });
  const small = dragLayout(circle);
  if (sameBounds(bounds, small.bounds)) {
    goHome();
  } else {
    // Shrink to the circle first and travel only once the resize is done. If that resize is
    // cancelled, the trip is called off: the renderer gets the layout marked cancelled, so it
    // stops waiting ("settling") at once instead of on its fallback timer.
    circleInWindow = small.circleInWindow;
    applyLayout(small, null, goHome, () => {
      win.webContents.send('xeni:layout', { ...view, settle: null, id: ++layoutSeq, swap: false, cancelled: true });
    });
  }
});

// --- Context menu at the bottom dock ----------------------------------------------------
// The bottom dock window is only the circle, so while the menu is open it grows (upward,
// and sideways as needed, inside the work area) to fit the menu above the circle. The
// circle keeps its screen position through the resize handshake.

const isSize = (s) => s !== null && typeof s === 'object' && allFinite(s.width, s.height) && s.width > 0 && s.height > 0;

ipcMain.on('xeni:menu-space', (event, size) => {
  if (!fromXeni(event) || !isSize(size) || drag || tween) return;
  // A just-closed menu may still be shrinking the window back: finish that first, so the
  // bounds read below match the current layout.
  commitPendingLayout();
  if (view.edge !== 'bottom' || view.menuSpace) return;
  const b = win.getBounds();
  const circle = { x: b.x + (view.panelLeft + view.cx) * viewK(), y: b.y + (view.panelTop + view.cy) * viewK() };
  const wa = displayNearest(circle).workArea;
  // The menu size comes from the page in CSS px; everything here is DIP.
  const menuMargin = MENU_MARGIN * S;
  const radius = R * S;
  const menuW = Math.max(0, Math.min(toInt(size.width * S), wa.width - 2 * menuMargin));
  const menuH = Math.max(0, Math.min(toInt(size.height * S), wa.height - 2 * radius - MENU_GAP * S - 2 * menuMargin));
  const width = Math.min(Math.max(b.width, menuW + 2 * menuMargin), wa.width);
  const x = clamp(circle.x - width / 2, wa.x, wa.x + wa.width - width);
  const top = Math.max(wa.y, circle.y - radius - MENU_GAP * S - menuH - menuMargin);
  const bottom = b.y + b.height;
  const bounds = { x: toInt(x), y: toInt(top), width: toInt(width), height: toInt(bottom - top) };
  const cx = circle.x - bounds.x;
  const cy = circle.y - bounds.y;
  applyLayout({ bounds, view: { ...view, panelLeft: cx / S - R, panelTop: cy / S - R, cx: R, cy: R, menuSpace: true } });
});

ipcMain.on('xeni:menu-closed', (event) => {
  if (fromXeni(event) && view.menuSpace && !drag && !tween) applyLayout(placementLayout());
});

// --- Shelf (F1) ------------------------------------------------------------------------------
// The item list lives in shelf.js; this wires it to the window. Dropping onto Xeni never takes
// focus (the window stays non-focusable; the keyboard is only ever taken for the menu).

function sendShelf() {
  if (win && !quitting) win.webContents.send('xeni:shelf', shelf.list());
}

// input.js (koffi + GetAsyncKeyState) is loaded here, after the single-instance lock, like the
// focus helper. While the left button is held near the notch pill, the open panel or the
// docked circle, the window is kept able to receive a drag; on release, a pending drag-out is
// finished.
let inputWatch = null;

function startInputWatch() {
  inputWatch = require('./input');
  inputWatch.on('hold', () => {
    if (!leftButtonDown) {
      holdOnXeni = Boolean(drag) || ui.pressed;
      if (!holdOnXeni && win && !quitting && view) {
        const { inside, x, y } = cursorInWindow();
        holdOnXeni = inside && overVisibleShape(x, y);
      }
      setLeftButton(true);
    }
    // A press on Xeni itself (to move it, open the menu, ...) is never a drop.
    const near = !holdOnXeni && nearDropTarget();
    setDropHover(near);
  });
  inputWatch.on('release', () => {
    setDropHover(false);
    setLeftButton(false);
    finishShelfDragOut();
    rearmCursorAway();
  });
  inputWatch.start();
}

function setDropHover(near) {
  if (near === dropHover) return;
  dropHover = near;
  updateHitTest();
  if (!near) rearmCursorAway();
}

// The renderer keeps hover-expand off while the button is down (a drag may be coming in), so
// it is told on every change, wherever the cursor is.
function setLeftButton(down) {
  if (down === leftButtonDown) return;
  leftButtonDown = down;
  if (win && !quitting) win.webContents.send('xeni:left-button', down);
}

// The cursor is within DROP_MARGIN of the drop target: the collapsed notch pill, the open
// panel (top, left or right), or the collapsed docked circle.
function nearDropTarget() {
  if (!win || quitting || drag || tween || !view || view.settings) return false; // Settings: no drops
  const scale = viewK();
  let rect;
  if (ui.expanded) {
    const { w, h } = panelSize(view.vertical);
    rect = { x: view.panelLeft, y: view.panelTop, w, h };
  } else if (view.mode === 'notch') {
    rect = { x: view.panelLeft + (G.panelWidth - G.pillWidth) / 2, y: view.panelTop, w: G.pillWidth, h: G.pillHeight };
  } else {
    rect = { x: view.panelLeft + view.cx - R, y: view.panelTop + view.cy - R, w: 2 * R, h: 2 * R };
  }
  const { x, y } = cursorInWindow();
  const near = (r) =>
    x >= r.x - DROP_MARGIN * S && x <= r.x + r.w + DROP_MARGIN * S && y >= r.y - DROP_MARGIN * S && y <= r.y + r.h + DROP_MARGIN * S;
  return near({ x: rect.x * scale, y: rect.y * scale, w: rect.w * scale, h: rect.h * scale });
}

ipcMain.on('xeni:shelf-add', (event, descriptors) => {
  // Ignore Xeni's own item being dropped back onto it.
  if (!fromXeni(event) || !Array.isArray(descriptors) || shelfDragOutId !== null) return;
  if (descriptors.length > shelf.MAX_ITEMS_PER_DROP) return; // too many: refused whole (the page shakes)
  const valid = descriptors.filter(shelf.validDescriptor);
  if (valid.length) addToShelf(valid, 'drop');
});

// Items accepted into the shelf (a drop, or what the screen OCR read): once the shelf has them, the page
// is told once, "xeni:item-taken" { count, source } (count: how many were really stored), so it can
// play its animation. Nothing is sent when nothing was stored.
function addToShelf(descriptors, source) {
  const before = shelf.list().length;
  return shelf.add(descriptors).then(
    () => {
      const count = Math.max(0, shelf.list().length - before);
      if (count) notifyItemTaken(count, source);
    },
    (err) => console.warn('[xeni] shelf: could not add:', describeError(err)),
  );
}

function notifyItemTaken(count, source) {
  if (win && !win.isDestroyed() && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:item-taken', { count, source });
}

// --- Screen OCR ------------------------------------------------------------------------------
// The flow (hide Xeni, capture, selection overlay, crop, read) is src/main/ocr/screen-ocr-flow.js;
// this only gives it Xeni's window and the shelf. What was read goes to the page as ordinary shelf
// descriptors, which are put on the shelf here (the page is told with xeni:item-taken, source 'ocr').
const screenOcr = createScreenOcrFlow({
  hideXeni: hideWindow,
  showXeni: () => {
    if (!win || win.isDestroyed() || quitting) return;
    show(); // showInactive: Xeni never takes the focus
    win.webContents.send('xeni:ocr-reset'); // the page clears any press, drag or pointer capture first
    noteWindowChanged();
    raiseXeni();
  },
  getXeniBounds: () => (win && !win.isDestroyed() ? win.getBounds() : null),
  // 300 ms after a cancel: Xeni must be at its pre-OCR bounds (nothing resized it for the capture),
  // and its click-through is applied again from the real cursor.
  checkXeni: (before) => {
    if (!win || win.isDestroyed() || quitting) return;
    // Up to 2 px apart is DPI rounding (the width flips between 601 and 602), not a mismatch.
    const now = win.getBounds();
    if (before && ['x', 'y', 'width', 'height'].some((key) => Math.abs(now[key] - before[key]) > 2)) {
      console.warn('[xeni] screen ocr: Xeni was not at its bounds after the capture, restored');
      setWindowBounds(before);
    }
    reapplyClickThrough();
  },
  onEnded: (reason) => {
    if (win && !win.isDestroyed() && !quitting) win.webContents.send('xeni:ocr-ended', reason);
  },
  // The panel has folded away (the page collapses it before asking): at most 1 s.
  waitForCollapsed: async () => {
    const until = Date.now() + 1000;
    while (win && !win.isDestroyed() && (ui.expanded || ui.animating) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  },
  focus: focusRestore,
  readRegion: (image) => require('./ocr/screen-read').readRegion(image),
  onItems: (items) => {
    if (!win || win.isDestroyed() || quitting) return;
    const descriptors = items
      .map((item) => (item.kind === 'link' ? { kind: 'link', url: item.url } : { kind: 'text', text: item.text }))
      .filter(shelf.validDescriptor)
      .slice(0, shelf.MAX_ITEMS_PER_DROP);
    if (!descriptors.length) return;
    addToShelf(descriptors, 'ocr');
  },
});

ipcMain.on('xeni:ocr-start', (event) => {
  if (!fromXeni(event)) return;
  if (colorPickActive) { // a colour pick has the screen: the page's lock is cleared at once
    if (win && !win.isDestroyed() && !quitting) win.webContents.send('xeni:ocr-ended', 'busy');
    return;
  }
  // Not started (one is still running): the page's lock is cleared at once.
  screenOcr.start().then((started) => {
    if (!started && win && !win.isDestroyed() && !quitting) win.webContents.send('xeni:ocr-ended', 'busy');
  });
});

// --- Eyedropper -------------------------------------------------------------------------------
// The colours are colors/color-store.js; the picking (hide Xeni, the screen, the overlay, the pixel) is
// colors/color-pick-flow.js, which only gets Xeni's hide/show pair and the focus helpers and answers
// with the picked hexes. One pick at a time, and never while a screen OCR runs (and the OCR start
// above refuses while a pick runs). The page names colours by id only: copying looks the hex up here.
let colorPickActive = false;
let colorPickHidden = false; // Xeni is hidden for a pick (raiseXeni leaves it alone)

const sendToPage = (channel, ...args) => {
  if (win && !win.isDestroyed() && !quitting && !win.webContents.isDestroyed()) win.webContents.send(channel, ...args);
};

// reason: 'picked' | 'cancelled' | 'busy' | 'full' | 'error' (the page only needs the event)
const endColorPick = (reason) => sendToPage('xeni:color-pick-ended', reason);

async function runColorPick(mode) {
  if (colorPickActive || screenOcr.isBusy()) {
    endColorPick('busy');
    return;
  }
  colorPickActive = true;
  let reason = 'cancelled';
  try {
    let hexes = [];
    try {
      const picked = await colorPickFlow.start(mode, {
        hideWindow: () => {
          colorPickHidden = true;
          hideWindow();
        },
        show: () => {
          colorPickHidden = false;
          if (!win || win.isDestroyed() || quitting) return;
          show(); // showInactive: Xeni never takes the focus
          sendToPage('xeni:ocr-reset'); // the page clears any press, drag or pointer capture first
          noteWindowChanged();
          raiseXeni();
        },
        focus: focusRestore,
      });
      hexes = Array.isArray(picked) ? picked : [];
    } catch (err) {
      console.warn('[xeni] colour pick failed:', describeError(err));
      reason = 'error';
    }
    colorPickHidden = false;
    const valid = hexes.map(colorStore.cleanHex).filter(Boolean);
    let result = null;
    if (mode === 'palette' && valid.length) result = colorStore.addPalette(valid.slice(0, colorStore.MAX_PALETTE_COLORS));
    else if (mode === 'single' && valid.length) result = colorStore.addSingle(valid[0]);
    if (result) {
      if (result.ok) {
        reason = 'picked';
        sendToPage('xeni:colors-changed', colorStore.list());
      } else {
        reason = result.error === 'full' ? 'full' : 'error';
      }
    }
  } finally {
    colorPickActive = false;
    colorPickHidden = false;
    endColorPick(reason); // always: the page clears its lock on every exit
  }
}

ipcMain.handle('xeni:colors-list', (event) => (fromXeni(event) ? colorStore.list() : []));
ipcMain.handle('xeni:colors-pick-single', (event) => {
  if (fromXeni(event)) runColorPick('single').catch(() => endColorPick('error'));
});
ipcMain.handle('xeni:colors-pick-palette', (event) => {
  if (fromXeni(event)) runColorPick('palette').catch(() => endColorPick('error'));
});
ipcMain.handle('xeni:colors-remove', (event, id) => {
  if (!fromXeni(event) || typeof id !== 'string' || id.length > 100) return false;
  if (!colorStore.remove(id)) return false;
  sendToPage('xeni:colors-changed', colorStore.list());
  return true;
});
ipcMain.handle('xeni:colors-copy', (event, id, index) => {
  if (!fromXeni(event) || typeof id !== 'string' || id.length > 100) return false;
  const item = colorStore.get(id);
  if (!item) return false;
  let hex = null;
  if (item.kind === 'single') hex = item.hex;
  else if (Number.isInteger(index) && index >= 0 && index < item.hexes.length) hex = item.hexes[index];
  if (!hex) return false;
  clipboard.writeText(hex);
  return true;
});

// "Clear" in the shelf layer: everything on the shelf goes (shelf.clear: its own copies only;
// originals stay). A drag-out in progress is over with it. No payload, nothing to validate but
// the sender.
ipcMain.on('xeni:shelf-clear', (event) => {
  if (!fromXeni(event)) return;
  shelf.clear();
  shelfDragOutId = null;
  updateHitTest();
  rearmCursorAway();
});

// A click on a text or link item in the shelf copies it: main looks the text or URL up by id
// itself, the page never sends it. Anything else (files, folders, images, unknown ids) is refused.
ipcMain.handle('xeni:shelf-copy', (event, id) => {
  if (!fromXeni(event) || typeof id !== 'string') return false;
  const item = shelf.get(id);
  if (!item) return false;
  if (item.kind === 'text' && typeof item.text === 'string') clipboard.writeText(item.text);
  else if (item.kind === 'link' && typeof item.url === 'string') clipboard.writeText(item.url);
  else return false;
  return true;
});

ipcMain.on('xeni:shelf-check', (event, id) => {
  if (fromXeni(event) && (id === null || typeof id === 'string')) shelf.check(id).catch(() => {});
});

// Text and links are dragged out by the renderer (a plain HTML drag); this arrives on dragend
// unless the drop was refused. The item goes only if it was dropped outside Xeni's window.
ipcMain.on('xeni:shelf-drag-end', (event, id) => {
  if (!fromXeni(event) || typeof id !== 'string') return;
  if (!cursorInWindow().inside) shelf.remove(id);
  rearmCursorAway();
});

// Files, folders and images are dragged out with startDrag (the original path, or the image's
// temp copy). startDrag has no end event: the drag is finished on the left button's release,
// or right away if startDrag only returned once the drop was done (Windows usually does).
ipcMain.on('xeni:shelf-start-drag', (event, id) => {
  if (!fromXeni(event) || typeof id !== 'string' || shelfDragOutId !== null) return;
  const item = shelf.get(id);
  // A network path is never checked here (a dead share would block): its last check counts.
  const gone = !item || !item.path || (shelf.isUncPath(item.path) ? item.missing : !fs.existsSync(item.path));
  if (gone) {
    // Greys a moved/deleted item; always answers the renderer.
    shelf.check(id).catch(() => {}).then(sendShelf);
    return;
  }
  shelfDragOutId = id;
  updateHitTest();
  // On Windows startDrag usually blocks this process until the drop is done.
  try {
    event.sender.startDrag({ file: item.path, icon: shelf.dragIcon(item) });
  } catch (err) {
    console.warn('[xeni] shelf: could not start the drag:', describeError(err));
  }
  if (!inputWatch || !inputWatch.isLeftButtonDown()) finishShelfDragOut();
  rearmCursorAway();
});

// Remove the dragged-out item only if it was dropped outside Xeni's window; either way the
// renderer gets the list again (which also ends its drag-out state).
function finishShelfDragOut() {
  const id = shelfDragOutId;
  if (id === null) return;
  shelfDragOutId = null;
  const item = shelf.get(id);
  // Outside Xeni's window counts as dropped, except for Xeni's own copies (a zip, an image): a
  // cancelled or refused drop gives no sign, so one stays until Clear, or until its file is gone
  // (moved by the drop).
  const kept = item && shelf.isOwnCopy(item) && fs.existsSync(item.path);
  if (win && !quitting && !cursorInWindow().inside && !kept) {
    shelf.remove(id);
  } else {
    sendShelf();
  }
  updateHitTest();
  rearmCursorAway();
}

// --- Zip mode (F9) ----------------------------------------------------------------------------
// In zip mode a drop becomes one zip (zip.js): started at the drop, written while the renderer
// asks for its name in the long island, then moved into the shelf (or deleted on Esc). Paths
// are checked like shelf drops; the name is only a string here (zip.js cleans it).
// Docked, Xeni visits the notch for the prompt: it travels there like a click on the bottom
// dock does (and back like a drop at its dock), but the visit is never saved: placement holds
// the notch meanwhile (so reflows keep it there) and gets the dock back on the way home.

const MAX_ZIP_NAME_CHARS = 1000;
const ZIP_VISIT_MAX_MS = 3000; // the visit's answer comes by then whatever happens on the way
let zipTrip = null; // { placement } while a docked Xeni is in the notch for the prompt
// The features that want Xeni in the notch ('zip', 'snippet', 'settings', 'reminders', 'agents'):
// each claims it with its visit and lets go with its leave. Xeni goes home when the last lets go.
const tripOwners = new Set();
let tripVisit = null; // the visit under way (a promise), shared by owners that ask meanwhile
const tripOwner = (value) => (typeof value === 'string' && /^[a-z-]{1,24}$/.test(value) ? value : 'other');

function sendZipStatus(status) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:zip-status', status);
}

ipcMain.handle('xeni:zip-start', (event, paths) => {
  if (!fromXeni(event) || !Array.isArray(paths) || !paths.length || shelfDragOutId !== null) return { ok: false, reason: 'failed' };
  if (paths.length > shelf.MAX_ITEMS_PER_DROP) return { ok: false, reason: 'failed' }; // refused whole
  const valid = paths.filter((p) => shelf.validDescriptor({ kind: 'path', path: p }));
  if (!valid.length) return { ok: false, reason: 'empty' };
  const started = zip.start(valid);
  // Accepted into zip mode: the items were taken (once, after zip mode has them).
  Promise.resolve(started).then((result) => {
    if (result && result.ok) notifyItemTaken(valid.length, 'zip');
  }, () => {});
  return started;
});

ipcMain.handle('xeni:zip-finish', (event, name) => {
  if (!fromXeni(event) || typeof name !== 'string' || name.length > MAX_ZIP_NAME_CHARS) return { ok: false };
  return zip.finish(name, shelf.adoptFile);
});

ipcMain.on('xeni:zip-cancel', (event) => {
  if (fromXeni(event)) zip.cancel().catch(() => {});
});

// The job's state (read-only; safe at any time, any number of times).
ipcMain.handle('xeni:zip-state', (event) => (fromXeni(event) ? zip.state() : null));

// The circle's centre on screen, from the current view.
function circleOnScreen() {
  const bounds = win.getBounds();
  const k = viewK();
  return { x: bounds.x + (view.panelLeft + view.cx) * k, y: bounds.y + (view.panelTop + view.cy) * k };
}

// Docked: travel to the notch (shrink to the circle, travel, settle as the notch, like going
// home) without saving it. Resolves true once Xeni is in the notch (at once if it already is).
ipcMain.handle('xeni:zip-visit-notch', (event, ownerName) => {
  if (!fromXeni(event) || !win || quitting) return false;
  const owner = tripOwner(ownerName);
  if (tripVisit) {
    // Another owner's visit is on its way: this one rides along, and claims it if it arrives.
    return tripVisit.then((arrived) => {
      if (arrived && zipTrip) tripOwners.add(owner);
      return arrived;
    });
  }
  if (placement.mode !== 'dock' || zipTrip) {
    const here = view?.mode === 'notch';
    if (here && zipTrip) tripOwners.add(owner);
    return here;
  }
  if (drag || tween) return false;
  tripVisit = visitNotch(owner).finally(() => {
    tripVisit = null;
  });
  return tripVisit;
});

function visitNotch(owner) {
  const saved = placement;
  const circle = circleOnScreen();
  const display = displayNearest(circle);
  const target = notchLayout(display);
  return new Promise((done) => {
    // Answered once: when Xeni is laid out in the notch, or by ZIP_VISIT_MAX_MS (a travel cut
    // short, a resize that never commits), with whether it got there.
    let answered = false;
    const limit = setTimeout(() => resolve(view?.mode === 'notch'), ZIP_VISIT_MAX_MS);
    const resolve = (arrived) => {
      if (answered) return;
      answered = true;
      clearTimeout(limit);
      done(arrived);
    };
    const travel = () =>
      tweenCircleTo(target.circle, () => {
        // Too late: the renderer was told it didn't arrive and won't send it back, so it settles
        // back at its dock instead (placement was never changed).
        if (answered) {
          applyLayout(placementLayout(), 'dock');
          return;
        }
        zipTrip = { placement: saved };
        tripOwners.add(owner);
        placement = { mode: 'notch', displayId: display.id }; // not saved
        applyLayout(target, 'notch', () => resolve(true), () => resolve(true));
      });
    const small = dragLayout(circle);
    circleInWindow = small.circleInWindow;
    if (sameBounds(win.getBounds(), small.bounds)) {
      travel();
    } else {
      applyLayout(small, null, travel, () => {
        win.webContents.send('xeni:layout', { ...view, settle: null, id: ++layoutSeq, swap: false, cancelled: true });
        resolve(false);
      });
    }
  });
}

// A feature's prompt closed: it lets go of the trip. Once the last owner has, back to the dock
// it came from (shrink to the circle, travel, settle as the dock, like a drop there). If that
// display is gone, wherever placementLayout puts it.
ipcMain.on('xeni:zip-leave-notch', (event, ownerName) => {
  if (!fromXeni(event) || !win || quitting) return;
  tripOwners.delete(tripOwner(ownerName));
  if (!zipTrip || tripOwners.size) return;
  placement = zipTrip.placement;
  zipTrip = null;
  if (drag || tween) return; // the move under way ends in a layout from placement anyway
  const target = placementLayout();
  if (target.view.mode !== 'circle') {
    applyLayout(target);
    return;
  }
  const small = dragLayout(circleOnScreen());
  circleInWindow = small.circleInWindow;
  applyLayout(
    small,
    null,
    () => tweenCircleTo(target.circle, () => applyLayout(placementLayout(), 'dock')),
    () => applyLayout(placementLayout()),
  );
});

// --- UI scale ------------------------------------------------------------------------------------
// uiScale (1 or 1.15, default 1) lives in settings.json. S (above) is its value in main; the page zoom
// follows it (applyZoom). A change re-lays Xeni out at the new size where it is: the notch stays
// centred at the top of its display (open panel or Settings included: they are part of that window,
// so they stay open), a docked circle keeps its place on the monitor and is clamped into its work area
// again (and the saved position follows), through the same resize handshake as any layout (the page
// fades over it). During a drag, a travel or another resize it waits for that to end (reflow).

function readUiScale() {
  const saved = settings.read('uiScale');
  return UI_SCALES.includes(saved) ? saved : 1;
}

function applyZoom() {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  if (win.webContents.getZoomFactor() !== S) win.webContents.setZoomFactor(S);
}

function changeUiScale(next) {
  if (!UI_SCALES.includes(next)) return S;
  if (next === S) return S;
  S = next;
  settings.write('uiScale', S);
  applyZoom();
  sendToXeni('xeni:ui-scale-changed', S);
  if (win && !win.isDestroyed() && !quitting) {
    if (placement.mode === 'dock' && !view?.settings && !drag && !tween && !pendingLayout && !view?.menuSpace) {
      // Docked: the position is re-clamped to the work area at the new size, and kept.
      const layout = placementLayout();
      if (layout.along !== undefined && layout.along !== placement.along) {
        placement = { ...placement, along: layout.along };
        savePlacement();
      }
    }
    reflow();
  }
  return S;
}

ipcMain.handle('xeni:ui-scale-get', (event) => (fromXeni(event) ? S : 1));
ipcMain.handle('xeni:ui-scale-set', (event, value) => (fromXeni(event) && typeof value === 'number' ? changeUiScale(value) : S));

// --- Settings panel ------------------------------------------------------------------------------
// The renderer opens it from the notch only (a docked Xeni visits the notch first, with
// zip-visit-notch above, and goes back with zip-leave-notch). Open: the window takes the Settings
// panel's layout (settingsLayout, through applyLayout like every other resize); close: the
// placement's layout again. Each answers once the window has its bounds (true), or false if it
// couldn't (a move under way, a newer layout, SETTINGS_RESIZE_MAX_MS). A drag while it is up
// replaces it with the drag's own layouts (and ends a visit: xeni:drag-start).

function answerAfterLayout(layout) {
  return new Promise((done) => {
    let answered = false;
    const answer = (value) => {
      if (answered) return;
      answered = true;
      clearTimeout(limit);
      done(value);
    };
    const limit = setTimeout(() => answer(false), SETTINGS_RESIZE_MAX_MS);
    applyLayout(layout, null, () => answer(true), () => answer(false));
  });
}

ipcMain.handle('xeni:settings-open', (event) => {
  if (!fromXeni(event) || !win || quitting || drag || tween) return false;
  if (view?.settings) return true;
  if (view?.mode !== 'notch' || view.menuSpace) return false;
  return answerAfterLayout(settingsLayout(windowDisplay()));
});

ipcMain.handle('xeni:settings-close', (event) => {
  if (!fromXeni(event) || !win || quitting) return false;
  if (!view?.settings) return true; // already gone (a drag replaced it)
  if (drag || tween) return false;
  return answerAfterLayout(placementLayout());
});

// Stall watchdog: the renderer reports an expand/collapse animation that hasn't ended 500 ms
// after it started. Force a repaint; if it still hasn't ended 300 ms later, force another.
const STALL_RECHECK_MS = 300;

ipcMain.on('xeni:anim-stall', (event) => {
  if (!fromXeni(event) || !win || win.isDestroyed()) return;
  win.webContents.invalidate();
  setTimeout(() => {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || !ui.animating) return;
    win.webContents.invalidate();
  }, STALL_RECHECK_MS);
});

// --- Always on top ---------------------------------------------------------------------------
// Xeni must stay above every other window, without touching its window state needlessly:
//  - raiseIfCovered(): when another window came forward (or the display/power state changed),
//    moveTop() only, and only if ontop.js finds a real window above Xeni. Never focuses Xeni.
//  - restoreTopmost(): setAlwaysOnTop again, only when Xeni's topmost style is really missing
//    (the ontop.js safety net). Guarded so the always-on-top-changed event can't re-enter it.

// Check for windows above Xeni now (display/power events, focus hand-back); ontop.js decides
// whether to raise, with its rate limit and its handling of raises that don't work.
function raiseIfCovered() {
  topmostCheck?.checkAboveNow();
}

// ontop.js found real windows above Xeni: raise it (moveTop only, never focusing it). The
// raise runs whatever Xeni is doing and never touches click-through (setIgnoreMouseEvents).
// Only the topmost style re-apply (restoreTopmost) waits until Xeni is idle: not expanded, not
// animating, no collapse pending, cursor not over it. The 2 s safety net retries.
function isXeniIdle() {
  if (!win || win.isDestroyed()) return false;
  return !ui.expanded && !ui.animating && !ui.collapsePending && !cursorInWindow().inside;
}

function raiseXeni() {
  if (!win || win.isDestroyed() || screenOcr.xeniHidden() || colorPickHidden) return; // hidden for a screen capture or a colour pick
  win.moveTop();
  if (!win.webContents.isDestroyed()) win.webContents.invalidate(); // repaint after the raise
}

let restoringTopmost = false;

function restoreTopmost() {
  if (!win || win.isDestroyed() || restoringTopmost || !isXeniIdle()) return; // retried in 2 s
  restoringTopmost = true;
  try {
    win.setAlwaysOnTop(true, 'screen-saver');
  } finally {
    restoringTopmost = false;
  }
  console.log(`[xeni] ${new Date().toISOString()} Xeni lost topmost, re-applied`);
}

// ontop.js (loaded after the single-instance lock): the topmost style check every 2 s, a
// foreground read every 100 ms (a new foreground window triggers a check right away) and the
// covering-window check every 500 ms; it asks for a raise when a real window is above Xeni.
let topmostCheck = null;

function startTopmostCheck() {
  if (!win) return;
  topmostCheck = require('./ontop');
  topmostCheck.start(win, { onLost: restoreTopmost, onRaise: raiseXeni });
}

// --- Window ------------------------------------------------------------------------------

function shutdown() {
  quitting = true;
  clearTimeout(cursorWatchTimer);
  cursorWatchTimer = null;
  stopTween();
  clearTimeout(pendingLayout?.timer);
  pendingLayout = null;
  clearInterval(hitPoll);
  hitPoll = null;
  drag = null;
  inputWatch?.stop();
  screenOcr.stop(); // a selection in progress is dropped
  colorPickFlow.stop(); // a colour pick in progress is cancelled
  try {
    require('./ocr/ocr-service').stop(); // a running OCR helper is killed
  } catch (err) {
    console.warn('[xeni] could not stop the OCR helper:', describeError(err));
  }
  topmostCheck?.stop();
  clearTimeout(cursorAwayTimer);
  shelfDragOutId = null;
  shelf.clearTempDir(); // the shelf starts empty every time
  media.stop().catch(() => {}); // closes its stdin; killed after 1 s if still there
  timers.stop(); // timers end with Xeni
  reminders.stop(); // a pending save is written now
  settings.stop(); // a pending settings.json save is written now
  snippetFlow.stop(); // a drag or prompt in progress is dropped
  snippets.stop(); // a queued snippets.json write is written now
  if (typeof projects.stop === 'function') projects.stop(); // (projects.js, agent A) a queued projects.json write is written now
  system.stop(); // no more sampling
  privacy.stop(); // no more polling
  zip.stop(); // a zip being written is dropped, with its temp file
}

// Start with Windows, for the menu: { available, on } (what Windows will really do at login).
ipcMain.handle('xeni:startup-state', (event) => (fromXeni(event) ? startup.state() : null));
ipcMain.handle('xeni:startup-set', (event, on) => {
  if (!fromXeni(event) || typeof on !== 'boolean') return null;
  const result = startup.set(on);
  settings.changed('startWithWindows'); // the Settings panel's toggle follows the menu
  return result;
});

// --- Settings: the store's allowlist and IPC ---------------------------------------------------
// settings.js owns settings.json and the allowlist; docs/settings-contract.md is the contract.
// The renderer reads and changes only the keys defined here, each with its type (and rule);
// every handler checks the sender, and the key and value again.
//   startWithWindows           boolean: what Windows will do at login (startup.js; the menu's tick)
//   startWithWindowsAvailable  boolean, read-only: whether it can be changed (packaged app only)
//   appVersion                 string, read-only: package.json's version
//   mascot.skin                string: the mascot skin's id (one that loaded; skins.js)
function defineSettings() {
  settings.define('startWithWindows', {
    type: 'boolean',
    get: () => startup.state().on,
    set: (on) => startup.set(on).on,
  });
  settings.define('startWithWindowsAvailable', { type: 'boolean', readOnly: true, get: () => startup.state().available });
  settings.define('appVersion', { type: 'string', readOnly: true, get: () => app.getVersion() });
  // The mascot's skin: a loaded skin's id (skins.js; docs/skins-contract.md).
  settings.define('mascot.skin', {
    type: 'string',
    validate: (id) => skins.has(id),
    get: () => skins.currentId(),
    set: (id) => {
      skins.select(id);
      return skins.currentId();
    },
  });
  settings.onChange((change) => sendToXeni('xeni:settings-changed', change));
}

const SETTINGS_VALUE_MAX_CHARS = 1000;
const isSettingsValue = (value) =>
  typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.length <= SETTINGS_VALUE_MAX_CHARS);

// --- Text snippets (F12) ---------------------------------------------------------------------------
// snippets.js keeps the list; snippet-flow.js is the one state machine that takes a snippet out
// (a click copies it; a drag out of I1 is delivered at the release point by paste.js). The
// renderer names snippets by id only; every handler checks the sender, and types and sizes.

const snippetFlow = createSnippetFlow({
  get: (id) => snippets.get(id),
  // The release point: the real cursor now (the drag has just ended), and whether it is over
  // Xeni's own window.
  cursor: () => {
    const point = screen.getCursorScreenPoint();
    return { inside: Boolean(win) && cursorInWindow().inside, point: { x: point.x, y: point.y } };
  },
  send: sendToXeni,
  copyText: (text) => Promise.resolve(clipboard.writeText(text)), // its promise (snippet-flow.js awaits it)
  deliver: deliverSnippetText,
  rules: snippetRules,
});

// Taking the keyboard for a drop prompt: snippet-focus.js has the order of steps (foreground
// helper in input.js, toast and open prompt if it fails).
const promptFocus = createPromptFocus({
  focus: () => focusRestore(),
  isFocused: () => win.isFocused(),
  setFocusable: (on) => win.setFocusable(on),
  clickThroughOff: () => win.setIgnoreMouseEvents(false),
  reapplyClickThrough: () => reapplyClickThrough(),
  raise: () => raiseIfCovered(),
  // input.js's native helper (Alt-key trick + SetForegroundWindow, AttachThreadInput fallback):
  // async (windowHandle) => { ok, reason? }. Null until it exists: snippet-focus.js then uses win.focus().
  helper: () => {
    const fn = require('./input').bringOwnWindowToForeground;
    return typeof fn === 'function' ? fn : null;
  },
  focusWindow: () => win.focus(),
  clickPrompt: (point) => require('./input').clickSnippetPrompt(point),
  notify: (message) => {
    if (Notification.isSupported()) new Notification({ title: 'Xeni: snippet input', body: message }).show();
  },
});

const isSnippetToken = (value) => typeof value === 'string' && value.length === 36 && /^[0-9a-f-]{36}$/i.test(value);

// A narrow capability for one live external-drop prompt, never a general input endpoint.
// rect is the field's client rectangle; convert its centre to screen DIP in main.
// Answers { ok, reason? }: ok false leaves the prompt open ("Click to type", and a toast says why).
ipcMain.handle('xeni:snippet-prompt-keyboard', (event, token, rect) => {
  const denied = { ok: false, reason: 'not allowed' };
  if (!fromXeni(event) || !isSnippetToken(token) || !rect ||
      !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect[key])) ||
      rect.width <= 0 || rect.height <= 0 || !win || win.isDestroyed()) return denied;
  return snippetFlow.takeDropKeyboard(token, async () => {
    const bounds = win.getContentBounds();
    const zoom = win.webContents.getZoomFactor();
    if (rect.x < 0 || rect.y < 0 || (rect.x + rect.width) * zoom > bounds.width ||
        (rect.y + rect.height) * zoom > bounds.height) return { ok: false, reason: 'the field is outside the window' };
    const point = { x: bounds.x + (rect.x + rect.width / 2) * zoom,
      y: bounds.y + (rect.y + rect.height / 2) * zoom };
    return promptFocus.acquire(win.getNativeWindowHandle(), point);
  }) || denied;
});

ipcMain.handle('xeni:snippets-list', (event) => (fromXeni(event) ? snippets.list() : null));

// input { id (null: a new one), name, text, input ({ start, end } | null) }: only these are read.
ipcMain.handle('xeni:snippets-save', (event, input) => {
  if (!fromXeni(event) || input === null || typeof input !== 'object') return { ok: false, reason: 'name' };
  const { id, name, text, input: range } = input;
  if (id !== null && !snippets.isId(id)) return { ok: false, reason: 'missing' };
  if (typeof name !== 'string' || name.length > 200) return { ok: false, reason: 'name' };
  if (typeof text !== 'string' || text.length > snippetRules.LIMITS.textChars) return { ok: false, reason: 'text' };
  const cleanRange = range === null ? null : range && typeof range === 'object' ? { start: range.start, end: range.end } : undefined;
  if (cleanRange === undefined) return { ok: false, reason: 'input' };
  return snippets.save({ id, name, text, input: cleanRange });
});

ipcMain.handle('xeni:snippets-remove', (event, id) => (fromXeni(event) && snippets.isId(id) ? snippets.remove(id) : false));

ipcMain.handle('xeni:snippet-copy', (event, id) => {
  if (!fromXeni(event) || !snippets.isId(id)) return { ok: false, asking: false };
  return snippetFlow.copy(id);
});

ipcMain.on('xeni:snippet-drag-start', (event, id) => {
  if (!fromXeni(event) || !snippets.isId(id)) return;
  snippetFlow.dragStart(id);
});

// The drag ended (wherever, whatever the target did): the flow reads the cursor and places it.
ipcMain.on('xeni:snippet-drag-end', (event, id) => {
  if (!fromXeni(event) || !snippets.isId(id)) return;
  snippetFlow.dragEnd(id);
  rearmCursorAway();
});

// typed: the custom text (a string), or null (cancelled).
ipcMain.on('xeni:snippet-answer', (event, token, typed) => {
  if (!fromXeni(event) || !isSnippetToken(token)) return;
  if (typed !== null && (typeof typed !== 'string' || typed.length > snippetRules.LIMITS.textChars)) return;
  snippetFlow.answer(token, typed);
});

// --- Mascot skins ---------------------------------------------------------------------------------
// skins.js loads and checks them; the page gets the list (with previews), the chosen one (its
// cleaned SVG and colours), and changes it by id (the same as setting mascot.skin).
ipcMain.handle('xeni:skins-list', (event) => (fromXeni(event) ? skins.list() : null));

// With an id: that skin (the page shows the skin of the current mode); without: the chosen one.
ipcMain.handle('xeni:skins-get', (event, id) => {
  if (!fromXeni(event)) return null;
  return id === undefined || id === null ? skins.current() : skins.byId(id);
});

// Skins per mode (skin-modes.js; the rules are src/shared/skin-modes.js): the config
// { mode, single, default, zip, holding }, setting it (validated here: { ok, value, errors }), and
// xeni:skin-modes-changed whenever it changes.
ipcMain.handle('xeni:skin-modes-get', (event) => (fromXeni(event) ? skinModes.get() : null));

ipcMain.handle('xeni:skin-modes-set', (event, candidate) => {
  if (!fromXeni(event) || candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { ok: false, value: skinModes.get(), errors: ['invalid request'] };
  }
  const { mode, single, default: base, zip, holding } = candidate; // only these are read
  return skinModes.set({ mode, single, default: base, zip, holding });
});

ipcMain.handle('xeni:skins-set', (event, id) => {
  if (!fromXeni(event) || !skins.isId(id) || !skins.has(id)) return { ok: false };
  skins.select(id);
  settings.changed('mascot.skin'); // the Settings picker follows
  return { ok: true, id: skins.currentId() };
});

ipcMain.handle('xeni:settings-get', (event, key) => {
  if (!fromXeni(event) || !settings.isPublicKey(key)) return null;
  const value = settings.get(key);
  return value === undefined ? null : { key, value };
});

ipcMain.handle('xeni:settings-get-all', (event) => (fromXeni(event) ? settings.getAll() : null));

ipcMain.handle('xeni:settings-set', (event, key, value) => {
  if (!fromXeni(event) || !settings.isPublicKey(key) || !isSettingsValue(value)) return { ok: false };
  return settings.set(key, value);
});

ipcMain.on('xeni:quit', (event) => {
  if (!fromXeni(event)) return;
  shutdown();
  app.quit();
});

ipcMain.handle('xeni:get-layout', (event) => (fromXeni(event) ? { ...view, settle: null } : null));

// Hiding Xeni (hideWindow) and showing it again (show) is the one pair every caller uses (today the
// screen OCR). WORKAROUND for a Windows/Electron quirk: after hide()/showInactive() the transparent
// window's mouse/click-through state is not applied again until the window is resized, so the
// click-through cache can say "clickable" while the real window ignores every click (left clicks
// dead until a resize). The cache is dropped on hide and on show, and 100 ms after the show the
// window is resized by 1 px and back, which forces the state to be applied. Skipped while a drag,
// a tween or a pending layout owns the bounds.
let hiddenByUs = false;

function hideWindow() {
  if (!win || win.isDestroyed()) return;
  win.hide();
  clickable = null;
  hiddenByUs = true;
}

function show() {
  if (!win || win.isVisible()) return;
  win.showInactive();
  clickable = null;
  updateHitTest();
  if (hiddenByUs) {
    hiddenByUs = false;
    setTimeout(refreshAfterShow, 100).unref?.();
  }
}

function refreshAfterShow() {
  if (!win || win.isDestroyed() || quitting || !win.isVisible()) return;
  forceClickThroughWrite();
  if (pendingLayout || drag || tween) return;
  const before = win.getBounds();
  const grown = { ...before, height: before.height + 1 };
  setWindowBounds(grown);
  setTimeout(() => {
    if (!win || win.isDestroyed() || quitting || pendingLayout || drag || tween) return;
    if (!sameBounds(win.getBounds(), grown)) return; // something else moved it meanwhile
    setWindowBounds(before);
    updateHitTest();
  }, 60).unref?.();
}

// The renderer reports ready once it has laid itself out for the restored placement.
ipcMain.on('xeni:ready', (event) => {
  if (!fromXeni(event)) return;
  show();
  sendMediaState(media.stateForRenderer(true)); // the renderer has just loaded: everything, art too
  sendProjects(projects.list()); // the project list (folders are checked when the layer opens)
  sendTimers(timers.state());
  reminders.rendererReady(); // the launch's "missed" event, once
  sendWallpapers(wallpapers.list());
  sendPrivacy(privacy.current());
});

// --- Media (F3) ------------------------------------------------------------------------------
// media.js runs the helper and keeps one sanitized state; it reaches the renderer only here.

// --- Projects (F6) ---------------------------------------------------------------------------
// projects.js keeps the list and starts the IDEs; the renderer asks by id or folder token only.
// Every handler checks the sender and the input's types and lengths; anything else gets null.

// --- Timers (F7) -----------------------------------------------------------------------------
// timers.js keeps the timer and the pomodoro; the renderer shows them and sends commands.

function sendTimers(state) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:timers', state);
}

function sendTimerEnded(event) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:timer-ended', event);
}

const TIMER_TARGETS = new Set(['timer', 'pomodoro']);
const TIMER_ACTIONS = new Set(['start', 'pause', 'resume', 'stop', 'restart', 'dismiss']);

// target, action from fixed sets; seconds only to start the timer, a whole number in range.
ipcMain.on('xeni:timer-command', (event, target, action, seconds) => {
  if (!fromXeni(event) || !TIMER_TARGETS.has(target) || !TIMER_ACTIONS.has(action)) return;
  if (target === 'timer' && action === 'start') {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > timers.TIMER_MAX_SECONDS) return;
    timers.command('timer', 'start', seconds);
    return;
  }
  timers.command(target, action);
});

// --- Reminders -------------------------------------------------------------------------------
// reminders.js keeps the list and the schedule; the renderer reads it with list() and asks for
// changes by id. Every handler checks the sender and the input's types and shapes here, and
// reminders.js validates the values again; anything else gets null (or false for remove).
// docs/reminders-contract.md is the contract.

function sendToXeni(channel, payload) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
}

const sendRemindersChanged = () => sendToXeni('xeni:reminders-changed');
const sendReminderDue = (reminder) => sendToXeni('xeni:reminders-due', reminder);
const sendRemindersMissed = (missed) => sendToXeni('xeni:reminders-missed', missed);

// Windows tells every top-level window when the system clock (or time zone) changes.
const WM_TIMECHANGE = 0x001e;

function watchClockChanges() {
  if (process.platform !== 'win32' || !win || typeof win.hookWindowMessage !== 'function') return;
  win.hookWindowMessage(WM_TIMECHANGE, () => reminders.checkNow());
}

// A plain object with only these keys, each a string or null (repeat a string).
function reminderFields(input, allowEmpty) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  if ((!allowEmpty && !keys.length) || keys.length > 3) return null;
  const out = {};
  for (const key of keys) {
    const value = input[key];
    if (key === 'title' && typeof value === 'string' && value.length <= 1000) out.title = value;
    else if (key === 'dueAt' && (value === null || (typeof value === 'string' && value.length <= 40))) out.dueAt = value;
    else if (key === 'repeat' && typeof value === 'string' && value.length <= 10) out.repeat = value;
    else return null;
  }
  return out;
}

ipcMain.handle('xeni:reminders-list', (event) => (fromXeni(event) ? reminders.list() : null));

ipcMain.handle('xeni:reminders-create', (event, data) => {
  const fields = fromXeni(event) ? reminderFields(data, true) : null;
  return fields && typeof fields.title === 'string' ? reminders.create(fields) : null;
});

ipcMain.handle('xeni:reminders-update', (event, id, patch) => {
  if (!fromXeni(event) || !reminders.isId(id)) return null;
  const fields = reminderFields(patch, false);
  return fields ? reminders.update(id, fields) : null;
});

ipcMain.handle('xeni:reminders-remove', (event, id) => (fromXeni(event) && reminders.isId(id) ? reminders.remove(id) : false));

// Done: reminders.setDone moves a repeating reminder on and deletes any other. Only an id comes in.
ipcMain.handle('xeni:reminders-set-done', (event, id) => {
  if (!fromXeni(event) || !reminders.isId(id)) return null;
  return reminders.setDone(id);
});

// An alert of a repeating reminder ended without Done or Snooze: the series moves on.
ipcMain.on('xeni:reminders-alert-ended', (event, id) => {
  if (fromXeni(event) && reminders.isId(id)) reminders.alertEnded(id);
});

ipcMain.handle('xeni:reminders-snooze', (event, id, minutes) => {
  if (!fromXeni(event) || !reminders.isId(id) || !Number.isInteger(minutes)) return null;
  if (minutes < 1 || minutes > reminders.MAX_SNOOZE_MINUTES) return null;
  return reminders.snooze(id, minutes);
});

// The notch asks for the reminders view (and the editor for id; null: the view only). Sent back
// to the page, which opens them; an id that doesn't exist opens nothing.
ipcMain.on('xeni:reminders-open', (event, id) => {
  if (!fromXeni(event)) return;
  if (id !== null && (!reminders.isId(id) || !reminders.list().some((r) => r.id === id.toLowerCase()))) return;
  sendToXeni('xeni:reminders-open-request', { id: id === null ? null : id.toLowerCase() });
});

// --- System glance (F8) ----------------------------------------------------------------------
// system.js samples while the renderer shows the values (it says so: a boolean, nothing else);
// samples are plain numbers built by system.js.

function sendSystem(sample) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:system', sample);
}

ipcMain.on('xeni:system-watch', (event, wanted) => {
  if (!fromXeni(event) || typeof wanted !== 'boolean') return;
  system.setWanted(wanted);
});

// --- Mic and camera indicators (F11) -----------------------------------------------------------
// privacy.js polls Windows' consent store while the renderer shows the mascot (it says so: a
// boolean, nothing else) and sends { mic, camera } (app names) on a change.

function sendPrivacy(state) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:privacy', state);
}

ipcMain.on('xeni:privacy-watch', (event, wanted) => {
  if (!fromXeni(event) || typeof wanted !== 'boolean') return;
  privacy.setWanted(wanted);
});

// --- Wallpapers (F10) --------------------------------------------------------------------------
// wallpapers.js keeps the pictures (copies in userData) and applies them with wallpaper.js. The
// renderer names them by id only (a UUID, or "original"); dropped pictures come as absolute paths,
// which wallpapers.js checks again like the picker's.

const MAX_WALLPAPER_DROP = 50;

function sendWallpapers(list) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:wallpapers', list);
}

// webp and bmp are converted to png by the renderer (it decodes with Chromium, sandboxed and off
// its UI thread): main sends the picture's bytes and the size to make, and takes back only a png
// for a request it is waiting for (wallpapers.converted checks it).
const MAX_CONVERTED_PNG_BYTES = 200 * 1024 * 1024;

function sendWallpaperConversion(job) {
  if (!win || quitting || win.webContents.isDestroyed()) return false;
  win.webContents.send('xeni:wallpapers-convert', job);
  return true;
}

ipcMain.on('xeni:wallpapers-converted', (event, id, bytes) => {
  if (!fromXeni(event) || typeof id !== 'string' || id.length !== 36) return;
  const ok = bytes instanceof Uint8Array && bytes.length <= MAX_CONVERTED_PNG_BYTES;
  wallpapers.converted(id, ok ? bytes : null);
});

ipcMain.handle('xeni:wallpapers-list', (event) => (fromXeni(event) ? wallpapers.refresh() : null));

ipcMain.handle('xeni:wallpapers-thumb', (event, id) => (fromXeni(event) && wallpapers.isId(id) ? wallpapers.thumb(id) : null));

ipcMain.handle('xeni:wallpapers-preview', (event, id) => (fromXeni(event) && wallpapers.isId(id) ? wallpapers.preview(id) : null));

ipcMain.handle('xeni:wallpapers-pick', (event) => (fromXeni(event) ? wallpapers.pick() : null));

ipcMain.handle('xeni:wallpapers-add', (event, paths) => {
  if (!fromXeni(event) || !Array.isArray(paths) || !paths.length || paths.length > MAX_WALLPAPER_DROP) return null;
  if (!paths.every((p) => typeof p === 'string' && p.length > 0 && p.length <= 32767)) return null;
  return wallpapers.add(paths);
});

ipcMain.handle('xeni:wallpapers-apply', (event, id) => (fromXeni(event) && wallpapers.isId(id) ? wallpapers.apply(id) : null));

ipcMain.handle('xeni:wallpapers-remove', (event, id) => (fromXeni(event) && wallpapers.isId(id) ? wallpapers.remove(id) : null));

function sendProjects(list) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:projects', list);
}

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isProjectId = (value) => typeof value === 'string' && value.length === 36 && PROJECT_ID.test(value);

// The projects layer opened: folders checked, then the list.
ipcMain.handle('xeni:projects-list', (event) => (fromXeni(event) ? projects.refresh() : null));

ipcMain.handle('xeni:projects-pick-folder', (event) => (fromXeni(event) ? projects.pickFolder() : null));

ipcMain.handle('xeni:projects-pick-ide', (event, type) => {
  if (!fromXeni(event) || typeof type !== 'string' || !projects.IDE_TYPES.includes(type)) return null;
  return projects.pickIde(type);
});

// input { id?, token?, name, ide }: only these fields are read.
ipcMain.handle('xeni:projects-save', (event, input) => {
  if (!fromXeni(event) || input === null || typeof input !== 'object') return null;
  const { id, token, name, ide } = input;
  if (id !== undefined && id !== null && !isProjectId(id)) return null;
  if (token !== undefined && token !== null && !isProjectId(token)) return null;
  if (typeof name !== 'string' || name.length > 200 || typeof ide !== 'string' || !projects.IDE_TYPES.includes(ide)) return null;
  return projects.saveProject({ id: id || null, token: token || null, name, ide });
});

ipcMain.handle('xeni:projects-remove', (event, id) => (fromXeni(event) && isProjectId(id) ? projects.removeProject(id) : null));

ipcMain.handle('xeni:projects-open', (event, id) => (fromXeni(event) && isProjectId(id) ? projects.openProject(id) : null));

// --- Agents: the folder dialog (BEGIN agents folder picker, the agents UI) --------------------------
// "Add folder manually" in the agents page: the Windows folder picker, answering the chosen folder
// (a real local directory) for agents:connect. One dialog at a time. The agent hub itself
// (agents:* channels) lives in src/main/agents/.
let agentsPickerOpen = false;
ipcMain.handle('xeni:agents-pick-folder', async (event) => {
  if (!fromXeni(event) || !win || agentsPickerOpen) return { error: 'busy' };
  agentsPickerOpen = true;
  try {
    const result = await require('electron').dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths.length) return { cancelled: true };
    const real = await fs.promises.realpath(result.filePaths[0]);
    if (!/^[A-Za-z]:[\\/]/.test(real) || !(await fs.promises.stat(real)).isDirectory()) return { error: 'invalid-folder' };
    return { folder: real, displayName: path.basename(real) };
  } catch {
    return { error: 'invalid-folder' };
  } finally {
    agentsPickerOpen = false;
  }
});
// --- END agents folder picker ---------------------------------------------------------------------------

function sendMediaState(state) {
  if (win && !quitting && !win.webContents.isDestroyed()) win.webContents.send('xeni:media-state', state);
}

// Only whitelisted command names; seconds only for seek, finite and in range. Anything else is
// ignored. media.js builds the line for the helper itself.
ipcMain.on('xeni:media-command', (event, name, seconds) => {
  if (!fromXeni(event) || typeof name !== 'string' || !media.COMMANDS.has(name)) return;
  if (name === 'seek') {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > media.MAX_SECONDS) return;
    media.command('seek', seconds);
  } else {
    media.command(name);
  }
});

function createWindow() {
  placement = loadPlacement();
  const layout = placementLayout();
  view = layout.view;

  win = new BrowserWindow({
    ...layout.bounds,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
      // Keep timers and animations running at full speed even when Chromium thinks the window
      // is in the background or hidden.
      backgroundThrottling: false,
    },
  });

  require('./input').setOwnWindowHitTest(win, point => { const b = win.getBounds(); return overVisibleShape(point.x - b.x, point.y - b.y); }); // SNIPPETS: use the visible shape, excluding transparent padding.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // Reload and DevTools shortcuts never reach the page (while Xeni has the keyboard).
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key).toLowerCase();
    const ctrl = input.control || input.meta;
    if (key === 'f5' || key === 'f12' || (ctrl && key === 'r') || (ctrl && input.shift && (key === 'i' || key === 'j'))) {
      event.preventDefault();
    }
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  // Electron says always-on-top turned off: let the safety net check the real style now (it
  // only re-applies if the style is missing; restoreTopmost can't re-enter through here).
  win.on('always-on-top-changed', (_event, isOnTop) => {
    if (!isOnTop && !restoringTopmost) topmostCheck?.checkNow();
  });
  setClickable(false);
  // Fallback in case the renderer never reports ready.
  win.once('ready-to-show', () => setTimeout(show, 500));
  win.on('closed', () => {
    shutdown();
    win = null;
  });
  // A page that crashes, hangs or fails to load is reloaded (see recoverPage).
  let unresponsiveTimer = null;
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details && details.reason !== 'clean-exit') recoverPage(`process ended (${details.reason})`);
  });
  win.webContents.on('unresponsive', () => {
    clearTimeout(unresponsiveTimer);
    unresponsiveTimer = setTimeout(() => recoverPage('stopped responding'), PAGE_HANG_MS);
  });
  win.webContents.on('responsive', () => clearTimeout(unresponsiveTimer));
  win.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) recoverPage(`failed to load (${errorCode})`); // -3: a load cancelled by another
  });
  // The page zoom is the UI scale (Ctrl+wheel and pinch can't change it). It is set again after every
  // load (a reload after a crash too) and whenever something tries to change it.
  win.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});
  applyZoom();
  win.webContents.on('did-finish-load', applyZoom);
  win.webContents.on('dom-ready', applyZoom);
  win.webContents.on('zoom-changed', applyZoom);
  loadPage();
}

const PAGE_HANG_MS = 15000; // a page that does not answer for this long is reloaded
const PAGE_RETRY_WINDOW_MS = 120000;
const PAGE_RETRY_MAX = 3; // reloads within the window; one more and Xeni restarts itself
let pageFailures = [];

function loadPage() {
  win.loadFile(path.join(__dirname, '../renderer/index.html')).catch((err) => console.error('[xeni] could not load the page:', describeError(err)));
}

// Main's idea of what the page is doing (a drag, a resize waiting for it, the open panel, a trip
// to the notch) dies with the page: back to the saved placement, click-through.
function resetPageState() {
  stopTween();
  if (pendingLayout) clearTimeout(pendingLayout.timer);
  pendingLayout = null;
  drag = null;
  circleInWindow = null;
  reflowPending = false;
  ui = { expanded: false, menu: null, pressed: false, dragOut: false, animating: false, collapsePending: false };
  shelfDragOutId = null;
  dropHover = false;
  leftButtonDown = false;
  holdOnXeni = false;
  if (zipTrip) placement = zipTrip.placement;
  zipTrip = null;
  tripOwners.clear();
  tripVisit = null;
  const layout = placementLayout();
  view = layout.view;
  setWindowBounds(layout.bounds);
  setClickable(false);
  updateHitTest();
}

// The page died, hung or failed to load: reset what main holds about it and load it again. The
// page asks main for everything on load (the layout, the agents' snapshot, ...) and main sends
// the rest on its ready message, so nothing is lost. A page that keeps failing (more than
// PAGE_RETRY_MAX times within PAGE_RETRY_WINDOW_MS) restarts Xeni instead.
function recoverPage(why) {
  if (quitting || !win || win.isDestroyed()) return;
  const now = Date.now();
  pageFailures = pageFailures.filter((at) => now - at < PAGE_RETRY_WINDOW_MS);
  pageFailures.push(now);
  console.error(`[xeni] the page ${why}`);
  if (pageFailures.length > PAGE_RETRY_MAX) {
    emergencyExit();
    return;
  }
  try {
    resetPageState();
  } catch (err) {
    console.error('[xeni] could not reset after the page failed:', describeError(err));
  }
  setTimeout(() => {
    if (!quitting && win && !win.isDestroyed()) loadPage();
  }, 500);
}
