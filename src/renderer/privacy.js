// Mic and camera indicators (F11): while an app uses the microphone, the mascot holds a green
// glow stick on its left; while one uses the camera, a blue one on its right (main's privacy.js
// says which apps, from Windows' consent store). Hovering a stick for PRIVACY_TIP_DELAY_MS shows
// the app names in a small tooltip.
// The sticks are drawn inside the mascot's SVG, behind its body, so they are part of the mascot
// everywhere it goes: its size (notch, open panel, docked dot, where they are scaled down a
// little), the eating growth, the shake, the notch intro; and the nub that holds a stick is the
// body's colour (pink in zip mode, blue with a full shelf). Nothing about the mascot's own box
// changes: its size, hit area, hover, drag and drop target are as before. The sticks stay inside
// what Xeni shows (the pill, the dot, the panel), so click-through needs nothing new; they don't
// take the pointer themselves (the tooltip follows the cursor's position over them, and app.js
// doesn't open the panel from a stick: privacyStickAt).
// Each stick: show (slide out and fade in) > fit (smaller on the docked dot) > sway > the wand,
// tilted outward. Only transform and opacity change; with reduced motion, a plain fade.
// Loaded after app.js, whose globals it uses (mascot, stage).

const PRIVACY_TIP_DELAY_MS = 300;
const PRIVACY_TIP_GAP_PX = 6;
const PRIVACY_TIP_EDGE_PX = 4;
const PRIVACY_HIT_SLOP_PX = 2;
const PRIVACY_MAX_NAMES = 5;
const PRIVACY_MAX_NAME_CHARS = 40;
const SVG_NS_PRIVACY = 'http://www.w3.org/2000/svg';

// In the mascot's 72-unit art: the hand (the stick's pivot) beside the body, and the wand: 45
// units (75% of the body's 60), held 4 units from its lower end, tilted 15 degrees outward.
const PRIVACY_STICKS = {
  mic: { side: 'left', hand: { x: 4, y: 48 }, tilt: -15 },
  camera: { side: 'right', hand: { x: 68, y: 48 }, tilt: 15 },
};
const WAND_LENGTH = 45;
const WAND_BELOW_HAND = 4;
const WAND_LAYERS = [
  { className: 'wand-glow', width: 7 },
  { className: 'wand-body', width: 3.2 },
  { className: 'wand-core', width: 1.2 },
];

let privacyState = { mic: [], camera: [] };
let privacyTipFor = null; // 'mic' | 'camera' while the cursor rests on (or the tip shows for) one
let privacyTipTimer = null;
let privacyWatching = null;

function svgEl(tag, attributes) {
  const el = document.createElementNS(SVG_NS_PRIVACY, tag);
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, String(value));
  return el;
}

function makeStick(kind) {
  const { side, hand, tilt } = PRIVACY_STICKS[kind];
  const show = svgEl('g', { class: `privacy-stick stick-${kind} stick-${side}` });
  show.style.setProperty('--hand-x', `${hand.x}px`);
  show.style.setProperty('--hand-y', `${hand.y}px`);
  const fit = svgEl('g', { class: 'stick-fit' });
  const sway = svgEl('g', { class: 'stick-sway' });
  const wand = svgEl('g', { class: 'stick-wand', transform: `rotate(${tilt} ${hand.x} ${hand.y})` });
  for (const { className, width } of WAND_LAYERS) {
    wand.append(
      svgEl('rect', {
        class: className,
        x: hand.x - width / 2,
        y: hand.y + WAND_BELOW_HAND - WAND_LENGTH,
        width,
        height: WAND_LENGTH,
        rx: width / 2,
      }),
    );
  }
  sway.append(wand);
  // The nub: a little of the body, holding the stick (half of it behind the body's edge).
  const nub = svgEl('rect', { class: 'stick-nub', x: hand.x - 3.5, y: hand.y - 3.5, width: 7, height: 7, rx: 3.5 });
  fit.append(sway, nub);
  show.append(fit);
  return { show, wand };
}

const privacySticks = { mic: makeStick('mic'), camera: makeStick('camera') };
const privacyStickGroup = svgEl('g', { class: 'privacy-sticks' });
privacyStickGroup.append(privacySticks.mic.show, privacySticks.camera.show);

