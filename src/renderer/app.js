const COLLAPSE_DELAY_MS = 300;
// Shrink (200ms) + margin, in case transitionend never fires.
const RELEASE_FALLBACK_MS = 300;

const stage = document.getElementById('stage');
const body = document.getElementById('body');
const dockH = document.getElementById('dock-h');
const surface = document.getElementById('surface');
const hitArea = document.getElementById('hit-area');
const mascotHit = document.getElementById('mascot-hit');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let collapseTimer = null;
let releaseTimer = null;
let awaitingRelease = false;

function isExpanded() {
  return stage.classList.contains('expanded');
}

function cancelPending() {
  clearTimeout(collapseTimer);
  clearTimeout(releaseTimer);
  collapseTimer = releaseTimer = null;
  awaitingRelease = false;
}

function expand() {
  if (dragState?.active || settling || menuOpen) return;
  stage.classList.remove('morph-in');
  cancelPending();
  clearTimeout(settleTimer);
  window.xeni.setInteractive(true);
  if (!isExpanded()) onMascotStateChange(true);
  stage.classList.add('expanded');
}

function collapse() {
  onMascotStateChange(false);
  stage.classList.remove('expanded');
  awaitingRelease = true;
  if (reducedMotion.matches) {
    release();
  } else {
    releaseTimer = setTimeout(release, RELEASE_FALLBACK_MS);
  }
}

// Click-through goes back on only once the shape has fully collapsed.
function release() {
  if (!awaitingRelease) return;
  cancelPending();
  goClickThrough();
}

// Not while something still needs the mouse: the open panel, a drag, the menu, or the cursor
// resting on the collapsed shape (clicks and right-drags there must land on Xeni).
function goClickThrough() {
  if (isExpanded() || dragState || menuOpen || hoveringShape) return;
  window.xeni.setInteractive(false);
}

// Docked at the bottom, the circle never expands; a click sends it home to the notch.
function isBottomDocked() {
  return stage.classList.contains('mode-circle') && stage.dataset.edge === 'bottom';
}

// Only hovering the mascot opens the panel: in the notch that is the mascot inside the pill
// (hovering the island does nothing), docked it is the whole circle. Docked at the bottom it
// never opens. Anywhere on the collapsed shape, the window becomes clickable.
let hoveringShape = false;

hitArea.addEventListener('mouseenter', () => {
  hoveringShape = true;
  window.xeni.setInteractive(true);
  if (stage.classList.contains('mode-circle') && !isBottomDocked() && !suppressHover) expand();
});

hitArea.addEventListener('mouseleave', () => {
  hoveringShape = false;
  goClickThrough();
});

mascotHit.addEventListener('mouseenter', () => {
  if (!suppressHover) expand();
});

surface.addEventListener('mouseenter', expand);

surface.addEventListener('mouseleave', () => {
  if (!isExpanded() || dragState || locked) return;
  cancelPending();
  collapseTimer = setTimeout(collapse, COLLAPSE_DELAY_MS);
});

// The notch collapses via the body piece, the docked panel via the horizontal dock bar.
for (const piece of [body, dockH]) {
  piece.addEventListener('transitionend', (event) => {
    if (event.propertyName === 'transform') release();
  });
}

// --- Layout from main ----------------------------------------------------------------
// panelLeft/Top: the panel box in window coords; cx/cy: the circle centre inside it.

const SETTLE_MS = 360; // longest settle animation (squash 320ms) + margin
const SETTLE_FALLBACK_MS = 1500; // if main never answers a drag end

const layout = { panelLeft: 12, panelTop: 0, cx: 286, cy: 22 };
let settling = false;
let settleTimer = null;
let suppressHover = false;

function setPanel(left, top) {
  layout.panelLeft = left;
  layout.panelTop = top;
  stage.style.setProperty('--panel-left', `${left}px`);
  stage.style.setProperty('--panel-top', `${top}px`);
  eyeCenter = null;
}

function setCircle(cx, cy) {
  layout.cx = cx;
  layout.cy = cy;
  stage.style.setProperty('--cx', `${cx}px`);
  stage.style.setProperty('--cy', `${cy}px`);
}

function setMode(mode) {
  stage.classList.toggle('mode-notch', mode === 'notch');
  stage.classList.toggle('mode-circle', mode === 'circle');
}

