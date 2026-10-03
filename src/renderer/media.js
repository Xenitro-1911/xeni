// Media (F3): the current media session in the notch island's media slot. One row: "Title ·
// Artist" and three buttons (previous, play/pause, next), over a slow wave along the bottom in
// an accent colour taken from the album art (the art itself is never shown). Clicks on the rest
// of the capsule are gestures on its two halves (#ni-media-left / #ni-media-right).
// Loaded after app.js and launcher.js, whose globals it uses (stage, reducedMotion,
// setMediaContent, clearMediaContent, svgIcon). The state comes from main, already sanitized
// (src/main/media.js); commands go back through the preload's whitelist.
//
// Resources: the wave animates (compositor-only transforms) only while something is playing,
// the island is visible in the collapsed notch and reduced motion is off; otherwise it is a
// still, thin line. The only timers are the single-click delays and the feedback flash.

const MEDIA_CONFIG = {
  SINGLE_CLICK_DELAY_MS: 280, // a second click on the same half within this makes a double click
  PREVIOUS_WINDOW_MS: 2000, // a left double click within this of a restart goes to the previous track
  FEEDBACK_MS: 450, // the flash on the matching button after a gesture
};

const MEDIA_ACCENT_FALLBACK = '#d9d9d9';
const MEDIA_ACCENT_CACHE_MAX = 8;

// Constant icons (16-unit boxes, white, rounded), parsed as SVG; never built from media data.
const MEDIA_ICONS = {
  previous:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><rect x="2.5" y="3" width="2.2" height="10" rx="1.1"/><path d="M13.2 3.9v8.2a1 1 0 0 1-1.55.83L6.1 9.13a1.36 1.36 0 0 1 0-2.26l5.55-3.8a1 1 0 0 1 1.55.83z"/></svg>',
  next:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><rect x="11.3" y="3" width="2.2" height="10" rx="1.1"/><path d="M2.8 3.9v8.2a1 1 0 0 0 1.55.83l5.55-3.8a1.36 1.36 0 0 0 0-2.26l-5.55-3.8A1 1 0 0 0 2.8 3.9z"/></svg>',
  play:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M4.6 3.2v9.6a1 1 0 0 0 1.53.85l7.4-4.8a1 1 0 0 0 0-1.7l-7.4-4.8A1 1 0 0 0 4.6 3.2z"/></svg>',
  pause:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><rect x="3.6" y="3" width="3.2" height="10" rx="1.2"/><rect x="9.2" y="3" width="3.2" height="10" rx="1.2"/></svg>',
};

// Wave layers: hill frequencies (whole cycles per capsule width, so the path loops), phase,
// opacity, and the periods of the slide and the pulse.
const MEDIA_WAVE_LAYERS = [
  { k: [2, 3], phase: 0.0, opacity: 0.9, slideS: 2.8, pulseS: 1.9 },
  { k: [3, 5], phase: 1.7, opacity: 0.6, slideS: 3.6, pulseS: 2.4 },
  { k: [2, 4], phase: 3.1, opacity: 0.4, slideS: 4.4, pulseS: 3.1 },
];

const niMedia = document.getElementById('ni-media');
const niMediaLeft = document.getElementById('ni-media-left');
const niMediaRight = document.getElementById('ni-media-right');
const islandPill = document.querySelector('.island-pill');

let mediaState = null; // the latest state from main
let mediaShown = false; // the UI is in the slot
let mediaAccentUrl = null; // the art the current accent was computed for
const mediaAccentCache = new Map(); // art data URL -> css colour (most recent last)

// --- The UI (built once) -----------------------------------------------------------------------

function mediaEl(tag, className) {
  const el = document.createElement(tag);
  el.className = className;
  return el;
}

// A closed area under a smooth line of soft hills, in a 200 x 10 box (two identical halves).
function mediaWavePath({ k, phase }) {
  const points = [];
  for (let x = 0; x <= 200; x += 2) {
    const t = (x / 100) * Math.PI * 2;
    const wave = 0.6 * Math.sin(k[0] * t + phase) + 0.4 * Math.sin(k[1] * t + phase * 1.7);
    const y = 10 - 10 * (0.55 + 0.45 * wave);
    points.push(`${x},${Math.max(0, Math.min(10, y)).toFixed(2)}`);
  }
  return `M0,10 L${points.join(' L')} L200,10 Z`;
}

const mediaUi = mediaEl('div', 'media-ui');
const mediaTint = mediaEl('div', 'media-tint');
const mediaShade = mediaEl('div', 'media-shade');
const mediaWave = mediaEl('div', 'media-wave');
const mediaRow = mediaEl('div', 'media-row');
const mediaText = mediaEl('div', 'media-text');
const mediaButtons = mediaEl('div', 'media-buttons');

