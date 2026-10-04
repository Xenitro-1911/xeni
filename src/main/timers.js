// Timers (F7): one countdown timer and one pomodoro, kept here in the main process so they keep
// running whatever the window does (expanded, collapsed, docked, moved). Both are based on end
// timestamps (Date.now()), never on counted ticks, so they stay right after sleep or lag.
//
//   timer     a countdown of up to 23:59:59; when it reaches zero it stays "ended" (showing
//             0:00) while its 4 beeps play and for 10 s after the last one, then goes by itself
//             (or at once when dismissed, restarted, stopped or replaced by a new timer)
//   pomodoro  focus 25 min, then a 5 min break, repeated; after the 4th focus a 15 min long
//             break, after which the cycle starts again at focus round 1. Runs until stopped,
//             starting each next phase by itself
//
// One tick, a timeout aligned to the next whole second of the soonest running countdown (or the
// ended timer's removal), runs only while something counts down or waits to go; none
// otherwise. Each tick (and every change) pushes the state to the renderer; an ending is pushed
// as an event too, with how many beeps it gets (4 for the timer, a focus round and a long break;
// 2 for a short break). Nothing is saved: timers end with Xeni.

const TIMER_MAX_SECONDS = 23 * 3600 + 59 * 60 + 59;
const POMODORO_FOCUS_MS = 25 * 60 * 1000;
const POMODORO_SHORT_MS = 5 * 60 * 1000;
const POMODORO_LONG_MS = 15 * 60 * 1000;
const POMODORO_LONG_EVERY = 4; // focus rounds before a long break
const TICK_SLACK_MS = 15; // tick just after the second boundary, so the display has moved on
const MAX_CATCH_UP_PHASES = 1000; // after a long sleep the pomodoro steps over missed phases
// Beeps (played by the renderer: its BEEP_INTERVAL_S and the chime's length match these).
const BEEPS_LONG = 4; // the timer, a focus round, a long break
const BEEPS_SHORT = 2; // a short break
const BEEP_INTERVAL_MS = 600;
const BEEP_LENGTH_MS = 650;
const TIMER_LINGER_MS = 10000; // an ended timer stays this long after its last beep
const TIMER_REMOVE_AFTER_MS = (BEEPS_LONG - 1) * BEEP_INTERVAL_MS + BEEP_LENGTH_MS + TIMER_LINGER_MS;

let timer = null; // { durationMs, endAt, remainingMs (while paused), paused, ended, removeAt, startedAt }
let pomodoro = null; // { phase, focusDone, durationMs, endAt, remainingMs, paused, startedAt }
let tickTimer = null;
let send = () => {};
let sendEnded = () => {};

function remaining(item, now) {
  if (item.ended) return 0;
  return item.paused ? item.remainingMs : Math.max(0, item.endAt - now);
}

function phaseDuration(phase) {
  return phase === 'focus' ? POMODORO_FOCUS_MS : phase === 'long' ? POMODORO_LONG_MS : POMODORO_SHORT_MS;
}

// The phase after the current one: a break after a focus round (long after the 4th), else focus;
// after the long break the cycle starts again at round 1.
function nextPhase(item) {
  if (item.phase === 'focus') {
    item.focusDone += 1;
    item.phase = item.focusDone >= POMODORO_LONG_EVERY ? 'long' : 'short';
  } else {
    if (item.phase === 'long') item.focusDone = 0;
    item.phase = 'focus';
  }
  item.durationMs = phaseDuration(item.phase);
}

const beepsFor = (endedPhase) => (endedPhase === 'short' ? BEEPS_SHORT : BEEPS_LONG);

// --- State to the renderer -------------------------------------------------------------------------

function view(item, now, extra) {
  if (!item) return null;
  return {
    remainingMs: remaining(item, now),
    durationMs: item.durationMs,
    paused: item.paused,
    startedAt: item.startedAt,
    ...extra,
  };
}

function state() {
  const now = Date.now();
  return {
    timer: view(timer, now, { ended: Boolean(timer && timer.ended) }),
    pomodoro: view(pomodoro, now, pomodoro && { phase: pomodoro.phase, round: Math.min(pomodoro.focusDone + 1, POMODORO_LONG_EVERY) }),
  };
}

function publish() {
  try {
    send(state());
  } catch {
    // The window may be gone.
  }
}

// --- The tick ---------------------------------------------------------------------------------------

function counting(item) {
  return Boolean(item && !item.paused && !item.ended);
}

