// Zip mode (F9), the drop and the name prompt. Zip mode itself (the wheel over the mascot, the
// pink, the shake) lives in app.js; main writes the zip (src/main/zip.js).
//   1. a drop in zip mode (shelf.js calls zipDrop with the dropped paths): main starts the zip at
//      once, scanning what was dropped and then writing it in the background. A refusal (e.g.
//      over 4 GB) arrives whenever the scan ends: the mascot shakes, the prompt closes (or never
//      opens) and nothing is made
//   2. once the mascot has eaten it (never waiting for the scan): the panel closes if it was
//      open; docked, Xeni travels to the notch first (main, without saving it); then the long
//      island slides to a text field ("Name your zip") and Xeni asks for the keyboard. Windows may
//      refuse it (it lets an app take the focus only right after the user's input to it): then,
//      after ZIP_FOCUS_HINT_MS, the field says "Click to type", and a click on it (a real click on
//      Xeni, which Windows allows) gives it the keyboard. Nothing waits for the focus
//   3. Enter: main finishes the zip (a working state shows while it is still being made) and adds
//      it to the shelf under the typed name (empty: a date-and-time name). Esc (also while it is
//      still being made): the zip is deleted. Either way the island slides back to the view it
//      covered, and a docked Xeni goes back to its dock. A failure meanwhile (disk full, ...)
//      closes it with a shake
// While it runs (from the drop until it is done) the panel doesn't open, Xeni can't be moved,
// further drops are refused with a shake (except while it waits for more, below), and the wheel
// over the long island does nothing. It stays until Enter or Esc, whatever else is clicked;
// clicking the field focuses it.
//
// "Add more" (the glass + button, the prompt's right 10%): the prompt stays up with what was
// typed, the keyboard goes back (as on a close), and the flow waits ('waiting') for more drops.
// The pending list (flow.paths) is every dropped path once (flow.keys: case- and slash-folded,
// so the same file or folder dropped twice counts once), at most ZIP_MAX_PENDING. A drop while
// waiting adds its new paths ('adding'): main's job is cancelled and started again on the whole
// list (startZipJob; a round number drops answers from an earlier round), so the 4 GB check,
// the folders and everything else are main's as for one drop, and a refusal closes it all with
// the same shake. Once the mascot has eaten, the field takes the keyboard again ('prompt'), the
// typed name kept. Clicking the field while waiting goes back to typing. Enter zips the whole
// list; Esc drops it all. The placeholder shows the count ("Zip name (3 items)").
//
// The safety net: zipSafetyCheck, run every ZIP_SAFETY_TICK_MS while anything of a flow is set,
// and at the start of every hover, every drop and every prompt show or hide. It resets (one path,
// zipResetAll, which nothing can skip) when the guard is set with no flow, when a flow hasn't
// reached its prompt ZIP_OPEN_LIMIT_MS after the drop (or after a drop while waiting), when the
// prompt it should show isn't showing, when main has no job for a flow that needs one, after
// ZIP_FINISH_STALL_MS without progress after Enter, when a close doesn't end within
// ZIP_CLOSE_LIMIT_MS, or after ZIP_WAIT_LIMIT_MS waiting for more with nothing dropped. Waiting
// is the user's choice, so only that long limit applies to it: it is there for a flow nobody
// came back to (Xeni would otherwise stay held, and the zip in its temp file, indefinitely).
// Loaded after app.js, system.js and shelf.js, whose globals it uses (stage, isExpanded, isCircle,
// collapse, clearLock, startSettling, requestKeyboard, releaseKeyboard, whenMascotDoneEating,
// shakeMascot, islandPromptHeld, setLongIslandPrompt, longIsland, niMediaPart, systemWatching,
// updateSystemWatch, privacyWatching, updatePrivacyWatch); shelf.js calls zipDrop, zipBusy,
// zipWantsMore, zipAddMore and zipSafetyCheck, app.js zipSafetyCheck.

