// The notch island's circle slot (#ni-circle) as a small carousel: it can hold the shelf count,
// the timer and the pomodoro, shown one at a time inside the fixed circle (it never changes
// size). With two or more, the mouse wheel or a trackpad swipe over the circle cycles through
// them (in that order) with a short vertical slide, and tiny dots beside it show which one is
// shown. By default the most recently started item is shown; after a scroll it stays where it was
// left, until that item goes away (then the next one slides in).
// An item can show an alert ring (setCircleAlert): it is part of that item's own slide, so it
// is clipped to the circle, never paints over another item or the dots, and slides with it.
// Loaded after app.js (stage, reducedMotion, islandPill via the DOM); used by shelf.js and
// timers.js through setCircleItem, setCircleAlert, showCircleItem and onCircleClick.
//
// No timers: the slide is a CSS transition, and the wheel is throttled with timestamps.

const CIRCLE_ORDER = ['shelf', 'timer', 'pomodoro'];
const CIRCLE_GESTURE_GAP_MS = 200; // wheel events closer than this belong to one swipe
const CIRCLE_WHEEL_STEP_PX = 30; // how far a swipe must go to move one item

const niCircle = document.getElementById('ni-circle');
const niCircleHost = document.getElementById('ni-circle-content');
const niPill = document.querySelector('.island-pill');

const circleItems = new Map(); // id -> { wrap, host, content, startedAt, offset }
let circleCurrent = null; // the id shown
let circlePinned = false; // the user scrolled: keep showing what they chose
const circleClickHandlers = [];

// The position dots beside the circle (in the gap before the media part).
const circleDots = document.createElement('div');
circleDots.className = 'ni-dots';
niPill.append(circleDots);

function activeCircleIds() {
  return CIRCLE_ORDER.filter((id) => circleItems.has(id));
}

// content: a DOM node, a string (text), or null to remove the item. startedAt (ms): when it
// started; a newer start is shown unless the user has scrolled.
function setCircleItem(id, content, startedAt = Date.now()) {
  if (!CIRCLE_ORDER.includes(id)) return;
  if (content === null || content === undefined || content === '') {
    removeCircleItem(id);
    return;
  }
  let item = circleItems.get(id);
  const node = typeof content === 'string' ? document.createTextNode(content) : content;
  if (!item) {
    // The slide: the item's content, and its own alert ring over it.
    const wrap = document.createElement('div');
    wrap.className = 'ni-circle-item';
    const host = document.createElement('div');
    host.className = 'ni-circle-item-content';
    const ring = document.createElement('div');
    ring.className = 'ni-alert-ring';
    wrap.append(host, ring);
    item = { wrap, host, content: null, startedAt, offset: null };
    circleItems.set(id, item);
    niCircleHost.append(wrap);
    if (!circlePinned || circleCurrent === null) circleCurrent = id;
  } else if (startedAt > item.startedAt) {
    item.startedAt = startedAt;
    if (!circlePinned) circleCurrent = id;
  }
  if (typeof content === 'string') {
    if (item.host.textContent !== content) item.host.replaceChildren(node);
  } else if (item.content !== content) {
    item.host.replaceChildren(node);
  }
  item.content = typeof content === 'string' ? null : content;
  renderCircle();
}

function removeCircleItem(id) {
  const item = circleItems.get(id);
  if (!item) return;
  const before = activeCircleIds();
  circleItems.delete(id);
  if (circleCurrent === id) {
    // The next one after it (wrapping), as it was ordered.
    const remaining = activeCircleIds();
    if (!remaining.length) {
      circleCurrent = null;
      circlePinned = false;
    } else {
      const at = before.indexOf(id);
      circleCurrent = before.slice(at + 1).concat(before.slice(0, at)).find((other) => circleItems.has(other)) || remaining[0];
    }
  }
  // It slides out upward (the next one comes in from below), then goes.
  const leaving = item.wrap;
  const instant = reducedMotion.matches || item.offset !== 0;
  if (instant) {
    leaving.remove();
  } else {
    leaving.style.transform = 'translateY(-100%)';
    leaving.addEventListener('transitionend', () => leaving.remove(), { once: true });
    leaving.addEventListener('transitioncancel', () => leaving.remove(), { once: true });
  }
  renderCircle();
}