MEDIA_WAVE_LAYERS.forEach((layer, index) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'media-wave-layer');
  svg.setAttribute('viewBox', '0 0 200 10');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.style.setProperty('--wave-opacity', layer.opacity);
  svg.style.setProperty('--wave-slide', `${layer.slideS}s`);
  svg.style.setProperty('--wave-pulse', `${layer.pulseS}s`);
  // Different phases: start each layer at a different point of its loops.
  svg.style.setProperty('--wave-delay', `${-(index * 0.37 * layer.slideS).toFixed(2)}s`);
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', mediaWavePath(layer));
  svg.append(path);
  mediaWave.append(svg);
});

function mediaButton(name, label) {
  const button = mediaEl('div', `media-btn media-btn-${name}`);
  button.setAttribute('role', 'button');
  button.setAttribute('aria-label', label);
  button.append(svgIcon(MEDIA_ICONS[name === 'toggle' ? 'play' : name]));
  return button;
}

const mediaPrevious = mediaButton('previous', 'Previous');
const mediaToggle = mediaButton('toggle', 'Play or pause');
const mediaNext = mediaButton('next', 'Next');
const mediaPlayIcon = mediaToggle.firstChild;
const mediaPauseIcon = svgIcon(MEDIA_ICONS.pause);
mediaButtons.append(mediaPrevious, mediaToggle, mediaNext);
mediaRow.append(mediaText, mediaButtons);
mediaUi.append(mediaTint, mediaShade, mediaWave, mediaRow);
mediaUi.style.setProperty('--media-accent', MEDIA_ACCENT_FALLBACK);
mediaUi.style.setProperty('--media-feedback-ms', `${MEDIA_CONFIG.FEEDBACK_MS}ms`);

// --- State -------------------------------------------------------------------------------------

const MEDIA_SHOWN_STATUSES = new Set(['playing', 'paused', 'stopped']);

function mediaControl(name) {
  const controls = mediaState && mediaState.controls;
  if (!controls) return false;
  if (name === 'toggle') return mediaState.status === 'playing' ? controls.pause === true : controls.play === true;
  return controls[name] === true;
}

function renderMedia() {
  const s = mediaState;
  const show = Boolean(s && s.active === true && MEDIA_SHOWN_STATUSES.has(s.status) && typeof s.title === 'string' && s.title);
  if (!show) {
    if (mediaShown) {
      clearMediaContent();
      mediaShown = false;
      islandPill.classList.remove('media-on');
      niMedia.classList.remove('media-on');
      cancelMediaGestures();
    }
    updateMediaMotion();
    return;
  }
  mediaText.textContent = typeof s.artist === 'string' && s.artist ? `${s.title} · ${s.artist}` : s.title;
  const playing = s.status === 'playing';
  const icon = playing ? mediaPauseIcon : mediaPlayIcon;
  if (mediaToggle.firstChild !== icon) mediaToggle.replaceChildren(icon);
  mediaPrevious.setAttribute('aria-disabled', String(!mediaControl('previous')));
  mediaToggle.setAttribute('aria-disabled', String(!mediaControl('toggle')));
  mediaNext.setAttribute('aria-disabled', String(!mediaControl('next')));
  updateMediaAccent(typeof s.artDataUrl === 'string' ? s.artDataUrl : null);
  if (!mediaShown) {
    setMediaContent(mediaUi);
    mediaShown = true;
    islandPill.classList.add('media-on');
    niMedia.classList.add('media-on');
  }
  updateMediaMotion();
}

window.xeni.onMediaState((state) => {
  mediaState = state && typeof state === 'object' ? state : null;
  renderMedia();
});

// --- Wave motion -------------------------------------------------------------------------------

// The island is visible in the collapsed notch (not expanded, not docked, not being moved).
function mediaIslandVisible() {
  return stage.classList.contains('mode-notch') && !stage.classList.contains('expanded') && !stage.classList.contains('dragging');
}

function updateMediaMotion() {
  const on = mediaShown && mediaState && mediaState.status === 'playing' && mediaIslandVisible() && !reducedMotion.matches;
  mediaUi.classList.toggle('waving', Boolean(on));
}

// Stage class changes (expand, collapse, notch/dock, drag) switch the wave on and off.
new MutationObserver(updateMediaMotion).observe(stage, { attributes: true, attributeFilter: ['class'] });
reducedMotion.addEventListener('change', updateMediaMotion);

// --- Accent colour from the album art ------------------------------------------------------------
// The art is drawn into a 16x16 canvas once per track; the colour is the saturation-weighted
// average of its pixels, ignoring near-black and near-white ones, made readable by clamping
// its lightness to 55-72% and its saturation to at least 45%.