const ZIP_EAT_WAIT_MS = 2500; // the most to wait for the mascot to finish eating
const ZIP_COLLAPSE_MS = 260; // the panel's collapse, before the island is shown
const ZIP_NOTCH_WAIT_MS = 2500; // the most to wait for the notch to be shown after the trip
const ZIP_SLIDE_MS = 250; // the island's slide (styles.css)
const ZIP_WORKING_DELAY_MS = 150; // Enter on a zip still being made: the working state after this
const ZIP_NAME_MAX_CHARS = 104; // 100 for the name, and room for a typed ".zip"
const ZIP_FOCUS_HINT_MS = 300; // no system focus by then: "Click to type"
const ZIP_PLACEHOLDER = 'Name your zip';
const ZIP_CLICK_HINT = 'Click to type';
const ZIP_MAX_PENDING = 100; // dropped items in one zip (main takes at most this many paths)
// The safety net.
const ZIP_SAFETY_TICK_MS = 1000;
const ZIP_SAFETY_WAIT_TICK_MS = 10000; // while waiting for more drops: nothing there changes fast
const ZIP_OPEN_LIMIT_MS = 10000; // drop -> prompt shown
const ZIP_FINISH_STALL_MS = 30000; // Enter -> done, with no progress from main meanwhile
const ZIP_CLOSE_LIMIT_MS = 3000; // closing -> done
const ZIP_WAIT_LIMIT_MS = 30 * 60 * 1000; // "add more" pressed -> a drop (30 min: long abandoned)
const ZIP_MAIN_CHECK_MS = 2000; // main's job is asked about at most this often
const ZIP_MAIN_GRACE_MS = 1500; // a just-started flow whose job main hasn't registered yet

// The flow: { n, stage: 'starting' (eating, the trip) | 'prompt' | 'waiting' (for more drops) |
// 'adding' (eating more) | 'finishing' | 'closing', startedAt, stageAt, progressAt, paths (the
// pending list), keys (their folded forms), round (main's current job), roundAt, started: that
// round's scan outcome ('pending' | 'ok' | 'refused'), tripped: a docked Xeni went to (or is on
// its way to) the notch for it, arrived: it got there }.
let zipFlow = null;
let zipFlowCount = 0;
let zipWorkingTimer = null;
let zipFocusTimer = null;
let zipSafetyTimer = null;
let zipMainAskedAt = -Infinity;
let zipMainAskedStage = null; // flow.n:stageAt of the 'waiting' stay main was last asked about

// Used by shelf.js and app.js: a zip is under way (from its drop until it is done).
function zipBusy() {
  return zipFlow !== null;
}

const zipWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- The prompt (a slide of the long island, system.js) -------------------------------------------

const zipPrompt = document.createElement('div');
zipPrompt.className = 'ni-zip';
const zipInput = document.createElement('input');
zipInput.className = 'zip-input';
zipInput.type = 'text';
zipInput.placeholder = ZIP_PLACEHOLDER;
zipInput.maxLength = ZIP_NAME_MAX_CHARS;
zipInput.spellcheck = false;
zipInput.autocomplete = 'off';
zipInput.setAttribute('aria-label', 'Zip name');
const zipWorking = document.createElement('div');
zipWorking.className = 'zip-working';
const zipWorkingText = document.createElement('span');
zipWorkingText.textContent = 'Zipping…';
const zipBar = document.createElement('div');
zipBar.className = 'zip-bar';
const zipBarFill = document.createElement('div');
zipBarFill.className = 'zip-bar-fill';
zipBar.append(zipBarFill);
zipWorking.append(zipWorkingText, zipBar);
// "Add more": a glass button with a plus (styles.css .zip-more). Never takes the focus.
const zipMore = document.createElement('button');
zipMore.className = 'zip-more';
zipMore.type = 'button';
zipMore.tabIndex = -1;
zipMore.setAttribute('aria-label', 'Add more items');
zipMore.innerHTML =
  '<svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M6 1.5v9M1.5 6h9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
zipPrompt.append(zipInput, zipMore, zipWorking);

// The field's placeholder, with the pending count: "Zip name (3 items)" (or the click hint).
function zipPlaceholder(hint = false) {
  const count = zipFlow ? zipFlow.paths.length : 0;
  const base = hint ? ZIP_CLICK_HINT : count ? 'Zip name' : ZIP_PLACEHOLDER;
  return count ? `${base} (${count} ${count === 1 ? 'item' : 'items'})` : base;
}

