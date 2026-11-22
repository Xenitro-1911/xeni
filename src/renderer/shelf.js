// Shelf (F1): things dragged onto Xeni are held until dragged back out. The list itself lives
// in the main process (src/main/shelf.js); this file receives it, and handles drops, the count
// in the notch island's circle slot, the mascot's open mouth and tint, the dots grid in its island
// 1 layer (the shared dot grid, dotgrid.js), the hover preview in island 2, and dragging items
// back out. It registers itself with the launcher (launcher.js). In zip mode (app.js) dropped
// files and folders go to zip.js instead, as one zip; while a zip is under way, drops are refused
// with a shake. Pictures dropped on the open wallpapers grid go to wallpapers.js.
// Loaded after app.js, dotgrid.js, launcher.js and circle.js, whose globals it uses (stage,
// surface, hitArea, mascot, isExpanded, isCircle, setCircleItem, reportUiState, reducedMotion,
// px, layout, createDotGrid, registerFeature, openFeature, refreshFeatureBadges, FEATURE_COLORS).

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

const SHELF_PREVIEW_DELAY_MS = 500; // hovering a dot this long shows its preview
const SHELF_PREVIEW_TEXT_CHARS = 400;
const SHELF_MAX_IMAGE_BYTES = 25 * 1024 * 1024; // same cap as main

let shelfItems = [];
let shelfDraggingOutId = null; // an item of ours is being dragged out
let shelfPreviewTimer = null;

// The dots grid goes into the shelf's island 1 layer (see registerFeature at the end), the
// preview into island 2's content container.
const shelfGrid = createDotGrid('shelf-grid');

// The layer: the grid, and a small "Clear" button in the top-right corner (the back button is at
// the top-left), shown only while the shelf holds something. The first press arms it ("Clear
// all?", SHELF_CLEAR_CONFIRM_MS); a second press within that time clears the shelf, otherwise it
// reverts. Esc, leaving the layer or the shelf becoming empty cancels the confirm. Nothing runs
// while the layer is closed or the button is not armed (the timer and the Esc listener exist only
// while armed).
const SHELF_CLEAR_CONFIRM_MS = 3000;
const shelfContent = document.createElement('div');
shelfContent.className = 'shelf-content';
const shelfClearButton = document.createElement('button');
shelfClearButton.type = 'button';
shelfClearButton.className = 'shelf-clear';
shelfClearButton.tabIndex = -1; // never takes the keyboard
shelfClearButton.textContent = 'Clear';
shelfClearButton.hidden = true;
shelfClearButton.addEventListener('mousedown', (event) => event.preventDefault());
shelfContent.append(shelfGrid.el, shelfClearButton);

function onShelfClearEsc(event) {
  if (event.key === 'Escape') shelfClearGate.cancel(); // not swallowed: a menu on top still closes
}

const shelfClearGate = window.XENI_CONFIRM_GATE.createConfirmGate({
  ms: SHELF_CLEAR_CONFIRM_MS,
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  onChange: (armed) => {
    shelfClearButton.textContent = armed ? 'Clear all?' : 'Clear';
    shelfClearButton.classList.toggle('armed', armed);
    document.removeEventListener('keydown', onShelfClearEsc);
    if (armed) document.addEventListener('keydown', onShelfClearEsc);
  },
});

// Everything on the shelf goes (main: shelf.clear, its own copies only, originals untouched). A
// drag-out or hover in progress is over; the count, the tint and the preview follow from main's
// empty list (window.xeni.onShelf below).
function clearShelf() {
  shelfDraggingOutId = null;
  hideShelfPreview();
  window.xeni.shelfClear();
  reportUiState();
}

shelfClearButton.addEventListener('click', () => {
  if (!shelfItems.length) {
    shelfClearGate.cancel();
    return;
  }
  if (shelfClearGate.press() === 'confirmed') clearShelf();
});

function updateShelfClearButton() {
  shelfClearButton.hidden = shelfItems.length === 0;
  if (!shelfItems.length) shelfClearGate.cancel();
}

const shelfPreview = document.createElement('div');
shelfPreview.className = 'shelf-preview';
shelfPreview.hidden = true;
document.querySelector('.island-2 .island-content').append(shelfPreview);

const shelfDots = new Map(); // id -> { el, item }