// Docked left/right: the transposed (vertical) panel, flat on the screen-edge side. Docked
// top with the circle in the panel's right half: the top panel mirrored, so the islands
// extend toward the centre.
function setMirrored(next) {
  stage.classList.toggle('mirrored', next.mode === 'circle' && next.edge === 'top' && next.cx > 286);
  stage.classList.toggle('vertical', Boolean(next.vertical));
  stage.classList.toggle('flat-left', next.flat === 'left');
  stage.classList.toggle('flat-right', next.flat === 'right');
}

// Apply style changes as a jump: no transitions, flushed before transitions come back.
function instantly(apply) {
  stage.classList.add('instant');
  apply();
  void stage.offsetWidth;
  stage.classList.remove('instant');
}

// Lay out for a view from main, as a jump. When settling into the notch, start as the circle
// at the pill's centre; morphIntoNotch() then grows it into the pill.
function applyLayout(next) {
  const intoNotch = next.settle === 'notch';
  instantly(() => {
    setPanel(next.panelLeft, next.panelTop);
    setCircle(next.cx, next.cy);
    setMode(intoNotch ? 'circle' : next.mode);
    setMirrored(next);
    stage.dataset.edge = intoNotch ? 'none' : next.edge || 'none';
  });
}

// The settle animation after a drop or return home, once the window has its final bounds.
function runSettle(next) {
  if (next.settle === 'notch') {
    morphIntoNotch();
    settleDone();
  } else if (next.settle === 'dock') {
    squash();
    settleDone();
  }
}

// Circle -> notch pill in three stages (timed in styles.css under .morph-in): the background
// grows into the pill, the mascot follows from ~70% of that, then the island fades and grows in.
const MORPH_IN_MS = 560;
let morphTimer = null;

function morphIntoNotch() {
  onMascotStateChange(false);
  stage.classList.add('morph-in');
  setMode('notch');
  clearTimeout(morphTimer);
  morphTimer = setTimeout(() => stage.classList.remove('morph-in'), MORPH_IN_MS);
}

// Resize handshake with main (see applyLayout in main). While the window changes size the
// content is hidden, so no frame can show the page laid out for the wrong bounds.
const SWAP_FALLBACK_MS = 80;
let swap = null; // { id, next, boundsApplied, resized, timer }

function handleLayout(next) {
  if (!next) return;
  if (!next.swap) {
    applyLayout(next);
    runSettle(next);
    return;
  }
  finishSwap(); // an older swap can't be left hidden
  document.documentElement.classList.add('swapping');
  applyLayout(next);
  swap = {
    id: next.id,
    next,
    boundsApplied: false,
    resized: !next.resize, // a move without a resize fires no resize event
    timer: setTimeout(finishSwap, SWAP_FALLBACK_MS),
  };
  afterFrame(() => {
    if (swap?.id === next.id) window.xeni.layoutReady(next.id);
  });
}

function afterFrame(callback) {
  requestAnimationFrame(callback);
}

function maybeFinishSwap() {
  if (!swap || !swap.boundsApplied || !swap.resized) return;
  const { id } = swap;
  afterFrame(() => {
    if (swap?.id === id) finishSwap();
  });
}

function finishSwap() {
  if (!swap) return;
  const { next, timer } = swap;
  swap = null;
  clearTimeout(timer);
  document.documentElement.classList.remove('swapping');
  runSettle(next);
}

window.xeni.onBoundsApplied((id) => {
  if (swap?.id !== id) return;
  swap.boundsApplied = true;
  maybeFinishSwap();
});

window.addEventListener('resize', () => {
  if (!swap) return;
  swap.resized = true;
  maybeFinishSwap();
});

function squash() {
  if (reducedMotion.matches) return;
  stage.classList.remove('squash');
  void stage.offsetWidth; // restart the animation
  stage.classList.add('squash');
}

stage.addEventListener('animationend', (event) => {
  if (event.target === stage) stage.classList.remove('squash');
});

// After a drop: ignore hover until the cursor has left the shape, so the panel doesn't pop
// open under a cursor that is still resting where it let go, then go back to click-through.
function settleDone() {
  clearTimeout(settleTimer);
  settling = false;
  suppressHover = true;
  document.addEventListener('mousemove', clearHoverSuppression);
  settleTimer = setTimeout(goClickThrough, SETTLE_MS);
  resetIdleMotion();
}

