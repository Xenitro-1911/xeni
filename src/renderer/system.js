// System glance (F8): download and upload speed, CPU and RAM, sampled by main
// (src/main/system.js) once a second while they are shown here; this file shows them.
//   - the long island (the notch's media slot) is a carousel: the media view first, the system
//     line second ("↓1.2M ↑0.3M | 23% | 61%"), the next reminder third (reminders-notch.js,
//     setLongIslandNext; only while there is one). Without media the system line fills the
//     slot; when media shows, its view slides in; when it goes, the system line slides back. The
//     wheel or a two-finger swipe over the long island cycles through them (one swipe, one
//     item; the same throttle and position dots as the circle carousel), and the choice stays
//     until the shown one goes. Media's click gestures apply only on the media view (media.js).
//     A prompt (the zip name, zip.js; a reminder alert, reminders-notch.js) can slide in over
//     them (setLongIslandPrompt) and away again, back to whichever was shown; the wheel doesn't
//     switch views meanwhile
//   - launcher: a System dot (no layer of its own) opens the System view in island 2: download
//     and upload (each with its peak over the last 60 s), CPU and RAM, each with a 60-second
//     sparkline. It updates only while open; it closes when the panel closes or another view
//     opens there
// Main samples only while this asks for it (window.xeni.systemWatch): in the notch (not while
// docked or being moved), or while the System view is open. The 60-sample history is kept here.
// Loaded after app.js, launcher.js and circle.js, whose globals it uses (stage, reducedMotion,
// isExpanded, niMediaPart, niMediaContent, niPill, registerFeature, FEATURE_COLORS, claimIsland2,
// createSwipe); media.js (loaded after it) calls setLongIslandMedia, zip.js and
// reminders-notch.js setLongIslandPrompt, reminders-notch.js setLongIslandNext.
//
// No timers: main's samples drive every update, the slide is a CSS transition.

const SYSTEM_HISTORY = 60; // samples (one a second) behind each sparkline
const SYSTEM_NET_SCALE_MIN = 16 * 1024; // a network sparkline's top is at least this (bytes/s)
const SYSTEM_LINE_FONT_PX = 12; // the notch line's size, shrunk in steps if it ever doesn't fit
const SYSTEM_LINE_FONT_MIN_PX = 9;
const SYSTEM_LINE_FONT_STEP_PX = 0.5;
const SPARK_W = 120; // sparkline viewBox (stretched to its box)
const SPARK_H = 24;
const SYSTEM_MAX_SPEED = 1e12;
const SYSTEM_MAX_RAM = 2 ** 50;
const SYSTEM_NONE = '–';

const SYSTEM_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 12.5h3.4l2.5-5.6 4 10.2 2.7-6.4 1.5 1.8h2.9"/></svg>';

let systemNow = null; // the latest sample: { net, down, up, cpu, ramUsed, ramTotal }
let systemViewOpen = false; // the System view is open and updating
let systemWatching = null; // what main was last told (sampling wanted)

function sysEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// Text only changes when it differs (no needless DOM writes every second).
function setSysText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

// --- History: a ring of the last SYSTEM_HISTORY values per series --------------------------------

function makeSystemHistory() {
  return { values: new Float64Array(SYSTEM_HISTORY), start: 0, count: 0 };
}

function pushSystemHistory(history, value) {
  if (history.count < SYSTEM_HISTORY) {
    history.values[(history.start + history.count) % SYSTEM_HISTORY] = value;
    history.count += 1;
  } else {
    history.values[history.start] = value;
    history.start = (history.start + 1) % SYSTEM_HISTORY;
  }
}

const systemHistoryAt = (history, index) => history.values[(history.start + index) % SYSTEM_HISTORY];

function systemHistoryMax(history) {
  let max = 0;
  for (let index = 0; index < history.count; index++) max = Math.max(max, systemHistoryAt(history, index));
  return max;
}