// Used by app.js (reportUiState).
function shelfDraggingOut() {
  return shelfDraggingOutId !== null;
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
  updateShelfClearButton();
  // An item was just taken and the mascot is still showing it (the liquid): the count and the
  // tint follow when that ends (releaseShelfTake).
  if (shelfTakeHold) {
    shelfCountPending = true;
  } else {
    showShelfCount();
  }
  rebuildShelfDots();
});

let shelfCountPending = false;
let shelfTakeHold = false; // an item was taken and its show is running
let shelfTakeTimer = null;
const SHELF_TAKE_MAX_MS = 3000; // the longest the count waits for the show
const SHELF_POP_MS = 250;
const SHELF_POP_SCALE = 1.2;

// The count in the NI circle slot (one of circle.js's items: a higher count counts as a new
// start, so it is shown) and the mascot's tint.
let shelfCircleCount = 0;
let shelfCircleSince = 0;

function showShelfCount() {
  const count = shelfItems.length;
  if (count > shelfCircleCount) shelfCircleSince = Date.now();
  shelfCircleCount = count;
  setCircleItem('shelf', count ? (count > 99 ? '99+' : String(count)) : null, shelfCircleSince);
  mascot.classList.toggle('tummy-full', count > 0);
  refreshFeatureBadges(); // the launcher's shelf dot shows the same count
}

// An item was taken (main: a drop, a zip, a screen OCR read): the mascot does its liquid wobble
// (mascot-liquid.js playLiquid, skipped if that file isn't there), then the count in the notch
// circle pops (about 1.2x, 250 ms, inside the circle) and the blue tint fades in if it isn't on
// yet. The panel never opens for it (app.js noteItemTaken keeps hover-expand off until the cursor
// has left Xeni).
window.xeni.onItemTaken?.((info) => {
  noteItemTaken(); // app.js
  shelfTakeHold = true;
  clearTimeout(shelfTakeTimer);
  shelfTakeTimer = setTimeout(releaseShelfTake, SHELF_TAKE_MAX_MS);
  let shown;
  try {
    shown = typeof playLiquid === 'function' ? Promise.resolve(playLiquid(mascot)) : Promise.resolve();
  } catch {
    shown = Promise.resolve();
  }
  shown.catch(() => {}).then(releaseShelfTake);
});

function releaseShelfTake() {
  if (!shelfTakeHold) return;
  shelfTakeHold = false;
  clearTimeout(shelfTakeTimer);
  shelfTakeTimer = null;
  shelfCountPending = false;
  showShelfCount(); // the count and the tint (a class change: the tint fades in)
  popShelfCount();
}

// A small scale pop of the count, inside the circle (the content's own box, so nothing is clipped
// differently from the circle's).
function popShelfCount() {
  const host = typeof circleItems !== 'undefined' ? circleItems.get('shelf')?.host : null;
  if (!host || reducedMotion.matches) return;
  host.animate(
    [{ transform: 'scale(1)' }, { transform: `scale(${SHELF_POP_SCALE})`, offset: 0.4 }, { transform: 'scale(1)' }],
    { duration: SHELF_POP_MS, easing: 'ease-out' },
  );
}

// The shelf layer opened: re-check stored files and lay the dots out for it.
function shelfLayerShown() {
  if (!shelfItems.length) return;
  window.xeni.shelfCheck(null);
  shelfGrid.schedule();
}

// --- Receiving drops ---------------------------------------------------------------------
// Drop target: the collapsed notch pill, an open panel (top, left or right), or the docked
// circle. Main keeps the window able to receive the drag while the left button is held nearby
// (input.js). The window never takes focus for a drop.

// The mouth opens at normal size while a drag is over Xeni (app.js setMascotMouth).
function setMouthOpen(open) {
  setMascotMouth(open);
}

// The window only takes a drag near Xeni (main's dropHover) or over its shape, so a drag
// anywhere in it is a drag onto Xeni, except our own item on its way out (or Xeni itself
// being moved).
// Never while the Settings panel is up (settings/panel.js), a snippet is dragged out or its input
// prompt is up (snippets.js, snippet-prompt.js): drops are ignored then.
function acceptsShelfDrop() {
  return (
    shelfDraggingOutId === null &&
    !dragState?.active &&
    !(typeof settingsActive === 'function' && settingsActive()) &&
    !(typeof snippetsDraggingOut === 'function' && snippetsDraggingOut()) &&
    !(typeof snippetPromptActive === 'function' && snippetPromptActive())
  );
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
  shelfDragActive = true;
  clearTimeout(shelfDragIdleTimer);
  shelfDragIdleTimer = setTimeout(endShelfDragOver, SHELF_DRAG_IDLE_MS);
  // Over the open wallpapers grid the drop is for the wallpapers: the mascot doesn't eat it.
  setMouthOpen(!wallpapersDropZone(event));
}

