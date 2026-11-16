const G = window.XENI_GEOMETRY;

const COLLAPSE_DELAY_MS = 300;

const viewport = document.getElementById('viewport');
const stage = document.getElementById('stage');
const surface = document.getElementById('surface');
const hitArea = document.getElementById('hit-area');
const mascotHit = document.getElementById('mascot-hit');
const mascotWrap = document.getElementById('mascot-wrap');
const mascot = document.getElementById('mascot');
// The skin's eyes group (skins.js swaps the mascot SVG's contents; rebindMascotParts finds it again).
let eyes = document.getElementById('eyes');
const menu = document.getElementById('menu');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// --- Geometry (from src/shared/geometry.js) ----------------------------------------------
// Design units = CSS px at scale 1. Everything is written to CSS custom properties on #stage,
// so the stylesheet holds no geometry numbers of its own.

const MASCOT_SMALL = G.mascotSize * G.mascotScale; // collapsed mascot size
const PILL_LEFT = (G.panelWidth - G.pillWidth) / 2;
const PILL_ISLAND = (() => {
  const x = Math.round(PILL_LEFT + G.mascotPillInset + MASCOT_SMALL + G.pillIslandGap);
  const h = G.pillIslandHeight;
  return { x, y: (G.pillHeight - h) / 2, w: PILL_LEFT + G.pillWidth - G.pillIslandEndInset - x, h };
})();
// The mascot art is drawn in a 72-unit viewBox; eye offsets are in those units.
const ART_UNITS_PER_PX = 72 / G.mascotSize;

const px = (value) => `${value}px`;

function setStaticGeometry() {
  const vars = {
    '--r': G.radius,
    '--pill-w': G.pillWidth,
    '--pill-h': G.pillHeight,
    '--pill-left': PILL_LEFT,
    '--mascot-size': G.mascotSize,
    '--mascot-scale': G.mascotScale,
    '--mascot-pill-inset': G.mascotPillInset,
    '--island-r': G.islandRadius,
    '--pi-x': PILL_ISLAND.x,
    '--pi-y': PILL_ISLAND.y,
    '--pi-w': PILL_ISLAND.w,
    '--pi-h': PILL_ISLAND.h,
    '--pi-end': G.pillIslandEndInset, // from the pill-island's right end to the pill's
    // Gap between the pill-island's circle and media parts: the same as its vertical padding.
    '--ni-gap': PILL_ISLAND.y,
  };
  for (const [name, value] of Object.entries(vars)) stage.style.setProperty(name, value);
}

// Panel, mascot and island layout for the horizontal panel (mascot left, or right when
// mirrored) or the vertical side-dock panel (mascot on top, islands stacked below).
function panelGeometry(vertical, mirrored) {
  const pad = G.islandPadding;
  if (vertical) {
    const w = G.panelHeight;
    const h = G.panelWidth;
    const mascotPos = { left: (w - G.mascotSize) / 2, top: G.mascotInset };
    const top = mascotPos.top + G.mascotSize + G.islandGapAfterMascot;
    const iw = w - 2 * pad;
    const ih = (h - pad - top - G.islandGap) / 2;
    return { w, h, mascotPos, iw, ih, islands: [{ x: pad, y: top }, { x: pad, y: top + ih + G.islandGap }] };
  }
  const w = G.panelWidth;
  const h = G.panelHeight;
  const mascotPos = { left: mirrored ? w - G.mascotInset - G.mascotSize : G.mascotInset, top: (h - G.mascotSize) / 2 };
  const iw = (w - G.mascotInset - G.mascotSize - G.islandGapAfterMascot - pad - G.islandGap) / 2;
  const ih = h - 2 * pad;
  const near = mirrored ? mascotPos.left - G.islandGapAfterMascot - iw : mascotPos.left + G.mascotSize + G.islandGapAfterMascot;
  const far = mirrored ? pad : near + iw + G.islandGap;
  return { w, h, mascotPos, iw, ih, islands: [{ x: near, y: pad }, { x: far, y: pad }] };
}

// The current layout from main: the panel box in the window and the circle centre in it
// (design units), the content scale, and whether the menu has its enlarged bottom window.
const layout = { panelLeft: 0, panelTop: 0, cx: 0, cy: 0, scale: 1, menuSpace: false };

function setCircle(cx, cy) {
  layout.cx = cx;
  layout.cy = cy;
  stage.style.setProperty('--cx', px(cx));
  stage.style.setProperty('--cy', px(cy));
}

// Docked left/right: the vertical panel, flat on the screen-edge side. Docked top with the
// circle in the panel's right half: the top panel mirrored, so the islands extend toward the
// centre.
// The Settings panel's view from main ({ w, h } in design units), or null for every other one.
function settingsSizeOf(next) {
  const s = next && next.settings;
  return s && typeof s === 'object' && Number.isFinite(s.w) && Number.isFinite(s.h) && s.w >= G.panelWidth && s.h >= G.panelHeight ? s : null;
}

// The Settings panel (settings/panel.js): its size, the mascot at the panel's top-left, and the
// expanded islands where they would be on the normal panel, centred (settings.css hides them).
function settingsGeometry(size) {
  const normal = panelGeometry(false, false);
  const shift = (size.w - G.panelWidth) / 2;
  return {
    w: size.w,
    h: size.h,
    mascotPos: { left: G.mascotInset, top: G.mascotInset },
    iw: normal.iw,
    ih: normal.ih,
    islands: normal.islands.map((island) => ({ x: island.x + shift, y: island.y })),
  };
}

function setGeometry(next) {
  const vertical = Boolean(next.vertical);
  const mirrored = next.mode === 'circle' && next.edge === 'top' && next.cx > G.panelWidth / 2;
  const settingsSize = settingsSizeOf(next);
  const g = settingsSize ? settingsGeometry(settingsSize) : panelGeometry(vertical, mirrored);
  // The collapsed pill hangs from the panel's top centre: on the wider Settings panel it moves
  // by half the extra width, so on screen it stays exactly where it is.
  const pillShift = settingsSize ? (settingsSize.w - G.panelWidth) / 2 : 0;
  stage.classList.toggle('settings-layout', Boolean(settingsSize));
  layout.panelLeft = next.panelLeft;
  layout.panelTop = next.panelTop;
  layout.scale = next.scale || 1;
  layout.menuSpace = Boolean(next.menuSpace);
  const vars = {
    '--panel-left': px(next.panelLeft),
    '--panel-top': px(next.panelTop),
    '--pw': g.w,
    '--ph': g.h,
    '--mascot-left': px(g.mascotPos.left),
    '--mascot-top': px(g.mascotPos.top),
    '--i1-x': g.islands[0].x,
    '--i1-y': g.islands[0].y,
    '--i2-x': g.islands[1].x,
    '--i2-y': g.islands[1].y,
    '--i-w': g.iw,
    '--i-h': g.ih,
    '--pill-left': PILL_LEFT + pillShift,
    '--pi-x': PILL_ISLAND.x + pillShift,
  };
  for (const [name, value] of Object.entries(vars)) stage.style.setProperty(name, value);
  setCircle(next.cx, next.cy);
  viewport.style.setProperty('--ui-scale', layout.scale);
  stage.classList.toggle('flat-left', next.flat === 'left');
  stage.classList.toggle('flat-right', next.flat === 'right');
  eyeCenter = null;
}

setStaticGeometry();

// --- Wheel and trackpad swipes ------------------------------------------------------------------
// One swipe = one step, for a mouse wheel (a notch is ~100 px at once) and a precision trackpad
// (many small deltas, then inertia) alike. createSwipe is used by the mascot's zip toggle, the
// circle carousel (circle.js) and the long island (system.js); the picker columns (timers.js)
// scroll continuously and only share wheelDeltaPx and SWIPE_END_MS.
//   - deltas are in px (lines x WHEEL_LINE_PX, pages x WHEEL_PAGE_PX); tiny jitter is ignored
//   - a swipe's deltas add up, and it steps once they pass SWIPE_STEP_PX
//   - after its step, the rest of the swipe (its inertia too) is ignored, until a new swipe
//     starts: the events stop for SWIPE_END_MS, or the deltas grow clearly again after decaying
//     (a new swipe during the old one's inertia), or they reverse with force
// Nothing here waits for an animation: a carousel just goes to its latest target (its CSS
// transition retargets), so the last swipe always wins.
const WHEEL_LINE_PX = 33;
const WHEEL_PAGE_PX = 400;
const SWIPE_STEP_PX = 40;
const SWIPE_END_MS = 120;
const SWIPE_JITTER_PX = 1.5;
const SWIPE_REVERSE_PX = 6; // an opposite delta this big after a step starts a new swipe
const SWIPE_REGROW_RATIO = 2.5; // a delta this many times the decayed low starts a new swipe
const SWIPE_REGROW_MIN_PX = 8;
const SWIPE_DECAYED = 0.5; // inertia counts as decaying below this share of the swipe's peak

