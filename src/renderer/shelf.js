// Shelf (F1): things dragged onto Xeni are held until dragged back out. The list itself lives
// in the main process (src/main/shelf.js); this file receives it, and handles drops, the count
// in the notch island's circle slot, the mascot's mouth and tummy, the dots grid in island 1,
// the hover preview in island 2, and dragging items back out.
// Loaded after app.js, whose globals it uses (stage, surface, hitArea, mascot, isExpanded,
// isCircle, setCircleContent, reportUiState, reducedMotion, px, layout).

// Dot colours by kind and file type. Placeholder colours: change them here.
const SHELF_COLORS = {
  document: '#4a7fd4',
  image: '#d49a3a',
  archive: '#8a6ad0',
  media: '#d4567a',
  code: '#3aa87c',
  folder: '#5a8fbf',
  text: '#9aa0a8',
  link: '#3ab0c8',
  other: '#6c737c',
  missing: '#3d4248', // a stored file or folder that no longer exists
};

// File extensions per colour group (anything else is 'other').
const SHELF_FILE_TYPES = {
  document: ['pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp', 'epub'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'tif', 'tiff', 'heic', 'ico', 'avif'],
  archive: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'],
  media: ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'mp4', 'mkv', 'mov', 'avi', 'webm', 'wmv'],
  code: ['js', 'ts', 'jsx', 'tsx', 'json', 'html', 'css', 'py', 'java', 'c', 'cpp', 'h', 'cs', 'go', 'rs', 'rb', 'php', 'sh', 'ps1', 'bat', 'xml', 'yml', 'yaml'],
};

const SHELF_GLYPHS = { text: 'T', link: '↗', folder: '▤' };

const SHELF_DOT_PX = 30; // dot diameter at zoom 1, in the centre of the grid
const SHELF_DOT_SPACING = SHELF_DOT_PX + 4; // centre-to-centre distance in the honeycomb
const SHELF_EDGE_SCALE = 0.72; // dots shrink toward this near the grid's edges
const SHELF_ZOOM_MIN = 0.6;
const SHELF_ZOOM_MAX = 2.5;
const SHELF_PAN_PAD = 6; // how far content may stay inside the edge when panned fully
const SHELF_PREVIEW_DELAY_MS = 500; // hovering a dot this long shows its preview
const SHELF_PREVIEW_TEXT_CHARS = 400;
const SHELF_MAX_IMAGE_BYTES = 25 * 1024 * 1024; // same cap as main

let shelfItems = [];
let shelfDraggingOutId = null; // an item of ours is being dragged out
let shelfPanState = null; // { pointerId, x, y, panX, panY } while the grid is dragged
let shelfPreviewTimer = null;
const shelfView = { zoom: 1, panX: 0, panY: 0 };
let shelfGridFrame = 0;

// Mounted into the existing island content containers (island 1: dots, island 2: preview).
const shelfGrid = document.createElement('div');
shelfGrid.className = 'shelf-grid';
shelfGrid.style.setProperty('--shelf-dot', px(SHELF_DOT_PX));
document.querySelector('.island-1 .island-content').append(shelfGrid);

const shelfPreview = document.createElement('div');
shelfPreview.className = 'shelf-preview';
shelfPreview.hidden = true;
document.querySelector('.island-2 .island-content').append(shelfPreview);

const shelfDots = new Map(); // id -> { el, item, x, y } (x, y: honeycomb position at zoom 1)

// Used by app.js (reportUiState).
function shelfDraggingOut() {
  return shelfDraggingOutId !== null;
}

function shelfPanning() {
  return shelfPanState !== null;
}

// --- Kinds, colours, labels ----------------------------------------------------------------

function shelfGroup(item) {
  if (item.kind === 'folder' || item.kind === 'text' || item.kind === 'link') return item.kind;
  if (item.kind === 'image') return 'image';
  for (const [group, extensions] of Object.entries(SHELF_FILE_TYPES)) {
    if (extensions.includes(item.ext)) return group;
  }
  return 'other';
}

