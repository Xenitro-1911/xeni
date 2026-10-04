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
// further drops are refused with a shake, and the wheel over the long island does nothing. It
// stays until Enter or Esc, whatever else is clicked; clicking the island focuses the field.
//
// The safety net: zipSafetyCheck, run every ZIP_SAFETY_TICK_MS while anything of a flow is set,
// and at the start of every hover, every drop and every prompt show or hide. It resets (one path,
// zipResetAll, which nothing can skip) when the guard is set with no flow, when a flow hasn't
// reached its prompt ZIP_OPEN_LIMIT_MS after the drop, when the prompt it should show isn't
// showing, when main has no job for a flow that needs one, after ZIP_FINISH_STALL_MS without
// progress after Enter, or when a close doesn't end within ZIP_CLOSE_LIMIT_MS.
// Loaded after app.js, system.js and shelf.js, whose globals it uses (stage, isExpanded, isCircle,
// collapse, clearLock, startSettling, requestKeyboard, releaseKeyboard, whenMascotDoneEating,
// shakeMascot, islandPromptHeld, setLongIslandPrompt, longIsland, niMediaPart, systemWatching,
// updateSystemWatch, privacyWatching, updatePrivacyWatch); shelf.js calls zipDrop, zipBusy and
// zipSafetyCheck, app.js zipSafetyCheck.

const ZIP_EAT_WAIT_MS = 2500; // the most to wait for the mascot to finish eating
const ZIP_COLLAPSE_MS = 260; // the panel's collapse, before the island is shown
const ZIP_NOTCH_WAIT_MS = 2500; // the most to wait for the notch to be shown after the trip
const ZIP_SLIDE_MS = 250; // the island's slide (styles.css)
const ZIP_WORKING_DELAY_MS = 150; // Enter on a zip still being made: the working state after this
const ZIP_NAME_MAX_CHARS = 104; // 100 for the name, and room for a typed ".zip"
const ZIP_FOCUS_HINT_MS = 300; // no system focus by then: "Click to type"
const ZIP_PLACEHOLDER = 'Name your zip';
const ZIP_CLICK_HINT = 'Click to type';
// The safety net.
const ZIP_SAFETY_TICK_MS = 1000;
const ZIP_OPEN_LIMIT_MS = 10000; // drop -> prompt shown
const ZIP_FINISH_STALL_MS = 30000; // Enter -> done, with no progress from main meanwhile
const ZIP_CLOSE_LIMIT_MS = 3000; // closing -> done
const ZIP_MAIN_CHECK_MS = 2000; // main's job is asked about at most this often
const ZIP_MAIN_GRACE_MS = 1500; // a just-started flow whose job main hasn't registered yet

// The flow: { n, stage: 'starting' (eating, the trip) | 'prompt' | 'finishing' | 'closing',
// startedAt, stageAt, progressAt, started: the scan's outcome ('pending' | 'ok' | 'refused'),
// tripped: a docked Xeni went to (or is on its way to) the notch for it, arrived: it got there }.
let zipFlow = null;
let zipFlowCount = 0;
let zipWorkingTimer = null;
let zipFocusTimer = null;
let zipSafetyTimer = null;
let zipMainAskedAt = -Infinity;

function zipDiag(text) {
  console.log(`[TEMP-DIAG] zip #${zipFlow ? zipFlow.n : '-'}: ${text}`); // TEMP-DIAG
}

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
zipPrompt.append(zipInput, zipWorking);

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
const ZIP_DIAG_FIRST_MS = 500; // TEMP-DIAG
const zipSlide = { token: 0, running: false, startedAt: 0, animations: [] };
let zipVisualTimer = null;
let zipVisualTicks = 0;
let zipLastSampleAt = null; // TEMP-DIAG
let zipSignalsSentAt = null; // TEMP-DIAG

const zipSlides = () => [['media', niMediaContent], ['system', systemLine], ['prompt', zipPrompt]];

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