function wheelDeltaPx(event) {
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? WHEEL_LINE_PX : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? WHEEL_PAGE_PX : 1;
  return event.deltaY * unit;
}

// A wheel handler that calls onStep(direction) once per swipe (direction 1: down, -1: up).
function createSwipe(onStep) {
  const swipe = { lastAt: -Infinity, direction: 0, total: 0, stepped: false, peak: 0, low: Infinity };
  const begin = (direction) => {
    swipe.direction = direction;
    swipe.total = 0;
    swipe.stepped = false;
    swipe.peak = 0;
    swipe.low = Infinity;
  };
  return (event) => {
    const delta = wheelDeltaPx(event);
    const size = Math.abs(delta);
    const now = event.timeStamp;
    if (now - swipe.lastAt > SWIPE_END_MS) begin(0);
    swipe.lastAt = now;
    if (size < SWIPE_JITTER_PX) return;
    const direction = Math.sign(delta);
    if (swipe.stepped) {
      const reversed = direction !== swipe.direction && size >= SWIPE_REVERSE_PX;
      const regrown =
        direction === swipe.direction &&
        swipe.low < swipe.peak * SWIPE_DECAYED &&
        size >= SWIPE_REGROW_MIN_PX &&
        size >= swipe.low * SWIPE_REGROW_RATIO;
      if (!reversed && !regrown) {
        // Still this swipe (or its inertia): follow how it fades, and ignore it.
        if (direction === swipe.direction) {
          if (size > swipe.peak) {
            swipe.peak = size;
            swipe.low = size;
          } else {
            swipe.low = Math.min(swipe.low, size);
          }
        }
        return;
      }
      begin(direction);
    } else if (direction !== swipe.direction) {
      begin(direction); // turned around before stepping: count from here
    }
    swipe.total += size;
    swipe.peak = Math.max(swipe.peak, size);
    if (swipe.total < SWIPE_STEP_PX) return;
    swipe.stepped = true;
    swipe.low = size;
    onStep(direction);
  };
}

// --- Notch island slots --------------------------------------------------------------------
// The collapsed pill's island is split into a circle slot (#ni-circle: the shelf count, timer
// and pomodoro, run by circle.js) and a media slot (#ni-media, run by media.js through the
// functions below), whose left and right halves (#ni-media-left, #ni-media-right) take the
// media gestures. The media slot is also the long island's carousel: the media view and the
// system line (system.js).

const niMediaContent = document.getElementById('ni-media-content');
const niMediaPart = document.getElementById('ni-media');
const niCirclePart = document.getElementById('ni-circle');

// content: a DOM node, a string (shown as text, never parsed as HTML), or null to clear.
function setSlotContent(container, content) {
  if (content === null || content === undefined || content === '') {
    container.replaceChildren();
  } else {
    container.replaceChildren(typeof content === 'string' ? document.createTextNode(content) : content);
  }
}

function setMediaContent(content) {
  setSlotContent(niMediaContent, content);
}

function clearMediaContent() {
  setSlotContent(niMediaContent, null);
}

// --- Expand / collapse -------------------------------------------------------------------

let collapseTimer = null;
// The zip name prompt (zip.js) owns the notch, from its drop until it is done: the panel doesn't
// open and Xeni can't be moved meanwhile.
let islandPromptHeld = false;

function isExpanded() {
  return stage.classList.contains('expanded');
}

function isCircle() {
  return stage.classList.contains('mode-circle');
}

// Docked at the bottom, the circle never expands; a click sends it home to the notch.
function isBottomDocked() {
  return isCircle() && stage.dataset.edge === 'bottom';
}

// The pending collapse is part of the state main gates its raises on (see reportUiState).
function cancelCollapse() {
  clearTimeout(collapseTimer);
  collapseTimer = null;
  reportUiState();
}

function scheduleCollapse() {
  cancelCollapse();
  collapseTimer = setTimeout(collapse, COLLAPSE_DELAY_MS);
  reportUiState();
}

function expand() {
  // Safety net: the zip flow's guard is checked first (zip.js zipSafetyCheck resets a stale flow
  // or a guard with no flow, so the panel opens).
  if (islandPromptHeld) {
    if (typeof zipSafetyCheck === 'function') zipSafetyCheck('hover');
    else islandPromptHeld = false;
  }
  if (dragState?.active || settling || menuOpen || islandPromptHeld) return;
  // The Settings panel opens and closes the panel itself (settings/panel.js): no hover meanwhile.
  if (typeof settingsExpandBlocked === 'function' && settingsExpandBlocked()) return;
  // A snippet's input prompt has the island (snippet-prompt.js), as the zip prompt does.
  if (typeof snippetPromptActive === 'function' && snippetPromptActive()) return;
  cancelCollapse();
  endNotchIntro();
  if (isExpanded()) return;
  onMascotStateChange(true);
  markShapeAnimating();
  startShapeAnimation('expand');
  stage.classList.add('expanded');
  reportUiState();
  launcherPanelShown(); // launcher.js: island 1 starts on the home layer
}

// Hover previews and the reminders' 1 s countdown must not survive the panel closing (their
// mouseleave may never come). Both live in files loaded after this one.
function clearTransientViews() {
  if (typeof hideFeaturePreview === 'function') hideFeaturePreview();
  if (window.XeniReminders && typeof window.XeniReminders.hideCountdown === 'function') window.XeniReminders.hideCountdown();
  if (typeof clearPendingFieldFocus === 'function') clearPendingFieldFocus();
}

function collapse() {
  cancelCollapse();
  forgetMascotSpot();
  if (!isExpanded()) return;
  releaseFieldFocus();
  releaseKeyboard('reminders-editor'); // the reminders editor's own holder (editor-view.js)
  clearTransientViews();
  onMascotStateChange(false);
  markShapeAnimating();
  startShapeAnimation('collapse');
  stage.classList.remove('expanded');
  reportUiState();
}

// The expand/collapse animation in progress, reported to main (it holds off the click-through
// toggle and the topmost re-apply meanwhile). It ends when the shape's transform transition
// ends (the notch body piece, or the docked panel's horizontal bar), or after
// SHAPE_ANIM_MAX_MS at the latest, so a lost transitionend can't block those for good. With
// reduced motion the shape changes instantly: not tracked.
// Stall watchdog: still running SHAPE_ANIM_STALL_MS after it started, force a layout flush
// here and tell main, which forces a repaint (and another one if it is still running later).
const SHAPE_ANIM_MAX_MS = 3000;
const SHAPE_ANIM_STALL_MS = 500;
let shapeAnimation = null; // { name, maxTimer, stallTimer }

function startShapeAnimation(name) {
  endShapeAnimation();
  if (reducedMotion.matches) return;
  shapeAnimation = {
    name,
    maxTimer: setTimeout(endShapeAnimation, SHAPE_ANIM_MAX_MS),
    stallTimer: setTimeout(() => {
      void surface.offsetWidth; // force a layout flush
      window.xeni.animStall();
    }, SHAPE_ANIM_STALL_MS),
  };
  reportUiState();
}

function endShapeAnimation() {
  if (!shapeAnimation) return;
  const { maxTimer, stallTimer } = shapeAnimation;
  clearTimeout(maxTimer);
  clearTimeout(stallTimer);
  shapeAnimation = null;
  reportUiState();
}