// Every dropped path once: the same file or folder, whatever its case or slashes, counts once.
function zipPathKey(p) {
  let key = String(p).replace(/\//g, '\\').toLowerCase();
  while (key.length > 3 && key.endsWith('\\')) key = key.slice(0, -1);
  return key;
}

// The new paths of a drop (none already pending, none twice).
function zipNewPaths(flow, paths) {
  const keys = new Set(flow.keys);
  const added = [];
  for (const p of paths) {
    const key = zipPathKey(p);
    if (keys.has(key)) continue;
    keys.add(key);
    added.push(p);
  }
  return added;
}

function zipAddPaths(flow, paths) {
  for (const p of paths) {
    flow.keys.add(zipPathKey(p));
    flow.paths.push(p);
  }
}

function setZipProgress(fraction) {
  const value = Math.min(1, Math.max(0, fraction));
  zipBarFill.style.transform = `scaleX(${value.toFixed(3)})`;
  zipWorkingText.textContent = `Zipping… ${Math.round(value * 100)}%`;
}

function showZipWorking(on) {
  clearTimeout(zipWorkingTimer);
  zipWorkingTimer = null;
  zipPrompt.classList.toggle('working', on);
}

// The prompt is the long island's current slide (what the page shows).
function zipPromptShowing() {
  return typeof longIsland === 'object' && longIsland.prompt === zipPrompt && niMediaPart.classList.contains('show-prompt');
}

// --- The long island's slide for the zip prompt ------------------------------------------------------
// The prompt's slide in and out is driven here, not by the island's CSS transitions (which can be
// left unfinished on screen, with nothing to complete them, when they start as the window is
// resized after the eating): the island's transitions are switched off (.instant) while the
// island's state changes (system.js setLongIslandPrompt puts every slide at its final place), each
// slide that moves is animated from where it was with element.animate (same ZIP_SLIDE_MS,
// ease-out, same direction), and when that is done (its finished promise, or ZIP_SLIDE_FALLBACK_MS
// at the latest) the animations are dropped and the final places are set again explicitly
// (renderLongIsland(true)). A visual self-check (zipCheckVisuals) then confirms what the island
// really shows, and puts it right if it doesn't match.
const ZIP_SLIDE_FALLBACK_MS = 400;
const ZIP_ANIMATION_MAX_MS = 600;
const ZIP_VISUAL_FIRST_CHECK_MS = 400;
const ZIP_VISUAL_CHECK_MS = 1000;
const zipSlide = { token: 0, running: false, startedAt: 0, animations: [] };
let zipVisualTimer = null;

// The next reminder's slide (system.js longIsland.next) moves with them while it exists.
const zipSlides = () => [['media', niMediaContent], ['system', systemLine], ...(longIsland.sessions ? [['sessions', longIsland.sessions]] : []), ...(longIsland.next ? [['next', longIsland.next]] : []), ['prompt', zipPrompt]];

// The long island is free again (the flow ended or was reset): reminders-notch.js shows any
// alert it held back. A plain DOM event, so nothing here depends on that file.
function announceZipIslandFree() {
  document.dispatchEvent(new Event('xeni:island-free'));
}

// The long island and everything around it, up to the page: none of them is ever scrolled (the
// island's slides are placed by transforms alone). A scrolled one shifts every slide at once.
function zipScrollChain() {
  const chain = [];
  for (let el = niMediaPart; el; el = el.parentElement) chain.push(el);
  if (document.scrollingElement && !chain.includes(document.scrollingElement)) chain.push(document.scrollingElement);
  return chain;
}

function zipScrolled() {
  return zipScrollChain().filter((el) => el.scrollTop !== 0 || el.scrollLeft !== 0);
}

// Puts every scroll offset back to 0. Returns whether one wasn't.
function zipResetScroll(origin) {
  const scrolled = zipScrolled();
  if (!scrolled.length) return false;
  for (const el of scrolled) {
    el.scrollTop = 0;
    el.scrollLeft = 0;
  }
  return true;
}

function cancelZipSlideAnimations() {
  for (const [, el] of zipSlides()) for (const animation of el.getAnimations()) animation.cancel();
}

// on: the prompt slides in (true) or out (false). quiet: no safety check afterwards (a reset).
function showZipPromptSlide(on, quiet = false) {
  const token = ++zipSlide.token;
  cancelZipSlideAnimations();
  const from = new Map(zipSlides().map(([, el]) => [el, el.isConnected ? el.style.transform || 'none' : null]));
  niMediaPart.classList.add('instant');
  if (on) zipResetScroll('prompt shown');
  setLongIslandPrompt(on ? zipPrompt : null);
  void niMediaPart.offsetWidth;
  const animations = [];
  if (!reducedMotion.matches) {
    for (const [el, start] of from) {
      const end = el.style.transform || 'none';
      if (start === null || !el.isConnected || start === end) continue;
      animations.push(el.animate([{ transform: start }, { transform: end }], { duration: ZIP_SLIDE_MS, easing: 'ease-out' }));
    }
  }
  zipSlide.running = true;
  zipSlide.startedAt = performance.now();
  zipSlide.animations = animations;
  Promise.race([Promise.all(animations.map((animation) => animation.finished.catch(() => {}))), zipWait(ZIP_SLIDE_FALLBACK_MS)])
    .catch(() => {})
    .finally(() => finishZipSlide(token, on));
  // This transparent window can keep presenting an old frame of the island: ask main to repaint.
  window.xeni.animStall();
  clearTimeout(zipVisualTimer);
  zipVisualTimer = setTimeout(() => zipVisualTick(on), ZIP_VISUAL_FIRST_CHECK_MS);
  if (!quiet) zipSafetyCheck(on ? 'prompt shown' : 'prompt hidden');
}

// The slide is over (or its time is): every slide at its final place, explicitly; the lock goes.
function finishZipSlide(token, on) {
  if (token !== zipSlide.token) return;
  try {
    for (const animation of zipSlide.animations) animation.cancel();
    cancelZipSlideAnimations();
    renderLongIsland(true);
    if (!on) zipPrompt.style.zIndex = zipPrompt.style.pointerEvents = ''; // a repair's, if any
    zipResetScroll(`slide ${on ? 'in' : 'out'} finished`);
  } finally {
    zipSlide.animations = [];
    zipSlide.running = false;
    niMediaPart.classList.remove('instant');
    void niMediaPart.offsetWidth;
  }
}

// The self-check, ZIP_VISUAL_FIRST_CHECK_MS after a slide and every ZIP_VISUAL_CHECK_MS while the
// prompt is up.
function zipVisualTick(on) {
  zipVisualTimer = null;
  zipCheckVisuals(on ? 'prompt up' : 'after the slide back');
  // Waiting for more drops: this one check is the last until the stage changes.
  if (!on || !zipFlow || !zipPromptStage(zipFlow) || zipFlow.stage === 'waiting') return;
  zipVisualTimer = setTimeout(() => zipVisualTick(true), ZIP_VISUAL_CHECK_MS);
}

// What the island really shows, from computed styles, rects and hit testing. Puts it right when it
// doesn't match what it should show: animations dropped, final places set inline, the prompt on
// top and taking the pointer, a repaint asked for. Returns whether it was right.
function zipCheckVisuals(phase) {
  const wantPrompt = zipPromptShowing();
  const part = niMediaPart.getBoundingClientRect();
  if (!part.height) return true; // the island isn't laid out (docked, travelling): nothing to check
  const inPlace = (el) => {
    const r = el.getBoundingClientRect();
    return el.isConnected && r.height > 0 && Math.abs(r.top - part.top) < 1.5 && Math.abs(r.bottom - part.bottom) < 1.5;
  };
  const problems = [];
  if (zipScrolled().length) problems.push('scrolled');
  if (!systemLine.isConnected) problems.push('system line: not mounted');
  if (wantPrompt && !zipPrompt.isConnected) problems.push('prompt: not mounted');
  const now = performance.now();
  for (const [name, el] of zipSlides()) {
    for (const animation of el.getAnimations()) {
      if (animation.playState === 'running' && now - zipSlide.startedAt > ZIP_ANIMATION_MAX_MS) problems.push(`${name}: an animation running for over ${ZIP_ANIMATION_MAX_MS} ms`);
    }
  }
  if (wantPrompt) {
    const style = getComputedStyle(zipPrompt);
    if (style.display === 'none' || style.visibility !== 'visible') problems.push('prompt: not displayed');
    if (Number(style.opacity) < 0.95) problems.push(`prompt: opacity ${style.opacity}`);
    if (!inPlace(zipPrompt)) problems.push('prompt: not in place');
    if (inPlace(systemLine)) problems.push('system line: still in place');
    if (inPlace(niMediaContent)) problems.push('media: still in place');
    const r = zipInput.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !zipPrompt.contains(hit)) problems.push('input covered');
  } else {
    if (zipPrompt.isConnected && inPlace(zipPrompt)) problems.push('prompt: still in place');
    // Another prompt (a reminder alert) or the next reminder may be what shows now.
    const current = longIsland.prompt || (longIsland.current === 'sessions' && longIsland.sessions) || (longIsland.current === 'next' && longIsland.next) || (!longIsland.media || longIsland.current === 'system' ? systemLine : niMediaContent);
    const name = current === systemLine ? 'system line' : current === niMediaContent ? 'media' : 'another slide';
    if (!inPlace(current)) problems.push(`${name}: not in place`);
  }
  if (!problems.length) return true;
  ++zipSlide.token; // a slide still finishing is overtaken
  cancelZipSlideAnimations();
  zipSlide.animations = [];
  zipSlide.running = false;
  // A slide taken out of the island goes back where system.js put it.
  if (!systemLine.isConnected) niMediaPart.insertBefore(systemLine, niMediaContent.nextSibling);
  if (!zipPrompt.isConnected) niMediaPart.insertBefore(zipPrompt, systemLine.nextSibling);
  zipResetScroll(`visual fix, ${phase}`);
  renderLongIsland(true);
  zipPrompt.style.zIndex = wantPrompt ? '2' : '';
  zipPrompt.style.pointerEvents = wantPrompt ? 'auto' : '';
  niMediaPart.classList.remove('instant');
  void niMediaPart.offsetWidth;
  window.xeni.animStall();
  return false;
}


