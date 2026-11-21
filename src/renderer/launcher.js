// Launcher: island 1 shows one layer at a time, the home layer (one round icon dot per
// feature, in the shared dot grid) or a feature's own layer, opened by clicking its dot and
// left with a small back button. Hovering a feature dot shows its label and one line of
// detail in island 2.
// Loaded after app.js and dotgrid.js, whose globals it uses (isExpanded, createDotGrid);
// shelf.js (loaded after this) registers the shelf and provides SHELF_PREVIEW_DELAY_MS.
//
// Features register with registerFeature(entry):
//   id       unique; also the id of its layer
//   label    shown in the hover preview
//   icon     inline SVG markup (a constant, never user data), drawn in currentColor
//   color    the dot's accent colour, from FEATURE_COLORS
//   badge    optional () => number | null: a small count on the dot (hidden for 0 or null)
//   badgeAlert  optional () => boolean: the badge is red (something needs the user)
//   detail   optional () => string: the preview's second line
//   content  optional: the element shown in the feature's layer; without it the feature has no
//            layer of its own (clicking its dot only calls onOpen, e.g. to show a view in island 2)
//   onOpen   optional (reason) => void: after its layer was opened ('click' or 'drop'), or its
//            dot clicked
//   onClose  optional () => void: after its layer was left
//   onPanelShown  optional () => void: the panel just opened (island 1 is back on home)
//   closeView     optional () => void: its island 2 view must close, because another feature's
//                 view is opening there (see claimIsland2)
// Adding one needs nothing else: the home grid lays out whatever is registered.

const FEATURE_COLORS = {
  shelf: '#4a7fd4',
  projects: '#2f8fd6',
  timer: '#2fa35a',
  pomodoro: '#d9483b',
  system: '#5f8794',
  wallpapers: '#7b52d6',
  snippets: '#e0a526',
  reminders: '#1f9e96',
  ocr: '#a8742f', // bronze
  colors: '#c0507a', // rose
  agents: '#e8722a', // burnt orange: not blue, green, red or pink, which mean working, done, attention and zip
};

const I1_HOME = 'home';

const BACK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 6 8.5 12l6 6"/></svg>';

const i1Content = document.querySelector('.island-1 .island-content');
const features = []; // registered entries, in launcher order
const i1Layers = new Map(); // layer id (I1_HOME or a feature id) -> its element
let i1Layer = I1_HOME;
let featurePreviewTimer = null;

const launcherGrid = createDotGrid('launcher-grid');
makeI1Layer(I1_HOME).append(launcherGrid.el);
i1Layers.get(I1_HOME).classList.add('active');

const featurePreview = document.createElement('div');
featurePreview.className = 'feature-preview';
featurePreview.hidden = true;
document.querySelector('.island-2 .island-content').append(featurePreview);

function makeI1Layer(id) {
  const layer = document.createElement('div');
  layer.className = 'i1-layer';
  layer.dataset.layer = id;
  i1Content.append(layer);
  i1Layers.set(id, layer);
  return layer;
}

// Parsed as SVG only (never HTML), from constants in this code.
function svgIcon(markup) {
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
  return document.importNode(doc.documentElement, true);
}

function registerFeature(entry) {
  features.push(entry);
  if (entry.content) {
    const back = document.createElement('div');
    back.className = 'i1-back';
    back.setAttribute('role', 'button');
    back.setAttribute('aria-label', 'Back');
    back.append(svgIcon(BACK_ICON));
    back.addEventListener('click', () => showI1Layer(I1_HOME));
    makeI1Layer(entry.id).append(entry.content, back);
  }
  entry.dot = makeFeatureDot(entry);
  launcherGrid.setDots(features.map((feature) => feature.dot));
  refreshFeatureBadges();
}

function makeFeatureDot(entry) {
  const el = document.createElement('div');
  el.className = 'grid-dot feature-dot';
  el.setAttribute('role', 'button');
  el.setAttribute('aria-label', entry.label);
  el.style.setProperty('--dot-color', entry.color);
  const badge = document.createElement('span');
  badge.className = 'feature-badge';
  badge.hidden = true;
  el.append(svgIcon(entry.icon), badge);
  el.addEventListener('click', () => openFeature(entry.id, 'click'));
  el.addEventListener('mouseenter', () => onFeatureDotEnter(entry));
  el.addEventListener('mouseleave', hideFeaturePreview);
  return el;
}

// Badges read their feature's state: call after it changes.
function refreshFeatureBadges() {
  for (const entry of features) {
    const value = entry.badge ? entry.badge() : null;
    const badge = entry.dot.querySelector('.feature-badge');
    badge.hidden = !value;
    badge.classList.toggle('alert', Boolean(value && entry.badgeAlert && entry.badgeAlert()));
    badge.textContent = value ? (value > 99 ? '99+' : String(value)) : '';
  }
}

// --- Layers ------------------------------------------------------------------------------
// Switching cross-fades the two layers (styles.css .i1-layer, ~180 ms, opacity and transform).

function showI1Layer(to) {
  const from = i1Layer;
  if (to === from || !i1Layers.has(to)) return;
  i1Layer = to;
  i1Layers.get(from).classList.remove('active');
  i1Layers.get(to).classList.add('active');
  hideFeaturePreview();
  features.find((entry) => entry.id === from)?.onClose?.();
}

function openFeature(id, reason) {
  const entry = features.find((feature) => feature.id === id);
  if (!entry) return;
  if (entry.content) showI1Layer(id);
  entry.onOpen?.(reason);
}

// The panel opened (app.js expand): island 1 always starts on the home layer.
function launcherPanelShown() {
  showI1Layer(I1_HOME);
  launcherGrid.schedule();
  for (const entry of features) entry.onPanelShown?.();
}

// --- Island 2 views ----------------------------------------------------------------------
// A view opened from a dot (the timer panel, the System view) is shown in island 2, one at a
// time: a feature opening its view claims island 2, and the feature that had it closes its own.

let island2Owner = null;

function claimIsland2(id) {
  const previous = island2Owner;
  island2Owner = id;
  if (previous && previous !== id) features.find((entry) => entry.id === previous)?.closeView?.();
}

// --- Preview (island 2) ------------------------------------------------------------------
// Hovering a feature dot for SHELF_PREVIEW_DELAY_MS shows its label and detail; leaving hides it.

function onFeatureDotEnter(entry) {
  clearTimeout(featurePreviewTimer);
  featurePreviewTimer = setTimeout(() => showFeaturePreview(entry), SHELF_PREVIEW_DELAY_MS);
}

function hideFeaturePreview() {
  clearTimeout(featurePreviewTimer);
  featurePreviewTimer = null;
  featurePreview.hidden = true;
  featurePreview.replaceChildren();
}

function showFeaturePreview(entry) {
  featurePreviewTimer = null;
  if (!isExpanded() || i1Layer !== I1_HOME) return;
  const label = document.createElement('div');
  label.className = 'feature-preview-label';
  label.textContent = entry.label;
  const parts = [label];
  if (entry.detail) {
    const detail = document.createElement('div');
    detail.className = 'feature-preview-detail';
    detail.textContent = entry.detail();
    parts.push(detail);
  }
  featurePreview.replaceChildren(...parts);
  featurePreview.hidden = false;
}