for (const piece of [document.getElementById('body'), document.querySelector('.dock-h')]) {
  piece.addEventListener('transitionend', (event) => {
    if (event.target !== piece || event.propertyName !== 'transform') return;
    endShapeAnimation();
  });
  // A transition cut short (a layout, a drag, a reversal) fires only transitioncancel. A reversal
  // starts the new transition first, so only end the tracking when none is still running.
  piece.addEventListener('transitioncancel', (event) => {
    if (event.target !== piece || event.propertyName !== 'transform') return;
    const running = piece.getAnimations().some((a) => a instanceof CSSTransition && a.transitionProperty === 'transform');
    if (!running) endShapeAnimation();
  });
}

// Only hovering the mascot opens the panel: in the notch that is the mascot inside the pill
// (hovering the island does nothing), docked it is the whole circle. Docked at the bottom it
// never opens. Whether the window takes clicks is decided by main from the real cursor.
// Each also asks main to re-check click-through right away, so the window is clickable before
// the user can press (main otherwise polls every 60ms).

// Hover-expand is off while something may be dragged onto Xeni or is being eaten: the left
// button is down (main reports it from anywhere on screen, so this holds before the cursor
// arrives), a button is held, a drag is over Xeni, the mascot is eating, or it has just
// eaten and the cursor hasn't left Xeni since (after a drop: until it has left).
const EAT_HOVER_HOLD_MS = 700;
let leftDown = false;

window.xeni.onLeftButton((down) => {
  leftDown = down;
  if (!down) shelfLeftButtonUp(); // shelf.js: ends a drag over Xeni
});

function hoverExpandBlocked(event) {
  return (
    leftDown ||
    event.buttons !== 0 ||
    shelfDragOver() ||
    mascotEatingNow() ||
    (eatHoverHold && (eatDropped || performance.now() - eatEndedAt < EAT_HOVER_HOLD_MS))
  );
}

function hoverExpand(event) {
  // Every hover checks the zip flow's guard first (a stale one is reset; zip.js).
  if (islandPromptHeld && typeof zipSafetyCheck === 'function') zipSafetyCheck('hover');
  if (!hoverExpandBlocked(event)) expand();
}

hitArea.addEventListener('mouseenter', (event) => {
  window.xeni.pointerIn();
  if (isCircle() && !isBottomDocked() && !suppressHover) {
    hoverUnlessOnStick(event, hitArea, (e) => {
      if (suppressHover) return;
      rememberMascotSpot(hitArea);
      hoverExpand(e);
    });
  }
});

// In the collapsed notch the mascot is the only hover target that opens the panel.
mascotHit.addEventListener('mouseenter', (event) => {
  if (event.target === mascotHit && !suppressHover) {
    hoverUnlessOnStick(event, mascotHit, (e) => {
      if (suppressHover) return;
      rememberMascotSpot(mascotHit);
      hoverExpand(e);
    });
  }
});

// A mic/camera stick the mascot holds (privacy.js) never opens the panel: a hover that starts
// on one waits until the cursor moves off it onto the mascot (or gives up when it leaves).
let stickHoverRetry = null; // { element, open } waiting for the cursor to leave a stick

function hoverUnlessOnStick(event, element, open) {
  if (typeof privacyStickAt === 'function' && privacyStickAt(event)) {
    stickHoverRetry = { element, open };
    return;
  }
  stickHoverRetry = null;
  open(event);
}

document.addEventListener('mousemove', (event) => {
  if (!stickHoverRetry) return;
  const { element, open } = stickHoverRetry;
  if (!(event.target instanceof Node) || !element.contains(event.target)) {
    stickHoverRetry = null;
    return;
  }
  if (privacyStickAt(event)) return;
  stickHoverRetry = null;
  open(event);
});

// Hovering the collapsed mascot opens the panel, and the mascot moves away from under the
// cursor (in the notch, island 1's dot grid takes its place). So that the wheel there still
// means the mascot (the zip toggle) rather than zooming the grid, the spot it was at counts as
// the mascot until the cursor leaves it or the panel closes.
let mascotSpot = null; // DOMRect (client px) of the collapsed mascot the cursor rests on

function rememberMascotSpot(element) {
  mascotSpot = element.getBoundingClientRect();
  document.addEventListener('mousemove', onMoveFromMascotSpot);
}

function forgetMascotSpot() {
  mascotSpot = null;
  document.removeEventListener('mousemove', onMoveFromMascotSpot);
}

function onMoveFromMascotSpot(event) {
  if (!mascotSpot || !within(mascotSpot, event)) forgetMascotSpot();
}

// Open panel: entering it again cancels a pending collapse. Collapsed, the surface fires this
// too when the cursor enters the media slot's controls (they take pointer events inside it), and
// that must not open the panel.
surface.addEventListener('mouseenter', () => {
  window.xeni.pointerIn();
  if (isExpanded()) expand();
});

// The cursor left the open panel: from the real mouseleave, or from main's lost-mouseleave
// watchdog below. Both go through here, so the same guards apply.
function onSurfaceLeave() {
  stopFollowing(); // eyes back to centre, locked or not
  if (!isExpanded() || dragState || locked || panelHeld()) return;
  scheduleCollapse();
}

surface.addEventListener('mouseleave', onSurfaceLeave);

// Main saw the cursor away from Xeni for 400 ms (its mouseleave may have been lost): if the
// panel is still open with no collapse pending or running, handle it as a mouseleave. Not while
// a text field inside Xeni has focus, or the context menu (or anything else holding the panel
// open) is.
window.xeni.onCursorOutside(() => {
  if (!isExpanded() || collapseTimer !== null || shapeAnimation?.name === 'collapse') return;
  if (needsKeyboard(document.activeElement) || panelHeld()) return;
  onSurfaceLeave();
});

// --- Holding the panel open --------------------------------------------------------------
// While the context menu is open, or something holds the panel (the projects form and its
// dialogs: holdPanelOpen), mouse-leave and the watchdog don't collapse it. When the last of
// them is done it collapses unless the cursor is really still over it.

const panelHolds = new Set();

function panelHeld() {
  return menuOpen || panelHolds.size > 0;
}

function holdPanelOpen(holder) {
  panelHolds.add(holder);
  cancelCollapse();
}

function releasePanelHold(holder) {
  if (!panelHolds.delete(holder) || panelHeld()) return;
  collapseIfCursorAway();
}

function collapseIfCursorAway() {
  if (!isExpanded() || locked) return;
  window.xeni
    .cursorOverPanel()
    .then((over) => {
      if (!over && isExpanded() && !locked && !panelHeld()) scheduleCollapse();
    })
    .catch(() => {}); // no answer if Xeni quits first (Quit from the menu)
}

// will-change only while a shape animation runs, so nothing holds a layer at rest.
const SHAPE_ANIM_MS = 700; // longer than the longest shape animation, with margin
let shapeAnimTimer = null;

function markShapeAnimating() {
  stage.classList.add('shape-animating');
  clearTimeout(shapeAnimTimer);
  shapeAnimTimer = setTimeout(() => stage.classList.remove('shape-animating'), SHAPE_ANIM_MS);
}

// --- State reported to main ----------------------------------------------------------------
// Main makes the window clickable only while the real cursor is over what Xeni shows; it
// needs to know whether the panel is open, where the menu is, whether a button is held on
// Xeni (a press, drag or shelf pan must stay clickable wherever the cursor goes, or Windows
// drops the mouse capture), and whether a shelf item is being dragged out (shelf.js).

let reportedState = '';

function reportUiState() {
  const open = menuOpen && menu.classList.contains('open');
  const state = {
    expanded: isExpanded(),
    menu: open ? { x: menu.offsetLeft, y: menu.offsetTop, width: menu.offsetWidth, height: menu.offsetHeight } : null,
    pressed: dragState !== null || dotGridPanning(),
    dragOut: shelfDraggingOut() || (typeof snippetsDraggingOut === 'function' && snippetsDraggingOut()),
    animating: shapeAnimation !== null,
    collapsePending: collapseTimer !== null,
  };
  const key = JSON.stringify(state);
  if (key === reportedState) return;
  reportedState = key;
  window.xeni.uiState(state);
}

// Forwarded mouse moves arrive even while the window is click-through: tell main once, so it
// re-checks right away instead of waiting for its next poll.
let pointerReported = false;

document.addEventListener('mousemove', () => {
  if (pointerReported) return;
  pointerReported = true;
  window.xeni.pointerIn();
});

window.xeni.onPointerAway(() => {
  pointerReported = false;
});