// Every item at its place relative to the shown one (cyclically, nearest way round); one that
// would jump more than one place moves without a transition, so nothing crosses the circle.
function renderCircle() {
  const ids = activeCircleIds();
  const count = ids.length;
  const current = Math.max(0, ids.indexOf(circleCurrent));
  ids.forEach((id, index) => {
    const item = circleItems.get(id);
    let offset = index - current;
    if (count > 2) {
      offset = ((offset % count) + count) % count;
      if (offset > count / 2) offset -= count;
    }
    const jump = item.offset === null || Math.abs(offset - item.offset) > 1;
    item.wrap.classList.toggle('instant', jump);
    if (jump) void item.wrap.offsetWidth;
    item.wrap.style.transform = `translateY(${offset * 100}%)`;
    if (jump) {
      void item.wrap.offsetWidth;
      item.wrap.classList.remove('instant');
    }
    item.offset = offset;
  });
  const on = count > 0;
  niCircle.classList.toggle('circle-on', on);
  niPill.classList.toggle('circle-on', on);
  // Position dots: only with two or more.
  if (count >= 2) {
    circleDots.replaceChildren(
      ...ids.map((id) => {
        const dot = document.createElement('span');
        dot.className = id === circleCurrent ? 'ni-dot current' : 'ni-dot';
        return dot;
      }),
    );
    circleDots.hidden = false;
  } else {
    circleDots.replaceChildren();
    circleDots.hidden = true;
  }
}

// Show a given item (e.g. a timer that just ended), unless it isn't there.
function showCircleItem(id) {
  if (!circleItems.has(id) || circleCurrent === id) return;
  circleCurrent = id;
  renderCircle();
}

function cycleCircle(direction) {
  const ids = activeCircleIds();
  if (ids.length < 2) return;
  const at = Math.max(0, ids.indexOf(circleCurrent));
  circleCurrent = ids[(at + direction + ids.length) % ids.length];
  circlePinned = true;
  renderCircle();
}

// Wheel over the circle: only cycles (never reaches the media part, the panel or a dot grid).
// One swipe (events less than CIRCLE_GESTURE_GAP_MS apart) moves one item.
const circleWheel = { lastAt: -Infinity, total: 0, moved: false };

niCircle.addEventListener('wheel', (event) => {
  event.preventDefault();
  event.stopPropagation();
  const now = performance.now();
  if (now - circleWheel.lastAt > CIRCLE_GESTURE_GAP_MS) {
    circleWheel.total = 0;
    circleWheel.moved = false;
  }
  circleWheel.lastAt = now;
  if (circleWheel.moved) return;
  const delta = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * 33 : event.deltaY;
  circleWheel.total += delta;
  if (Math.abs(circleWheel.total) >= CIRCLE_WHEEL_STEP_PX) {
    circleWheel.moved = true;
    cycleCircle(circleWheel.total > 0 ? 1 : -1);
  }
}, { passive: false });

// An item's alert ring: 'pulse' (three pulses, then gone: a pomodoro phase ended), 'hold'
// (pulses, then stays lit: the timer ended, until it goes), or null. It goes with its item.
function setCircleAlert(id, mode) {
  const item = circleItems.get(id);
  if (!item) return;
  item.wrap.classList.remove('alert-pulse', 'alert-hold');
  if (!mode) return;
  void item.wrap.offsetWidth; // restart the pulse
  item.wrap.classList.add(mode === 'hold' ? 'alert-hold' : 'alert-pulse');
}

// Whether an item's ring is lit or pulsing right now.
function circleAlertOf(id) {
  const item = circleItems.get(id);
  if (!item) return null;
  return item.wrap.classList.contains('alert-hold') ? 'hold' : item.wrap.classList.contains('alert-pulse') ? 'pulse' : null;
}

// A pulse ends by itself: its ring is cleared once the animation is over.
niCircleHost.addEventListener('animationend', (event) => {
  if (event.animationName !== 'ni-alert') return;
  const wrap = event.target.closest('.ni-circle-item');
  if (wrap && wrap.classList.contains('alert-pulse')) wrap.classList.remove('alert-pulse');
});

function onCircleClick(handler) {
  circleClickHandlers.push(handler);
}

niCircle.addEventListener('click', (event) => {
  if (event.button !== 0) return;
  for (const handler of circleClickHandlers) handler();
});

renderCircle();
console.log('[TEMP-DIAG] circle.js loaded'); // TEMP-DIAG