// Puts every scroll offset back to 0; logs any that wasn't (TEMP-DIAG). Returns whether one was.
function zipResetScroll(origin) {
  const scrolled = zipScrolled();
  if (!scrolled.length) return false;
  console.log(`[TEMP-DIAG] zip #${zipFlow ? zipFlow.n : '-'}: SCROLL RESET (${origin}): ${scrolled.map((el) => `${describeElement(el)} ${el.scrollLeft},${el.scrollTop}`).join('; ')}`); // TEMP-DIAG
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
  zipDiag(`prompt slide ${on ? 'in' : 'out'} started (${animations.length} animations)`);
  Promise.race([Promise.all(animations.map((animation) => animation.finished.catch(() => {}))), zipWait(ZIP_SLIDE_FALLBACK_MS)])
    .catch(() => {})
    .finally(() => finishZipSlide(token, on));
  // This transparent window can keep presenting an old frame of the island: ask main to repaint.
  window.xeni.animStall();
  clearTimeout(zipVisualTimer);
  zipVisualTicks = 0;
  zipVisualTimer = setTimeout(() => zipVisualTick(on), ZIP_VISUAL_FIRST_CHECK_MS);
  if (on) setTimeout(() => zipFlow && zipFlow.stage === 'prompt' && zipVisualDiag('500 ms after the prompt was shown'), ZIP_DIAG_FIRST_MS); // TEMP-DIAG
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
    zipDiag(`prompt slide ${on ? 'in' : 'out'} finished`);
  }
}

// The self-check, ZIP_VISUAL_FIRST_CHECK_MS after a slide and every ZIP_VISUAL_CHECK_MS while the
// prompt is up (and a TEMP-DIAG snapshot every second tick).
function zipVisualTick(on) {
  zipVisualTimer = null;
  zipCheckVisuals(on ? 'prompt up' : 'after the slide back');
  if (!on || !zipFlow || (zipFlow.stage !== 'prompt' && zipFlow.stage !== 'finishing')) return;
  zipVisualTicks += 1;
  if (zipVisualTicks % 2 === 0) zipVisualDiag('every 2 s while the prompt is up'); // TEMP-DIAG
  zipVisualTimer = setTimeout(() => zipVisualTick(true), ZIP_VISUAL_CHECK_MS);
}

function describeElement(el) {
  if (!el) return 'none';
  const cls = typeof el.className === 'string' ? el.className.split(' ').filter(Boolean).slice(0, 3).join('.') : '';
  return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls ? `.${cls}` : ''}`;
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
  const scrolled = zipScrolled();
  if (scrolled.length) problems.push(`scrolled: ${scrolled.map((el) => `${describeElement(el)} ${el.scrollLeft},${el.scrollTop}`).join(', ')}`);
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
    if (!hit || !zipPrompt.contains(hit)) problems.push(`input covered by ${describeElement(hit)}`);
  } else {
    if (zipPrompt.isConnected && inPlace(zipPrompt)) problems.push('prompt: still in place');
    const current = !longIsland.media || longIsland.current === 'system' ? systemLine : niMediaContent;
    if (!inPlace(current)) problems.push(`${current === systemLine ? 'system line' : 'media'}: not in place`);
  }
  if (!problems.length) return true;
  console.log(`[TEMP-DIAG] zip #${zipFlow ? zipFlow.n : '-'}: VISUAL FIX (${phase}): ${problems.join('; ')}`); // TEMP-DIAG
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