// Check for endings (and an ended timer's time to go), then schedule the next tick (only while
// something counts down or waits to go).
function check() {
  clearTimeout(tickTimer);
  tickTimer = null;
  const now = Date.now();
  const ended = [];
  if (timer && timer.ended && timer.removeAt <= now) timer = null;
  if (counting(timer) && timer.endAt <= now) {
    timer.ended = true;
    // From when the ending is noticed (after a sleep too), so its beeps and linger are seen.
    timer.removeAt = now + TIMER_REMOVE_AFTER_MS;
    ended.push({ target: 'timer', beeps: BEEPS_LONG });
  }
  if (counting(pomodoro) && pomodoro.endAt <= now) {
    // Each next phase starts where the last one ended, so a long sleep lands in the right one;
    // only the phase that ended last gets its beeps.
    let endedPhase = pomodoro.phase;
    for (let i = 0; i < MAX_CATCH_UP_PHASES && pomodoro.endAt <= now; i++) {
      const start = pomodoro.endAt;
      endedPhase = pomodoro.phase;
      nextPhase(pomodoro);
      pomodoro.endAt = start + pomodoro.durationMs;
    }
    if (pomodoro.endAt <= now) pomodoro.endAt = now + pomodoro.durationMs;
    ended.push({ target: 'pomodoro', ended: endedPhase, phase: pomodoro.phase, beeps: beepsFor(endedPhase) });
  }
  publish();
  for (const event of ended) {
    try {
      sendEnded(event);
    } catch {
      // The window may be gone.
    }
  }
  schedule(now);
}

function schedule(now = Date.now()) {
  clearTimeout(tickTimer);
  tickTimer = null;
  const running = [timer, pomodoro].filter(counting);
  const lingering = timer && timer.ended ? Math.max(0, timer.removeAt - now) : null;
  if (!running.length && lingering === null) return;
  // The next whole second of the soonest-to-change countdown (at most a second away), or the
  // ended timer's removal, whichever comes first.
  const delays = running.map((item) => {
    const left = item.endAt - now;
    return left <= 0 ? 0 : (left % 1000 || 1000);
  });
  if (lingering !== null) delays.push(lingering);
  tickTimer = setTimeout(check, Math.min(...delays) + TICK_SLACK_MS);
}

// --- Commands ---------------------------------------------------------------------------------------

function pause(item) {
  if (!counting(item)) return;
  item.remainingMs = Math.max(0, item.endAt - Date.now());
  item.paused = true;
}

function resume(item) {
  if (!item || !item.paused || item.ended) return;
  item.endAt = Date.now() + item.remainingMs;
  item.paused = false;
}

function restart(item) {
  if (!item) return;
  item.endAt = Date.now() + item.durationMs;
  item.paused = false;
  item.ended = false;
}

// target 'timer' | 'pomodoro'; action start | pause | resume | stop | restart | dismiss;
// seconds only for starting the timer (1 to 23:59:59). Anything else is ignored.
function command(target, action, seconds) {
  const now = Date.now();
  if (target === 'timer') {
    if (action === 'start') {
      if (timer && !timer.ended) return;
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > TIMER_MAX_SECONDS) return;
      timer = { durationMs: seconds * 1000, endAt: now + seconds * 1000, remainingMs: 0, paused: false, ended: false, startedAt: now };
    } else if (action === 'pause') {
      pause(timer);
    } else if (action === 'resume') {
      resume(timer);
    } else if (action === 'restart') {
      restart(timer);
    } else if (action === 'stop' || (action === 'dismiss' && timer && timer.ended)) {
      timer = null;
    } else {
      return;
    }
  } else if (target === 'pomodoro') {
    if (action === 'start') {
      if (pomodoro) return;
      pomodoro = { phase: 'focus', focusDone: 0, durationMs: POMODORO_FOCUS_MS, endAt: now + POMODORO_FOCUS_MS, remainingMs: 0, paused: false, startedAt: now };
    } else if (action === 'pause') {
      pause(pomodoro);
    } else if (action === 'resume') {
      resume(pomodoro);
    } else if (action === 'restart') {
      restart(pomodoro); // the current phase, from its full length
    } else if (action === 'stop') {
      pomodoro = null;
    } else {
      return;
    }
  } else {
    return;
  }
  publish();
  schedule();
}

// send(state): the state to the renderer; sendEndedEvent({ target, phase? }): an ending.
function init(sendState, sendEndedEvent) {
  send = sendState;
  sendEnded = sendEndedEvent;
}

// After sleep or unlock: catch up at once instead of on the next tick.
function checkNow() {
  if (counting(timer) || counting(pomodoro)) check();
}

function stop() {
  clearTimeout(tickTimer);
  tickTimer = null;
}

module.exports = { TIMER_MAX_SECONDS, init, command, state, checkNow, stop };