function shelfColor(item) {
  return item.missing ? SHELF_COLORS.missing : SHELF_COLORS[shelfGroup(item)];
}

function shelfLabel(item) {
  if (SHELF_GLYPHS[item.kind]) return SHELF_GLYPHS[item.kind];
  return (item.ext || '?').slice(0, 4).toUpperCase();
}

function shelfTypeName(item) {
  if (item.kind === 'folder') return 'Folder';
  if (item.kind === 'text') return 'Text';
  if (item.kind === 'link') return 'Link';
  return item.ext ? `${item.ext.toUpperCase()} ${item.kind === 'image' ? 'image' : 'file'}` : 'File';
}

// --- State from main ---------------------------------------------------------------------

window.xeni.onShelf((items) => {
  shelfItems = Array.isArray(items) ? items : [];
  // A file/folder/image drag-out (main's startDrag) ends with main's next update, which it
  // always sends when it finishes. Text and link drag-outs end on their own dragend.
  if (shelfDraggingOutId !== null) {
    const out = shelfItems.find((item) => item.id === shelfDraggingOutId);
    if (!out || (out.kind !== 'text' && out.kind !== 'link')) shelfDraggingOutId = null;
  }
  reportUiState();
  rdiag(`shelf update: ${shelfItems.length} item(s) (chewing=${mascot.classList.contains('chewing')})`); // TEMP DIAG
  // Right after a drop the mascot is still chewing: the count and the tint follow once it
  // swallows, so they don't change at the same moment as the chew and shrink.
  if (!mascot.classList.contains('chewing')) showShelfCount();
  rebuildShelfDots();
});

// The count in the NI circle slot and the mascot's tint.
function showShelfCount() {
  const count = shelfItems.length;
  setCircleContent(count ? (count > 99 ? '99+' : String(count)) : null);
  mascot.classList.toggle('tummy-full', count > 0);
  rdiag(`NI count set: ${count}`); // TEMP DIAG
}

// Runs after app.js's own chew-end handler (registered first), so 'chewing' is gone by now.
function onShelfChewEnd(event) {
  if (event.animationName === 'mascot-chew') showShelfCount();
}

mascot.addEventListener('animationend', onShelfChewEnd);
mascot.addEventListener('animationcancel', onShelfChewEnd);

// The panel opened (app.js expand): re-check stored files and lay the dots out for it.
function shelfPanelShown() {
  if (!shelfItems.length) return;
  window.xeni.shelfCheck(null);
  scheduleShelfGrid();
}

// --- Receiving drops ---------------------------------------------------------------------
// Drop target: the collapsed notch pill, or an open panel (top, left or right). The collapsed
// small circle is not one. Main keeps the window able to receive the drag while the left
// button is held nearby (input.js). The window never takes focus for a drop.

// Opening the mouth also starts the mascot eating (app.js setMascotEating).
function setMouthOpen(open) {
  setMascotEating(open);
}

// The window only takes a drag near Xeni (main's dropHover) or over its shape, so a drag
// anywhere in it is a drag onto Xeni, except our own item on its way out (or Xeni itself
// being moved).
function acceptsShelfDrop() {
  return shelfDraggingOutId === null && !dragState?.active;
}

// A drag over Xeni lasts from its first dragenter/dragover until the drop, the drag leaving
// the window, main reporting the left button up, or SHELF_DRAG_IDLE_MS without a
// dragenter/dragover (one timeout, restarted by each). Moving between elements inside the
// window never ends it, so the mascot stays big for the whole drag.
const SHELF_DRAG_IDLE_MS = 300;
let shelfDragActive = false;
let shelfDragIdleTimer = null;

// Used by app.js (hover-expand stays off meanwhile).
function shelfDragOver() {
  return shelfDragActive;
}

function onDragOver(event) {
  if (!acceptsShelfDrop()) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy'; // never 'move': the source keeps its files
  if (!shelfDragActive) {
    shelfDragActive = true;
    rdiag('drag over Xeni: start'); // TEMP DIAG
  }
  clearTimeout(shelfDragIdleTimer);
  shelfDragIdleTimer = setTimeout(() => endShelfDragOver('idle'), SHELF_DRAG_IDLE_MS);
  setMouthOpen(true);
}