// --- Keyboard focus on demand -------------------------------------------------------------
// The window never takes focus on a click. The context menu and any element marked
// data-needs-keyboard ask for it; it is given back (and focus returns to the previous app)
// when the last of them is done.

const keyboardHolders = new Set();

function requestKeyboard(holder) {
  const first = keyboardHolders.size === 0;
  keyboardHolders.add(holder);
  if (first) window.xeni.keyboard(true);
}

function releaseKeyboard(holder) {
  if (!keyboardHolders.delete(holder)) return;
  if (keyboardHolders.size === 0) window.xeni.keyboard(false);
}

const needsKeyboard = (element) => element instanceof Element && element.closest('[data-needs-keyboard]') !== null;

document.addEventListener('focusin', (event) => {
  if (needsKeyboard(event.target)) requestKeyboard('field');
});

document.addEventListener('focusout', (event) => {
  if (needsKeyboard(event.target) && !needsKeyboard(event.relatedTarget)) releaseKeyboard('field');
});

// A press on a text field asks for the keyboard; Windows may grant the window focus only later.
// One pending field and one named handler (never one listener per press): a newer press replaces
// it, and it is dropped when the panel collapses or the field's view closes.
let pendingFocusField = null;

function onWindowFocusForField() {
  const field = pendingFocusField;
  clearPendingFieldFocus();
  if (field && field.isConnected && !field.closest('[hidden]') && isExpanded()) field.focus({ preventScroll: true });
}

function focusFieldWhenWindowFocused(field) {
  if (document.hasFocus()) return;
  pendingFocusField = field;
  window.addEventListener('focus', onWindowFocusForField); // the same function: added once
}

function clearPendingFieldFocus() {
  pendingFocusField = null;
  window.removeEventListener('focus', onWindowFocusForField);
}

function releaseFieldFocus() {
  if (needsKeyboard(document.activeElement)) document.activeElement.blur();
  releaseKeyboard('field');
}

// --- Layout from main ----------------------------------------------------------------

const SETTLE_FALLBACK_MS = 1500; // if main never answers a drag end or return home

let settling = false;
let settleTimer = null;
let suppressHover = false;

function setMode(mode) {
  stage.classList.toggle('mode-notch', mode === 'notch');
  stage.classList.toggle('mode-circle', mode === 'circle');
}

// Apply style changes as a jump: no transitions, flushed before transitions come back.
function instantly(apply) {
  stage.classList.add('instant');
  apply();
  void stage.offsetWidth;
  stage.classList.remove('instant');
}

// End settle-type animations (landing, lock badge) at once, so they can't carry on over a new
// layout or a drag. .instant only stops transitions. Left alone: the mascot's chew (eating)
// ends on its own, and the media slot's wave loops forever (finish() would throw on an
// endless animation); the wave is switched on and off by media.js instead.
function cancelSettleAnimations() {
  endNotchIntro();
  for (const animation of stage.getAnimations({ subtree: true })) {
    if (!(animation instanceof CSSAnimation) || animation.animationName === 'mascot-chew') continue;
    const target = animation.effect && animation.effect.target;
    if (animation.effect.getComputedTiming().iterations === Infinity || (target instanceof Element && niMediaPart.contains(target))) continue;
    animation.finish();
  }
  // The eaten item's flight is one-shot (WAAPI, outside #stage): finish it too, which goes on
  // to the chew as usual.
  if (eatCrumb) eatCrumb.finish();
}

// Lay out for a view from main, as a jump. Arriving in the notch (see the notch intro below)
// it starts as the circle at the pill's centre, with the mascot and the island hidden.
function applyLayout(next) {
  endShapeAnimation(); // the jump below cancels any expand/collapse transition in progress
  cancelSettleAnimations();
  const intro = next.settle === 'notch' && !reducedMotion.matches;
  instantly(() => {
    setGeometry(next);
    setMode(intro ? 'circle' : next.mode);
    stage.dataset.edge = intro ? 'none' : next.edge || 'none';
    if (intro) stage.classList.add('notch-intro');
  });
}

// After moving Xeni, once the window has its final bounds (runSettle is only called then):
// into the notch, the staged notch intro; to a dock (or with reduced motion), the final layout
// fades in where it is, over SETTLE_FADE_MS (opacity only; styles.css .settle-fade reads it as
// --settle-fade-ms). Nothing moves across the window change.
const SETTLE_FADE_MS = 120;
document.documentElement.style.setProperty('--settle-fade-ms', `${SETTLE_FADE_MS}ms`);

function runSettle(next) {
  if (next.settle === 'notch' && stage.classList.contains('notch-intro')) {
    playNotchIntro();
    settleDone();
  } else if (next.settle) {
    fadeInSettled();
    settleDone();
  }
  if (next.menuSpace) placeMenuAboveCircle();
}

// --- Notch intro ---------------------------------------------------------------------------
// Arriving in the notch (dragged there, or the bottom-docked circle clicked home), in stages,
// all inside the final window at the final place:
//   1. background: the shape grows from the circle at the pill's centre into the pill
//   2. mascot:     fades and scales in at its spot in the pill (hidden until then)
//   3. islands:    the pill's island (NI slots) fades in (hidden until then)
// Timings from the original circle -> pill morph. All of them are here; styles.css reads
// them as custom properties (.notch-intro). Hovering, pressing or moving Xeni meanwhile
// finishes it at once (endNotchIntro). Reduced motion: the plain settle fade instead.
const NOTCH_INTRO = {
  background: { ms: 220, ease: 'cubic-bezier(0.4, 0, 0.2, 1)' },
  mascot: { delay: 154, ms: 200, ease: 'cubic-bezier(0.4, 0, 0.2, 1)', fromScale: 0.6 },
  islands: { delay: 354, ms: 180, ease: 'ease-out' },
};

for (const [name, value] of Object.entries({
  '--intro-bg-ms': `${NOTCH_INTRO.background.ms}ms`,
  '--intro-bg-ease': NOTCH_INTRO.background.ease,
  '--intro-mascot-delay': `${NOTCH_INTRO.mascot.delay}ms`,
  '--intro-mascot-ms': `${NOTCH_INTRO.mascot.ms}ms`,
  '--intro-mascot-ease': NOTCH_INTRO.mascot.ease,
  '--intro-mascot-from': NOTCH_INTRO.mascot.fromScale,
  '--intro-islands-delay': `${NOTCH_INTRO.islands.delay}ms`,
  '--intro-islands-ms': `${NOTCH_INTRO.islands.ms}ms`,
  '--intro-islands-ease': NOTCH_INTRO.islands.ease,
})) {
  stage.style.setProperty(name, value);
}

// The circle (laid out by applyLayout, already shown) grows into the pill; the mascot's and
// the island's stages are CSS animations that started with .notch-intro, delayed.
function playNotchIntro() {
  markShapeAnimating();
  void stage.offsetWidth; // the circle is the start of the background's transition
  setMode('notch');
}

// Finish it now (its end, or a hover, press, drag or new layout meanwhile): every stage jumps
// to its end state, which is the normal notch look, so nothing changes visibly afterwards.
function endNotchIntro() {
  if (!stage.classList.contains('notch-intro')) return;
  for (const animation of stage.getAnimations({ subtree: true })) {
    const target = animation.effect?.target;
    const shape = target instanceof Element && (target.classList.contains('notch-piece') || target.classList.contains('dock-piece'));
    if ((animation instanceof CSSTransition && shape) || (animation instanceof CSSAnimation && animation.animationName.startsWith('notch-intro'))) {
      animation.finish();
    }
  }
  stage.classList.remove('notch-intro');
}

// The islands are the last stage: the intro is over when they have faded in.
stage.addEventListener('animationend', (event) => {
  if (event.animationName === 'notch-intro-islands') endNotchIntro();
});

function fadeInSettled() {
  const root = document.documentElement;
  root.classList.remove('settle-fade');
  void document.body.offsetWidth; // restart the fade
  root.classList.add('settle-fade');
}

document.body.addEventListener('animationend', (event) => {
  if (event.target !== document.body || event.animationName !== 'settle-fade') return;
  document.documentElement.classList.remove('settle-fade');
});