// --- Stages ----------------------------------------------------------------------------------------

function setZipStage(flow, stage) {
  const wasWaiting = flow.stage === 'waiting';
  flow.stage = stage;
  flow.stageAt = performance.now();
  flow.progressAt = flow.stageAt;
  zipPrompt.classList.toggle('waiting', stage === 'waiting' || stage === 'adding');
  // Only a crossing into or out of 'waiting' changes any timing; every other stage is untouched.
  if (flow === zipFlow && wasWaiting !== (stage === 'waiting')) onZipWaitingChanged(stage === 'waiting', stage);
}

// The safety tick runs at the slow rate while waiting and the normal one otherwise; the visual
// check runs once on entering 'waiting' (not as a loop) and the loop resumes when leaving it for
// a stage with the prompt up. Leaving for 'closing' leaves it alone (the slide back schedules its
// own check).
function onZipWaitingChanged(waiting, stage) {
  if (zipSafetyTimer) {
    clearInterval(zipSafetyTimer);
    zipSafetyTimer = setInterval(() => zipSafetyCheck('tick'), zipSafetyTickMs());
  }
  if (waiting) {
    clearTimeout(zipVisualTimer);
    zipVisualTimer = setTimeout(() => zipVisualTick(true), ZIP_VISUAL_FIRST_CHECK_MS);
  } else if (stage === 'adding' || stage === 'prompt') {
    clearTimeout(zipVisualTimer);
    zipVisualTimer = setTimeout(() => zipVisualTick(true), ZIP_VISUAL_CHECK_MS);
  }
}