function clearHoverSuppression(event) {
  if (hitArea.contains(event.target)) return;
  suppressHover = false;
  document.removeEventListener('mousemove', clearHoverSuppression);
}

window.xeni.onLayout(handleLayout);
window.xeni.getLayout().then((initial) => {
  if (initial) applyLayout(initial);
  requestAnimationFrame(() => window.xeni.ready());
});

// --- Drag and context menu ------------------------------------------------------------
// Left button: press on the mascot and move > 5px to drag. Released without moving: on the
// bottom-docked circle, sends it home to the notch; on the open panel's mascot, toggles the lock.
// Right button: press anywhere on the shape and move > 5px to drag; release on the mascot
// without moving to open the context menu. The collapsed docked circle counts as the mascot.
// During a drag the renderer sends the cursor's screen position from pointermove (pointer
// capture keeps them coming outside the window) and main moves the window. Nothing else runs:
// no transitions besides the lift and glow, no idle motion, no other IPC.

const DRAG_THRESHOLD_PX = 5;

// Pointer screen coordinates can be fractional on scaled displays; main needs whole pixels.
// `|| 0` turns Math.round's -0 (from values in (-0.5, 0)) into 0.
function screenPx(value) {
  return Math.round(value) || 0;
}

let dragState = null; // { pointerId, button, startX, startY, onMascot, active }

function within(rect, event) {
  return (
    event.clientX >= rect.left && event.clientX <= rect.right &&
    event.clientY >= rect.top && event.clientY <= rect.bottom
  );
}

function onMascot(event) {
  const collapsedCircle = stage.classList.contains('mode-circle') && !isExpanded();
  return within((collapsedCircle ? hitArea : mascot).getBoundingClientRect(), event);
}

function onShape(event) {
  return within((isExpanded() ? surface : hitArea).getBoundingClientRect(), event);
}

document.addEventListener('contextmenu', (event) => event.preventDefault());

document.body.addEventListener('pointerdown', (event) => {
  if (menuOpen) {
    if (!menu.contains(event.target)) closeMenu();
    return;
  }
  if (dragState || settling) return;
  const mascotHit = onMascot(event);
  const canStart = (event.button === 0 && mascotHit) || (event.button === 2 && onShape(event));
  if (!canStart) return;
  dragState = {
    pointerId: event.pointerId,
    button: event.button,
    startX: event.clientX,
    startY: event.clientY,
    onMascot: mascotHit,
    active: false,
  };
  // Capture so moves and the release keep arriving even outside the window.
  document.body.setPointerCapture(event.pointerId);
});

document.body.addEventListener('pointermove', (event) => {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  if (dragState.active) {
    window.xeni.dragMove(screenPx(event.screenX), screenPx(event.screenY));
    return;
  }
  const moved = Math.hypot(event.clientX - dragState.startX, event.clientY - dragState.startY);
  if (moved > DRAG_THRESHOLD_PX) startDrag(event);
});

function endPointer(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  const { active, button, onMascot: pressedMascot } = dragState;
  dragState = null;
  if (active) {
    endDrag();
    return;
  }
  if (event.type !== 'pointerup' || !pressedMascot || !onMascot(event)) return;
  if (button === 2) {
    openMenu(event.clientX, event.clientY);
  } else if (button === 0 && isBottomDocked() && !isExpanded()) {
    goHome();
  } else if (button === 0 && isExpanded()) {
    toggleLock();
  }
}

// --- Lock -----------------------------------------------------------------------------
// Left click on the open panel's mascot locks it open (mouse-leave no longer collapses it);
// a second click unlocks and collapses. Never saved: Xeni always starts unlocked.

const UNLOCK_MS = 280; // shackle lifts (120ms), then the badge scales out (160ms)
const UNLOCK_REDUCED_MS = 120; // plain fade

let locked = false;
let unlockTimer = null;

function toggleLock() {
  if (unlockTimer) return; // already unlocking
  if (!locked) {
    locked = true;
    cancelPending();
    stage.classList.add('locked');
    return;
  }
  stage.classList.add('unlocking');
  unlockTimer = setTimeout(() => {
    clearLock();
    collapse();
  }, reducedMotion.matches ? UNLOCK_REDUCED_MS : UNLOCK_MS);
}