const systemHistory = {
  down: makeSystemHistory(),
  up: makeSystemHistory(),
  cpu: makeSystemHistory(),
  ram: makeSystemHistory(),
};

// --- Formatting ----------------------------------------------------------------------------------

// Bytes per second as [number, unit]: K below 1000 K, then M, then G; always one decimal.
function speedParts(bytes) {
  const k = bytes / 1024;
  if (k < 999.95) return [k.toFixed(1), 'K'];
  const m = k / 1024;
  if (m < 999.95) return [m.toFixed(1), 'M'];
  return [(m / 1024).toFixed(1), 'G'];
}

const notchSpeed = (bytes) => speedParts(bytes).join('');

function viewSpeed(bytes) {
  const [number, unit] = speedParts(bytes);
  return `${number} ${unit}B/s`;
}

const systemPercent = (value) => `${Math.round(value)}%`;
const ramPercent = (sample) => (sample.ramTotal > 0 ? (100 * sample.ramUsed) / sample.ramTotal : 0);
const gigabytes = (bytes) => (bytes / 1024 ** 3).toFixed(1);

// --- The long island: the media view and the system line ------------------------------------------

// current: 'media' | 'system' | 'sessions' | 'next'; sessions: the agent sessions' slide
// (agents/agents-notch.js, setLongIslandSessions; while any session exists), after the system line; prompt: an element shown over them (zip.js, reminder
// alerts), or null; next: the next reminder's slide (reminders-notch.js), or null.
const longIsland = { media: false, current: 'system', prompt: null, next: null, sessions: null };

// The system line, one centred block: "↓ 0.7K  ↑ 0.4K | 23% | 61%". Each arrow and its speed are
// one tight group; speeds in silver-blue, CPU in amber, RAM in coral, dim separators. Every value
// sits in a fixed-width cell (tabular digits), so the line doesn't shift as the numbers change.
const systemLine = sysEl('div', 'ni-system');
const systemLineRow = sysEl('div', 'sys-line');
const sysLineDown = sysEl('span', 'sys-num sys-speed', SYSTEM_NONE);
const sysLineUp = sysEl('span', 'sys-num sys-speed', SYSTEM_NONE);
const sysLineCpu = sysEl('span', 'sys-num sys-pct', SYSTEM_NONE);
const sysLineRam = sysEl('span', 'sys-num sys-pct', SYSTEM_NONE);
{
  const speedGroup = (kind, arrow, value) => {
    const group = sysEl('span', `sys-speed-group sys-${kind}`);
    group.append(sysEl('span', 'sys-arrow', arrow), value);
    return group;
  };
  const cell = (kind, value) => {
    const group = sysEl('span', `sys-${kind}`);
    group.append(value);
    return group;
  };
  systemLineRow.append(
    speedGroup('down', '↓', sysLineDown),
    speedGroup('up', '↑', sysLineUp),
    sysEl('span', 'sys-sep', '|'),
    cell('cpu', sysLineCpu),
    sysEl('span', 'sys-sep', '|'),
    cell('ram', sysLineRam),
  );
  systemLine.append(systemLineRow);
}
// Under the media view's halves, beside the media content.
niMediaPart.insertBefore(systemLine, niMediaContent.nextSibling);

// Position dots, in the pill's end beyond the long island (the circle's are before it).
const longIslandDots = sysEl('div', 'ni-dots ni-long-dots');
longIslandDots.hidden = true;
niPill.append(longIslandDots);

// The slides in cycle order: media (while media shows), the system line (always), the next
// reminder (reminders-notch.js, while it has one). Each sits one slot-height from the shown one
// (cyclically, the nearest way round, so with three a wrap moves one slide without a
// transition rather than across the slot); without media the (empty) media slide waits above,
// without a next reminder its slide waits below. show-system on the slot means "not the media
// view" (the system line or the next reminder): it tells the stylesheet (gestures off, the slot
// takes the wheel) and media.js (no wave, no gestures); show-next marks the next reminder. A
// prompt comes up from below while the shown slide goes up, and goes back down the same way;
// the choice underneath is untouched. show-prompt on the slot (and prompt-on on the pill): the
// prompt takes the pointer, nothing else does. cycle-on (slot and pill): two or more slides, so
// the slot takes the wheel even without media.
const longIslandPrompts = new Set(); // prompt elements mounted in the slot
const longIslandOffsets = new WeakMap(); // slide element -> its last offset