// TEMP-DIAG: a snapshot of the long island (state names and numbers only).
window.xeni.onSystem(() => { zipLastSampleAt = performance.now(); }); // TEMP-DIAG
function zipVisualDiag(when) { // TEMP-DIAG
  const rect = (el) => { const r = el.getBoundingClientRect(); return `${r.left.toFixed(0)},${r.top.toFixed(0)} ${r.width.toFixed(0)}x${r.height.toFixed(0)}`; }; // TEMP-DIAG
  const slide = ([name, el]) => { if (!el.isConnected) return `${name}: not mounted`; const st = getComputedStyle(el); return `${name}: [${el.className}] display ${st.display}, visibility ${st.visibility}, opacity ${st.opacity}, transform ${st.transform}, pointer-events ${st.pointerEvents}, z-index ${st.zIndex}, rect ${rect(el)}`; }; // TEMP-DIAG
  const anims = document.getAnimations().map((a) => `${a.constructor.name}:${a.playState}@${describeElement(a.effect && a.effect.target)}`); // TEMP-DIAG
  const part = niMediaPart.getBoundingClientRect(); // TEMP-DIAG
  const input = zipInput.getBoundingClientRect(); // TEMP-DIAG
  const at = (x, y) => describeElement(document.elementFromPoint(x, y)); // TEMP-DIAG
  const age = (t) => (t === null ? 'never' : `${(performance.now() - t).toFixed(0)} ms`); // TEMP-DIAG
  console.log(`[TEMP-DIAG] zip #${zipFlow ? zipFlow.n : '-'}: SNAPSHOT (${when}) | ${zipSlides().map(slide).join(' | ')}` + // TEMP-DIAG
    ` | animations ${anims.length}: ${anims.join(', ') || 'none'}` + // TEMP-DIAG
    ` | carousel: media ${longIsland.media}, current ${longIsland.current}, prompt ${longIsland.prompt === zipPrompt ? 'zip' : longIsland.prompt ? 'other' : 'none'}; slide running ${zipSlide.running}, token ${zipSlide.token}, visual timer ${zipVisualTimer !== null}; island classes [${niMediaPart.className}]` + // TEMP-DIAG
    ` | island rect ${rect(niMediaPart)}, window ${window.innerWidth}x${window.innerHeight}` + // TEMP-DIAG
    ` | active ${describeElement(document.activeElement)} ${document.activeElement ? rect(document.activeElement) : ''}` + // TEMP-DIAG
    ` | hit at island centre ${at(part.left + part.width / 2, part.top + part.height / 2)}, at input centre ${at(input.left + input.width / 2, input.top + input.height / 2)}` + // TEMP-DIAG
    ` | last system sample ${age(zipLastSampleAt)} ago, sampler signal ${systemWatching} (re-sent by zip ${age(zipSignalsSentAt)} ago)` + // TEMP-DIAG
    ` | scroll chain: ${zipScrollChain().map((el) => { const st = getComputedStyle(el); return `${describeElement(el)} ${el.scrollLeft},${el.scrollTop} overflow ${st.overflowX}/${st.overflowY}`; }).join('; ')}`); // TEMP-DIAG
} // TEMP-DIAG
function zipScrollDiag(when) { // TEMP-DIAG
  if (!zipFlow) return; // TEMP-DIAG
  const tops = zipSlides().map(([name, el]) => `${name} ${el.isConnected ? el.getBoundingClientRect().top.toFixed(0) : '-'}`).join(', '); // TEMP-DIAG
  const offsets = zipScrollChain().map((el) => `${describeElement(el)} ${el.scrollLeft},${el.scrollTop}`).join('; '); // TEMP-DIAG
  console.log(`[TEMP-DIAG] zip #${zipFlow.n}: SCROLL (${when}) island top ${niMediaPart.getBoundingClientRect().top.toFixed(0)} | slides ${tops} | ${offsets}`); // TEMP-DIAG
} // TEMP-DIAG
window.addEventListener('blur', () => zipScrollDiag('window blur')); // TEMP-DIAG
window.addEventListener('focus', () => zipScrollDiag('window focus')); // TEMP-DIAG
zipInput.addEventListener('focus', () => zipScrollDiag('input focus')); // TEMP-DIAG
zipInput.addEventListener('blur', () => zipScrollDiag('input blur')); // TEMP-DIAG
zipPrompt.addEventListener('pointerdown', () => zipScrollDiag('prompt click'), true); // TEMP-DIAG
document.addEventListener('scroll', (event) => { if (zipScrollChain().includes(event.target) || event.target === document) zipScrollDiag(`scrolled: ${describeElement(event.target === document ? document.scrollingElement : event.target)}`); }, true); // TEMP-DIAG

// --- Stages ----------------------------------------------------------------------------------------

function setZipStage(flow, stage) {
  zipDiag(`${flow.stage} -> ${stage}`);
  flow.stage = stage;
  flow.stageAt = performance.now();
  flow.progressAt = flow.stageAt;
}

