// Wallpapers (F10): island 1's "wallpapers" layer, a dot grid (the shared one, like the projects
// grid) of round thumbnails: the Original first (restores the wallpaper Xeni found), then the
// user's wallpapers, then "+" (the file picker). Clicking a wallpaper applies it (main sets it
// with Fill on every monitor): a brief check on the dot, a shake on failure; the one in use has a
// subtle ring. Right-click a wallpaper: a small menu with Remove. Pictures dropped on the open
// grid are added too. Hovering a dot for WALL_PREVIEW_DELAY_MS fades a preview into island 2
// (the picture, its name and size), gone when the hover ends.
// Loaded after app.js, dotgrid.js, launcher.js and projects.js, whose globals it uses
// (createDotGrid, registerFeature, FEATURE_COLORS, svgIcon, PLUS_ICON, isExpanded,
// holdPanelOpen, releasePanelHold, shakeMascot); shelf.js asks wallpapersDropZone and
// wallpapersTakeDrop about drops.
//
// Main keeps the pictures: the page knows ids, names and sizes, and gets small data-URL images
// (thumbnails, kept; one preview at a time, dropped when the hover ends). All text is set with
// textContent. Nothing runs while the layer is closed. One more job: main has webp and bmp
// pictures converted to png here (Chromium decodes them, off this page's UI thread), while
// the "+" dot shows it is working.
//
// Timers: the preview delay, the short message in island 2, letting the preview's picture go.

const WALL_PREVIEW_DELAY_MS = 150;
const WALL_MESSAGE_MS = 1800;
const WALL_THUMB_CONCURRENCY = 4;
const WALL_RELEASE_MS = 200; // after the preview's fade-out, its picture is let go
const WALL_ORIGINAL = 'original';

const WALL_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="14" rx="2.4"/><path d="m4.5 17 4.6-4.8 3.2 3.2 2.4-2.4 4.8 4.4"/><circle cx="15.6" cy="9.3" r="1.5"/></svg>';
const WALL_RESTORE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12a7 7 0 1 0 2.1-5"/><path d="M5 4.5V8h3.5"/></svg>';
const WALL_CHECK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 12.5 4 4 8-9"/></svg>';

// Fixed messages for main's codes.
const WALL_MESSAGES = {
  'too-many': 'Up to 50 wallpapers',
  'too-big': 'Pictures up to 50 MB',
  unsupported: 'Only JPG, PNG, WebP and BMP',
  decode: "Couldn't read that picture",
  unreadable: "Couldn't read that picture",
  unavailable: 'The original picture is gone',
  failed: "Couldn't set the wallpaper",
  busy: 'Another dialog is open',
};

let wallData = { max: 50, original: null, wallpapers: [] };
let wallLayerOpen = false;
let wallApplying = false;
let wallPickPending = false;
let wallPreviewTimer = null;
let wallPreviewToken = 0;
let wallPreviewBusy = false; // a preview request is on its way
let wallPreviewNext = null; // the id to ask for when it is back
let wallMessageTimer = null;
let wallMenuFor = null; // the id whose menu is open
let wallReleaseTimer = null;
const wallThumbs = new Map(); // id -> data URL
const wallThumbLoading = new Set();

function wallEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// --- The layer and its dots -----------------------------------------------------------------------

const wallContent = wallEl('div', 'wall-content');
const wallGrid = createDotGrid('wall-grid');
const wallMenu = wallEl('div', 'wall-menu');
const wallMenuRemove = wallEl('div', 'wall-menu-item', 'Remove');
wallMenuRemove.setAttribute('role', 'menuitem');
wallMenu.setAttribute('role', 'menu');
wallMenu.append(wallMenuRemove);
wallContent.append(wallGrid.el, wallMenu);

const wallDots = new Map(); // id -> dot element (the Original's too)

