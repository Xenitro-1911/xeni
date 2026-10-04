// Timers (F7): the countdown timer and the pomodoro, as shown here. Main (src/main/timers.js)
// keeps both and pushes their state every second while one counts down; this file only shows
// it and sends commands.
//   - launcher: a green clock (timer) and a red clock (pomodoro) on the home layer; they have no
//     layer of their own, they open a view in island 2
//   - island 2: the time picker (three wheel columns, presets, Start) and a running view for each
//     (time left, progress ring, Pause/Resume, Stop, Restart)
//   - notch circle: each running one is a circle.js item (time and a thin ring: green for the
//     timer; for the pomodoro red while focusing, green on a break)
//   - an ending: beeps (the soft two-note chime, generated with Web Audio: 4 for the timer, a
//     focus round or a long break, 2 for a short break), the mascot's wake-up, and the item's
//     ring in the circle: the timer's stays lit until it goes (main removes it 10 s after the
//     last beep, or a click on the circle does at once); a pomodoro phase's pulses three times
// Loaded after app.js, launcher.js and circle.js, whose globals it uses (registerFeature,
// FEATURE_COLORS, claimIsland2, wakeUp, setCircleItem, showCircleItem, setCircleAlert, circleAlertOf,
// onCircleClick).
//
// No timers here: main's tick drives every update.

const TIMER_PRESETS_MIN = [5, 10, 15];
const PICKER_ROW_PX = 22; // one value's height in a wheel column
const PICKER_NOTCH_PX = 50; // a wheel delta this big is one mouse-wheel notch: one step
const PICKER_SMOOTH_STEP_PX = 30; // trackpad: this much scrolling is one step
const ENDINGS_TOGETHER_MS = 500; // endings this close share one set of beeps and one wake-up
const BEEP_INTERVAL_S = 0.6; // between the starts of two beeps (main's BEEP_INTERVAL_MS)

const CLOCK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><path d="M12 7.6V12l3 1.9"/></svg>';

const POMODORO_PHASES = { focus: 'Focus', short: 'Short break', long: 'Long break' };

let timersState = { timer: null, pomodoro: null };
let timerView = null; // the view open in island 2: null | 'timer' | 'pomodoro'
let lastWakeAt = -Infinity;

// --- Formatting --------------------------------------------------------------------------------

function wholeSeconds(ms) {
  return Math.max(0, Math.ceil(ms / 1000));
}

const two = (n) => String(n).padStart(2, '0');