const zipSafetyTickMs = () => (zipFlow && zipFlow.stage === 'waiting' ? ZIP_SAFETY_WAIT_TICK_MS : ZIP_SAFETY_TICK_MS);

// The stages with the prompt up.
const zipPromptStage = (flow) => ['prompt', 'waiting', 'adding', 'finishing'].includes(flow.stage);

// The safety tick runs only while something of a flow is set.
function startZipSafety() {
  if (zipSafetyTimer) return;
  zipSafetyTimer = setInterval(() => zipSafetyCheck('tick'), zipSafetyTickMs());
}

function stopZipSafety() {
  if (!zipSafetyTimer || zipFlow || islandPromptHeld) return;
  clearInterval(zipSafetyTimer);
  zipSafetyTimer = null;
}

// --- The one reset ---------------------------------------------------------------------------------

// Back to a clean state at once, whatever the flow (if any) was doing: the prompt closes, main
// drops its job (and its temp file), the keyboard goes back, a docked Xeni goes home, the guard
// and every flow state clear, the sampler and the privacy poller are told the notch is shown
// again, and main repaints. Every call to main here is safe twice or out of order (main ignores a
// cancel with no job and a leave with no visit). The mascot shakes only if a prompt was showing.
function zipResetAll(reason) {
  const flow = zipFlow;
  const wasShowing = zipPromptShowing() || Boolean(flow && zipPromptStage(flow));
  clearTimeout(zipWorkingTimer);
  zipWorkingTimer = null;
  clearTimeout(zipFocusTimer);
  zipFocusTimer = null;
  zipFlow = null;
  islandPromptHeld = false;
  window.xeni.zipCancel();
  zipPrompt.classList.remove('working', 'needs-click', 'waiting');
  zipInput.placeholder = ZIP_PLACEHOLDER;
  zipInput.blur();
  releaseKeyboard('zip');
  if (typeof longIsland === 'object' && longIsland.prompt === zipPrompt) showZipPromptSlide(false, true);
  if (flow && flow.tripped) startSettling();
  window.xeni.zipLeaveNotch('zip'); // a visit still on its way is sent home when it arrives (openZipPrompt)
  // The notch is shown again: the sampler and the privacy poller are told so (sent even if
  // unchanged, so they can't be left paused).
  if (typeof updateSystemWatch === 'function') {
    systemWatching = null;
    updateSystemWatch();
  }
  if (typeof updatePrivacyWatch === 'function') {
    privacyWatching = null;
    updatePrivacyWatch();
  }
  window.xeni.animStall(); // repaint
  stopZipSafety();
  if (wasShowing) shakeMascot();
  announceZipIslandFree();
}

// A flow that ended normally (Enter, Esc, a refusal handled by closeZipPrompt).
function endZipFlow(flow) {
  if (zipFlow !== flow) return;
  clearTimeout(zipFocusTimer);
  zipFocusTimer = null;
  zipFlow = null;
  islandPromptHeld = false;
  stopZipSafety();
  announceZipIslandFree();
}

// --- The safety check ------------------------------------------------------------------------------