// Resize handshake with main (see applyLayout in main), so the page never shows a layout in
// the wrong window, not even for a frame:
//   1. hide the page, and wait two frames, so a hidden frame is really on screen
//   2. tell main it may resize (layoutReady); main sets the bounds and confirms
//   3. wait for the confirmation and the resize event bringing the new size, then one frame
//   4. apply the new layout and show the page again, in that same frame
// This fallback is longer than main's (MAIN_SWAP_FALLBACK_MS, 80); if it runs anyway, the
// layout is applied and shown as things are.
const RENDERER_SWAP_FALLBACK_MS = 160;
let swap = null; // { id, next, boundsApplied, resized, timer }

function handleLayout(next) {
  if (!next) return;
  if (next.inPlace) {
    startInPlace(next);
    return;
  }
  dropInPlace();
  if (next.cancelled) abortPending();
  if (!next.swap) {
    // Replaces any resize still in progress (main dropped it too): no settle animation for it.
    dropSwap();
    showPage();
    applyLayout(next);
    runSettle(next);
    return;
  }
  dropSwap();
  hidePage();
  swap = {
    id: next.id,
    next,
    boundsApplied: false,
    resized: !next.resize, // a move without a resize fires no resize event
    timer: setTimeout(finishSwap, RENDERER_SWAP_FALLBACK_MS),
  };
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (swap?.id === next.id) window.xeni.layoutReady(next.id);
    }),
  );
}

function hidePage() {
  if (document.documentElement.classList.contains('swapping')) return;
  document.documentElement.classList.add('swapping');
}

function showPage() {
  if (!document.documentElement.classList.contains('swapping')) return;
  document.documentElement.classList.remove('swapping');
}

// A newer layout replaced this one before it finished: only the latest is applied and plays
// its finishing animation. The superseded one's state still settles.
function dropSwap() {
  if (!swap) return;
  const { next, timer } = swap;
  swap = null;
  clearTimeout(timer);
  if (next.settle) settleDone();
}

function maybeFinishSwap() {
  if (!swap || !swap.boundsApplied || !swap.resized) return;
  const { id } = swap;
  requestAnimationFrame(() => {
    if (swap?.id === id) finishSwap();
  });
}

function finishSwap() {
  if (!swap) return;
  const { next, timer } = swap;
  swap = null;
  clearTimeout(timer);
  applyLayout(next);
  showPage();
  runSettle(next);
  fitEatingMascot(); // a drop hovering: grow only now that the window has its new size
}

window.xeni.onBoundsApplied((id) => {
  if (swap?.id !== id) return;
  swap.boundsApplied = true;
  maybeFinishSwap();
});

window.addEventListener('resize', () => {
  if (inPlace && inPlaceSized()) finishInPlace();
  if (!swap || swap.resized) return;
  // Only the resize that brings the new size counts (1 px of rounding allowed).
  const size = swap.next.size;
  if (size && (Math.abs(window.innerWidth - size.width) > 1 || Math.abs(window.innerHeight - size.height) > 1)) return;
  swap.resized = true;
  maybeFinishSwap();
});

// In-place resize (main's eating room): only the transparent area around what Xeni shows
// changes, so the page stays visible. The new layout (the offset that keeps the pill/circle
// still on screen) is applied on the resize event that brings the new size, before the next
// frame is drawn, or at once if the window already has that size (the IPC can arrive after
// the resize). RENDERER_SWAP_FALLBACK_MS applies it anyway.
let inPlace = null; // { next, timer }

function startInPlace(next) {
  dropSwap();
  document.documentElement.classList.remove('swapping');
  finishInPlace(); // an older one still waiting: apply it first
  inPlace = { next, timer: setTimeout(finishInPlace, RENDERER_SWAP_FALLBACK_MS) };
  if (inPlaceSized()) finishInPlace();
}

function inPlaceSized() {
  const { width, height } = inPlace.next.inPlace;
  return Math.abs(window.innerWidth - width) <= 1 && Math.abs(window.innerHeight - height) <= 1;
}

function finishInPlace() {
  if (!inPlace) return;
  const { next, timer } = inPlace;
  inPlace = null;
  clearTimeout(timer);
  if (next.panelLeft === layout.panelLeft && next.panelTop === layout.panelTop) {
    // Nothing on screen moves (the notch grows downward only): no .instant, so a mascot
    // already growing keeps its transition instead of jumping to its end.
    setGeometry(next);
  } else {
    applyLayout(next);
  }
  fitEatingMascot();
}

// A regular layout replaces a waiting in-place one.
function dropInPlace() {
  if (!inPlace) return;
  clearTimeout(inPlace.timer);
  inPlace = null;
}

// After a drop: ignore hover until the cursor has left the shape, so the panel doesn't pop
// open under a cursor that is still resting where it let go.
function settleDone() {
  clearTimeout(settleTimer);
  settling = false;
  suppressHover = true;
  document.addEventListener('mousemove', clearHoverSuppression);
  resetIdleMotion();
}

function clearHoverSuppression(event) {
  // The media slot's and the circle's controls sit above the hit area but are part of the pill.
  if (hitArea.contains(event.target) || niMediaPart.contains(event.target) || niCirclePart.contains(event.target)) return;
  suppressHover = false;
  document.removeEventListener('mousemove', clearHoverSuppression);
}

window.xeni.onLayout(handleLayout);
window.xeni
  .getLayout()
  .then((initial) => {
    if (initial) applyLayout(initial);
  })
  .catch(() => {}) // no layout: main's own fallback shows the window anyway
  .then(() => whenMascotSkinApplied())
  .then(() => requestAnimationFrame(() => window.xeni.ready()));

// --- Drag and context menu ------------------------------------------------------------
// Left button: press on the mascot and move > 5px to drag. Released without moving: on the
// bottom-docked circle, sends it home to the notch; on the open panel's mascot, toggles the lock.
// Right button: press anywhere on the shape and move > 5px to drag; release on the mascot
// without moving to open the context menu. The collapsed docked circle counts as the mascot.
// During a drag the renderer only signals moves (pointer capture keeps them coming outside the
// window); main reads the real cursor and moves the window. Nothing else runs: no transitions
// besides the lift and glow, no idle motion, no other IPC.

const DRAG_THRESHOLD_PX = 5;

let dragState = null; // { pointerId, button, startX, startY, onMascot, active }

function within(rect, event) {
  return (
    event.clientX >= rect.left && event.clientX <= rect.right &&
    event.clientY >= rect.top && event.clientY <= rect.bottom
  );
}

function onMascot(event) {
  const collapsedCircle = isCircle() && !isExpanded();
  // While eating the SVG is drawn bigger; its wrap keeps the normal box.
  const art = mascotWrap.classList.contains('eating') ? mascotWrap : mascot;
  return within((collapsedCircle ? hitArea : art).getBoundingClientRect(), event);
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
  endNotchIntro();
  if (dragState || settling) return;
  const pressedOnMascot = onMascot(event);
  const canStart = !islandPromptHeld && ((event.button === 0 && pressedOnMascot) || (event.button === 2 && onShape(event)));
  if (!canStart) return;
  dragState = {
    pointerId: event.pointerId,
    button: event.button,
    startX: event.clientX,
    startY: event.clientY,
    onMascot: pressedOnMascot,
    active: false,
  };
  // Capture so moves and the release keep arriving even outside the window. If that fails,
  // forget the press at once (and tell main), so it can't block later presses.
  try {
    document.body.setPointerCapture(event.pointerId);
  } catch {
    dragState = null;
    reportUiState();
    return;
  }
  reportUiState(); // pressed: stay clickable until the release
});

document.body.addEventListener('pointermove', (event) => {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  if (dragState.active) {
    window.xeni.dragMove();
    return;
  }
  const moved = Math.hypot(event.clientX - dragState.startX, event.clientY - dragState.startY);
  if (moved > DRAG_THRESHOLD_PX) startDrag(event);
});

function endPointer(event) {
  if (!dragState || event.pointerId !== dragState.pointerId) return;
  const { active, button, onMascot: pressedOnMascot } = dragState;
  dragState = null;
  reportUiState(); // released
  if (active) {
    endDrag();
    return;
  }
  if (event.type !== 'pointerup' || !pressedOnMascot || !onMascot(event)) return;
  if (button === 2) {
    openMenu(event.clientX, event.clientY);
  } else if (button === 0 && isBottomDocked() && !isExpanded()) {
    goHome();
  } else if (button === 0 && isExpanded() && !(typeof settingsActive === 'function' && settingsActive())) {
    toggleLock(); // (the Settings panel is held open its own way: no lock there)
  }
}

