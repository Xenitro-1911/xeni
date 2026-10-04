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

function showZipPromptSlide(on) {
  setLongIslandPrompt(on ? zipPrompt : null);
  zipDiag(`prompt ${on ? 'shown' : 'hidden'}`);
  // This transparent window can keep presenting an old frame of the island: ask main to repaint.
  window.xeni.animStall();
  zipSafetyCheck(on ? 'prompt shown' : 'prompt hidden');
}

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
  if (typeof longIsland === 'object' && longIsland.prompt === zipPrompt) setLongIslandPrompt(null);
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
  zipInput.focus();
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
  if (document.activeElement !== zipInput) zipInput.focus();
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
  requestAnimationFrame(() => zipInput.focus());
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
