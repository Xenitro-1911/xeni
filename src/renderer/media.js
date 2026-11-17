// Media (F3): the current media session in the notch island's media slot: "Title · Artist",
// centred, over a slow wave along the bottom in an accent colour taken from the album art (the
// art itself is never shown). Clicks are gestures on the capsule's two halves
// (#ni-media-left / #ni-media-right); after one, the text briefly gives way to an icon for the
// action.
// The slot is also the long island's carousel (system.js): media first, the system line second;
// media.js tells it when media shows or goes (setLongIslandMedia), and the gestures and the wave
// apply only while the media view is the one shown.
// Loaded after app.js, launcher.js and system.js, whose globals it uses (stage, reducedMotion,
// setMediaContent, clearMediaContent, svgIcon, setLongIslandMedia). The state comes from main,
// already sanitized (src/main/media.js); commands go back through the preload's whitelist.
//
// Source rule: local media (above) wins whenever it is playing or paused. With no local session,
// and window.xeni.spotify (another module's contract; may be absent) reporting status "ready"
// with a track, the capsule shows Spotify's "Title · Artist" the same way, and the same gestures
// map to spotify.control (single click play/pause, double click right next, double click left
// seek 0, then previous within 2 s). Spotify's own art is not used (the CSP allows data: images
// only): the neutral accent.
//
// Resources: the wave animates (compositor-only transforms) only while something is playing,
// the island is visible in the collapsed notch showing the media view, reduced motion is off and
// the screen is neither locked nor the system suspended; otherwise it is a still, thin line. The only timers are the
// single-click delays and the feedback timeout (both stopped while locked or suspended).

const MEDIA_CONFIG = {
  SINGLE_CLICK_DELAY_MS: 280, // a second click on the same half within this makes a double click
  PREVIOUS_WINDOW_MS: 2000, // a left double click within this of a restart goes to the previous track
  FEEDBACK_MS: 450, // how long a gesture's icon replaces the text
};

const MEDIA_ACCENT_FALLBACK = '#d9d9d9';
const MEDIA_ACCENT_CACHE_MAX = 8;

// Constant feedback icons (16-unit boxes, white, rounded), parsed as SVG; never built from media
// data.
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
let spotifyReady = false; // window.xeni.spotify reports status "ready"
let spotifyTrack = null; // { title, artist, isPlaying } of its current track, or null
let mediaSource = null; // 'local' | 'spotify' | null: what the capsule shows now
let mediaPowerPaused = false; // the screen is locked or the system suspended (from main)
let mediaAccentId = null; // the artId the current accent is for
let mediaArtUrl = null; // that art's data URL, kept only until its colour is known
const mediaAccentCache = new Map(); // artId -> css colour (most recent last)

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
const mediaFeedback = mediaEl('div', 'media-feedback');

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

// The feedback icons, parsed once; one at a time is shown in the feedback layer.
const mediaFeedbackIcons = {};
for (const name of Object.keys(MEDIA_ICONS)) {
  const icon = mediaEl('div', 'media-feedback-icon');
  icon.append(svgIcon(MEDIA_ICONS[name]));
  mediaFeedbackIcons[name] = icon;
}

mediaRow.append(mediaText);
mediaUi.append(mediaTint, mediaShade, mediaWave, mediaRow, mediaFeedback);
mediaUi.style.setProperty('--media-accent', MEDIA_ACCENT_FALLBACK);

// --- State -------------------------------------------------------------------------------------

const MEDIA_SHOWN_STATUSES = new Set(['playing', 'paused', 'stopped']);

// Xeni's own Spotify player (a hidden window whose media session the OS reports) is not "local
// media": ignored here in case main still reports it, so Spotify's own source shows instead.
const MEDIA_OWN_TITLE = 'xeni spotify player';
function localIsXeni(s) {
  const title = typeof s.title === 'string' ? s.title.trim().toLowerCase() : '';
  const app = `${typeof s.sourceApp === 'string' ? s.sourceApp : ''} ${typeof s.appName === 'string' ? s.appName : ''}`.toLowerCase();
  return title === MEDIA_OWN_TITLE || /\bxeni\b/.test(app);
}

function localShows() {
  const s = mediaState;
  return Boolean(s && s.active === true && MEDIA_SHOWN_STATUSES.has(s.status) && typeof s.title === 'string' && s.title && !localIsXeni(s));
}