function stopShelfDragOver() {
  shelfDragActive = false;
  clearTimeout(shelfDragIdleTimer);
  shelfDragIdleTimer = null;
}

// The drag went away without a drop.
function endShelfDragOver() {
  if (!shelfDragActive) return;
  stopShelfDragOver();
  setMouthOpen(false);
  closePanelAfterDrag();
}

// Called by app.js when main reports the left button up.
function shelfLeftButtonUp() {
  endShelfDragOver();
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

document.addEventListener('dragenter', onDragOver);
document.addEventListener('dragover', onDragOver);

document.addEventListener('dragleave', (event) => {
  // Leaving the window (moves between elements inside it are followed by a dragover).
  const outside = event.clientX <= 0 || event.clientY <= 0 ||
    event.clientX >= window.innerWidth || event.clientY >= window.innerHeight;
  if (outside) endShelfDragOver();
});

const SHELF_MAX_DROP = 100; // items in one drop (main's shelf.MAX_ITEMS_PER_DROP)

document.addEventListener('drop', (event) => {
  stopShelfDragOver();
  if (!acceptsShelfDrop()) {
    setMouthOpen(false);
    return;
  }
  event.preventDefault();
  // A zip's name is being asked for (zip.js): nothing more until it is done, except files and
  // folders while it waits for more ("add more"), which join the same zip. A guard left by a
  // stale flow is reset by the safety check, and the drop goes ahead.
  if ((zipBusy() || islandPromptHeld) && !zipSafetyCheck('drop')) {
    if (zipWantsMore()) {
      const paths = Array.from(event.dataTransfer.files || []).map((file) => window.xeni.pathForFile(file)).filter(Boolean);
      if (paths.length && zipAddMore(paths)) {
        noteItemTaken(); // the mouth closes, hover stays off until the cursor leaves
        return;
      }
    }
    setMouthOpen(false);
    shakeMascot();
    closePanelAfterDrag();
    return;
  }
  // The data is only readable during this event: take everything synchronously.
  const transfer = event.dataTransfer;
  const files = Array.from(transfer.files || []);
  const strings = {
    uriList: transfer.getData('text/uri-list'),
    html: transfer.getData('text/html'),
    plain: transfer.getData('text/plain'),
  };
  // On the open wallpapers grid: the pictures are added there (wallpapers.js).
  if (wallpapersTakeDrop(event, files)) {
    setMouthOpen(false);
    return;
  }
  // More than the limit in one drop: the whole drop is refused (nothing is silently left out).
  if (files.length > SHELF_MAX_DROP) {
    setMouthOpen(false);
    shakeMascot();
    closePanelAfterDrag();
    return;
  }
  // Zip mode: the dropped files and folders become one zip (anything without a path, like text,
  // a link or an image from a browser, goes to the shelf as usual). The panel isn't switched to
  // the shelf: zip.js closes it for the name prompt.
  if (zipModeOn()) {
    const paths = files.map((file) => window.xeni.pathForFile(file)).filter(Boolean);
    if (paths.length) {
      noteItemTaken();
      zipDrop(paths);
      return;
    }
  }
  // The mouth closes and hover stays off until the cursor leaves; the show (liquid, count, tint)
  // comes with main's item-taken message once the item is on the shelf.
  noteItemTaken();
  // Open panel: show the shelf, so the item can be seen landing. Collapsed: nothing opens.
  if (isExpanded()) openFeature('shelf', 'drop');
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

// --- Dots grid (island 1, the shelf layer) ---------------------------------------------------
// Laid out, zoomed and panned by the shared dot grid; the shelf only makes and fills the dots.

function rebuildShelfDots() {
  const seen = new Set();
  for (const item of shelfItems) {
    let dot = shelfDots.get(item.id);
    if (!dot) {
      dot = { el: makeShelfDot(item.id), item };
      shelfDots.set(item.id, dot);
    }
    dot.item = item;
    fillShelfDot(dot.el, item);
    seen.add(item.id);
  }
  for (const id of shelfDots.keys()) {
    if (!seen.has(id)) shelfDots.delete(id);
  }
  shelfGrid.setDots(shelfItems.map((item) => shelfDots.get(item.id).el)); // removes the rest
  if (!shelfItems.length) hideShelfPreview();
}

function makeShelfDot(id) {
  const el = document.createElement('div');
  el.className = 'grid-dot shelf-dot';
  el.draggable = true;
  el.dataset.id = id;
  el.addEventListener('mouseenter', () => onShelfDotEnter(id));
  el.addEventListener('mouseleave', hideShelfPreview);
  el.addEventListener('dragstart', (event) => onShelfDragStart(event, id));
  el.addEventListener('dragend', (event) => onShelfDragEnd(event, id));
  // A click (press and release with under SHELF_CLICK_MAX_MOVE_PX of movement) copies a text or
  // link item. A drag-out never reaches the release (the drag takes over), so it is unchanged.
  el.addEventListener('pointerdown', (event) => {
    if (event.button === 0) shelfPress = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  });
  el.addEventListener('pointerup', (event) => onShelfDotRelease(event, id));
  el.addEventListener('pointercancel', () => {
    shelfPress = null;
  });
  return el;
}

function fillShelfDot(el, item) {
  el.style.setProperty('--dot-color', shelfColor(item));
  el.classList.toggle('missing', Boolean(item.missing));
  if (el.classList.contains('copied')) return; // the check mark is showing; the content comes back after it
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

// --- Click to copy -------------------------------------------------------------------------
// Text items copy their text and links their URL (main reads it by id: window.xeni.shelfCopy).
// The dot shows a check mark and a soft pulse for SHELF_COPY_FLASH_MS, then is itself again.
const SHELF_CLICK_MAX_MOVE_PX = 4;
const SHELF_COPY_FLASH_MS = 600;
let shelfPress = null; // { id, pointerId, x, y } of the press on a dot

function onShelfDotRelease(event, id) {
  const press = shelfPress;
  shelfPress = null;
  if (!press || press.id !== id || press.pointerId !== event.pointerId || event.button !== 0) return;
  if (Math.hypot(event.clientX - press.x, event.clientY - press.y) >= SHELF_CLICK_MAX_MOVE_PX) return;
  const item = shelfItems.find((entry) => entry.id === id);
  if (!item || (item.kind !== 'text' && item.kind !== 'link') || shelfDraggingOutId !== null) return;
  window.xeni
    .shelfCopy(id)
    .then((copied) => {
      if (copied === true) flashShelfCopied(id);
    })
    .catch(() => {});
}

function flashShelfCopied(id) {
  const dot = shelfDots.get(id);
  if (!dot) return;
  clearTimeout(dot.flashTimer);
  const el = dot.el;
  el.classList.remove('copied');
  void el.offsetWidth; // restart the pulse on a second click
  el.classList.add('copied');
  const mark = document.createElement('span');
  mark.className = 'shelf-copied-mark';
  mark.textContent = '✓';
  el.replaceChildren(mark);
  dot.flashTimer = setTimeout(() => {
    el.classList.remove('copied');
    el.dataset.content = ''; // fill it again
    const current = shelfDots.get(id);
    if (current && current.el === el) fillShelfDot(el, current.item);
  }, SHELF_COPY_FLASH_MS);
}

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

// --- Launcher entry ------------------------------------------------------------------------

const SHELF_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5" width="13" height="16" rx="2.2"/><rect x="9" y="3" width="6" height="4" rx="1.2"/><path d="M9 12h6M9 16h4"/></svg>';

registerFeature({
  id: 'shelf',
  label: 'Shelf',
  icon: SHELF_ICON,
  color: FEATURE_COLORS.shelf,
  badge: () => shelfItems.length || null,
  detail: () => (shelfItems.length ? `${shelfItems.length} item${shelfItems.length === 1 ? '' : 's'}` : 'Empty'),
  content: shelfContent,
  onOpen: shelfLayerShown,
  onClose: () => {
    hideShelfPreview();
    shelfClearGate.cancel(); // leaving the view cancels a pending confirm
  },
});