function longIslandIds() {
  return [...(longIsland.media ? ['media'] : []), 'system', ...(longIsland.sessions ? ['sessions'] : []), ...(longIsland.next ? ['next'] : [])];
}

// One slide at its offset (-1 above, 0 shown, 1 below). A move of more than one place jumps.
function placeLongIslandSlide(element, offset, instant) {
  const last = longIslandOffsets.get(element);
  const jump = !instant && last !== undefined && Math.abs(offset - last) > 1;
  if (jump) {
    element.classList.add('instant');
    void element.offsetWidth;
  }
  element.style.transform = `translateY(${offset * 100}%)`;
  if (jump) {
    void element.offsetWidth;
    element.classList.remove('instant');
  }
  longIslandOffsets.set(element, offset);
}

function renderLongIsland(instant = false) {
  const ids = longIslandIds();
  if (!ids.includes(longIsland.current)) longIsland.current = longIsland.media ? 'media' : 'system';
  const prompt = longIsland.prompt;
  const count = ids.length;
  const at = ids.indexOf(longIsland.current);
  if (instant) niMediaPart.classList.add('instant');
  const offsetOf = (id) => {
    if (!ids.includes(id)) return id === 'media' ? -1 : 1;
    let offset = ids.indexOf(id) - at;
    if (count > 2) {
      offset = ((offset % count) + count) % count;
      if (offset > count / 2) offset -= count;
    }
    // A prompt: the shown slide goes up; the others stay where they are.
    return prompt && offset === 0 ? -1 : offset;
  };
  placeLongIslandSlide(niMediaContent, offsetOf('media'), instant);
  placeLongIslandSlide(systemLine, offsetOf('system'), instant);
  if (longIsland.sessions) placeLongIslandSlide(longIsland.sessions, offsetOf('sessions'), instant);
  if (longIsland.next) placeLongIslandSlide(longIsland.next, offsetOf('next'), instant);
  for (const element of longIslandPrompts) element.style.transform = element === prompt ? 'translateY(0)' : 'translateY(100%)';
  niMediaPart.classList.toggle('show-system', longIsland.current !== 'media');
  niMediaPart.classList.toggle('show-next', longIsland.current === 'next');
  niMediaPart.classList.toggle('show-sessions', longIsland.current === 'sessions');
  niMediaPart.classList.toggle('show-prompt', Boolean(prompt));
  niMediaPart.classList.toggle('cycle-on', count >= 2);
  niPill.classList.toggle('prompt-on', Boolean(prompt));
  niPill.classList.toggle('cycle-on', count >= 2);
  if (instant) {
    void niMediaPart.offsetWidth;
    niMediaPart.classList.remove('instant');
  }
  if (count >= 2 && !prompt) {
    longIslandDots.replaceChildren(...ids.map((id) => sysEl('span', id === longIsland.current ? 'ni-dot current' : 'ni-dot')));
    longIslandDots.hidden = false;
  } else {
    longIslandDots.replaceChildren();
    longIslandDots.hidden = true;
  }
  renderSystemLine();
  updateSystemWatch(); // the shown view or the prompt may have changed what can be seen
}

// From media.js: media shows (its view slides in) or goes (the system line slides back).
function setLongIslandMedia(shown) {
  if (shown === longIsland.media) return;
  longIsland.media = shown;
  // Media appearing shows it; media going moves to the system line only from the media slide (a
  // reminder or sessions slide being read stays).
  if (shown) longIsland.current = 'media';
  else if (longIsland.current === 'media') longIsland.current = 'system';
  renderLongIsland();
}