// Spotify takes over only when it starts playing; once shown it stays (paused too, so a click
// can resume it), like local media does.
function spotifyShows() {
  return Boolean(spotifyReady && spotifyTrack && (spotifyTrack.isPlaying || mediaSource === 'spotify'));
}

function mediaPlaying() {
  if (mediaSource === 'spotify') return Boolean(spotifyTrack && spotifyTrack.isPlaying);
  return Boolean(mediaState && mediaState.status === 'playing');
}

function mediaControl(name) {
  if (mediaSource === 'spotify') return true; // Spotify decides; a refused command just does nothing
  const controls = mediaState && mediaState.controls;
  if (!controls) return false;
  if (name === 'toggle') return mediaState.status === 'playing' ? controls.pause === true : controls.play === true;
  return controls[name] === true;
}

function renderMedia() {
  const s = mediaState;
  const source = localShows() ? 'local' : spotifyShows() ? 'spotify' : null;
  if (source !== mediaSource) {
    mediaSource = source;
    cancelMediaGestures(); // a half-made gesture belonged to the other source
    endMediaFeedback();
    mediaLastRestartAt = -Infinity;
  }
  if (!source) {
    if (mediaShown) {
      clearMediaContent();
      mediaShown = false;
      islandPill.classList.remove('media-on');
      niMedia.classList.remove('media-on');
      cancelMediaGestures();
      endMediaFeedback();
      setLongIslandMedia(false);
    }
    updateMediaMotion();
    return;
  }
  if (source === 'local') {
    mediaText.textContent = typeof s.artist === 'string' && s.artist ? `${s.title} · ${s.artist}` : s.title;
    updateMediaAccent(s.artId, s.artDataUrl);
  } else {
    mediaText.textContent = spotifyTrack.artist ? `${spotifyTrack.title} · ${spotifyTrack.artist}` : spotifyTrack.title;
    updateMediaAccent(null, null);
  }
  if (!mediaShown) {
    setMediaContent(mediaUi);
    mediaShown = true;
    islandPill.classList.add('media-on');
    niMedia.classList.add('media-on');
    setLongIslandMedia(true);
  }
  updateMediaMotion();
}

window.xeni.onMediaState((state) => {
  mediaState = state && typeof state === 'object' ? state : null;
  renderMedia();
});

// --- Spotify (second source) ---------------------------------------------------------------------
// Everything about window.xeni.spotify is guarded: it is built elsewhere and may be missing. Only
// a change in what the capsule shows (status, title, artists, playing) re-renders; progress
// pushes are ignored.

function spotifyApi() {
  const api = window.xeni && window.xeni.spotify;
  return api && typeof api === 'object' ? api : null;
}

function spotifyText(value) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    const c = ch.codePointAt(0);
    if (c >= 0x20 && !(c >= 0x7f && c <= 0x9f) && c !== 0x2028 && c !== 0x2029) out += ch;
  }
  return out.trim().slice(0, 300);
}

// TEMP-DIAG (remove with the lines marked TEMP-DIAG below): one line per hop of the Spotify path.
const spotifyDiag = (hop, detail) => console.debug(`[xeni] TEMP-DIAG notch spotify: ${hop}`, detail === undefined ? '' : detail);

// The backend's status is { state: 'ready' | ... } (older shapes: a string, or { status }).
function onSpotifyStatus(value) {
  const status = typeof value === 'string' ? value : value && typeof value === 'object' ? value.state ?? value.status : null;
  const ready = status === 'ready';
  spotifyDiag('status', { status, ready, was: spotifyReady }); // TEMP-DIAG
  if (ready === spotifyReady) return;
  spotifyReady = ready;
  if (!ready) {
    spotifyTrack = null; // nothing frozen once Spotify is not ready (logged out, reconnect, error)
    renderMedia();
    return;
  }
  readSpotifyPlayback(); // a playback event may have come before ready: read it once
  renderMedia();
}

// One read (no polling): covers an event that fired before this module subscribed or before the
// status was ready. A failed read leaves what the events say.
function readSpotifyPlayback() {
  const api = spotifyApi();
  if (!api || typeof api.getPlayback !== 'function') return;
  try {
    Promise.resolve(api.getPlayback()).then(
      (value) => {
        spotifyDiag('getPlayback', { title: value && value.title, isPlaying: value && value.isPlaying }); // TEMP-DIAG
        if (spotifyReady) onSpotifyPlayback(value);
      },
      () => {},
    );
  } catch {
    // no Spotify in the capsule
  }
}

