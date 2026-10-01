const { app, BrowserWindow, ipcMain, screen } = require('electron');
const fs = require('fs');
const path = require('path');

// Geometry shared with styles.css: the expanded panel, and the 44px circle it docks as.
const PANEL_WIDTH = 572;
const PANEL_HEIGHT = 176;
const CIRCLE_RADIUS = 22;

// Notch: the panel hangs from the top edge, with 8px of overshoot headroom on the sides and
// bottom plus a little slack. The transparent area is click-through.
const NOTCH_WINDOW = { width: 596, height: 192 };
const NOTCH_PANEL = { left: 12, top: 0 };
// Docked top/left/right: the window is sized once, when docking, for the expanded panel plus
// this headroom on every side (the far side travels far, so its overshoot needs room). Hover
// never resizes or moves it.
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
// Resize handshake: if the renderer hasn't confirmed it is ready by then, resize anyway.
const SWAP_FALLBACK_MS = 80;

let win = null;
let placement = { mode: 'notch' }; // or { mode: 'dock', displayId, edge, along }
let view = null; // layout last sent to the renderer
let circleInWindow = null; // circle centre in window coords while dragging and snapping
let drag = null; // { x, y, width, height }: the drag window's current bounds
let tween = null;
let layoutSeq = 0;
let pendingLayout = null; // a resize waiting for the renderer: { id, bounds, timer, onCommit }

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(() => {
    // Diagnostic: confirm hardware acceleration is active (expect "enabled" for gpu_compositing).
    console.log('[xeni] GPU feature status:', app.getGPUFeatureStatus());
    createWindow();
    screen.on('display-removed', reflow);
    screen.on('display-metrics-changed', reflow);
  });
  app.on('window-all-closed', () => app.quit());
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

// Integers for native window and screen APIs. `|| 0` matters: Math.round(-0.4) is -0, and V8
// won't convert -0 to an int, so Electron throws "conversion failure" (this crashed setPosition
// when a fractional cursor position put the window's top within half a pixel of y = 0).
const toInt = (value) => Math.round(value) || 0;
const allFinite = (...values) => values.every(Number.isFinite);

function setWindowPosition(x, y) {
  if (!allFinite(x, y)) {
    console.warn('[xeni] ignored non-finite window position:', x, y);
    return;
  }
  win.setPosition(toInt(x), toInt(y));
}

function setWindowBounds({ x, y, width, height }) {
  if (!allFinite(x, y, width, height)) {
    console.warn('[xeni] ignored non-finite window bounds:', { x, y, width, height });
    return;
  }
  win.setBounds({ x: toInt(x), y: toInt(y), width: toInt(width), height: toInt(height) });
}

function displayNearest(point) {
  return screen.getDisplayNearestPoint({ x: toInt(point.x), y: toInt(point.y) });
}

function fromXeni(event) {
  return win !== null && event.sender === win.webContents;
}

function setInteractive(win, interactive) {
  if (interactive) {
    win.setIgnoreMouseEvents(false);
  } else {
    win.setIgnoreMouseEvents(true, { forward: true });
  }
}

// --- Layouts: window bounds plus the view the renderer lays itself out from -----------

function notchLayout(display) {
  const { x, y, width } = display.bounds;
  const bounds = { x: toInt(x + (width - NOTCH_WINDOW.width) / 2), y, ...NOTCH_WINDOW };
  const cx = PANEL_WIDTH / 2;
  const cy = CIRCLE_RADIUS;
  return {
    bounds,
    // Where the circle sits just before it stretches back into the pill.
    circle: { x: bounds.x + NOTCH_PANEL.left + cx, y: bounds.y + NOTCH_PANEL.top + cy },
    view: {
      mode: 'notch',
      panelLeft: NOTCH_PANEL.left,
      panelTop: NOTCH_PANEL.top,
      cx,
      cy,
      edge: null,
      vertical: false,
      flat: null,
    },
  };
}