// Whether nothing of a flow blocks Xeni now: resets what is stale (synchronously from what the
// page knows; main's job is asked about in the background, at most every ZIP_MAIN_CHECK_MS, and a
// flow main has no job for is reset when the answer comes). Returns true if nothing is left
// blocking, false if a live flow is under way.
function zipSafetyCheck(origin) {
  if (!zipFlow && !islandPromptHeld) {
    stopZipSafety();
    return true;
  }
  const flow = zipFlow;
  if (!flow) {
    zipResetAll(`guard set with no flow (${origin})`);
    return true;
  }
  const now = performance.now();
  let stale = null;
  if (flow.stage === 'starting' && now - flow.startedAt > ZIP_OPEN_LIMIT_MS) stale = `no prompt ${ZIP_OPEN_LIMIT_MS} ms after the drop`;
  else if (flow.stage === 'adding' && now - flow.stageAt > ZIP_OPEN_LIMIT_MS) stale = `no prompt ${ZIP_OPEN_LIMIT_MS} ms after a drop of more`;
  else if (flow.stage === 'waiting' && now - flow.stageAt > ZIP_WAIT_LIMIT_MS) stale = `waiting for more for over ${ZIP_WAIT_LIMIT_MS} ms`;
  else if ((flow.stage === 'prompt' || flow.stage === 'waiting' || flow.stage === 'adding') && !zipPromptShowing()) stale = 'the prompt is not showing';
  else if (flow.stage === 'finishing' && now - flow.progressAt > ZIP_FINISH_STALL_MS) stale = `no progress ${ZIP_FINISH_STALL_MS} ms after Enter`;
  else if (flow.stage === 'closing' && now - flow.stageAt > ZIP_CLOSE_LIMIT_MS) stale = `closing for over ${ZIP_CLOSE_LIMIT_MS} ms`;
  if (stale) {
    zipResetAll(`${stale} (${origin})`);
    return true;
  }
  askMainAboutZip(flow, origin);
  return false;
}

// main has no job for a flow that needs one (its scan was accepted, or it should have started a
// while ago): the flow is stale.
function askMainAboutZip(flow, origin) {
  const now = performance.now();
  if (now - zipMainAskedAt < ZIP_MAIN_CHECK_MS) return;
  // Waiting: main's job can't change by itself, so ask once per stay (flow, stage entry).
  const stageKey = `${flow.n}:${flow.stageAt}`;
  if (flow.stage === 'waiting') {
    if (stageKey === zipMainAskedStage) return;
    zipMainAskedStage = stageKey;
  }
  zipMainAskedAt = now;
  window.xeni
    .zipState()
    .then((state) => {
      if (zipFlow !== flow || !state || typeof state !== 'object') return;
      // A job just started again for more items gets the same grace as a first one.
      const needsJob = flow.stage !== 'closing' && performance.now() - flow.roundAt > ZIP_MAIN_GRACE_MS;
      const wasRefused = flow.started === 'refused';
      if (needsJob && !wasRefused && state.job !== true) zipResetAll(`main has no job (${origin})`);
    })
    .catch(() => {});
}

// --- The flow --------------------------------------------------------------------------------------

// shelf.js: a drop in zip mode (absolute paths of the dropped files and folders). A guard left
// behind by a stale flow is reset first, and the drop goes ahead; a live flow refuses it.
function zipDrop(paths) {
  if ((zipFlow || islandPromptHeld) && !zipSafetyCheck('drop')) {
    shakeMascot();
    return;
  }
  const now = performance.now();
  const flow = {
    n: ++zipFlowCount,
    stage: 'idle',
    startedAt: now,
    stageAt: now,
    progressAt: now,
    paths: [],
    keys: new Set(),
    round: 0,
    roundAt: now,
    started: 'pending',
    tripped: false,
    arrived: false,
  };
  const fresh = zipNewPaths(flow, paths);
  if (fresh.length > ZIP_MAX_PENDING) {
    shakeMascot(); // too many for one zip: the whole drop is refused
    return;
  }
  zipAddPaths(flow, fresh);
  zipFlow = flow;
  islandPromptHeld = true;
  setZipStage(flow, 'starting');
  startZipSafety();
  startZipJob(flow);
  whenMascotDoneEating(ZIP_EAT_WAIT_MS)
    .then(() => openZipPrompt(flow))
    .catch(() => zipFlow === flow && zipResetAll('error opening the prompt'));
}