document.body.addEventListener('pointerup', endPointer);
document.body.addEventListener('pointercancel', endPointer);
document.body.addEventListener('lostpointercapture', endPointer);

function startDrag(event) {
  dragState.active = true;
  clearLock();
  cancelCollapse();
  // The panel is dropped below without collapse(): do its cleanup here, first, so the idle
  // motion it re-arms is stopped again by the calls after it.
  forgetMascotSpot();
  onMascotStateChange(false);
  clearTransientViews();
  endShapeAnimation();
  cancelSettleAnimations();
  clearTimeout(settleTimer);
  stopBlinking();
  stopGlancing();
  stopFollowing();
  endMascotAnimation();
  releaseFieldFocus();
  // Jump straight to the circle under the cursor; main then shrinks the window around it.
  instantly(() => {
    stage.classList.remove('expanded');
    setCircle(event.clientX / layout.scale - layout.panelLeft, event.clientY / layout.scale - layout.panelTop);
    setMode('circle');
  });
  stage.classList.add('dragging'); // lift + stronger glow: the only transitions during a drag
  window.xeni.dragStart();
  reportUiState();
}

function endDrag() {
  stage.classList.remove('dragging');
  startSettling();
  window.xeni.dragEnd();
}

// Main is about to move Xeni somewhere and settle it there (a drag's end, going home, the zip
// prompt's visit to the notch and back): hover waits until it has (or SETTLE_FALLBACK_MS).
function startSettling() {
  settling = true;
  clearTimeout(settleTimer);
  settleTimer = setTimeout(settleDone, SETTLE_FALLBACK_MS);
}

// Main sent a layout marked cancelled: it turned down a drag, or called off a return home
// whose resize was cancelled. Drop whichever is pending, stop settling, and keep the layout
// main sent back.
function abortPending() {
  if (dragState && document.body.hasPointerCapture(dragState.pointerId)) {
    document.body.releasePointerCapture(dragState.pointerId);
  }
  dragState = null;
  stage.classList.remove('dragging');
  settling = false;
  clearTimeout(settleTimer);
  reportUiState();
  resetIdleMotion();
}

// Main snaps the circle back to the notch and it stretches into the pill. Nothing animates
// in the window while it travels.
function goHome() {
  stopBlinking();
  stopGlancing();
  startSettling();
  window.xeni.goHome();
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
    cancelCollapse();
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

// --- Context menu ------------------------------------------------------------------------
// Opens beside the cursor and stays inside the window. At the bottom dock the window is only
// the circle, so main first grows it to fit the menu above the circle (see runSettle).

// Menu items: add more entries here. Every item closes the menu first, which gives the
// keyboard back (and focus to the previous window) before the action runs, Quit included.
// check: the item shows a tick when on (refreshed each time the menu opens).
// Settings opens (or closes) the Settings panel (settings/panel.js); greyed while the zip prompt
// or a reminder alert has the island (refreshed each time the menu opens).
const MENU_ITEMS = [
  { id: 'settings', label: 'Settings', action: () => typeof toggleSettings === 'function' && toggleSettings() },
  { id: 'startup', label: 'Start with Windows', check: true, action: () => toggleStartWithWindows() },
  { label: 'Quit Xeni', action: () => window.xeni.quit() },
];
const MENU_GAP_PX = 4;
const MENU_CIRCLE_GAP_PX = 6;
const MENU_EDGE_PX = 8;
const MENU_SPACE_FALLBACK_MS = 300; // if main never makes room

let menuOpen = false;
let menuSpaceTimer = null;

const menuRows = new Map(); // item id -> row

for (const item of MENU_ITEMS) {
  const row = document.createElement('div');
  row.className = 'menu-item';
  row.setAttribute('role', item.check ? 'menuitemcheckbox' : 'menuitem');
  const tick = document.createElement('span');
  tick.className = 'menu-tick';
  tick.textContent = '✓';
  const label = document.createElement('span');
  label.textContent = item.label;
  row.append(tick, label);
  row.addEventListener('click', () => {
    if (row.classList.contains('disabled')) return;
    closeMenu();
    item.action();
  });
  if (item.id) menuRows.set(item.id, row);
  menu.append(row);
}

function setMenuCheck(id, { available, on }) {
  const row = menuRows.get(id);
  if (!row) return;
  row.classList.toggle('checked', on);
  row.classList.toggle('disabled', !available);
  row.setAttribute('aria-checked', String(on));
  row.setAttribute('aria-disabled', String(!available));
}

// Start with Windows (main's startup.js): the tick is what Windows will really do at login
// (unticked if it was disabled in Task Manager); unavailable (greyed) when not installed.
let startWithWindows = { available: false, on: false };

function refreshStartWithWindows() {
  window.xeni.startupState().then((state) => {
    if (!state) return;
    startWithWindows = state;
    setMenuCheck('startup', state);
  }).catch(() => {});
}

function toggleStartWithWindows() {
  if (!startWithWindows.available) return;
  window.xeni.startupSet(!startWithWindows.on).then((state) => {
    if (!state) return;
    startWithWindows = state;
    setMenuCheck('startup', state);
  }).catch(() => {});
}

setMenuCheck('startup', startWithWindows);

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

function setMenuDisabled(id, disabled) {
  const row = menuRows.get(id);
  if (!row) return;
  row.classList.toggle('disabled', disabled);
  row.setAttribute('aria-disabled', String(disabled));
}

function openMenu(x, y) {
  menuOpen = true;
  refreshStartWithWindows();
  setMenuDisabled('settings', typeof settingsBlockedByPrompt === 'function' && settingsBlockedByPrompt());
  cancelCollapse();
  requestKeyboard('menu'); // so Escape (and losing focus) can close it
  if (isBottomDocked()) {
    clearTimeout(menuSpaceTimer);
    menuSpaceTimer = setTimeout(() => placeMenuBeside(x, y), MENU_SPACE_FALLBACK_MS);
    window.xeni.menuSpace(menu.offsetWidth, menu.offsetHeight);
    return;
  }
  placeMenuBeside(x, y);
}

// Beside the cursor, flipping toward the room there is; grows from the corner nearest it.
function placeMenuBeside(x, y) {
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
  showMenu(left, top, `${originX} ${originY}`);
}

// Bottom dock: above the circle, centred on it where there is room; grows from its bottom
// edge, at the circle.
function placeMenuAboveCircle() {
  if (!menuOpen) return;
  const scale = layout.scale;
  const circleX = (layout.panelLeft + layout.cx) * scale;
  const circleTop = (layout.panelTop + layout.cy - G.radius) * scale;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const area = visibleArea();
  const left = Math.max(area.left + MENU_EDGE_PX, Math.min(circleX - width / 2, area.right - MENU_EDGE_PX - width));
  const top = Math.max(area.top, circleTop - MENU_CIRCLE_GAP_PX - height);
  showMenu(left, top, `${circleX - left}px bottom`);
}

function showMenu(left, top, origin) {
  clearTimeout(menuSpaceTimer);
  if (!menuOpen) return;
  menu.style.left = px(Math.round(left));
  menu.style.top = px(Math.round(top));
  menu.style.transformOrigin = origin;
  void menu.offsetWidth; // start from the closed state at the new spot
  menu.classList.add('open');
  reportUiState();
}

function closeMenu() {
  if (!menuOpen) return;
  menuOpen = false;
  clearTimeout(menuSpaceTimer);
  menu.classList.remove('open');
  releaseKeyboard('menu');
  reportUiState();
  if (layout.menuSpace) window.xeni.menuClosed();
  // The panel ignored mouse-leave while the menu was open: collapse now unless the cursor is
  // really still over it (or something else still holds the panel open).
  if (!panelHeld()) collapseIfCursorAway();
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeMenu();
});

window.addEventListener('blur', () => {
  closeMenu();
  releaseFieldFocus();
});

// --- Mascot ---------------------------------------------------------------------------