// `along` is the circle centre's distance from the work area's left (top/bottom edges) or
// top (left/right edges).
//   left/right: the vertical panel (176x572), flush against the edge (that side is flat),
//               centred vertically on the circle and clamped inside the work area
//   top:        the horizontal top panel, centred on the circle where it fits
//   bottom:     never expands, so just the small circle window
function dockLayout(display, edge, along) {
  const wa = display.workArea;
  const right = wa.x + wa.width;
  const bottom = wa.y + wa.height;
  const inset = EDGE_MARGIN + CIRCLE_RADIUS;
  const vertical = edge === 'left' || edge === 'right';

  const circle = vertical
    ? { x: edge === 'left' ? wa.x + inset : right - inset, y: clamp(wa.y + along, wa.y + inset, bottom - inset) }
    : { x: clamp(wa.x + along, wa.x + inset, right - inset), y: edge === 'top' ? wa.y + inset : bottom - inset };
  circle.x = toInt(circle.x);
  circle.y = toInt(circle.y);
  const savedAlong = vertical ? circle.y - wa.y : circle.x - wa.x;

  if (edge === 'bottom') {
    const small = dragLayout(circle);
    return { ...small, circle, along: savedAlong, view: { ...small.view, edge } };
  }

  const panelWidth = vertical ? PANEL_HEIGHT : PANEL_WIDTH;
  const panelHeight = vertical ? PANEL_WIDTH : PANEL_HEIGHT;
  const panelX = toInt(
    vertical
      ? edge === 'left' ? wa.x : right - panelWidth
      : clamp(circle.x - panelWidth / 2, wa.x + EDGE_MARGIN, right - EDGE_MARGIN - panelWidth)
  );
  const panelY = toInt(
    vertical
      ? clamp(circle.y - panelHeight / 2, wa.y + EDGE_MARGIN, bottom - EDGE_MARGIN - panelHeight)
      : wa.y + EDGE_MARGIN
  );

  return {
    bounds: {
      x: panelX - DOCK_PAD,
      y: panelY - DOCK_PAD,
      width: panelWidth + 2 * DOCK_PAD,
      height: panelHeight + 2 * DOCK_PAD,
    },
    circle,
    along: savedAlong,
    view: {
      mode: 'circle',
      panelLeft: DOCK_PAD,
      panelTop: DOCK_PAD,
      cx: circle.x - panelX,
      cy: circle.y - panelY,
      edge,
      vertical,
      flat: vertical ? edge : null,
    },
  };
}

function dragLayout(circle) {
  const half = DRAG_WINDOW / 2;
  return {
    bounds: { x: toInt(circle.x - half), y: toInt(circle.y - half), width: DRAG_WINDOW, height: DRAG_WINDOW },
    circleInWindow: { x: half, y: half },
    view: {
      mode: 'circle',
      panelLeft: half - CIRCLE_RADIUS,
      panelTop: half - CIRCLE_RADIUS,
      cx: CIRCLE_RADIUS,
      cy: CIRCLE_RADIUS,
      edge: null,
      vertical: false,
      flat: null,
    },
  };
}

function placementLayout() {
  const display = screen.getAllDisplays().find((d) => d.id === placement.displayId);
  if (!display) return notchLayout(screen.getPrimaryDisplay());
  return placement.mode === 'dock' ? dockLayout(display, placement.edge, placement.along) : notchLayout(display);
}

// settle: null (instant), 'dock' (squash against the edge) or 'notch' (stretch into the pill).
//
// Resize handshake, so the page and the window never disagree for a frame: main sends the
// layout for the new bounds; the renderer hides its content, lays out for the new size (the
// mascot keeps its screen position) and replies ready a frame later; main resizes and says
// so; the renderer shows the content again a frame after the resize. onCommit runs once
// the window has its new bounds.
function applyLayout(layout, settle = null, onCommit = null) {
  view = layout.view;
  const id = ++layoutSeq;
  const current = win.getBounds();
  const unchanged = ['x', 'y', 'width', 'height'].every((key) => current[key] === toInt(layout.bounds[key]));
  if (unchanged) {
    win.webContents.send('xeni:layout', { ...view, settle, id, swap: false });
    onCommit?.();
    return;
  }
  commitPendingLayout(); // never leave an older resize hanging
  const resize = current.width !== toInt(layout.bounds.width) || current.height !== toInt(layout.bounds.height);
  pendingLayout = {
    id,
    bounds: layout.bounds,
    onCommit,
    timer: setTimeout(() => commitPendingLayout(id), SWAP_FALLBACK_MS),
  };
  win.webContents.send('xeni:layout', { ...view, settle, id, swap: true, resize });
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
}

ipcMain.on('xeni:layout-ready', (event, id) => {
  if (fromXeni(event) && Number.isInteger(id)) commitPendingLayout(id);
});