function stopShelfDragOver() {
  shelfDragActive = false;
  clearTimeout(shelfDragIdleTimer);
  shelfDragIdleTimer = null;
}

// The drag went away without a drop.
function endShelfDragOver(reason) {
  if (!shelfDragActive) return;
  stopShelfDragOver();
  rdiag(`drag over Xeni: end (${reason})`); // TEMP DIAG
  setMouthOpen(false);
  closePanelAfterDrag();
}

// Called by app.js when main reports the left button up.
function shelfLeftButtonUp() {
  endShelfDragOver('button released');
}

// The panel opened during the drag can't see a mouseleave (none fire during a drag): if the
// cursor is now outside it, run the normal mouse-leave handling, with all its guards.
function closePanelAfterDrag() {
  if (!isExpanded()) return;
  window.xeni
    .cursorOverPanel()
    .then((over) => {
      if (!over && isExpanded()) onSurfaceLeave();
    })
    .catch(() => {});
}

// The colour of the dot that flies into the mouth: the item's type colour (as its shelf dot),
// a neutral one for several items.
function dropCrumbColor(files, { uriList, html, plain }) {
  if (files.length > 1) return SHELF_COLORS.other;
  if (files.length === 1) {
    const file = files[0];
    const ext = (/\.([^.\\/]+)$/.exec(file.name || '')?.[1] || '').toLowerCase();
    return shelfColor({ kind: file.type.startsWith('image/') ? 'image' : 'file', ext });
  }
  if (imageOnlySource(html)) return SHELF_COLORS.image;
  const firstUri = (uriList || '').split(/\r?\n/).find((line) => line && !line.startsWith('#'));
  return URL_PATTERN.test((firstUri || plain || '').trim()) ? SHELF_COLORS.link : SHELF_COLORS.text;
}

document.addEventListener('dragenter', (event) => rdiag(`dragenter ${event.target.id || event.target.nodeName}`)); // TEMP DIAG
document.addEventListener('dragenter', onDragOver);
document.addEventListener('dragover', onDragOver);

document.addEventListener('dragleave', (event) => {
  // Leaving the window (moves between elements inside it are followed by a dragover).
  const outside = event.clientX <= 0 || event.clientY <= 0 ||
    event.clientX >= window.innerWidth || event.clientY >= window.innerHeight;
  rdiag(`dragleave (outside=${outside})`); // TEMP DIAG
  if (outside) endShelfDragOver('left the window');
});

document.addEventListener('drop', (event) => {
  rdiag(`drop (accepted=${acceptsShelfDrop()}, expanded=${isExpanded()})`); // TEMP DIAG
  stopShelfDragOver();
  if (!acceptsShelfDrop()) {
    setMouthOpen(false);
    return;
  }
  event.preventDefault();
  // The data is only readable during this event: take everything synchronously.
  const transfer = event.dataTransfer;
  const files = Array.from(transfer.files || []);
  const strings = {
    uriList: transfer.getData('text/uri-list'),
    html: transfer.getData('text/html'),
    plain: transfer.getData('text/plain'),
  };
  // Fly, chew, then shrink back; doesn't wait for the shelf.
  mascotEat(event.clientX, event.clientY, dropCrumbColor(files, strings));
  closePanelAfterDrag();
  collectShelfDrop(files, strings)
    .then((descriptors) => {
      if (descriptors.length) window.xeni.shelfAdd(descriptors);
    })
    .catch(() => {});
});

const URL_PATTERN = /^(https?|ftp):\/\/\S+$|^mailto:\S+$/i;

// The <img> source when a drop is just an image (from a browser, as HTML), else null.
function imageOnlySource(html) {
  if (!html) return null;
  const doc = new DOMParser().parseFromString(html, 'text/html'); // inert: nothing loads or runs
  const image = doc.querySelector('img[src]');
  if (!image || doc.body.textContent.trim() !== '') return null;
  return image.getAttribute('src');
}