const MASCOT_ANIM_FALLBACK_MS = 400;
const BLINK_MS = 140;
const GLANCE_MS = 600;
const YAWN_MS = 1000;
const FOLLOW_MAX_PX = 2;
const FOLLOW_RANGE_PX = 80; // cursor distance at which the follow offset maxes out

let mascotAnimTimer = null;
let blinkTimer = null;
let glanceTimer = null;
let yawnTimer = null;
let followFrame = 0;
let pointer = null;
let eyeCenter = null;

function onMascotStateChange(expanding) {
  shrinkEatingMascot();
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

// Blink and glances run all the time (except with reduced motion, and paused during a drag).
function idleMotionAllowed() {
  return !reducedMotion.matches && !powerPaused;
}

// The screen is locked or the system suspended (main's xeni:power): no idle timers meanwhile.
let powerPaused = false;

window.xeni.onPower((paused) => {
  if (paused === powerPaused) return;
  powerPaused = paused;
  if (paused) {
    stopBlinking();
    stopGlancing();
  } else {
    resetIdleMotion();
  }
});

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
  eyes?.style.removeProperty('--glance-x');
}

function scheduleGlance() {
  stopGlancing();
  if (!idleMotionAllowed()) return;
  glanceTimer = setTimeout(() => {
    if (isExpanded()) return scheduleGlance(); // cursor follow covers the expanded state
    const screenPx = (1 + Math.random()) * (Math.random() < 0.5 ? -1 : 1);
    // Art units shrink with the mascot, so convert screen px at the collapsed scale.
    const units = (screenPx * ART_UNITS_PER_PX) / (G.mascotScale * layout.scale);
    eyes?.style.setProperty('--glance-x', px(units.toFixed(2)));
    glanceTimer = setTimeout(scheduleGlance, GLANCE_MS);
  }, 6000 + Math.random() * 6000);
}

// Cursor follow while expanded: at most one update per frame, only while the mouse moves.
function stopFollowing() {
  cancelAnimationFrame(followFrame);
  followFrame = 0;
  pointer = null;
  eyes?.style.removeProperty('--follow-x');
  eyes?.style.removeProperty('--follow-y');
}

function followOffset(delta) {
  return Math.max(-1, Math.min(1, delta / FOLLOW_RANGE_PX)) * FOLLOW_MAX_PX * ART_UNITS_PER_PX;
}

function updateFollow() {
  followFrame = 0;
  if (!pointer || !isExpanded() || !eyes) return;
  if (!eyeCenter) {
    // From the untransformed layout spot (the expanded rest position, not a mid-animation
    // one); the eyes sit at (37, 42) in the art's 72-unit box. Reset on layout change.
    const rect = surface.getBoundingClientRect();
    const scale = layout.scale;
    eyeCenter = {
      x: rect.left + (mascotWrap.offsetLeft + mascotWrap.offsetWidth * (37 / 72)) * scale,
      y: rect.top + (mascotWrap.offsetTop + mascotWrap.offsetHeight * (42 / 72)) * scale,
    };
  }
  eyes.style.setProperty('--follow-x', px(followOffset(pointer.x - eyeCenter.x).toFixed(2)));
  eyes.style.setProperty('--follow-y', px(followOffset(pointer.y - eyeCenter.y).toFixed(2)));
}

surface.addEventListener('mousemove', (event) => {
  if (!isExpanded() || reducedMotion.matches) return;
  pointer = { x: event.clientX, y: event.clientY };
  if (!followFrame) followFrame = requestAnimationFrame(updateFollow);
});

// Second launch: a short yawn and wake-up where Xeni is (a single blink with reduced motion).
function wakeUp() {
  if (reducedMotion.matches) {
    mascot.classList.add('blink');
    setTimeout(() => mascot.classList.remove('blink'), BLINK_MS);
    return;
  }
  mascot.classList.remove('yawn');
  void mascot.getBoundingClientRect(); // restart the animation
  mascot.classList.add('yawn');
  clearTimeout(yawnTimer);
  yawnTimer = setTimeout(() => mascot.classList.remove('yawn'), YAWN_MS);
}

window.xeni.onWake(wakeUp);

// Eating (shelf drops, from shelf.js): while a drop hovers over Xeni the mouth opens and the
// mascot grows up to G.eatMaxScale toward free space (CSS scale on the SVG only); on a drop the
// item flies into its mouth, is chewed, then the mascot shrinks back. Purely visual: never
// waits for the shelf. Reduced motion: mouth only. Never grows while the window is being
// resized (main may be enlarging it for this): it grows once the resize is done.
const EAT_MAX_SCALE = G.eatMaxScale;
const EAT_MARGIN_PX = G.eatMargin;
const EAT_CRUMB_MS = 250;
const MOUTH_X = 37 / 72; // the mouth's centre in the art
const MOUTH_Y = 53 / 72;

let eatCrumb = null; // the dropped item's flight into the mouth (a one-shot WAAPI animation)
let eatEndedAt = -Infinity;
let eatDropped = false; // the current/last eating ended in a drop
let eatHoverHold = false; // eating happened and the cursor hasn't left Xeni since
let eatReported = false;

function mascotEatingNow() {
  return (
    eatCrumb !== null ||
    mascot.classList.contains('mouth-open') ||
    mascot.classList.contains('chewing') ||
    mascotWrap.classList.contains('eating')
  );
}

// Main restores a window it enlarged for eating once this goes false.
function reportEating() {
  const busy = mascotEatingNow();
  if (busy === eatReported) return;
  eatReported = busy;
  window.xeni.eating(busy);
  if (!busy) eatingDone();
}

// Resolves once the mascot has finished eating (at once if it isn't), or after timeoutMs.
const eatingDoneWaiters = [];

function whenMascotDoneEating(timeoutMs) {
  return new Promise((resolve) => {
    if (!mascotEatingNow()) {
      resolve();
      return;
    }
    const timer = setTimeout(() => done(), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      const index = eatingDoneWaiters.indexOf(done);
      if (index >= 0) eatingDoneWaiters.splice(index, 1);
      resolve();
    };
    eatingDoneWaiters.push(done);
  });
}

function eatingDone() {
  for (const done of eatingDoneWaiters.slice()) done();
}

// The cursor left Xeni (over the transparent part of the window, or out of it): hover may
// expand again.
function holdHoverAfterEating() {
  if (eatHoverHold) return;
  eatHoverHold = true;
  document.addEventListener('mousemove', onMoveAfterEating);
  document.documentElement.addEventListener('mouseleave', releaseHoverAfterEating);
}

function onMoveAfterEating(event) {
  if (!hitArea.contains(event.target) && !surface.contains(event.target)) releaseHoverAfterEating();
}

function releaseHoverAfterEating() {
  eatHoverHold = false;
  document.removeEventListener('mousemove', onMoveAfterEating);
  document.documentElement.removeEventListener('mouseleave', releaseHoverAfterEating);
}

// Grow away from the screen edge: down from the notch, sideways from a side dock.
function eatOrigin() {
  const edge = stage.dataset.edge;
  return isCircle() && (edge === 'left' || edge === 'right' || edge === 'bottom') ? edge : 'top';
}

// The point the mascot grows from, in its normal box r.
function eatOriginPoint(r, from) {
  return {
    ox: from === 'left' ? r.left : from === 'right' ? r.right : (r.left + r.right) / 2,
    oy: from === 'top' ? r.top : from === 'bottom' ? r.bottom : (r.top + r.bottom) / 2,
  };
}

// The largest scale (at most EAT_MAX_SCALE) that keeps the grown mascot inside the window,
// with a margin.
function eatScale(from) {
  const r = mascotWrap.getBoundingClientRect(); // the SVG's normal box (it fills the wrap)
  const { ox, oy } = eatOriginPoint(r, from);
  const room = (space, extent) => (extent > 0 ? space / extent : Infinity);
  const scale = Math.min(
    EAT_MAX_SCALE,
    room(ox - EAT_MARGIN_PX, ox - r.left),
    room(window.innerWidth - EAT_MARGIN_PX - ox, r.right - ox),
    room(oy - EAT_MARGIN_PX, oy - r.top),
    room(window.innerHeight - EAT_MARGIN_PX - oy, r.bottom - oy),
  );
  return Math.max(1, scale);
}