// Only when the bounds actually change: a no-op re-layout would still cut any running
// animation short (layouts are applied without transitions).
function reflow() {
  if (!win || drag || tween || pendingLayout) return;
  const layout = placementLayout();
  const current = win.getBounds();
  const unchanged = ['x', 'y', 'width', 'height'].every((key) => current[key] === layout.bounds[key]);
  if (!unchanged) applyLayout(layout);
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

function savePlacement() {
  fs.promises
    .writeFile(placementFile(), JSON.stringify(placement))
    .catch((err) => console.error('[xeni] could not save placement:', err));
}

// --- Drag, drop and snap -----------------------------------------------------------------
// The renderer drives the drag from its pointermove events; main only moves the window.
// Moves use setPosition (no size, so no resize path) and only when the rounded spot changes;
// the window's exact size is re-applied by the layout that ends every drag and snap.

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
    }
  }, TICK_MS);
}

function nearNotch(display, circle) {
  const { x, y, width } = display.bounds;
  return Math.abs(circle.x - (x + width / 2)) <= NOTCH_SNAP_X && circle.y - y <= NOTCH_SNAP_Y;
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

function isPoint(p, channel) {
  if (p !== null && typeof p === 'object' && allFinite(p.x, p.y)) return true;
  console.warn(`[xeni] ${channel}: ignored invalid point from renderer:`, p);
  return false;
}

// point: the cursor in screen coords; the circle is centred under it for the whole drag.
// The window shrinks to the drag size once, here.
ipcMain.on('xeni:drag-start', (event, point) => {
  if (!fromXeni(event) || drag || !isPoint(point, 'drag-start')) return;
  stopTween();
  const layout = dragLayout(point);
  circleInWindow = layout.circleInWindow;
  drag = { ...layout.bounds };
  applyLayout(layout);
});

// point: the cursor in screen coords. Only moves the window when the rounded spot changes.
ipcMain.on('xeni:drag-move', (event, point) => {
  if (!fromXeni(event) || !drag || !isPoint(point, 'drag-move')) return;
  const x = toInt(point.x - circleInWindow.x);
  const y = toInt(point.y - circleInWindow.y);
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
// resizes to the notch window (then morphs into the pill) after it arrives.
ipcMain.on('xeni:go-home', (event) => {
  if (!fromXeni(event) || drag || tween || placement.mode !== 'dock') return;
  const bounds = win.getBounds();
  const circle = { x: bounds.x + view.panelLeft + view.cx, y: bounds.y + view.panelTop + view.cy };
  const display = displayNearest(circle);
  circleInWindow = { x: view.panelLeft + view.cx, y: view.panelTop + view.cy };
  const goHome = () => settleAt(notchLayout(display), { mode: 'notch', displayId: display.id });
  if (bounds.width !== DRAG_WINDOW || bounds.height !== DRAG_WINDOW) {
    // Shrink to the circle first and travel only once the resize is done.
    const small = dragLayout(circle);
    circleInWindow = small.circleInWindow;
    applyLayout(small, null, goHome);
  } else {
    goHome();
  }
});

ipcMain.on('xeni:quit', (event) => {
  if (!fromXeni(event)) return;
  stopTween();
  clearTimeout(pendingLayout?.timer);
  pendingLayout = null;
  drag = null;
  app.quit();
});

// The context menu needs keyboard focus so Escape (and losing focus) can close it.
ipcMain.on('xeni:focus', (event) => {
  if (fromXeni(event)) win.focus();
});

// --- Window ------------------------------------------------------------------------------

ipcMain.on('xeni:set-interactive', (event, interactive) => {
  if (typeof interactive !== 'boolean') return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) setInteractive(win, interactive);
});

ipcMain.handle('xeni:get-layout', (event) => (fromXeni(event) ? { ...view, settle: null } : null));

function show() {
  if (win && !win.isVisible()) win.showInactive();
}

// The renderer reports ready once it has laid itself out for the restored placement.
ipcMain.on('xeni:ready', (event) => {
  if (fromXeni(event)) show();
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
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  setInteractive(win, false);
  // Fallback in case the renderer never reports ready.
  win.once('ready-to-show', () => setTimeout(show, 500));
  win.on('closed', () => {
    stopTween();
    clearTimeout(pendingLayout?.timer);
    pendingLayout = null;
    drag = null;
    win = null;
  });
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}