// Show a prompt element in the long island (null: back to the view it covered). The element is
// mounted in the slot the first time, below it.
function setLongIslandPrompt(element) {
  if (element && !longIslandPrompts.has(element)) {
    longIslandPrompts.add(element);
    element.classList.add('ni-long-prompt');
    element.style.transform = 'translateY(100%)';
    niMediaPart.insertBefore(element, systemLine.nextSibling);
    void element.offsetWidth; // starts below, so it slides in
  }
  if ((element || null) === longIsland.prompt) return;
  longIsland.prompt = element || null;
  renderLongIsland();
}

// From reminders-notch.js: the next reminder's slide (an element), or null when there is none.
// The element is mounted in the slot the first time, waiting below; while it is the shown slide
// and goes, the system line slides back.
function setLongIslandNext(element) {
  const next = element || null;
  if (next && !next.isConnected) {
    next.classList.add('ni-long-next');
    next.style.transform = 'translateY(100%)';
    longIslandOffsets.set(next, 1);
    niMediaPart.insertBefore(next, systemLine.nextSibling);
    void next.offsetWidth;
  }
  if (next === longIsland.next) return;
  const old = longIsland.next;
  longIsland.next = next;
  if (!next && longIsland.current === 'next') longIsland.current = 'system';
  if (old) placeLongIslandSlide(old, 1, false); // waits below
  renderLongIsland();
}

// From agents/agents-notch.js: the agent sessions' slide (an element), or null while there is no
// session. Mounted the first time, waiting below the system line; the choice is never moved to it
// here. While it is the shown slide and goes, the system line slides back.
function setLongIslandSessions(element) {
  const sessions = element || null;
  if (sessions && !sessions.isConnected) {
    sessions.classList.add('ni-long-sessions');
    sessions.style.transform = 'translateY(100%)';
    longIslandOffsets.set(sessions, 1);
    niMediaPart.insertBefore(sessions, systemLine.nextSibling);
    void sessions.offsetWidth;
  }
  if (sessions === longIsland.sessions) return;
  const old = longIsland.sessions;
  longIsland.sessions = sessions;
  if (!sessions && longIsland.current === 'sessions') longIsland.current = 'system';
  if (old) placeLongIslandSlide(old, 1, false); // waits below
  renderLongIsland();
}

function cycleLongIsland(direction) {
  const ids = longIslandIds();
  if (ids.length < 2 || longIsland.prompt) return;
  const at = Math.max(0, ids.indexOf(longIsland.current));
  longIsland.current = ids[(at + direction + ids.length) % ids.length];
  renderLongIsland();
}

// Wheel over the long island: only switches views (never reaches the panel or a dot grid). One
// swipe moves one item (app.js createSwipe). The slot only gets wheel events in the collapsed
// notch while there is a choice (styles.css: media-on; reminders-notch.css: cycle-on).
const longIslandSwipe = createSwipe((direction) => cycleLongIsland(direction));

niMediaPart.addEventListener('wheel', (event) => {
  event.preventDefault();
  event.stopPropagation();
  longIslandSwipe(event);
}, { passive: false });

// The system line is drawn only while it can be seen: in the collapsed notch, as the shown view.
function systemLineVisible() {
  return (
    stage.classList.contains('mode-notch') &&
    !stage.classList.contains('expanded') &&
    niMediaPart.classList.contains('show-system') &&
    !niMediaPart.classList.contains('show-next') &&
    !niMediaPart.classList.contains('show-sessions') &&
    !longIsland.prompt
  );
}

function renderSystemLine() {
  if (!systemLineVisible()) return;
  const s = systemNow;
  setSysText(sysLineDown, s && s.net ? notchSpeed(s.down) : SYSTEM_NONE);
  setSysText(sysLineUp, s && s.net ? notchSpeed(s.up) : SYSTEM_NONE);
  setSysText(sysLineCpu, s ? systemPercent(s.cpu) : SYSTEM_NONE);
  setSysText(sysLineRam, s ? systemPercent(ramPercent(s)) : SYSTEM_NONE);
  fitSystemLine();
}