function setMascotEating(open) {
  // A drop being swallowed ends on its own (onCrumbDone, onChewEnd).
  if (eatCrumb || mascot.classList.contains('chewing')) return;
  if (open === mascot.classList.contains('mouth-open')) return;
  mascot.classList.toggle('mouth-open', open);
  if (open) {
    eatDropped = false;
    holdHoverAfterEating();
  } else {
    eatEndedAt = performance.now();
  }
  if (reducedMotion.matches) {
    reportEating();
    return;
  }
  if (open) {
    // Raised above the islands (and out of hit testing) from the start, not at the drop.
    mascotWrap.classList.add('eating');
    if (!swap && !inPlace) growEatingMascot();
  } else {
    mascotWrap.classList.remove('eat-big');
    // Nothing to shrink back from (no transition started): done now.
    const shrinking = mascot.getAnimations().some((a) => a instanceof CSSTransition && a.transitionProperty === 'scale');
    if (!shrinking) endEating();
  }
  reportEating();
}

function growEatingMascot() {
  const from = eatOrigin();
  const scale = eatScale(from);
  mascotWrap.dataset.eatFrom = from;
  mascotWrap.style.setProperty('--eat-scale', scale.toFixed(3));
  mascotWrap.classList.add('eat-big');
  // Main extends its drop zone to the grown mascot, so the drag can reach its mouth.
  const r = mascotWrap.getBoundingClientRect();
  const { ox, oy } = eatOriginPoint(r, from);
  eatReported = true;
  window.xeni.eating(true, {
    x: ox + (r.left - ox) * scale,
    y: oy + (r.top - oy) * scale,
    width: r.width * scale,
    height: r.height * scale,
  });
}

// After a resize: grow a mouth-open mascot that waited for it, or re-fit one already big to
// the new window (it was capped to the old one).
function fitEatingMascot() {
  if (reducedMotion.matches || eatCrumb || !mascot.classList.contains('mouth-open')) return;
  if (mascot.classList.contains('chewing')) return;
  mascotWrap.classList.add('eating');
  growEatingMascot();
}

// The panel opens or closes while the mascot is big (e.g. the hover right after a drop): the
// size it grew to was worked out for the old state, so shrink back now, with the panel's own
// animation. A chew in progress carries on at normal size.
function shrinkEatingMascot() {
  if (!mascotWrap.classList.contains('eat-big')) return;
  mascotWrap.classList.remove('eat-big');
}

function endEating() {
  if (mascotWrap.classList.contains('eat-big')) return;
  // Still opening wide for a drag that waits for a resize: not over.
  if (mascot.classList.contains('mouth-open') && !reducedMotion.matches && !mascot.classList.contains('chewing')) return;
  if (mascotWrap.classList.contains('eating')) eatEndedAt = performance.now();
  mascotWrap.classList.remove('eating');
  delete mascotWrap.dataset.eatFrom;
  mascotWrap.style.removeProperty('--eat-scale');
  reportEating();
}

// A drop was accepted at (x, y) (client px): a dot of the item's colour flies into the mouth,
// shrinking and fading, then two quick bites while still big, then the mascot shrinks back.
function mascotEat(x, y, color) {
  eatDropped = true;
  holdHoverAfterEating();
  if (reducedMotion.matches || !mascotWrap.classList.contains('eat-big') || eatCrumb) {
    mascotSwallow();
    return;
  }
  const r = mascot.getBoundingClientRect();
  const mouth = { x: r.left + r.width * MOUTH_X, y: r.top + r.height * MOUTH_Y };
  const dot = document.createElement('div');
  dot.className = 'eat-crumb';
  dot.style.setProperty('--crumb-color', color);
  document.body.append(dot);
  const flight = dot.animate(
    [
      { transform: `translate(${x}px, ${y}px) scale(1)`, opacity: 1 },
      { transform: `translate(${mouth.x}px, ${mouth.y}px) scale(0.3)`, opacity: 0 },
    ],
    { duration: EAT_CRUMB_MS, easing: 'cubic-bezier(0.55, 0, 0.8, 0.4)', fill: 'forwards' },
  );
  eatCrumb = flight;
  const done = () => {
    if (eatCrumb !== flight) return;
    eatCrumb = null;
    dot.remove();
    mascotSwallow();
  };
  flight.onfinish = done;
  flight.oncancel = done;
}

// The flight or chew of a drop is in progress (shelf.js holds the count back meanwhile).
function mascotSwallowing() {
  return eatCrumb !== null || mascot.classList.contains('chewing');
}

function mascotSwallow() {
  eatDropped = true;
  if (reducedMotion.matches || !mascotWrap.classList.contains('eat-big')) {
    setMascotEating(false);
    shelfSwallowed(); // shelf.js: the count and tint now
    return;
  }
  mascot.classList.add('chewing');
  reportEating();
}

function onChewEnd(event) {
  if (event.animationName !== 'mascot-chew') return;
  mascot.classList.remove('chewing');
  setMascotEating(false);
  shelfSwallowed(); // shelf.js: the count and tint now
}

function onEatTransitionEnd(event) {
  if (event.target === mascot && event.propertyName === 'scale') endEating();
}

mascot.addEventListener('animationend', onChewEnd);
mascot.addEventListener('animationcancel', onChewEnd);
mascot.addEventListener('transitionend', onEatTransitionEnd);
mascot.addEventListener('transitioncancel', onEatTransitionEnd);

// --- Zip mode (F9) ---------------------------------------------------------------------------
// A swipe down over the mascot turns zip mode on, a swipe up turns it off (createSwipe: one
// swipe, one step; already in that state: nothing). The wheel there does nothing else: it is
// caught first (capture), before a grid under the mascot's old spot could zoom. In zip mode the
// mascot is light pink (a tint over it fades in, opacity only; it replaces the shelf's blue
// tint), docked too, and drops become zips (shelf.js, zip.js). The pink is a class on the SVG,
// set only here, so it can't get out of step with the mode (layouts never replace the SVG). Not
// saved: Xeni always starts with it off.
const SHAKE_MS = 400;

let zipMode = false;

function zipModeOn() {
  return zipMode;
}

function setZipMode(on) {
  if (on === zipMode) return;
  zipMode = on;
  mascot.classList.toggle('zip-mode', on);
}

const zipModeSwipe = createSwipe((direction) => setZipMode(direction > 0));

// Over the mascot (or the spot it was at, see rememberMascotSpot).
function overMascotForWheel(event) {
  return (mascotSpot !== null && within(mascotSpot, event)) || onMascot(event);
}

window.addEventListener('wheel', (event) => {
  if (dragState || !overMascotForWheel(event)) return;
  event.preventDefault();
  event.stopPropagation();
  zipModeSwipe(event);
}, { capture: true, passive: false });

// "No": a short sideways shake of the mascot (translate only; a blink of opacity with reduced
// motion). For a refused zip or a drop while a zip's name is being asked for.
let shakeTimer = null;

function shakeMascot() {
  mascotWrap.classList.remove('shake');
  void mascotWrap.offsetWidth; // restart it
  mascotWrap.classList.add('shake');
  clearTimeout(shakeTimer);
  shakeTimer = setTimeout(() => mascotWrap.classList.remove('shake'), SHAKE_MS);
}

// --- Mascot skin (skins.js) ---------------------------------------------------------------------
// The mascot's SVG contents come from the chosen skin (skins.js puts them in #mascot, whose own
// element, classes and listeners stay). The page reports ready once the first skin is in, or
// after MASCOT_SKIN_WAIT_MS at the latest. After every swap the parts cached here are found
// again (the eyes, which carry the glance and follow offsets: they start again from rest).
const MASCOT_SKIN_WAIT_MS = 1000;
let mascotSkinIn = null;
const mascotSkinReady = new Promise((resolve) => {
  mascotSkinIn = resolve;
});

function whenMascotSkinApplied() {
  return Promise.race([mascotSkinReady, new Promise((resolve) => setTimeout(resolve, MASCOT_SKIN_WAIT_MS))]);
}

function rebindMascotParts() {
  eyes = document.getElementById('eyes');
  eyeCenter = null;
  mascotSkinIn();
}

function resetIdleMotion() {
  scheduleBlink();
  scheduleGlance();
  if (reducedMotion.matches) stopFollowing();
}

reducedMotion.addEventListener('change', resetIdleMotion);
resetIdleMotion();