function makeWallDot(id) {
  const el = wallEl('div', id === WALL_ORIGINAL ? 'grid-dot wall-dot wall-original' : 'grid-dot wall-dot');
  el.setAttribute('role', 'button');
  el.dataset.id = id;
  const image = document.createElement('img');
  image.className = 'wall-thumb';
  image.alt = '';
  image.draggable = false;
  image.addEventListener('load', () => image.classList.add('loaded'));
  const check = wallEl('span', 'wall-check');
  check.append(svgIcon(WALL_CHECK_ICON));
  el.append(image, check);
  if (id === WALL_ORIGINAL) {
    const glyph = wallEl('span', 'wall-glyph');
    glyph.append(svgIcon(WALL_RESTORE_ICON));
    el.append(glyph);
  }
  el.addEventListener('click', (event) => {
    if (event.button === 0) applyWallpaper(id);
  });
  el.addEventListener('mouseenter', () => scheduleWallPreview(id));
  el.addEventListener('mouseleave', endWallPreview);
  if (id !== WALL_ORIGINAL) {
    // Right button: the dot's own menu (and not the panel's right-drag).
    el.addEventListener('pointerdown', (event) => {
      if (event.button === 2) event.stopPropagation();
    });
    el.addEventListener('pointerup', (event) => {
      if (event.button === 2) openWallMenu(id, event);
    });
  }
  wallDots.set(id, el);
  return el;
}

const wallAddDot = wallEl('div', 'grid-dot wall-add');
wallAddDot.setAttribute('role', 'button');
wallAddDot.setAttribute('aria-label', 'Add wallpapers');
wallAddDot.append(svgIcon(PLUS_ICON));
wallAddDot.addEventListener('click', pickWallpapers);
wallAddDot.addEventListener('mouseenter', () => scheduleWallText('Add wallpapers'));
wallAddDot.addEventListener('mouseleave', endWallPreview);

function fillWallDot(el, entry, kind) {
  if (kind === 'original') {
    const original = wallData.original;
    el.classList.toggle('disabled', Boolean(original && !original.available));
    el.classList.toggle('current', Boolean(original && original.current));
    el.setAttribute('aria-label', 'Original wallpaper');
  } else {
    el.classList.toggle('current', entry.current);
    el.setAttribute('aria-label', entry.name);
  }
  const image = el.querySelector('.wall-thumb');
  const url = wallThumbs.get(el.dataset.id);
  if (url && image.getAttribute('src') !== url) image.src = url;
  if (!url && image.hasAttribute('src')) {
    image.removeAttribute('src');
    image.classList.remove('loaded');
  }
}

function rebuildWallDots() {
  const original = wallDots.get(WALL_ORIGINAL) || makeWallDot(WALL_ORIGINAL);
  fillWallDot(original, null, 'original');
  const seen = new Set([WALL_ORIGINAL]);
  const elements = [original];
  for (const entry of wallData.wallpapers) {
    const el = wallDots.get(entry.id) || makeWallDot(entry.id);
    fillWallDot(el, entry, 'wallpaper');
    elements.push(el);
    seen.add(entry.id);
  }
  for (const id of [...wallDots.keys()]) {
    if (!seen.has(id)) {
      wallDots.delete(id);
      wallThumbs.delete(id);
    }
  }
  if (wallMenuFor && !seen.has(wallMenuFor)) closeWallMenu();
  wallGrid.setDots([...elements, wallAddDot]);
  if (wallLayerOpen) loadWallThumbs();
}

// Main's list, checked again here (only the fields used, with the expected types).
function acceptWallpapers(list) {
  if (!list || typeof list !== 'object' || !Array.isArray(list.wallpapers)) return;
  const size = (value) => (Number.isInteger(value) && value > 0 ? value : 0);
  const original = list.original && typeof list.original === 'object' ? list.original : null;
  wallData = {
    max: Number.isInteger(list.max) ? list.max : 50,
    original: original ? { available: original.available === true, current: original.current === true, width: size(original.width), height: size(original.height) } : null,
    wallpapers: list.wallpapers
      .filter((w) => w && typeof w.id === 'string' && /^[0-9a-f-]{36}$/i.test(w.id) && typeof w.name === 'string')
      .map((w) => ({ id: w.id, name: w.name, width: size(w.width), height: size(w.height), current: w.current === true })),
  };
  // The Original's picture may have been captured meanwhile (its first apply): ask again.
  if (wallData.original && wallData.original.available && !wallThumbs.has(WALL_ORIGINAL)) wallThumbLoading.delete(WALL_ORIGINAL);
  rebuildWallDots();
}

window.xeni.onWallpapers(acceptWallpapers);

