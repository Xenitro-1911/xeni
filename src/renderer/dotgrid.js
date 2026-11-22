// Dot grid: the round dots in island 1, shared by every layer there (the launcher's feature
// dots, the shelf's item dots), so they all lay out, zoom and pan the same way.
// Loaded after app.js, whose globals it uses (isExpanded, reportUiState, px).
//
// Honeycomb like the Apple Watch home screen: the first dot in the centre, then ring by ring
// outward, rows offset by half a dot. Dots are largest in the middle of the island and shrink
// smoothly toward its edges (a fisheye falloff on their on-screen position, so it follows
// zoom and pan). Zoom like the Digital Crown: the wheel or a two-finger scroll zooms around
// the cursor (~10% per wheel step), and so do a pinch and Ctrl + wheel; the dot under the
// cursor stays under it. Dragging the background pans when the grid is bigger than the
// island; double-clicking it goes back to zoom 1, centred. Each grid keeps its own zoom and
// pan. Everything is recomputed only on these inputs and on changes, at most once per frame,
// and only dots that are or were visible are touched; nothing runs while idle.
//
// A grid only places the elements it is given (setDots); what a dot shows and does is up to
// its layer.

const DOT_PX = 30; // dot diameter at zoom 1, in the centre of the grid
const DOT_SPACING = DOT_PX + 4; // centre-to-centre distance in the honeycomb
const DOT_EDGE_SCALE = 0.72; // dots shrink toward this near the grid's edges
const DOT_ZOOM_MIN = 0.6;
const DOT_ZOOM_MAX = 2.5;
const DOT_PAN_PAD = 6; // how far content may stay inside the edge when panned fully
const DOT_ZOOM_PER_WHEEL = 0.001; // per wheel delta px: one 100 px wheel step is ~10%
const DOT_ZOOM_PER_PINCH = 0.01; // pinch (and Ctrl + wheel) deltas are much smaller
const DOT_WHEEL_LINE_PX = 33; // a wheel delta in lines, in px

const HEX_DIRECTIONS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];

function honeycomb(count) {
  const cells = count ? [[0, 0]] : [];
  for (let ring = 1; cells.length < count; ring++) {
    let q = -ring;
    let r = ring;
    for (let side = 0; side < 6; side++) {
      for (let step = 0; step < ring; step++) {
        if (cells.length >= count) return cells;
        cells.push([q, r]);
        q += HEX_DIRECTIONS[side][0];
        r += HEX_DIRECTIONS[side][1];
      }
    }
  }
  return cells;
}

const dotGrids = [];

// Dots are DOM/SVG/CSS artwork, so Chromium supplies their backing resolution. Recompute
// their CSS-pixel transforms on live page zoom or monitor-DPI changes, without polling or
// retaining the old resolution query (a query only fires when its original DPR stops matching).
(function watchDotGridResolution() {
  let query;
  function changed() {
    query?.removeEventListener('change', changed);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    query.addEventListener('change', changed);
    for (const grid of dotGrids) scheduleDotGrid(grid);
  }
  function resized() {
    for (const grid of dotGrids) scheduleDotGrid(grid);
  }
  changed();
  window.addEventListener('resize', resized);
  window.addEventListener('pagehide', () => {
    query.removeEventListener('change', changed);
    window.removeEventListener('resize', resized);
  }, { once: true });
})();

// Used by app.js (reportUiState): a grid's background is being dragged, so the button is held
// on Xeni.
function dotGridPanning() {
  return dotGrids.some((grid) => grid.pan !== null);
}

// A new grid; its element (grid.el) is mounted by the caller. className: an extra class.
function createDotGrid(className) {
  const el = document.createElement('div');
  el.className = `dot-grid ${className}`;
  el.style.setProperty('--dot-size', px(DOT_PX));
  const grid = {
    el,
    dots: [], // { el, x, y, shown } in order; x, y: honeycomb position at zoom 1
    view: { zoom: 1, panX: 0, panY: 0 },
    frame: 0,
    pan: null, // { pointerId, x, y, panX, panY } while the background is dragged
    setDots: (elements) => setGridDots(grid, elements),
    schedule: () => scheduleDotGrid(grid),
  };
  dotGrids.push(grid);
  listenDotGrid(grid);
  return grid;
}

// The grid shows exactly these dot elements, in this order (the first in the centre). New
// ones are appended; ones no longer listed are removed.
function setGridDots(grid, elements) {
  const cells = honeycomb(elements.length);
  const keep = new Set(elements);
  for (const dot of grid.dots) {
    if (!keep.has(dot.el)) dot.el.remove();
  }
  grid.el.classList.remove('smooth'); // new dots are placed, not flown in from the corner
  grid.dots = elements.map((element, index) => {
    const [q, r] = cells[index];
    if (element.parentNode !== grid.el) grid.el.append(element);
    return { el: element, x: DOT_SPACING * (q + r / 2), y: DOT_SPACING * (Math.sqrt(3) / 2) * r, shown: true };
  });
  scheduleDotGrid(grid);
}

function scheduleDotGrid(grid) {
  if (!grid.frame) grid.frame = requestAnimationFrame(() => renderDotGrid(grid));
}