// main's job for the whole pending list (a new round each time more is added). A job main may
// still hold (from an earlier flow, or this flow's previous round) is dropped first, so main and
// the page agree; the cancel and the start reach main in this order. The scan's outcome comes
// whenever it comes and never holds up the prompt; an earlier round's is ignored.
function startZipJob(flow) {
  const round = ++flow.round;
  flow.roundAt = performance.now();
  flow.started = 'pending';
  setZipProgress(0);
  window.xeni.zipCancel();
  window.xeni
    .zipStart(flow.paths)
    .catch(() => null)
    .then((result) => {
      if (zipFlow !== flow || flow.round !== round) return null;
      flow.started = result && result.ok === true ? 'ok' : 'refused';
      if (flow.started === 'refused') return closeZipPrompt(flow, true);
      return null;
    })
    .catch(() => zipFlow === flow && zipResetAll('error after the scan'));
}

// Used by shelf.js: the flow is waiting for more drops.
function zipWantsMore() {
  return Boolean(zipFlow && zipFlow.stage === 'waiting');
}

// "Add more" pressed: the prompt stays up with what was typed, the keyboard goes back.
function zipWaitForMore() {
  const flow = zipFlow;
  if (!flow || flow.stage !== 'prompt') return;
  clearTimeout(zipFocusTimer);
  zipFocusTimer = null;
  setZipStage(flow, 'waiting');
  zipPrompt.classList.remove('needs-click');
  zipInput.placeholder = zipPlaceholder();
  zipInput.blur();
  releaseKeyboard('zip');
  zipSafetyCheck('waiting for more');
}

// shelf.js: a drop while waiting (absolute paths). eat() starts the mascot's eating (called
// only when the drop is taken, before waiting on it). Returns false when it isn't taken: the
// pending list would go over ZIP_MAX_PENDING (nothing of the drop is added; still waiting).
function zipAddMore(paths, eat) {
  const flow = zipFlow;
  if (!flow || flow.stage !== 'waiting') return false;
  const added = zipNewPaths(flow, paths);
  if (flow.paths.length + added.length > ZIP_MAX_PENDING) return false;
  eat();
  setZipStage(flow, 'adding');
  if (added.length) {
    zipAddPaths(flow, added);
    zipInput.placeholder = zipPlaceholder();
    startZipJob(flow);
  }
  whenMascotDoneEating(ZIP_EAT_WAIT_MS)
    .then(() => {
      if (zipFlow !== flow || flow.stage !== 'adding') return;
      zipResumeTyping(flow);
    })
    .catch(() => zipFlow === flow && zipResetAll('error after a drop of more'));
  return true;
}

// Back to typing (after a drop of more, or a click on the field while waiting): the typed name
// is kept, the field asks for the keyboard as when the prompt opened.
function zipResumeTyping(flow) {
  setZipStage(flow, 'prompt');
  zipInput.placeholder = zipPlaceholder();
  zipResetScroll('typing again');
  takeZipKeyboard(flow);
}

async function openZipPrompt(flow) {
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  if (isExpanded()) {
    clearLock();
    collapse();
    await zipWait(ZIP_COLLAPSE_MS);
  }
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  if (isCircle()) {
    flow.tripped = true;
    startSettling();
    const arrived = await window.xeni.zipVisitNotch('zip').catch(() => false);
    flow.arrived = arrived === true;
    if (zipFlow !== flow || flow.stage !== 'starting') {
      // It ended on the way (a refusal or reset): back to the dock now that it has arrived.
      if (flow.arrived) {
        startSettling();
        window.xeni.zipLeaveNotch('zip');
      }
      return;
    }
    if (!flow.arrived) {
      zipResetAll('could not reach the notch');
      return;
    }
    await whenNotchShown();
  }
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  zipInput.value = '';
  zipInput.readOnly = false;
  zipInput.placeholder = zipPlaceholder();
  zipPrompt.classList.remove('needs-click');
  showZipWorking(false);
  setZipStage(flow, 'prompt');
  showZipPromptSlide(true);
  takeZipKeyboard(flow);
}

// The keyboard: asked for, never waited for. No system focus after ZIP_FOCUS_HINT_MS (Windows
// refused it): "Click to type"; a click on the prompt asks again (allowed: it is the user's input
// to Xeni) and focuses the field.
function takeZipKeyboard(flow) {
  requestKeyboard('zip');
  zipInput.focus({ preventScroll: true });
  clearTimeout(zipFocusTimer);
  zipFocusTimer = setTimeout(() => {
    zipFocusTimer = null;
    if (zipFlow !== flow || flow.stage !== 'prompt') return;
    if (document.hasFocus()) return;
    zipInput.placeholder = zipPlaceholder(true);
    zipPrompt.classList.add('needs-click');
  }, ZIP_FOCUS_HINT_MS);
}