function onSpotifyPlayback(value) {
  spotifyDiag('playback', { title: value && value.title, isPlaying: value && value.isPlaying, ready: spotifyReady }); // TEMP-DIAG
  let next = null;
  if (value && typeof value === 'object') {
    const title = spotifyText(value.title);
    if (title) {
      const artists = Array.isArray(value.artists) ? value.artists.slice(0, 5).map(spotifyText).filter(Boolean) : [];
      next = { title, artist: artists.join(', '), isPlaying: value.isPlaying === true };
    }
  }
  const same =
    (next === null && spotifyTrack === null) ||
    (next !== null &&
      spotifyTrack !== null &&
      next.title === spotifyTrack.title &&
      next.artist === spotifyTrack.artist &&
      next.isPlaying === spotifyTrack.isPlaying);
  if (same) return;
  spotifyTrack = next;
  renderMedia();
  spotifyDiag('render', { source: mediaSource, shown: mediaShown }); // TEMP-DIAG
}

(function connectSpotify() {
  const api = spotifyApi();
  if (!api) return;
  try {
    if (typeof api.onStatus === 'function') api.onStatus(onSpotifyStatus);
    if (typeof api.onPlayback === 'function') api.onPlayback(onSpotifyPlayback);
    // At boot, independent of the Music pages: the status first (its "ready" then reads playback once).
    if (typeof api.getStatus === 'function') Promise.resolve(api.getStatus()).then(onSpotifyStatus, () => {});
  } catch {
    // A broken Spotify module only means no Spotify in the capsule.
  }
})();

// --- Wave motion -------------------------------------------------------------------------------

// The island is visible in the collapsed notch (not expanded, not docked, not being moved),
// showing the media view (not the system line or a prompt).
function mediaIslandVisible() {
  return (
    stage.classList.contains('mode-notch') &&
    !stage.classList.contains('expanded') &&
    !stage.classList.contains('dragging') &&
    !niMedia.classList.contains('show-system') &&
    !niMedia.classList.contains('show-prompt')
  );
}

function updateMediaMotion() {
  const on =
    mediaShown && mediaPlaying() && mediaIslandVisible() && !reducedMotion.matches && !mediaPowerPaused;
  mediaUi.classList.toggle('waving', Boolean(on));
}

// Locked or suspended: the wave stops and pending gestures and feedback are dropped; back, the
// wave follows the current state again.
window.xeni.onPower((paused) => {
  mediaPowerPaused = paused;
  if (paused) {
    cancelMediaGestures();
    endMediaFeedback();
  }
  updateMediaMotion();
});

// Stage class changes (expand, collapse, notch/dock, drag) and the long island switching views
// (show-system on the slot) switch the wave on and off.
new MutationObserver(updateMediaMotion).observe(stage, { attributes: true, attributeFilter: ['class'] });
new MutationObserver(updateMediaMotion).observe(niMedia, { attributes: true, attributeFilter: ['class'] });
reducedMotion.addEventListener('change', updateMediaMotion);

// --- Accent colour from the album art ------------------------------------------------------------
// The art is drawn into a 16x16 canvas once per track; the colour is the saturation-weighted
// average of its pixels, ignoring near-black and near-white ones, made readable by clamping
// its lightness to 55-72% and its saturation to at least 45%. Main sends the art's data URL only
// when its artId changes (and when the page loads); colours are cached by artId, and only the
// current art's data URL is kept, until its colour is known. The art is never shown.

const MEDIA_ART_ID = /^[0-9a-f]{16}$/;
const MEDIA_ART_PREFIX = 'data:image/png;base64,';