// Keep the content inside the island: centred when it fits, otherwise pannable up to its edges.
function clampDotGridPan(grid, width, height) {
  const { dots, view } = grid;
  if (!dots.length) return;
  const half = (DOT_PX / 2) * view.zoom;
  const xs = dots.map((dot) => dot.x * view.zoom);
  const ys = dots.map((dot) => dot.y * view.zoom);
  const clampAxis = (pan, min, max, size) => {
    if (max - min + 2 * half <= size - 2 * DOT_PAN_PAD) return -(min + max) / 2;
    const low = size / 2 - DOT_PAN_PAD - max - half;
    const high = -size / 2 + DOT_PAN_PAD - min + half;
    return Math.min(high, Math.max(low, pan));
  };
  view.panX = clampAxis(view.panX, Math.min(...xs), Math.max(...xs), width);
  view.panY = clampAxis(view.panY, Math.min(...ys), Math.max(...ys), height);
}

function renderDotGrid(grid) {
  grid.frame = 0;
  const { el, view } = grid;
  const width = el.clientWidth;
  const height = el.clientHeight;
  if (!width || !height) return;
  clampDotGridPan(grid, width, height);
  const centerX = width / 2 + view.panX;
  const centerY = height / 2 + view.panY;
  const reach = Math.min(width, height) / 2;
  const margin = DOT_PX * view.zoom;
  for (const dot of grid.dots) {
    const x = centerX + dot.x * view.zoom;
    const y = centerY + dot.y * view.zoom;
    // Off the island now and last time: nothing to move.
    const shown = x > -margin && x < width + margin && y > -margin && y < height + margin;
    if (!shown && !dot.shown) continue;
    dot.shown = shown;
    // Full size in the middle, easing down to DOT_EDGE_SCALE toward the edges.
    const distance = Math.hypot(x - width / 2, y - height / 2) / reach;
    const edge = Math.min(1, Math.max(0, (distance - 0.55) / 0.55));
    const scale = view.zoom * (1 - (1 - DOT_EDGE_SCALE) * edge);
    dot.el.style.transform = `translate(${(x - DOT_PX / 2).toFixed(1)}px, ${(y - DOT_PX / 2).toFixed(1)}px) scale(${scale.toFixed(3)})`;
  }
}

// Grid coordinates (design px) of a client point.
function dotGridPoint(grid, event) {
  const rect = grid.el.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * (grid.el.clientWidth / rect.width),
    y: (event.clientY - rect.top) * (grid.el.clientHeight / rect.height),
  };
}

function listenDotGrid(grid) {
  const { el, view } = grid;

  // Every wheel over the grid zooms (it never scrolls or reaches anything else).
  el.addEventListener('wheel', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!grid.dots.length || !isExpanded()) return;
    const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * DOT_WHEEL_LINE_PX : event.deltaY;
    const factor = Math.exp(-delta * (event.ctrlKey ? DOT_ZOOM_PER_PINCH : DOT_ZOOM_PER_WHEEL));
    const zoom = Math.min(DOT_ZOOM_MAX, Math.max(DOT_ZOOM_MIN, view.zoom * factor));
    if (zoom === view.zoom) return;
    // Around the cursor, so the point (and dot) under it stays put.
    const point = dotGridPoint(grid, event);
    const offsetX = point.x - el.clientWidth / 2;
    const offsetY = point.y - el.clientHeight / 2;
    const ratio = zoom / view.zoom;
    view.panX = offsetX - (offsetX - view.panX) * ratio;
    view.panY = offsetY - (offsetY - view.panY) * ratio;
    view.zoom = zoom;
    el.classList.add('smooth');
    scheduleDotGrid(grid);
  }, { passive: false });

  // Double-clicking the background: back to zoom 1, centred.
  el.addEventListener('dblclick', (event) => {
    if (event.target !== el || !grid.dots.length) return;
    view.zoom = 1;
    view.panX = 0;
    view.panY = 0;
    el.classList.add('smooth');
    scheduleDotGrid(grid);
  });

  // Dragging the grid's background pans it (a dot does its own thing: drag-out, click). The
  // dots follow the pointer directly, without the zoom's smoothing.
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || event.target !== el || !grid.dots.length) return;
    el.classList.remove('smooth');
    grid.pan = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, panX: view.panX, panY: view.panY };
    try {
      el.setPointerCapture(event.pointerId);
    } catch {
      grid.pan = null;
      return;
    }
    reportUiState(); // a held button: main keeps the window clickable until it is released
  });

  el.addEventListener('pointermove', (event) => {
    if (!grid.pan || event.pointerId !== grid.pan.pointerId) return;
    const rect = el.getBoundingClientRect();
    const toLocal = el.clientWidth / rect.width;
    view.panX = grid.pan.panX + (event.clientX - grid.pan.x) * toLocal;
    view.panY = grid.pan.panY + (event.clientY - grid.pan.y) * toLocal;
    scheduleDotGrid(grid);
  });

  const endPan = (event) => {
    if (!grid.pan || event.pointerId !== grid.pan.pointerId) return;
    grid.pan = null;
    reportUiState();
  };
  el.addEventListener('pointerup', endPan);
  el.addEventListener('pointercancel', endPan);
  el.addEventListener('lostpointercapture', endPan);
}