// The window got the focus (granted late, or after a click): the field takes it, the hint goes.
window.addEventListener('focus', () => {
  if (!zipFlow || zipFlow.stage !== 'prompt') return;
  zipInput.placeholder = zipPlaceholder();
  zipPrompt.classList.remove('needs-click');
  if (document.activeElement !== zipInput) zipInput.focus({ preventScroll: true });
});

// The notch is laid out and its intro (after the trip) is over.
function whenNotchShown() {
  const shown = () =>
    stage.classList.contains('mode-notch') && !stage.classList.contains('notch-intro') && !document.documentElement.classList.contains('swapping');
  if (shown()) return Promise.resolve();
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (shown()) finish();
    });
    const timer = setTimeout(() => finish(), ZIP_NOTCH_WAIT_MS);
    const finish = () => {
      observer.disconnect();
      clearTimeout(timer);
      resolve();
    };
    observer.observe(stage, { attributes: true, attributeFilter: ['class'] });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  });
}

// Enter: the zip goes to the shelf under the typed name (main cleans it), once it is made.
async function confirmZip() {
  const flow = zipFlow;
  if (!flow || flow.stage !== 'prompt') return;
  setZipStage(flow, 'finishing');
  zipInput.readOnly = true;
  zipWorkingTimer = setTimeout(() => showZipWorking(true), ZIP_WORKING_DELAY_MS);
  const result = await window.xeni.zipFinish(zipInput.value).catch(() => null);
  if (zipFlow !== flow || flow.stage !== 'finishing') return;
  const ok = Boolean(result && result.ok === true);
  await closeZipPrompt(flow, !ok);
}

// Esc (while it is being made too): the zip is deleted, nothing is added, the pending list goes.
function cancelZip() {
  const flow = zipFlow;
  if (!flow || !zipPromptStage(flow)) return;
  window.xeni.zipCancel();
  closeZipPrompt(flow, false).catch(() => zipFlow === flow && zipResetAll('error closing'));
}

// The island slides back to what it covered, the keyboard goes back, and a docked Xeni goes
// home to its dock. failed: the mascot shakes (and main drops the zip, if it still has one).
async function closeZipPrompt(flow, failed) {
  if (zipFlow !== flow || flow.stage === 'closing') return;
  const shown = zipPromptStage(flow);
  setZipStage(flow, 'closing');
  if (failed) window.xeni.zipCancel();
  showZipWorking(false);
  clearTimeout(zipFocusTimer);
  zipFocusTimer = null;
  zipPrompt.classList.remove('needs-click');
  zipInput.placeholder = ZIP_PLACEHOLDER;
  zipInput.blur();
  releaseKeyboard('zip');
  if (failed) shakeMascot();
  if (shown) showZipPromptSlide(false);
  if (flow.arrived) {
    // Docked: the slide back first, then home (still busy meanwhile).
    await zipWait(ZIP_SLIDE_MS);
    startSettling();
    window.xeni.zipLeaveNotch('zip');
  }
  endZipFlow(flow);
}

zipInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    const flow = zipFlow;
    confirmZip().catch(() => flow && zipFlow === flow && zipResetAll('error finishing'));
  } else if (event.key === 'Escape') {
    event.preventDefault();
    cancelZip();
  }
});

// Clicking the island (Windows refused the focus, or another app took it): the keyboard again.
// Waiting for more: back to typing (the keyboard asked for again, as when the prompt opened).
// The "add more" button has its own handlers.
zipPrompt.addEventListener('pointerdown', (event) => {
  if (!zipFlow || zipMore.contains(event.target)) return;
  if (zipFlow.stage === 'waiting') {
    zipResumeTyping(zipFlow);
    return;
  }
  if (zipFlow.stage !== 'prompt' && zipFlow.stage !== 'finishing') return;
  window.xeni.keyboard(true);
  requestAnimationFrame(() => zipInput.focus({ preventScroll: true }));
});

// "Add more": the press never moves the focus (the field gives it up in zipWaitForMore).
zipMore.addEventListener('mousedown', (event) => event.preventDefault());
zipMore.addEventListener('click', (event) => {
  event.preventDefault();
  zipWaitForMore();
});

// From main: progress while scanning and writing (progress after Enter keeps the flow alive), or
// a failure (the prompt closes with a shake; after Enter, zipFinish answers that itself).
window.xeni.onZipStatus((status) => {
  const flow = zipFlow;
  if (!flow || !status || typeof status !== 'object') return;
  if (status.state === 'progress' && typeof status.progress === 'number' && Number.isFinite(status.progress)) {
    setZipProgress(status.progress);
    flow.progressAt = performance.now();
  } else if (status.state === 'failed' && flow.stage !== 'finishing') {
    closeZipPrompt(flow, true).catch(() => zipFlow === flow && zipResetAll('error closing'));
  }
});