// Turn a drop into item descriptors for main: files and folders by path; path-less image
// files as bytes; an image dropped only as HTML by its URL; links; otherwise text.
async function collectShelfDrop(files, { uriList, html, plain }) {
  const descriptors = [];
  for (const file of files) {
    const filePath = window.xeni.pathForFile(file);
    if (filePath) {
      descriptors.push({ kind: 'path', path: filePath });
    } else if (file.type.startsWith('image/') && file.size > 0 && file.size <= SHELF_MAX_IMAGE_BYTES) {
      descriptors.push({ kind: 'image-bytes', name: file.name || '', mime: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
    }
  }
  if (files.length) return descriptors;

  const imageUrl = imageOnlySource(html);
  if (imageUrl) return [{ kind: 'image-url', url: imageUrl }];

  const links = uriList.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  if (links.length) return links.map((url) => ({ kind: 'link', url }));

  const text = plain.trim();
  if (!text) return [];
  return [URL_PATTERN.test(text) ? { kind: 'link', url: text } : { kind: 'text', text: plain }];
}

// --- Dots grid (island 1) ----------------------------------------------------------------
// Honeycomb like the Apple Watch home screen: the first item in the centre, then ring by ring
// outward, rows offset by half a dot. Dots shrink a little toward the grid's edges. Ctrl +
// wheel (and a touchpad pinch, which arrives the same way) zooms; wheel or dragging the
// background pans when the grid is bigger than the island. Everything is recomputed only on
// these inputs and on changes, at most once per frame.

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

function rebuildShelfDots() {
  const cells = honeycomb(shelfItems.length);
  const seen = new Set();
  shelfItems.forEach((item, index) => {
    const [q, r] = cells[index];
    let dot = shelfDots.get(item.id);
    if (!dot) {
      dot = { el: makeShelfDot(item.id), item };
      shelfDots.set(item.id, dot);
      shelfGrid.append(dot.el);
    }
    dot.item = item;
    dot.x = SHELF_DOT_SPACING * (q + r / 2);
    dot.y = SHELF_DOT_SPACING * (Math.sqrt(3) / 2) * r;
    fillShelfDot(dot.el, item);
    seen.add(item.id);
  });
  for (const [id, dot] of shelfDots) {
    if (!seen.has(id)) {
      dot.el.remove();
      shelfDots.delete(id);
    }
  }
  if (!shelfItems.length) hideShelfPreview();
  scheduleShelfGrid();
}

function makeShelfDot(id) {
  const el = document.createElement('div');
  el.className = 'shelf-dot';
  el.draggable = true;
  el.dataset.id = id;
  el.addEventListener('mouseenter', () => onShelfDotEnter(id));
  el.addEventListener('mouseleave', hideShelfPreview);
  el.addEventListener('dragstart', (event) => onShelfDragStart(event, id));
  el.addEventListener('dragend', (event) => onShelfDragEnd(event, id));
  return el;
}

function fillShelfDot(el, item) {
  el.style.setProperty('--dot-color', shelfColor(item));
  el.classList.toggle('missing', Boolean(item.missing));
  const key = item.thumb ? 'thumb' : shelfLabel(item);
  if (el.dataset.content === key) return;
  el.dataset.content = key;
  if (item.thumb) {
    const image = document.createElement('img');
    image.src = item.thumb;
    image.alt = '';
    image.draggable = false;
    el.replaceChildren(image);
  } else {
    const label = document.createElement('span');
    label.textContent = shelfLabel(item);
    el.replaceChildren(label);
  }
}

function scheduleShelfGrid() {
  if (!shelfGridFrame) shelfGridFrame = requestAnimationFrame(renderShelfGrid);
}

// Keep the content inside the island: centred when it fits, otherwise pannable up to its edges.
function clampShelfPan(width, height) {
  const dots = [...shelfDots.values()];
  if (!dots.length) return;
  const half = (SHELF_DOT_PX / 2) * shelfView.zoom;
  const xs = dots.map((dot) => dot.x * shelfView.zoom);
  const ys = dots.map((dot) => dot.y * shelfView.zoom);
  const clampAxis = (pan, min, max, size) => {
    if (max - min + 2 * half <= size - 2 * SHELF_PAN_PAD) return -(min + max) / 2;
    const low = size / 2 - SHELF_PAN_PAD - max - half;
    const high = -size / 2 + SHELF_PAN_PAD - min + half;
    return Math.min(high, Math.max(low, pan));
  };
  shelfView.panX = clampAxis(shelfView.panX, Math.min(...xs), Math.max(...xs), width);
  shelfView.panY = clampAxis(shelfView.panY, Math.min(...ys), Math.max(...ys), height);
}

function renderShelfGrid() {
  shelfGridFrame = 0;
  const width = shelfGrid.clientWidth;
  const height = shelfGrid.clientHeight;
  if (!width || !height) return;
  clampShelfPan(width, height);
  const centerX = width / 2 + shelfView.panX;
  const centerY = height / 2 + shelfView.panY;
  const reach = Math.min(width, height) / 2;
  for (const dot of shelfDots.values()) {
    const x = centerX + dot.x * shelfView.zoom;
    const y = centerY + dot.y * shelfView.zoom;
    // Full size in the middle, easing down to SHELF_EDGE_SCALE toward the edges.
    const distance = Math.hypot(x - width / 2, y - height / 2) / reach;
    const edge = Math.min(1, Math.max(0, (distance - 0.55) / 0.55));
    const scale = shelfView.zoom * (1 - (1 - SHELF_EDGE_SCALE) * edge);
    dot.el.style.transform = `translate(${(x - SHELF_DOT_PX / 2).toFixed(1)}px, ${(y - SHELF_DOT_PX / 2).toFixed(1)}px) scale(${scale.toFixed(3)})`;
  }
}

// Grid coordinates (design px) of a client point.
function shelfLocalPoint(event) {
  const rect = shelfGrid.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * (shelfGrid.clientWidth / rect.width),
    y: (event.clientY - rect.top) * (shelfGrid.clientHeight / rect.height),
  };
}

shelfGrid.addEventListener('wheel', (event) => {
  if (!shelfItems.length || !isExpanded()) return;
  event.preventDefault();
  if (event.ctrlKey) {
    // Zoom around the cursor, so the point under it stays put.
    const point = shelfLocalPoint(event);
    const offsetX = point.x - shelfGrid.clientWidth / 2;
    const offsetY = point.y - shelfGrid.clientHeight / 2;
    const zoom = Math.min(SHELF_ZOOM_MAX, Math.max(SHELF_ZOOM_MIN, shelfView.zoom * Math.exp(-event.deltaY * 0.01)));
    const ratio = zoom / shelfView.zoom;
    shelfView.panX = offsetX - (offsetX - shelfView.panX) * ratio;
    shelfView.panY = offsetY - (offsetY - shelfView.panY) * ratio;
    shelfView.zoom = zoom;
  } else {
    shelfView.panX -= event.deltaX;
    shelfView.panY -= event.deltaY;
  }
  scheduleShelfGrid();
}, { passive: false });

// Dragging the grid's background pans it (dragging a dot takes the item out instead).
shelfGrid.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.target !== shelfGrid || !shelfItems.length) return;
  shelfPanState = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, panX: shelfView.panX, panY: shelfView.panY };
  try {
    shelfGrid.setPointerCapture(event.pointerId);
  } catch {
    shelfPanState = null;
    return;
  }
  reportUiState(); // a held button: main keeps the window clickable until it is released
});