// The notch circle: mm:ss, or "1h05" from an hour.
function circleTime(ms) {
  const s = wholeSeconds(ms);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${two(m)}` : `${two(m)}:${two(s % 60)}`;
}

// The running view: m:ss, or h:mm:ss.
function viewTime(ms) {
  const s = wholeSeconds(ms);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
}

function timerEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// A progress ring: a faint track and an arc for the part left. size in viewBox units.
function makeRing(className, size, radius, stroke) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  const track = document.createElementNS(SVG_NS, 'circle');
  const arc = document.createElementNS(SVG_NS, 'circle');
  for (const circle of [track, arc]) {
    circle.setAttribute('cx', size / 2);
    circle.setAttribute('cy', size / 2);
    circle.setAttribute('r', radius);
    circle.setAttribute('fill', 'none');
    circle.setAttribute('stroke-width', stroke);
  }
  track.setAttribute('class', 'ring-track');
  arc.setAttribute('class', 'ring-arc');
  arc.setAttribute('stroke-linecap', 'round');
  arc.setAttribute('transform', `rotate(-90 ${size / 2} ${size / 2})`);
  const length = 2 * Math.PI * radius;
  arc.setAttribute('stroke-dasharray', length.toFixed(2));
  svg.append(track, arc);
  return { svg, arc, length };
}

function setRing(ring, fraction) {
  const left = Math.min(1, Math.max(0, fraction));
  ring.arc.setAttribute('stroke-dashoffset', (ring.length * (1 - left)).toFixed(2));
}

// --- The notch circle items -------------------------------------------------------------------------

function makeCircleTimer(kind) {
  const el = timerEl('div', `ni-timer ni-timer-${kind}`);
  const ring = makeRing('ni-timer-ring', 32, 14.6, 1.8);
  const text = timerEl('span', 'ni-timer-text');
  const cue = timerEl('span', 'ni-timer-cue');
  el.append(ring.svg, text, cue);
  return { el, ring, text, cue };
}

const circleTimer = makeCircleTimer('timer');
const circlePomodoro = makeCircleTimer('pomodoro');

function renderCircleItems() {
  const { timer, pomodoro } = timersState;
  if (timer) {
    circleTimer.text.textContent = circleTime(timer.remainingMs);
    setRing(circleTimer.ring, timer.durationMs ? timer.remainingMs / timer.durationMs : 0);
    circleTimer.el.classList.toggle('paused', timer.paused);
    circleTimer.el.classList.toggle('ended', timer.ended);
    setCircleItem('timer', circleTimer.el, timer.startedAt);
    // Its ring is lit exactly while it is ended (also after a reload; a new timer clears it).
    const alert = circleAlertOf('timer');
    if (timer.ended && !alert) setCircleAlert('timer', 'hold');
    if (!timer.ended && alert) setCircleAlert('timer', null);
  } else {
    setCircleItem('timer', null);
  }
  if (pomodoro) {
    circlePomodoro.text.textContent = circleTime(pomodoro.remainingMs);
    setRing(circlePomodoro.ring, pomodoro.durationMs ? pomodoro.remainingMs / pomodoro.durationMs : 0);
    circlePomodoro.el.classList.toggle('paused', pomodoro.paused);
    circlePomodoro.el.classList.toggle('break', pomodoro.phase !== 'focus');
    setCircleItem('pomodoro', circlePomodoro.el, pomodoro.startedAt);
  } else {
    setCircleItem('pomodoro', null);
  }
}

// --- Island 2: the timer panel (picker and running views) -----------------------------------------------

const timerPanel = timerEl('div', 'timer-panel');
timerPanel.hidden = true;
document.querySelector('.island-2 .island-content').append(timerPanel);

// The picker: three wheel columns, presets, Start.
const picker = timerEl('div', 'timer-picker');
const pickerColumns = timerEl('div', 'picker-columns');
const pickerValues = { hours: 0, minutes: 0, seconds: 0 };

function makePickerColumn(key, max, label) {
  const column = timerEl('div', 'picker-column');
  column.setAttribute('role', 'spinbutton');
  column.setAttribute('aria-label', label);
  const track = timerEl('div', 'picker-track');
  for (let value = 0; value <= max; value++) track.append(timerEl('div', 'picker-value', two(value)));
  const unit = timerEl('div', 'picker-unit', label[0].toLowerCase());
  column.append(track, unit);
  const wheel = { total: 0, lastAt: -Infinity };
  // Just the column. (The Start button is built after the columns, so building them must not
  // touch it: show() is also the initial placement.)
  const show = (value) => {
    pickerValues[key] = Math.min(max, Math.max(0, value));
    track.style.transform = `translateY(${(1 - pickerValues[key]) * PICKER_ROW_PX}px)`;
    column.setAttribute('aria-valuenow', String(pickerValues[key]));
    for (const [index, el] of Array.from(track.children).entries()) el.classList.toggle('selected', index === pickerValues[key]);
  };
  // A change by the user: the column, and Start (disabled while the total is 0).
  const set = (value) => {
    show(value);
    renderPickerStart();
  };
  // The picker scrolls continuously (unlike the carousels, app.js createSwipe): a mouse-wheel
  // notch is one step; a trackpad steps every PICKER_SMOOTH_STEP_PX. What is left over from a
  // swipe is dropped when it ends (no events for SWIPE_END_MS) or turns around, and jitter
  // (below SWIPE_JITTER_PX) is ignored.
  column.addEventListener('wheel', (event) => {
    event.preventDefault();
    event.stopPropagation();
    const delta = wheelDeltaPx(event);
    if (event.timeStamp - wheel.lastAt > SWIPE_END_MS || Math.sign(delta) !== Math.sign(wheel.total)) wheel.total = 0;
    wheel.lastAt = event.timeStamp;
    if (Math.abs(delta) < SWIPE_JITTER_PX) return;
    if (Math.abs(delta) >= PICKER_NOTCH_PX) {
      wheel.total = 0;
      set(pickerValues[key] + Math.sign(delta));
      return;
    }
    wheel.total += delta;
    const steps = Math.trunc(wheel.total / PICKER_SMOOTH_STEP_PX);
    if (steps) {
      wheel.total -= steps * PICKER_SMOOTH_STEP_PX;
      set(pickerValues[key] + steps);
    }
  }, { passive: false });
  show(0);
  return { column, set };
}

const pickerHours = makePickerColumn('hours', 23, 'Hours');
const pickerMinutes = makePickerColumn('minutes', 59, 'Minutes');
const pickerSeconds = makePickerColumn('seconds', 59, 'Seconds');
pickerColumns.append(pickerHours.column, pickerMinutes.column, pickerSeconds.column);

const pickerSide = timerEl('div', 'picker-side');
const pickerPresets = timerEl('div', 'picker-presets');
for (const minutes of TIMER_PRESETS_MIN) {
  const preset = timerEl('button', 'timer-button', `${minutes} min`);
  preset.type = 'button';
  preset.addEventListener('click', () => startTimer(minutes * 60));
  pickerPresets.append(preset);
}
const pickerStart = timerEl('button', 'timer-button primary', 'Start');
pickerStart.type = 'button';
pickerStart.addEventListener('click', () => startTimer(pickerTotal()));
pickerSide.append(pickerPresets, pickerStart);
picker.append(pickerColumns, pickerSide);

function pickerTotal() {
  return pickerValues.hours * 3600 + pickerValues.minutes * 60 + pickerValues.seconds;
}

function renderPickerStart() {
  pickerStart.disabled = pickerTotal() === 0;
}

function startTimer(seconds) {
  if (seconds < 1) return;
  window.xeni.timerCommand('timer', 'start', seconds);
}

// A running view (one for each): the time left over a progress ring, a label, and the buttons.
function makeRunView(kind) {
  const el = timerEl('div', `timer-run timer-run-${kind}`);
  const dial = timerEl('div', 'run-dial');
  const ring = makeRing('run-ring', 100, 44, 5);
  const time = timerEl('div', 'run-time');
  const label = timerEl('div', 'run-label');
  dial.append(ring.svg, time);
  const buttons = timerEl('div', 'run-buttons');
  const pause = timerEl('button', 'timer-button', 'Pause');
  const stop = timerEl('button', 'timer-button', 'Stop');
  const restart = timerEl('button', 'timer-button', 'Restart');
  for (const button of [pause, stop, restart]) button.type = 'button';
  pause.addEventListener('click', () => {
    const item = timersState[kind];
    if (item && !item.ended) window.xeni.timerCommand(kind, item.paused ? 'resume' : 'pause');
  });
  stop.addEventListener('click', () => window.xeni.timerCommand(kind, 'stop'));
  restart.addEventListener('click', () => window.xeni.timerCommand(kind, 'restart'));
  const side = timerEl('div', 'run-side');
  buttons.append(pause, stop, restart);
  side.append(label, buttons);
  el.append(dial, side);
  return { el, ring, time, label, pause };
}

const runTimer = makeRunView('timer');
const runPomodoro = makeRunView('pomodoro');
timerPanel.append(picker, runTimer.el, runPomodoro.el);

function renderRunView(view, item, kind) {
  view.time.textContent = viewTime(item.remainingMs);
  setRing(view.ring, item.durationMs ? item.remainingMs / item.durationMs : 0);
  view.el.classList.toggle('paused', item.paused);
  view.el.classList.toggle('ended', Boolean(item.ended));
  view.pause.textContent = item.paused ? 'Resume' : 'Pause';
  view.pause.disabled = Boolean(item.ended);
  if (kind === 'pomodoro') {
    view.el.classList.toggle('break', item.phase !== 'focus');
    view.label.textContent = item.phase === 'focus' ? `Focus · round ${item.round} of 4` : POMODORO_PHASES[item.phase] || 'Break';
  } else {
    view.label.textContent = item.ended ? "Time's up" : item.paused ? 'Paused' : 'Timer';
  }
}

// The open view, from the current state: the timer's running view or the picker; the pomodoro's
// running view (none once it is stopped).
function renderTimerPanel() {
  const { timer, pomodoro } = timersState;
  let show = null;
  if (timerView === 'timer') show = timer ? 'run-timer' : 'picker';
  if (timerView === 'pomodoro') show = pomodoro ? 'run-pomodoro' : null;
  if (!show) {
    timerView = null;
    timerPanel.hidden = true;
    return;
  }
  timerPanel.hidden = false;
  timerPanel.dataset.view = show;
  if (show === 'run-timer') renderRunView(runTimer, timer, 'timer');
  if (show === 'run-pomodoro') renderRunView(runPomodoro, pomodoro, 'pomodoro');
}

function openTimerView(kind) {
  if (kind === 'pomodoro' && !timersState.pomodoro) window.xeni.timerCommand('pomodoro', 'start');
  claimIsland2(kind);
  timerView = kind;
  renderTimerPanel();
}

// Another feature's view opens in island 2.
function closeTimerView() {
  timerView = null;
  renderTimerPanel();
}

// --- State and endings from main ------------------------------------------------------------------------

function acceptTimersState(state) {
  if (!state || typeof state !== 'object') return;
  const clean = (item, extra) => {
    if (!item || typeof item !== 'object') return null;
    const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0);
    return {
      remainingMs: number(item.remainingMs),
      durationMs: number(item.durationMs),
      paused: item.paused === true,
      startedAt: number(item.startedAt),
      ...extra(item),
    };
  };
  timersState = {
    timer: clean(state.timer, (item) => ({ ended: item.ended === true })),
    pomodoro: clean(state.pomodoro, (item) => ({
      phase: POMODORO_PHASES[item.phase] ? item.phase : 'focus',
      round: Number.isInteger(item.round) && item.round >= 1 && item.round <= 4 ? item.round : 1,
    })),
  };
  renderCircleItems();
  renderTimerPanel();
  // Beeps belong to their item: when it goes (or the timer is restarted or replaced), the rest
  // of its beeps stop.
  if (!timersState.timer || !timersState.timer.ended) stopBeeps('timer');
  if (!timersState.pomodoro) stopBeeps('pomodoro');
}

window.xeni.onTimers(acceptTimersState);

// An ending: beeps and the mascot's wake-up (shared by endings that come together), and the
// item's own ring in the circle. Docked as the small circle the island isn't shown, so only the
// beeps and the wake-up are noticed; the ring state is kept for when it shows again.
window.xeni.onTimerEnded((event) => {
  if (!event || (event.target !== 'timer' && event.target !== 'pomodoro')) return;
  const beeps = event.beeps === 2 ? 2 : 4;
  playBeeps(event.target, beeps);
  const now = performance.now();
  if (now - lastWakeAt > ENDINGS_TOGETHER_MS) {
    lastWakeAt = now;
    wakeUp();
  }
  if (event.target === 'timer') {
    setCircleAlert('timer', 'hold');
    showCircleItem('timer');
  } else {
    setCircleAlert('pomodoro', 'pulse');
    if (circleAlertOf('timer') !== 'hold') showCircleItem('pomodoro');
  }
});

// A click on the circle: an ended timer goes at once (its beeps stop with it), and a pulsing
// pomodoro ring is cleared.
onCircleClick(() => {
  if (timersState.timer && timersState.timer.ended) {
    stopBeeps('timer');
    window.xeni.timerCommand('timer', 'dismiss');
  }
  setCircleAlert('pomodoro', null);
});

// --- Beeps --------------------------------------------------------------------------------------------
// Each beep is the soft two-note chime; a set of them is scheduled on the audio clock at once
// (BEEP_INTERVAL_S apart), so no timers are needed. A set belongs to the item(s) that ended:
// endings within ENDINGS_TOGETHER_MS share one set, with the larger count. When the last owner
// stops it (stopBeeps), its remaining beeps are cut off. The audio context is suspended again
// once nothing plays.

let beepContext = null;
const beepSets = []; // { owners: Set, oscillators: [], count, startAt (audio time), startedMs }

function audioContext() {
  if (!beepContext) beepContext = new AudioContext();
  beepContext.resume().catch(() => {});
  return beepContext;
}

function playBeeps(owner, count) {
  try {
    const context = audioContext();
    const nowMs = performance.now();
    const shared = beepSets.find((set) => nowMs - set.startedMs < ENDINGS_TOGETHER_MS);
    if (shared) {
      shared.owners.add(owner);
      for (let index = shared.count; index < count; index++) scheduleChime(context, shared, shared.startAt + index * BEEP_INTERVAL_S);
      shared.count = Math.max(shared.count, count);
      return;
    }
    const set = { owners: new Set([owner]), oscillators: [], count, startAt: context.currentTime + 0.03, startedMs: nowMs };
    beepSets.push(set);
    for (let index = 0; index < count; index++) scheduleChime(context, set, set.startAt + index * BEEP_INTERVAL_S);
  } catch {
    // No audio: the ring and the mascot still show it.
  }
}

// One chime (two soft sine notes) at audio time `at`, added to the set.
function scheduleChime(context, set, at) {
  const notes = [
    { frequency: 880, at: 0 },
    { frequency: 1318.5, at: 0.16 },
  ];
  for (const note of notes) {
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.value = note.frequency;
    gain.gain.setValueAtTime(0.0001, at + note.at);
    gain.gain.exponentialRampToValueAtTime(0.12, at + note.at + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + note.at + 0.45);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start(at + note.at);
    oscillator.stop(at + note.at + 0.49);
    oscillator.onended = () => onChimeEnded(set, oscillator, gain);
    set.oscillators.push({ oscillator, gain });
  }
}

function onChimeEnded(set, oscillator, gain) {
  try {
    oscillator.disconnect();
    gain.disconnect();
  } catch {
    // Already disconnected.
  }
  set.oscillators = set.oscillators.filter((node) => node.oscillator !== oscillator);
  if (!set.oscillators.length) forgetBeepSet(set);
}

function forgetBeepSet(set) {
  const index = beepSets.indexOf(set);
  if (index >= 0) beepSets.splice(index, 1);
  if (!beepSets.length && beepContext) beepContext.suspend().catch(() => {});
}

// The owner's item went: the sets it owns alone stop now.
function stopBeeps(owner) {
  for (const set of [...beepSets]) {
    if (!set.owners.delete(owner) || set.owners.size) continue;
    for (const { oscillator, gain } of set.oscillators) {
      try {
        oscillator.onended = null;
        oscillator.stop();
        oscillator.disconnect();
        gain.disconnect();
      } catch {
        // Already stopped.
      }
    }
    set.oscillators = [];
    forgetBeepSet(set);
  }
}

// --- Launcher entries --------------------------------------------------------------------------------------

function timerDetail(item, idle) {
  if (!item) return idle;
  if (item.ended) return "Time's up";
  return `${item.paused ? 'Paused' : 'Running'} · ${viewTime(item.remainingMs)}`;
}

registerFeature({
  id: 'timer',
  label: 'Timer',
  icon: CLOCK_ICON,
  color: FEATURE_COLORS.timer,
  detail: () => timerDetail(timersState.timer, 'Set a timer'),
  onOpen: () => openTimerView('timer'),
  closeView: closeTimerView,
  onPanelShown: closeTimerView,
});
console.log('[TEMP-DIAG] timers.js: Timer dot registered'); // TEMP-DIAG

registerFeature({
  id: 'pomodoro',
  label: 'Pomodoro',
  icon: CLOCK_ICON,
  color: FEATURE_COLORS.pomodoro,
  detail: () => timerDetail(timersState.pomodoro, '25 min focus, 5 min break'),
  onOpen: () => openTimerView('pomodoro'),
  closeView: closeTimerView,
});
console.log('[TEMP-DIAG] timers.js: Pomodoro dot registered'); // TEMP-DIAG

renderPickerStart();
console.log('[TEMP-DIAG] timers.js loaded'); // TEMP-DIAG