// Thumbnails, only while the layer is open, only the ones not loaded yet, a few at a time.
function loadWallThumbs() {
  const wanted = [WALL_ORIGINAL, ...wallData.wallpapers.map((entry) => entry.id)].filter(
    (id) => !wallThumbs.has(id) && !wallThumbLoading.has(id) && (id !== WALL_ORIGINAL || (wallData.original && wallData.original.available)),
  );
  const next = () => {
    if (!wallLayerOpen) return;
    const id = wanted.shift();
    if (!id) return;
    wallThumbLoading.add(id);
    window.xeni
      .wallpapersThumb(id)
      .then((url) => {
        if (typeof url === 'string' && url.startsWith('data:image/jpeg;base64,') && wallDots.has(id)) {
          wallThumbs.set(id, url);
          const el = wallDots.get(id);
          const image = el.querySelector('.wall-thumb');
          image.src = url;
        }
      })
      .catch(() => {})
      .finally(() => {
        wallThumbLoading.delete(id);
        next();
      });
  };
  for (let i = 0; i < WALL_THUMB_CONCURRENCY; i++) next();
}

// --- Applying ----------------------------------------------------------------------------------------

function applyWallpaper(id) {
  if (wallApplying || wallMenuFor) return;
  const dot = wallDots.get(id);
  if (!dot || dot.classList.contains('disabled')) return;
  wallApplying = true;
  window.xeni
    .wallpapersApply(id)
    .then((result) => {
      if (result && result.ok) {
        dot.classList.remove('applied');
        void dot.offsetWidth; // restart the check
        dot.classList.add('applied');
      } else {
        shakeMascot();
        if (result && result.error !== 'busy') showWallMessage(WALL_MESSAGES[result.error] || WALL_MESSAGES.failed);
      }
    })
    .catch(() => {
      shakeMascot();
      showWallMessage(WALL_MESSAGES.failed);
    })
    .finally(() => {
      wallApplying = false;
    });
}

wallGrid.el.addEventListener('animationend', (event) => {
  if (event.animationName === 'wall-applied') event.target.closest('.wall-dot')?.classList.remove('applied');
});

// --- Adding ------------------------------------------------------------------------------------------

// What main says about an add: a shake and a message if anything was refused.
function onWallAdded(result) {
  if (!result || typeof result !== 'object') return;
  if (result.refused > 0) {
    shakeMascot();
    const reason = Array.isArray(result.reasons) ? result.reasons.find((code) => WALL_MESSAGES[code]) : null;
    showWallMessage(WALL_MESSAGES[reason] || WALL_MESSAGES.decode);
  } else if (result.error === 'busy') {
    showWallMessage(WALL_MESSAGES.busy);
  }
}

// "+": Windows' file picker (the panel stays open meanwhile).
async function pickWallpapers() {
  if (wallPickPending) return;
  wallPickPending = true;
  holdPanelOpen('wallpapers-dialog');
  try {
    onWallAdded(await window.xeni.wallpapersPick());
  } catch {
    shakeMascot();
  } finally {
    wallPickPending = false;
    releasePanelHold('wallpapers-dialog');
  }
}

// shelf.js: a drag over the open wallpapers grid is for the wallpapers (the mascot doesn't open
// its mouth for it), and a drop there adds the pictures.
function wallpapersDropZone(event) {
  return wallLayerOpen && isExpanded() && event.target instanceof Node && wallContent.contains(event.target);
}

function wallpapersTakeDrop(event, files) {
  if (!wallpapersDropZone(event)) return false;
  const paths = files.map((file) => window.xeni.pathForFile(file)).filter(Boolean).slice(0, wallData.max);
  if (!paths.length) {
    shakeMascot();
    showWallMessage(WALL_MESSAGES.unsupported);
    return true;
  }
  window.xeni
    .wallpapersAdd(paths)
    .then(onWallAdded)
    .catch(() => shakeMascot());
  return true;
}

// --- Converting webp and bmp for main ------------------------------------------------------------------
// main sends the picture's bytes and the size to make; the page decodes them (createImageBitmap,
// which also resizes, off the UI thread), encodes a png (OffscreenCanvas.convertToBlob) and sends
// it back, or null if it can't be decoded. main checks the png again.

const WALL_CONVERT_TYPES = new Set(['image/webp', 'image/bmp']);
const WALL_CONVERT_MAX_SIDE = 16384;
let wallConverting = 0;