// The safety tick runs only while something of a flow is set.
function startZipSafety() {
  if (zipSafetyTimer) return;
  zipDiag('safety tick armed');
  zipSafetyTimer = setInterval(() => zipSafetyCheck('tick'), ZIP_SAFETY_TICK_MS);
}

function stopZipSafety() {
  if (!zipSafetyTimer || zipFlow || islandPromptHeld) return;
  clearInterval(zipSafetyTimer);
  zipSafetyTimer = null;
  zipDiag('safety tick cleared');
}

// --- The one reset ---------------------------------------------------------------------------------

// Back to a clean state at once, whatever the flow (if any) was doing: the prompt closes, main
// drops its job (and its temp file), the keyboard goes back, a docked Xeni goes home, the guard
// and every flow state clear, the sampler and the privacy poller are told the notch is shown
// again, and main repaints. Every call to main here is safe twice or out of order (main ignores a
// cancel with no job and a leave with no visit). The mascot shakes only if a prompt was showing.
function zipResetAll(reason) {
  const flow = zipFlow;
  const wasShowing = zipPromptShowing() || Boolean(flow && (flow.stage === 'prompt' || flow.stage === 'finishing'));
  console.log(`[TEMP-DIAG] zip #${flow ? flow.n : '-'}: RESET (${reason}; stage ${flow ? flow.stage : 'none'}, guard ${islandPromptHeld}, prompt showing ${zipPromptShowing()})`); // TEMP-DIAG
  clearTimeout(zipWorkingTimer);
  zipWorkingTimer = null;
  clearTimeout(zipFocusTimer);
  zipFocusTimer = null;
  zipFlow = null;
  islandPromptHeld = false;
  window.xeni.zipCancel();
  zipPrompt.classList.remove('working', 'needs-click');
  zipInput.placeholder = ZIP_PLACEHOLDER;
  zipInput.blur();
  releaseKeyboard('zip');
  if (typeof longIsland === 'object' && longIsland.prompt === zipPrompt) showZipPromptSlide(false, true);
  if (flow && flow.tripped) startSettling();
  window.xeni.zipLeaveNotch(); // a visit still on its way is sent home when it arrives (openZipPrompt)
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
  zipSignalsSentAt = performance.now(); // TEMP-DIAG
  console.log(`[TEMP-DIAG] zip: visibility signals re-sent (system ${systemWatching}, privacy ${typeof privacyWatching === 'boolean' ? privacyWatching : 'n/a'})`); // TEMP-DIAG
  window.xeni.animStall(); // repaint
  stopZipSafety();
  if (wasShowing) shakeMascot();
}