shelfGrid.addEventListener('pointermove', (event) => {
  if (!shelfPanState || event.pointerId !== shelfPanState.pointerId) return;
  const rect = shelfGrid.getBoundingClientRect();
  const toLocal = shelfGrid.clientWidth / rect.width;
  shelfView.panX = shelfPanState.panX + (event.clientX - shelfPanState.x) * toLocal;
  shelfView.panY = shelfPanState.panY + (event.clientY - shelfPanState.y) * toLocal;
  scheduleShelfGrid();
});

function endShelfPan(event) {
  if (!shelfPanState || event.pointerId !== shelfPanState.pointerId) return;
  shelfPanState = null;
  reportUiState();
}

shelfGrid.addEventListener('pointerup', endShelfPan);
shelfGrid.addEventListener('pointercancel', endShelfPan);
shelfGrid.addEventListener('lostpointercapture', endShelfPan);

// --- Preview (island 2) ------------------------------------------------------------------
// Hovering a dot for SHELF_PREVIEW_DELAY_MS shows its preview; leaving hides it.

function onShelfDotEnter(id) {
  window.xeni.shelfCheck(id); // grey it now if the file was moved or deleted
  clearTimeout(shelfPreviewTimer);
  shelfPreviewTimer = setTimeout(() => showShelfPreview(id), SHELF_PREVIEW_DELAY_MS);
}