async function convertWallpaper({ bytes, type, width, height }) {
  // These are requested output-image pixels, not CSS dimensions. DPR must not enlarge the
  // converted file or alter the thumbnail/wallpaper contract when page zoom changes.
  const bitmap = await createImageBitmap(new Blob([bytes], { type }), { resizeWidth: width, resizeHeight: height, resizeQuality: 'high' });
  try {
    if (!bitmap.width || !bitmap.height) return null;
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('bitmaprenderer').transferFromImageBitmap(bitmap);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

window.xeni.onWallpaperConvert((job) => {
  if (!job || typeof job !== 'object' || typeof job.id !== 'string' || job.id.length !== 36) return;
  const side = (value) => Number.isInteger(value) && value >= 1 && value <= WALL_CONVERT_MAX_SIDE;
  if (!(job.bytes instanceof Uint8Array) || !WALL_CONVERT_TYPES.has(job.type) || !side(job.width) || !side(job.height)) {
    window.xeni.wallpaperConverted(job.id, null);
    return;
  }
  wallConverting += 1;
  wallAddDot.classList.add('working');
  convertWallpaper(job)
    .catch(() => null)
    .then((png) => window.xeni.wallpaperConverted(job.id, png))
    .finally(() => {
      wallConverting -= 1;
      if (!wallConverting) wallAddDot.classList.remove('working');
    });
});

// --- The menu (right-click a wallpaper) -----------------------------------------------------------------

function openWallMenu(id, event) {
  endWallPreview();
  wallMenuFor = id;
  const rect = wallContent.getBoundingClientRect();
  const scale = rect.width ? wallContent.offsetWidth / rect.width : 1;
  const x = (event.clientX - rect.left) * scale;
  const y = (event.clientY - rect.top) * scale;
  wallMenu.classList.add('open');
  const left = Math.max(4, Math.min(x, wallContent.offsetWidth - wallMenu.offsetWidth - 4));
  const top = Math.max(4, Math.min(y, wallContent.offsetHeight - wallMenu.offsetHeight - 4));
  wallMenu.style.left = `${left}px`;
  wallMenu.style.top = `${top}px`;
  document.addEventListener('pointerdown', onPointerDownAroundWallMenu, true);
}

function closeWallMenu() {
  wallMenuFor = null;
  wallMenu.classList.remove('open');
  document.removeEventListener('pointerdown', onPointerDownAroundWallMenu, true);
}

function onPointerDownAroundWallMenu(event) {
  if (!wallMenu.contains(event.target)) closeWallMenu();
}

wallMenuRemove.addEventListener('click', () => {
  const id = wallMenuFor;
  closeWallMenu();
  if (!id) return;
  window.xeni
    .wallpapersRemove(id)
    .then((result) => {
      if (!result || !result.ok) shakeMascot();
    })
    .catch(() => shakeMascot());
});

// --- Preview and messages (island 2) --------------------------------------------------------------------

const wallPreview = wallEl('div', 'wall-preview');
const wallPreviewFrame = wallEl('div', 'wall-preview-frame');
const wallPreviewImage = document.createElement('img');
wallPreviewImage.className = 'wall-preview-img';
wallPreviewImage.alt = '';
wallPreviewImage.draggable = false;
wallPreviewFrame.append(wallPreviewImage);
const wallPreviewName = wallEl('div', 'wall-preview-name');
const wallPreviewSize = wallEl('div', 'wall-preview-size');
wallPreview.append(wallPreviewFrame, wallPreviewName, wallPreviewSize);
document.querySelector('.island-2 .island-content').append(wallPreview);

// A hover: after WALL_PREVIEW_DELAY_MS, one request at a time (moving on quickly asks only for the
// dot the cursor ends up on).
function scheduleWallPreview(id) {
  clearTimeout(wallPreviewTimer);
  const token = ++wallPreviewToken;
  wallPreviewTimer = setTimeout(() => {
    wallPreviewTimer = null;
    if (!wallLayerOpen || !isExpanded() || wallMenuFor || wallMessageTimer) return;
    requestWallPreview(id, token);
  }, WALL_PREVIEW_DELAY_MS);
}

function requestWallPreview(id, token) {
  if (wallPreviewBusy) {
    wallPreviewNext = { id, token };
    return;
  }
  if (id === WALL_ORIGINAL && !(wallData.original && wallData.original.available)) {
    // Not kept yet (nothing applied so far): it is the wallpaper in use now.
    showWallText('Original', wallData.original ? 'The original picture is gone' : 'The wallpaper Xeni found');
    return;
  }
  wallPreviewBusy = true;
  window.xeni
    .wallpapersPreview(id)
    .then((preview) => {
      if (token !== wallPreviewToken || !wallLayerOpen || !preview || typeof preview.dataUrl !== 'string' || !preview.dataUrl.startsWith('data:image/jpeg;base64,')) return;
      const name = id === WALL_ORIGINAL ? 'Original' : String(preview.name || '');
      showWallPreview(preview.dataUrl, name, preview.width, preview.height);
    })
    .catch(() => {})
    .finally(() => {
      wallPreviewBusy = false;
      const next = wallPreviewNext;
      wallPreviewNext = null;
      if (next && next.token === wallPreviewToken) requestWallPreview(next.id, next.token);
    });
}

function showWallPreview(url, name, width, height) {
  clearTimeout(wallReleaseTimer);
  wallReleaseTimer = null;
  wallPreviewImage.src = url;
  wallPreviewFrame.hidden = false;
  wallPreviewName.textContent = name;
  wallPreviewSize.textContent = width && height ? `${width} × ${height}` : '';
  wallPreview.classList.add('shown');
}

// A preview with words only (the "+" dot, a missing Original, a message).
function showWallText(name, detail = '') {
  clearTimeout(wallReleaseTimer);
  wallReleaseTimer = null;
  wallPreviewImage.removeAttribute('src');
  wallPreviewFrame.hidden = true;
  wallPreviewName.textContent = name;
  wallPreviewSize.textContent = detail;
  wallPreview.classList.add('shown');
}

function scheduleWallText(text) {
  clearTimeout(wallPreviewTimer);
  ++wallPreviewToken;
  wallPreviewTimer = setTimeout(() => {
    wallPreviewTimer = null;
    if (wallLayerOpen && isExpanded() && !wallMessageTimer && !wallMenuFor) showWallText(text);
  }, WALL_PREVIEW_DELAY_MS);
}

// The hover ended: the preview fades out, and its picture is let go once it has.
function endWallPreview() {
  clearTimeout(wallPreviewTimer);
  wallPreviewTimer = null;
  ++wallPreviewToken;
  wallPreviewNext = null;
  if (wallMessageTimer) return;
  hideWallPreview();
}

function hideWallPreview() {
  wallPreview.classList.remove('shown');
  clearTimeout(wallReleaseTimer);
  wallReleaseTimer = setTimeout(() => {
    wallReleaseTimer = null;
    if (!wallPreview.classList.contains('shown')) wallPreviewImage.removeAttribute('src');
  }, WALL_RELEASE_MS);
}

// A short message in island 2 (a refusal, a failure) for WALL_MESSAGE_MS.
function showWallMessage(text) {
  clearTimeout(wallPreviewTimer);
  wallPreviewTimer = null;
  ++wallPreviewToken;
  clearTimeout(wallMessageTimer);
  wallMessageTimer = null;
  if (!wallLayerOpen) return;
  showWallText(text);
  wallMessageTimer = setTimeout(() => {
    wallMessageTimer = null;
    hideWallPreview();
  }, WALL_MESSAGE_MS);
}

// --- The layer opening and closing -------------------------------------------------------------------

function onWallLayerOpen() {
  wallLayerOpen = true;
  wallGrid.schedule();
  loadWallThumbs();
  // The ring follows the wallpaper Windows uses now (it may have been changed in Settings).
  window.xeni
    .wallpapersList()
    .then(acceptWallpapers)
    .catch(() => {});
}

function onWallLayerClose() {
  wallLayerOpen = false;
  closeWallMenu();
  clearTimeout(wallMessageTimer);
  wallMessageTimer = null;
  endWallPreview();
  clearTimeout(wallReleaseTimer);
  wallReleaseTimer = null;
  wallPreview.classList.remove('shown');
  wallPreviewImage.removeAttribute('src');
}

registerFeature({
  id: 'wallpapers',
  label: 'Wallpapers',
  icon: WALL_ICON,
  color: FEATURE_COLORS.wallpapers,
  detail: () => {
    const count = wallData.wallpapers.length;
    return count ? `${count} wallpaper${count === 1 ? '' : 's'}` : 'Add your own pictures';
  },
  content: wallContent,
  onOpen: onWallLayerOpen,
  onClose: onWallLayerClose,
});

rebuildWallDots();