function clearLock() {
  clearTimeout(unlockTimer);
  unlockTimer = null;
  locked = false;
  stage.classList.remove('locked', 'unlocking');
}

// Main snaps the circle back to the notch and it stretches into the pill. Nothing animates
// in the window while it travels.
function goHome() {
  stopBlinking();
  stopGlancing();
  settling = true;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settleDone, SETTLE_FALLBACK_MS);
  window.xeni.goHome();
}

document.body.addEventListener('pointerup', endPointer);
document.body.addEventListener('pointercancel', endPointer);
document.body.addEventListener('lostpointercapture', endPointer);

function startDrag(event) {
  dragState.active = true;
  clearLock();
  cancelPending();
  clearTimeout(settleTimer);
  window.xeni.setInteractive(true);
  stopBlinking();
  stopGlancing();
  stopFollowing();
  endMascotAnimation();
  // Jump straight to the circle under the cursor; main then shrinks the window around it.
  instantly(() => {
    stage.classList.remove('expanded');
    setCircle(event.clientX - layout.panelLeft, event.clientY - layout.panelTop);
    setMode('circle');
  });
  stage.classList.add('dragging'); // lift + stronger glow: the only transitions during a drag
  window.xeni.dragStart(screenPx(event.screenX), screenPx(event.screenY));
}

function endDrag() {
  stage.classList.remove('dragging');
  settling = true;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settleDone, SETTLE_FALLBACK_MS);
  window.xeni.dragEnd();
}

// Menu items: add more entries here.
const MENU_ITEMS = [
  { label: 'Quit Xeni', action: () => window.xeni.quit() },
];
const MENU_GAP_PX = 4;

const menu = document.getElementById('menu');
let menuOpen = false;

for (const item of MENU_ITEMS) {
  const row = document.createElement('div');
  row.className = 'menu-item';
  row.setAttribute('role', 'menuitem');
  row.textContent = item.label;
  row.addEventListener('click', () => {
    closeMenu();
    item.action();
  });
  menu.append(row);
}

// The part of the window that is on screen, in window coords.
function visibleArea() {
  const { availLeft, availTop, availWidth, availHeight } = window.screen;
  return {
    left: Math.max(0, availLeft - window.screenX),
    top: Math.max(0, availTop - window.screenY),
    right: Math.min(window.innerWidth, availLeft + availWidth - window.screenX),
    bottom: Math.min(window.innerHeight, availTop + availHeight - window.screenY),
  };
}

// Opens beside the cursor, flipping toward the room there is, and grows from the corner
// nearest the cursor.
function openMenu(x, y) {
  menuOpen = true;
  cancelPending();
  window.xeni.setInteractive(true);
  window.xeni.focus();

  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const area = visibleArea();
  let left = x + MENU_GAP_PX;
  let top = y + MENU_GAP_PX;
  let originX = 'left';
  let originY = 'top';
  if (left + width > area.right) {
    left = x - MENU_GAP_PX - width;
    originX = 'right';
  }
  if (top + height > area.bottom) {
    top = y - MENU_GAP_PX - height;
    originY = 'bottom';
  }
  left = Math.max(area.left, Math.min(left, area.right - width));
  top = Math.max(area.top, Math.min(top, area.bottom - height));

  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.style.transformOrigin = `${originX} ${originY}`;
  void menu.offsetWidth; // start from the closed state at the new spot
  menu.classList.add('open');
}

function closeMenu() {
  if (!menuOpen) return;
  menuOpen = false;
  menu.classList.remove('open');
  goClickThrough();
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeMenu();
});
window.addEventListener('blur', closeMenu);

// --- Mascot ---------------------------------------------------------------------------

const COLLAPSED_SCALE = 0.385; // matches .mascot-wrap's collapsed transform in styles.css
const MASCOT_ANIM_FALLBACK_MS = 400;
const BLINK_MS = 140;
const GLANCE_MS = 600;
const FOLLOW_MAX_PX = 2;
const FOLLOW_RANGE_PX = 80; // cursor distance at which the follow offset maxes out

const mascotWrap = document.getElementById('mascot-wrap');
const mascot = document.getElementById('mascot');
const eyes = document.getElementById('eyes');