function hideShelfPreview() {
  clearTimeout(shelfPreviewTimer);
  shelfPreviewTimer = null;
  shelfPreview.hidden = true;
  shelfPreview.replaceChildren();
}

function previewLine(className, text) {
  const line = document.createElement('div');
  line.className = className;
  line.textContent = text;
  return line;
}

function showShelfPreview(id) {
  shelfPreviewTimer = null;
  const item = shelfItems.find((entry) => entry.id === id);
  if (!item || !isExpanded()) return;
  const parts = [];
  if (item.kind === 'image' && item.thumb) {
    const image = document.createElement('img');
    image.className = 'shelf-preview-thumb';
    image.src = item.thumb;
    image.alt = '';
    parts.push(image);
  }
  if (item.kind === 'text') {
    const text = item.text.length > SHELF_PREVIEW_TEXT_CHARS ? `${item.text.slice(0, SHELF_PREVIEW_TEXT_CHARS)}…` : item.text;
    parts.push(previewLine('shelf-preview-type', 'Text'), previewLine('shelf-preview-text', text));
  } else if (item.kind === 'link') {
    parts.push(previewLine('shelf-preview-type', 'Link'), previewLine('shelf-preview-text', item.url));
  } else {
    parts.push(previewLine('shelf-preview-name', item.name));
    parts.push(previewLine('shelf-preview-type', item.missing ? `${shelfTypeName(item)} · moved or deleted` : shelfTypeName(item)));
  }
  shelfPreview.replaceChildren(...parts);
  shelfPreview.hidden = false;
}

// --- Taking items out ----------------------------------------------------------------------
// Text and links: a normal HTML drag carrying the stored text or URL (never a file). Files,
// folders and images: main starts a native file drag (original path, or the image's temp
// copy). An item is removed only if it was dropped outside Xeni's window (decided in main).

function onShelfDragStart(event, id) {
  hideShelfPreview();
  const item = shelfItems.find((entry) => entry.id === id);
  if (!item || shelfDraggingOutId !== null) {
    event.preventDefault();
    return;
  }
  shelfDraggingOutId = id;
  reportUiState(); // main keeps the window interactive while the item is dragged out
  const transfer = event.dataTransfer;
  if (item.kind === 'text') {
    transfer.setData('text/plain', item.text);
    transfer.effectAllowed = 'copy';
  } else if (item.kind === 'link') {
    transfer.setData('text/uri-list', item.url);
    transfer.setData('text/plain', item.url);
    transfer.effectAllowed = 'copyLink';
  } else {
    event.preventDefault();
    window.xeni.shelfStartDrag(id); // main ends it and sends the list back
  }
}

function onShelfDragEnd(event, id) {
  const item = shelfItems.find((entry) => entry.id === id);
  if (!item || (item.kind !== 'text' && item.kind !== 'link') || shelfDraggingOutId !== id) return;
  shelfDraggingOutId = null;
  reportUiState();
  // 'none': the drop was refused, so the item stays. Otherwise main checks where it landed.
  if (event.dataTransfer.dropEffect !== 'none') window.xeni.shelfDragEnd(id);
}