// Behind the body: the first rect of the mascot is its body. Mounted again after every skin swap
// (skins.js replaces the SVG's contents, these included, and says so with xeni:mascot-skin).
function mountPrivacySticks() {
  mascot.insertBefore(privacyStickGroup, mascot.querySelector(':scope > rect'));
}

mountPrivacySticks();
document.addEventListener('xeni:mascot-skin', mountPrivacySticks);

const privacyTip = document.createElement('div');
privacyTip.className = 'privacy-tip';
document.body.append(privacyTip);

// --- State from main --------------------------------------------------------------------------------

function cleanNames(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((name) => typeof name === 'string' && name.trim())
    .slice(0, PRIVACY_MAX_NAMES)
    .map((name) => Array.from(name).slice(0, PRIVACY_MAX_NAME_CHARS).join(''));
}

window.xeni.onPrivacy((state) => {
  if (!state || typeof state !== 'object') return;
  privacyState = { mic: cleanNames(state.mic), camera: cleanNames(state.camera) };
  mascot.classList.toggle('mic-on', privacyState.mic.length > 0);
  mascot.classList.toggle('camera-on', privacyState.camera.length > 0);
  if (privacyTipFor && !privacyState[privacyTipFor].length) hidePrivacyTip();
  else if (privacyTipFor && privacyTip.classList.contains('shown')) privacyTip.textContent = privacyState[privacyTipFor].join(', ');
});

// Main polls only while the page is shown.
function updatePrivacyWatch() {
  const wanted = document.visibilityState === 'visible';
  if (wanted === privacyWatching) return;
  privacyWatching = wanted;
  window.xeni.privacyWatch(wanted);
}

document.addEventListener('visibilitychange', updatePrivacyWatch);
updatePrivacyWatch();

// --- Hover: which stick is under the cursor, and its tooltip -----------------------------------------

// The stick under a pointer event ('mic' | 'camera'), or null. Only shown sticks count.
function privacyStickAt(event) {
  for (const kind of ['mic', 'camera']) {
    if (!privacyState[kind].length) continue;
    const r = privacySticks[kind].wand.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (
      event.clientX >= r.left - PRIVACY_HIT_SLOP_PX && event.clientX <= r.right + PRIVACY_HIT_SLOP_PX &&
      event.clientY >= r.top - PRIVACY_HIT_SLOP_PX && event.clientY <= r.bottom + PRIVACY_HIT_SLOP_PX
    ) {
      return kind;
    }
  }
  return null;
}

document.addEventListener('mousemove', (event) => {
  const kind = privacyState.mic.length || privacyState.camera.length ? privacyStickAt(event) : null;
  if (kind === privacyTipFor) return;
  hidePrivacyTip();
  if (!kind) return;
  privacyTipFor = kind;
  privacyTipTimer = setTimeout(() => showPrivacyTip(kind), PRIVACY_TIP_DELAY_MS);
});

document.documentElement.addEventListener('mouseleave', hidePrivacyTip);

function showPrivacyTip(kind) {
  privacyTipTimer = null;
  const names = privacyState[kind];
  if (!names.length) return;
  privacyTip.textContent = names.join(', ');
  privacyTip.dataset.kind = kind;
  // Under the stick (above it if there is no room), inside the window.
  const r = privacySticks[kind].wand.getBoundingClientRect();
  const width = privacyTip.offsetWidth;
  const height = privacyTip.offsetHeight;
  let top = r.bottom + PRIVACY_TIP_GAP_PX;
  if (top + height > window.innerHeight - PRIVACY_TIP_EDGE_PX) top = r.top - PRIVACY_TIP_GAP_PX - height;
  const left = Math.max(PRIVACY_TIP_EDGE_PX, Math.min(r.left + r.width / 2 - width / 2, window.innerWidth - PRIVACY_TIP_EDGE_PX - width));
  privacyTip.style.transform = `translate(${Math.round(left)}px, ${Math.round(Math.max(PRIVACY_TIP_EDGE_PX, top))}px)`;
  privacyTip.classList.add('shown');
}

function hidePrivacyTip() {
  clearTimeout(privacyTipTimer);
  privacyTipTimer = null;
  privacyTipFor = null;
  privacyTip.classList.remove('shown');
}