function updateMediaAccent(artId, dataUrl) {
  const id = typeof artId === 'string' && MEDIA_ART_ID.test(artId) ? artId : null;
  if (id !== mediaAccentId) {
    mediaAccentId = id;
    mediaArtUrl = null;
  }
  if (!id) {
    setMediaAccent(MEDIA_ACCENT_FALLBACK);
    return;
  }
  if (mediaAccentCache.has(id)) {
    const color = mediaAccentCache.get(id);
    mediaAccentCache.delete(id); // most recently used last
    mediaAccentCache.set(id, color);
    mediaArtUrl = null;
    setMediaAccent(color);
    return;
  }
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(MEDIA_ART_PREFIX)) {
    if (!mediaArtUrl) setMediaAccent(MEDIA_ACCENT_FALLBACK); // no art data (yet) for this id
    return;
  }
  if (dataUrl === mediaArtUrl) return; // already being read
  mediaArtUrl = dataUrl;
  const image = new Image();
  const done = (color) => {
    if (mediaAccentId !== id) return;
    mediaArtUrl = null; // not needed any more
    if (color) {
      mediaAccentCache.set(id, color);
      while (mediaAccentCache.size > MEDIA_ACCENT_CACHE_MAX) mediaAccentCache.delete(mediaAccentCache.keys().next().value);
    }
    setMediaAccent(color || MEDIA_ACCENT_FALLBACK);
  };
  image.onload = () => {
    let color = null;
    try {
      color = accentFromImage(image);
    } catch {
      // Unreadable image: the neutral accent.
    }
    done(color || MEDIA_ACCENT_FALLBACK);
  };
  image.onerror = () => done(null);
  image.src = dataUrl;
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

// --- Commands, gestures and feedback --------------------------------------------------------------

function spotifySend(name) {
  const api = spotifyApi();
  if (!mediaShown || !api || typeof api.control !== 'function') return false;
  try {
    if (name === 'toggle') api.control(spotifyTrack && spotifyTrack.isPlaying ? 'pause' : 'play');
    else if (name === 'restart') api.control('seek', 0);
    else api.control(name); // next, previous
  } catch {
    return false;
  }
  return true;
}

function mediaSend(name) {
  if (mediaSource === 'spotify') return spotifySend(name);
  if (!mediaShown || !mediaControl(name === 'restart' ? 'seek' : name)) return false;
  window.xeni.mediaCommand(name);
  return true;
}

// Feedback after a gesture's command: for FEEDBACK_MS the text fades out and one icon fades in
// where the gesture points (opacity only): toggle in the centre, showing the state it switches
// to (pause when it starts playing, play otherwise); next at the right third; restart and
// previous at the left third.
let mediaFeedbackTimer = null;

function showMediaFeedback(command) {
  let icon;
  let place;
  if (command === 'toggle') {
    icon = mediaPlaying() ? 'play' : 'pause';
    place = 'center';
  } else if (command === 'next') {
    icon = 'next';
    place = 'right';
  } else {
    icon = 'previous';
    place = 'left';
  }
  mediaFeedback.replaceChildren(mediaFeedbackIcons[icon]);
  mediaFeedback.dataset.place = place;
  mediaUi.classList.add('feedback');
  clearTimeout(mediaFeedbackTimer);
  mediaFeedbackTimer = setTimeout(endMediaFeedback, MEDIA_CONFIG.FEEDBACK_MS);
}

function endMediaFeedback() {
  clearTimeout(mediaFeedbackTimer);
  mediaFeedbackTimer = null;
  mediaUi.classList.remove('feedback');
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
  if (event.button !== 0 || !mediaShown || niMedia.classList.contains('show-system') || niMedia.classList.contains('show-prompt')) return;
  const half = mediaHalves[side];
  const now = performance.now();
  if (half.timer !== null && now - half.lastClickAt <= MEDIA_CONFIG.SINGLE_CLICK_DELAY_MS) {
    clearTimeout(half.timer);
    half.timer = null;
    half.lastClickAt = -Infinity;
    if (side === 'right') {
      if (mediaSend('next')) showMediaFeedback('next');
    } else {
      onMediaLeftDouble(now);
    }
    return;
  }
  half.lastClickAt = now;
  clearTimeout(half.timer);
  half.timer = setTimeout(() => {
    half.timer = null;
    if (mediaSend('toggle')) showMediaFeedback('toggle');
  }, MEDIA_CONFIG.SINGLE_CLICK_DELAY_MS);
}

function onMediaLeftDouble(now) {
  const seekable = mediaControl('seek');
  const previousWanted = !seekable || now - mediaLastRestartAt <= MEDIA_CONFIG.PREVIOUS_WINDOW_MS;
  if (previousWanted) {
    mediaLastRestartAt = -Infinity; // the next left double click is a restart again
    if (mediaSend('previous')) showMediaFeedback('previous');
    return;
  }
  if (mediaSend('restart')) {
    mediaLastRestartAt = now;
    showMediaFeedback('restart');
  }
}

niMediaLeft.addEventListener('click', (event) => onMediaHalfClick('left', event));
niMediaRight.addEventListener('click', (event) => onMediaHalfClick('right', event));