function updateMediaAccent(url) {
  if (url === mediaAccentUrl) return;
  mediaAccentUrl = url;
  if (!url) {
    setMediaAccent(MEDIA_ACCENT_FALLBACK);
    return;
  }
  if (mediaAccentCache.has(url)) {
    const color = mediaAccentCache.get(url);
    mediaAccentCache.delete(url); // most recently used last
    mediaAccentCache.set(url, color);
    setMediaAccent(color);
    return;
  }
  const image = new Image();
  image.onload = () => {
    if (mediaAccentUrl !== url) return;
    let color = MEDIA_ACCENT_FALLBACK;
    try {
      color = accentFromImage(image) || MEDIA_ACCENT_FALLBACK;
    } catch {
      // Unreadable image: the neutral accent.
    }
    mediaAccentCache.set(url, color);
    while (mediaAccentCache.size > MEDIA_ACCENT_CACHE_MAX) mediaAccentCache.delete(mediaAccentCache.keys().next().value);
    setMediaAccent(color);
  };
  image.onerror = () => {
    if (mediaAccentUrl === url) setMediaAccent(MEDIA_ACCENT_FALLBACK);
  };
  image.src = url;
}

function setMediaAccent(color) {
  mediaUi.style.setProperty('--media-accent', color);
}

function accentFromImage(image) {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(image, 0, 0, 16, 16);
  const { data } = context.getImageData(0, 0, 16, 16);
  let r = 0;
  let g = 0;
  let b = 0;
  let total = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue;
    const [, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
    if (l < 0.1 || l > 0.92) continue; // near-black or near-white
    const weight = s;
    r += data[i] * weight;
    g += data[i + 1] * weight;
    b += data[i + 2] * weight;
    total += weight;
  }
  if (total <= 0) return null;
  const [h, s, l] = rgbToHsl(r / total, g / total, b / total);
  const [rr, gg, bb] = hslToRgb(h, Math.max(0.45, s), Math.min(0.72, Math.max(0.55, l)));
  return `rgb(${rr}, ${gg}, ${bb})`;
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h, s, l) {
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [channel(h + 1 / 3), channel(h), channel(h - 1 / 3)].map((v) => Math.round(v * 255));
}

// --- Commands, buttons and gestures --------------------------------------------------------------

function mediaSend(name) {
  if (!mediaShown || !mediaControl(name === 'restart' ? 'seek' : name)) return false;
  window.xeni.mediaCommand(name);
  return true;
}

let mediaFlashTimer = null;
let mediaFlashing = null;

// The button matching a gesture's command gives a short opacity pulse.
function flashMediaButton(button) {
  clearTimeout(mediaFlashTimer);
  if (mediaFlashing) mediaFlashing.classList.remove('flash');
  void button.offsetWidth; // restart the pulse
  button.classList.add('flash');
  mediaFlashing = button;
  mediaFlashTimer = setTimeout(() => {
    button.classList.remove('flash');
    mediaFlashing = null;
  }, MEDIA_CONFIG.FEEDBACK_MS);
}

// Buttons act at once; stopPropagation keeps the click away from the halves' gestures.
for (const [button, name] of [[mediaPrevious, 'previous'], [mediaToggle, 'toggle'], [mediaNext, 'next']]) {
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (event.button !== 0) return;
    mediaSend(name);
  });
}

// Gestures on the halves, counted with timestamps: a single click toggles after
// SINGLE_CLICK_DELAY_MS unless a second click on the same half comes first; a double click
// is next (right) or restart, then previous within PREVIOUS_WINDOW_MS (left).
const mediaHalves = {
  left: { el: niMediaLeft, lastClickAt: -Infinity, timer: null },
  right: { el: niMediaRight, lastClickAt: -Infinity, timer: null },
};
let mediaLastRestartAt = -Infinity;

function cancelMediaGestures() {
  for (const half of Object.values(mediaHalves)) {
    clearTimeout(half.timer);
    half.timer = null;
    half.lastClickAt = -Infinity;
  }
}

function onMediaHalfClick(side, event) {
  if (event.button !== 0 || !mediaShown) return;
  const half = mediaHalves[side];
  const now = performance.now();
  if (half.timer !== null && now - half.lastClickAt <= MEDIA_CONFIG.SINGLE_CLICK_DELAY_MS) {
    clearTimeout(half.timer);
    half.timer = null;
    half.lastClickAt = -Infinity;
    if (side === 'right') {
      if (mediaSend('next')) flashMediaButton(mediaNext);
    } else {
      onMediaLeftDouble(now);
    }
    return;
  }
  half.lastClickAt = now;
  clearTimeout(half.timer);
  half.timer = setTimeout(() => {
    half.timer = null;
    if (mediaSend('toggle')) flashMediaButton(mediaToggle);
  }, MEDIA_CONFIG.SINGLE_CLICK_DELAY_MS);
}

function onMediaLeftDouble(now) {
  const seekable = mediaControl('seek');
  const previousWanted = !seekable || now - mediaLastRestartAt <= MEDIA_CONFIG.PREVIOUS_WINDOW_MS;
  if (previousWanted) {
    mediaLastRestartAt = -Infinity; // the next left double click is a restart again
    if (mediaSend('previous')) flashMediaButton(mediaPrevious);
    return;
  }
  if (mediaSend('restart')) {
    mediaLastRestartAt = now;
    flashMediaButton(mediaPrevious);
  }
}

niMediaLeft.addEventListener('click', (event) => onMediaHalfClick('left', event));
niMediaRight.addEventListener('click', (event) => onMediaHalfClick('right', event));