// The slot never changes size: if the line is ever too long for it, its font shrinks a little
// (down to SYSTEM_LINE_FONT_MIN_PX) instead. Measured only when the line's length changes.
let systemLineFitChars = -1;

function fitSystemLine() {
  const chars = systemLineRow.textContent.length;
  if (chars === systemLineFitChars || !systemLine.clientWidth) return;
  systemLineFitChars = chars;
  const style = getComputedStyle(systemLine);
  const room = systemLine.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  let size = SYSTEM_LINE_FONT_PX;
  systemLineRow.style.fontSize = `${size}px`;
  while (systemLineRow.scrollWidth > room && size > SYSTEM_LINE_FONT_MIN_PX) {
    size -= SYSTEM_LINE_FONT_STEP_PX;
    systemLineRow.style.fontSize = `${size}px`;
  }
}

// --- Island 2: the System view ---------------------------------------------------------------------

const systemPanel = sysEl('div', 'system-panel');
systemPanel.hidden = true;
document.querySelector('.island-2 .island-content').append(systemPanel);

const SVG_NS_SYSTEM = 'http://www.w3.org/2000/svg';

// A row: its label and a detail on top, its value and sparkline below.
function makeSystemRow(kind, label) {
  const el = sysEl('div', `sys-row sys-row-${kind}`);
  const head = sysEl('div', 'sys-head');
  const meta = sysEl('span', 'sys-meta');
  head.append(sysEl('span', 'sys-label', label), meta);
  const body = sysEl('div', 'sys-body');
  const value = sysEl('span', 'sys-value', SYSTEM_NONE);
  const spark = document.createElementNS(SVG_NS_SYSTEM, 'svg');
  spark.setAttribute('class', 'sys-spark');
  spark.setAttribute('viewBox', `0 0 ${SPARK_W} ${SPARK_H}`);
  spark.setAttribute('preserveAspectRatio', 'none');
  const area = document.createElementNS(SVG_NS_SYSTEM, 'path');
  area.setAttribute('class', 'spark-area');
  const line = document.createElementNS(SVG_NS_SYSTEM, 'path');
  line.setAttribute('class', 'spark-line');
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  spark.append(area, line);
  body.append(value, spark);
  el.append(head, body);
  return { el, meta, value, area, line };
}

const systemRows = {
  down: makeSystemRow('down', '↓ Download'),
  up: makeSystemRow('up', '↑ Upload'),
  cpu: makeSystemRow('cpu', 'CPU'),
  ram: makeSystemRow('ram', 'RAM'),
};
{
  const network = sysEl('div', 'sys-group');
  network.append(systemRows.down.el, systemRows.up.el);
  systemPanel.append(network, systemRows.cpu.el, systemRows.ram.el);
}