// A flow that ended normally (Enter, Esc, a refusal handled by closeZipPrompt).
function endZipFlow(flow) {
  if (zipFlow !== flow) return;
  zipDiag('done');
  clearTimeout(zipFocusTimer);
  zipFocusTimer = null;
  zipFlow = null;
  islandPromptHeld = false;
  stopZipSafety();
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
  else if (flow.stage === 'prompt' && !zipPromptShowing()) stale = 'the prompt is not showing';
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
  zipMainAskedAt = now;
  window.xeni
    .zipState()
    .then((state) => {
      if (zipFlow !== flow || !state || typeof state !== 'object') return;
      const needsJob = flow.stage === 'prompt' || flow.stage === 'finishing' || (flow.stage === 'starting' && performance.now() - flow.startedAt > ZIP_MAIN_GRACE_MS);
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
    zipDiag('drop refused: a zip is under way');
    shakeMascot();
    return;
  }
  const now = performance.now();
  const flow = { n: ++zipFlowCount, stage: 'idle', startedAt: now, stageAt: now, progressAt: now, started: 'pending', tripped: false, arrived: false };
  zipFlow = flow;
  islandPromptHeld = true;
  zipDiag(`guard set (${paths.length} dropped)`);
  setZipProgress(0);
  setZipStage(flow, 'starting');
  startZipSafety();
  // A job main may still hold from an earlier flow (none is under way here) is dropped first, so
  // main and the page agree; the cancel and the start reach main in this order.
  window.xeni.zipCancel();
  // The scan's outcome comes whenever it comes; it never holds up the prompt.
  window.xeni
    .zipStart(paths)
    .catch(() => null)
    .then((result) => {
      if (zipFlow !== flow) return null;
      flow.started = result && result.ok === true ? 'ok' : 'refused';
      zipDiag(`main: scan ${flow.started}${result && result.reason ? ` (${result.reason})` : ''}`);
      if (flow.started === 'refused') return closeZipPrompt(flow, true);
      return null;
    })
    .catch(() => zipFlow === flow && zipResetAll('error after the scan'));
  whenMascotDoneEating(ZIP_EAT_WAIT_MS)
    .then(() => openZipPrompt(flow))
    .catch(() => zipFlow === flow && zipResetAll('error opening the prompt'));
}

async function openZipPrompt(flow) {
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  zipDiag('eaten');
  if (isExpanded()) {
    clearLock();
    collapse();
    await zipWait(ZIP_COLLAPSE_MS);
  }
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  if (isCircle()) {
    flow.tripped = true;
    startSettling();
    zipDiag('docked: visiting the notch');
    const arrived = await window.xeni.zipVisitNotch().catch(() => false);
    flow.arrived = arrived === true;
    zipDiag(`visit: ${flow.arrived ? 'arrived' : 'did not arrive'}`);
    if (zipFlow !== flow || flow.stage !== 'starting') {
      // It ended on the way (a refusal or reset): back to the dock now that it has arrived.
      if (flow.arrived) {
        startSettling();
        window.xeni.zipLeaveNotch();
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
  zipInput.placeholder = ZIP_PLACEHOLDER;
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
  zipDiag(`keyboard asked (page focus ${document.hasFocus()})`);
  requestKeyboard('zip');
  zipInput.focus({ preventScroll: true });
  clearTimeout(zipFocusTimer);
  zipFocusTimer = setTimeout(() => {
    zipFocusTimer = null;
    if (zipFlow !== flow || flow.stage !== 'prompt') return;
    if (document.hasFocus()) {
      zipDiag('keyboard granted');
      return;
    }
    zipDiag(`keyboard not granted after ${ZIP_FOCUS_HINT_MS} ms: "click to type"`);
    zipInput.placeholder = ZIP_CLICK_HINT;
    zipPrompt.classList.add('needs-click');
  }, ZIP_FOCUS_HINT_MS);
}

// The window got the focus (granted late, or after a click): the field takes it, the hint goes.
window.addEventListener('focus', () => {
  if (!zipFlow || zipFlow.stage !== 'prompt') return;
  zipDiag('window focused: field focused');
  zipInput.placeholder = ZIP_PLACEHOLDER;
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
  zipDiag(`main: finish ${ok ? 'ok' : 'failed'}`);
  await closeZipPrompt(flow, !ok);
}

// Esc (while it is being made too): the zip is deleted, nothing is added.
function cancelZip() {
  const flow = zipFlow;
  if (!flow || (flow.stage !== 'prompt' && flow.stage !== 'finishing')) return;
  zipDiag('Esc');
  window.xeni.zipCancel();
  closeZipPrompt(flow, false).catch(() => zipFlow === flow && zipResetAll('error closing'));
}

// The island slides back to what it covered, the keyboard goes back, and a docked Xeni goes
// home to its dock. failed: the mascot shakes (and main drops the zip, if it still has one).
async function closeZipPrompt(flow, failed) {
  if (zipFlow !== flow || flow.stage === 'closing') return;
  const shown = flow.stage === 'prompt' || flow.stage === 'finishing';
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
    window.xeni.zipLeaveNotch();
  }
  endZipFlow(flow);
}

zipInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === 'Escape') zipVisualDiag(`${event.key} pressed`); // TEMP-DIAG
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
zipPrompt.addEventListener('pointerdown', () => {
  if (!zipFlow || (zipFlow.stage !== 'prompt' && zipFlow.stage !== 'finishing')) return;
  zipDiag(`prompt clicked: keyboard asked again (page focus ${document.hasFocus()})`);
  window.xeni.keyboard(true);
  requestAnimationFrame(() => zipInput.focus({ preventScroll: true }));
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
    zipDiag('main: failed');
    closeZipPrompt(flow, true).catch(() => zipFlow === flow && zipResetAll('error closing'));
  }
});