let mascotAnimTimer = null;
let blinkTimer = null;
let glanceTimer = null;
let followFrame = 0;
let pointer = null;
let eyeCenter = null;

function onMascotStateChange(expanding) {
  if (!expanding) stopFollowing();
  scheduleGlance();
  if (reducedMotion.matches) return;
  // will-change only while moving, so the mascot re-rasterizes sharp at rest.
  mascotWrap.classList.add('animating');
  clearTimeout(mascotAnimTimer);
  mascotAnimTimer = setTimeout(endMascotAnimation, MASCOT_ANIM_FALLBACK_MS);
}

function endMascotAnimation() {
  clearTimeout(mascotAnimTimer);
  mascotAnimTimer = null;
  mascotWrap.classList.remove('animating');
}

mascotWrap.addEventListener('transitionend', (event) => {
  if (event.target === mascotWrap && event.propertyName === 'transform') endMascotAnimation();
});

function idleMotionAllowed() {
  return !document.hidden && !reducedMotion.matches;
}

// Blink: one-shot at a random 3-7s interval.
function stopBlinking() {
  clearTimeout(blinkTimer);
  blinkTimer = null;
  mascot.classList.remove('blink');
}

function scheduleBlink() {
  stopBlinking();
  if (!idleMotionAllowed()) return;
  blinkTimer = setTimeout(() => {
    mascot.classList.add('blink');
    blinkTimer = setTimeout(scheduleBlink, BLINK_MS);
  }, 3000 + Math.random() * 4000);
}

// Idle glance: every 6-12s while collapsed, eyes shift 1-2 screen px sideways for 600ms.
function stopGlancing() {
  clearTimeout(glanceTimer);
  glanceTimer = null;
  eyes.style.removeProperty('--glance-x');
}

function scheduleGlance() {
  stopGlancing();
  if (!idleMotionAllowed()) return;
  glanceTimer = setTimeout(() => {
    if (isExpanded()) return scheduleGlance(); // cursor follow covers the expanded state
    const px = (1 + Math.random()) * (Math.random() < 0.5 ? -1 : 1);
    // SVG units shrink with the mascot, so convert screen px to collapsed-scale units.
    eyes.style.setProperty('--glance-x', `${(px / COLLAPSED_SCALE).toFixed(2)}px`);
    glanceTimer = setTimeout(scheduleGlance, GLANCE_MS);
  }, 6000 + Math.random() * 6000);
}

// Cursor follow while expanded: at most one update per frame, only while the mouse moves.
function stopFollowing() {
  cancelAnimationFrame(followFrame);
  followFrame = 0;
  pointer = null;
  eyes.style.removeProperty('--follow-x');
  eyes.style.removeProperty('--follow-y');
}

function followOffset(delta) {
  return Math.max(-1, Math.min(1, delta / FOLLOW_RANGE_PX)) * FOLLOW_MAX_PX;
}

function updateFollow() {
  followFrame = 0;
  if (!pointer || !isExpanded()) return;
  if (!eyeCenter) {
    // Untransformed layout position = the mascot's expanded rest spot; reset on layout change.
    const rect = surface.getBoundingClientRect();
    eyeCenter = {
      x: rect.left + mascotWrap.offsetLeft + mascotWrap.offsetWidth * (37 / 72),
      y: rect.top + mascotWrap.offsetTop + mascotWrap.offsetHeight * (42 / 72),
    };
  }
  eyes.style.setProperty('--follow-x', `${followOffset(pointer.x - eyeCenter.x).toFixed(2)}px`);
  eyes.style.setProperty('--follow-y', `${followOffset(pointer.y - eyeCenter.y).toFixed(2)}px`);
}

surface.addEventListener('mousemove', (event) => {
  if (!isExpanded() || reducedMotion.matches) return;
  pointer = { x: event.clientX, y: event.clientY };
  if (!followFrame) followFrame = requestAnimationFrame(updateFollow);
});

function resetIdleMotion() {
  scheduleBlink();
  scheduleGlance();
  if (reducedMotion.matches) stopFollowing();
}

document.addEventListener('visibilitychange', resetIdleMotion);
reducedMotion.addEventListener('change', resetIdleMotion);
resetIdleMotion();