// The history as a line (newest at the right edge) and the area under it, scaled to max.
function drawSparkline(row, history, max) {
  if (history.count < 2 || !(max > 0)) {
    row.line.setAttribute('d', '');
    row.area.setAttribute('d', '');
    return;
  }
  const step = SPARK_W / (SYSTEM_HISTORY - 1);
  const first = SPARK_W - (history.count - 1) * step;
  let d = '';
  for (let index = 0; index < history.count; index++) {
    const x = first + index * step;
    const y = SPARK_H - 1 - (Math.min(systemHistoryAt(history, index), max) / max) * (SPARK_H - 2);
    d += `${index ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
  }
  row.line.setAttribute('d', d);
  row.area.setAttribute('d', `${d}L${SPARK_W},${SPARK_H}L${first.toFixed(1)},${SPARK_H}Z`);
}

function renderSystemView() {
  if (!systemViewOpen) return;
  const s = systemNow;
  const net = Boolean(s && s.net);
  for (const kind of ['down', 'up']) {
    const row = systemRows[kind];
    const peak = systemHistoryMax(systemHistory[kind]);
    setSysText(row.value, net ? viewSpeed(s[kind]) : SYSTEM_NONE);
    setSysText(row.meta, net ? `peak ${viewSpeed(peak)}` : s ? 'unavailable' : '');
    drawSparkline(row, systemHistory[kind], Math.max(peak, SYSTEM_NET_SCALE_MIN));
  }
  setSysText(systemRows.cpu.value, s ? systemPercent(s.cpu) : SYSTEM_NONE);
  drawSparkline(systemRows.cpu, systemHistory.cpu, 100);
  setSysText(systemRows.ram.value, s ? systemPercent(ramPercent(s)) : SYSTEM_NONE);
  setSysText(systemRows.ram.meta, s ? `${gigabytes(s.ramUsed)} / ${gigabytes(s.ramTotal)} GB` : '');
  drawSparkline(systemRows.ram, systemHistory.ram, 100);
}

function openSystemView() {
  claimIsland2('system');
  systemViewOpen = true;
  systemPanel.hidden = false;
  renderSystemView();
  updateSystemWatch();
}

// Another view opens in island 2, or the panel opens again: gone.
function closeSystemView() {
  systemViewOpen = false;
  systemPanel.hidden = true;
  updateSystemWatch();
}

// --- Sampling and samples --------------------------------------------------------------------------

// Main samples while the values can be seen: in the notch (collapsed or open; not docked or
// being moved), or while the System view is open (docked too).
function updateSystemWatch() {
  // Only while a value can be seen: the system line shown in the collapsed notch, or the System
  // view open. (The sparkline history starts empty on a first open; it fills a second at a time.)
  const wanted = systemLineVisible() || systemViewOpen;
  if (wanted === systemWatching) return;
  systemWatching = wanted;
  window.xeni.systemWatch(wanted);
}

// Stage class changes: the panel collapsing stops the System view's updates (it stays on screen
// while the panel fades out, and is hidden when the panel opens again); docking, moving or coming
// back to the notch switches sampling; the system line is drawn again once it can be seen.
new MutationObserver(() => {
  if (systemViewOpen && !isExpanded()) systemViewOpen = false;
  updateSystemWatch();
  renderSystemLine();
}).observe(stage, { attributes: true, attributeFilter: ['class'] });

// A sample from main, checked again: plain finite numbers in range, or it is dropped.
function cleanSystemSample(sample) {
  if (!sample || typeof sample !== 'object') return null;
  const number = (value, max) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : null);
  const cpu = number(sample.cpu, 100);
  const ramTotal = number(sample.ramTotal, SYSTEM_MAX_RAM);
  const ramUsed = ramTotal === null ? null : number(sample.ramUsed, ramTotal);
  if (cpu === null || ramTotal === null || ramUsed === null) return null;
  const net = sample.net === true;
  const down = net ? number(sample.down, SYSTEM_MAX_SPEED) : 0;
  const up = net ? number(sample.up, SYSTEM_MAX_SPEED) : 0;
  if (down === null || up === null) return null;
  return { net, down, up, cpu, ramUsed, ramTotal };
}

window.xeni.onSystem((sample) => {
  const clean = cleanSystemSample(sample);
  if (!clean) return;
  systemNow = clean;
  if (clean.net) {
    pushSystemHistory(systemHistory.down, clean.down);
    pushSystemHistory(systemHistory.up, clean.up);
  }
  pushSystemHistory(systemHistory.cpu, clean.cpu);
  pushSystemHistory(systemHistory.ram, ramPercent(clean));
  renderSystemLine();
  renderSystemView();
});

// --- Launcher entry ----------------------------------------------------------------------------------

registerFeature({
  id: 'system',
  label: 'System',
  icon: SYSTEM_ICON,
  color: FEATURE_COLORS.system,
  detail: () => 'Network, CPU and RAM',
  onOpen: openSystemView,
  closeView: closeSystemView,
  onPanelShown: closeSystemView,
});

renderLongIsland(true);
updateSystemWatch();
