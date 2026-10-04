// Zip mode (F9), the drop and the name prompt. Zip mode itself (the wheel over the mascot, the
// pink, the shake) lives in app.js; main writes the zip (src/main/zip.js).
//   1. a drop in zip mode (shelf.js calls zipDrop with the dropped paths): main starts the zip at
//      once, scanning what was dropped and then writing it in the background. A refusal (e.g.
//      over 4 GB) arrives whenever the scan ends: the mascot shakes, the prompt closes (or never
//      opens) and nothing is made
//   2. once the mascot has eaten it (never waiting for the scan): the panel closes if it was
//      open; docked, Xeni travels to the notch first (main, without saving it); then the long
//      island slides to a text field ("Name your zip") and Xeni takes the keyboard (focus goes
//      back to the app that had it when the prompt closes)
//   3. Enter: main finishes the zip (a working state shows while it is still being made) and adds
//      it to the shelf under the typed name (empty: a date-and-time name). Esc (also while it is
//      still being made): the zip is deleted. Either way the island slides back to the view it
//      covered, and a docked Xeni goes back to its dock. A failure meanwhile (disk full, ...)
//      closes it with a shake
// While it runs (from the drop until it is done) the panel doesn't open, Xeni can't be moved,
// further drops are refused with a shake, and the wheel over the long island does nothing. It
// stays until Enter or Esc, whatever else is clicked; clicking the island focuses the field.
//
// Every stage change goes through setZipStage (logged, TEMP-DIAG) and re-arms one watchdog: a
// stage that makes no progress for too long (the prompt not shown ZIP_OPEN_LIMIT_MS after the
// drop, no progress from main for ZIP_FINISH_STALL_MS after Enter, a close that doesn't end)
// resets everything: the zip is cancelled (main deletes its temp file), the prompt closes, the
// keyboard goes back, the guard clears, a docked Xeni goes home, and the mascot shakes.
// Loaded after app.js, system.js and shelf.js, whose globals it uses (stage, isExpanded, isCircle,
// collapse, clearLock, startSettling, requestKeyboard, releaseKeyboard, whenMascotDoneEating,
// shakeMascot, islandPromptHeld, setLongIslandPrompt); shelf.js calls zipDrop and zipBusy.

const ZIP_EAT_WAIT_MS = 2500; // the most to wait for the mascot to finish eating
const ZIP_COLLAPSE_MS = 260; // the panel's collapse, before the island is shown
const ZIP_NOTCH_WAIT_MS = 2500; // the most to wait for the notch to be shown after the trip
const ZIP_SLIDE_MS = 250; // the island's slide (styles.css)
const ZIP_WORKING_DELAY_MS = 150; // Enter on a zip still being made: the working state after this
const ZIP_NAME_MAX_CHARS = 104; // 100 for the name, and room for a typed ".zip"
// Watchdog limits, per stage (none while the prompt waits for a name).
const ZIP_OPEN_LIMIT_MS = ZIP_EAT_WAIT_MS + 5000; // drop -> prompt shown
const ZIP_FINISH_STALL_MS = 30000; // Enter -> done, with no progress from main meanwhile
const ZIP_CLOSE_LIMIT_MS = 3000; // closing -> done

// stage: 'starting' (eating, the trip) | 'prompt' | 'finishing' | 'closing'; started: the scan's
// outcome ('pending' | 'ok' | 'refused'); tripped: a docked Xeni went to (or is on its way to)
// the notch for it; arrived: it got there.
let zipFlow = null;
let zipFlowCount = 0;
let zipWorkingTimer = null;
let zipWatchdog = null;

// Used by shelf.js and app.js: a zip is under way (from its drop until it is done).
function zipBusy() {
  return zipFlow !== null;
}

const zipWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function zipLog(flow, text) {
  console.log(`[TEMP-DIAG] zip #${flow.n}: ${text}`); // TEMP-DIAG
}

// --- The prompt (a slide of the long island, system.js) -------------------------------------------

const zipPrompt = document.createElement('div');
zipPrompt.className = 'ni-zip';
const zipInput = document.createElement('input');
zipInput.className = 'zip-input';
zipInput.type = 'text';
zipInput.placeholder = 'Name your zip';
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

// --- Stages and the watchdog -----------------------------------------------------------------------

function setZipStage(flow, stage, why) {
  zipLog(flow, `${flow.stage} -> ${stage}${why ? ` (${why})` : ''}`);
  flow.stage = stage;
  armZipWatchdog(flow);
}

function armZipWatchdog(flow) {
  clearTimeout(zipWatchdog);
  zipWatchdog = null;
  const limit =
    flow.stage === 'starting' ? ZIP_OPEN_LIMIT_MS
    : flow.stage === 'finishing' ? ZIP_FINISH_STALL_MS
    : flow.stage === 'closing' ? ZIP_CLOSE_LIMIT_MS
    : 0;
  if (limit) zipWatchdog = setTimeout(() => resetZipFlow(flow, `watchdog: stuck in "${flow.stage}"`), limit);
}

// Back to a clean state at once, whatever the flow was doing.
function resetZipFlow(flow, why) {
  if (zipFlow !== flow) return;
  zipLog(flow, `reset (${why})`);
  window.xeni.zipCancel();
  showZipWorking(false);
  zipInput.blur();
  releaseKeyboard('zip');
  setLongIslandPrompt(null);
  if (flow.arrived) {
    startSettling();
    window.xeni.zipLeaveNotch();
  }
  endZipFlow(flow);
  shakeMascot();
}

function endZipFlow(flow) {
  if (zipFlow !== flow) return;
  clearTimeout(zipWatchdog);
  zipWatchdog = null;
  zipLog(flow, 'done');
  zipFlow = null;
  islandPromptHeld = false;
}

// --- The flow --------------------------------------------------------------------------------------

// shelf.js: a drop in zip mode (absolute paths of the dropped files and folders).
function zipDrop(paths) {
  if (zipFlow) {
    zipLog(zipFlow, `drop refused (busy, stage "${zipFlow.stage}")`);
    shakeMascot();
    return;
  }
  const flow = { n: ++zipFlowCount, stage: 'idle', started: 'pending', tripped: false, arrived: false };
  zipFlow = flow;
  islandPromptHeld = true;
  setZipProgress(0);
  setZipStage(flow, 'starting', `${paths.length} dropped`);
  // The scan's outcome comes whenever it comes; it never holds up the prompt.
  window.xeni
    .zipStart(paths)
    .catch(() => null)
    .then((result) => {
      if (zipFlow !== flow) return;
      flow.started = result && result.ok === true ? 'ok' : 'refused';
      zipLog(flow, `scan ${flow.started}${result && result.reason ? ` (${result.reason})` : ''}`);
      if (flow.started === 'refused') return closeZipPrompt(flow, true);
      return null;
    })
    .catch((err) => resetZipFlow(flow, `error after the scan: ${err && err.message}`));
  whenMascotDoneEating(ZIP_EAT_WAIT_MS)
    .then(() => openZipPrompt(flow))
    .catch((err) => resetZipFlow(flow, `error opening the prompt: ${err && err.message}`));
}

async function openZipPrompt(flow) {
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  zipLog(flow, 'eaten');
  if (isExpanded()) {
    zipLog(flow, 'closing the panel');
    clearLock();
    collapse();
    await zipWait(ZIP_COLLAPSE_MS);
  }
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  if (isCircle()) {
    flow.tripped = true;
    zipLog(flow, 'docked: visiting the notch');
    startSettling();
    const arrived = await window.xeni.zipVisitNotch().catch(() => false);
    flow.arrived = arrived === true;
    zipLog(flow, `visit: ${flow.arrived ? 'arrived' : 'failed'}`);
    if (zipFlow !== flow || flow.stage !== 'starting') {
      // It ended on the way (a refusal or reset): back to the dock now that it has arrived.
      if (flow.arrived) {
        startSettling();
        window.xeni.zipLeaveNotch();
      }
      return;
    }
    if (!flow.arrived) {
      resetZipFlow(flow, 'could not reach the notch');
      return;
    }
    await whenNotchShown();
  }
  if (zipFlow !== flow || flow.stage !== 'starting') return;
  zipInput.value = '';
  zipInput.readOnly = false;
  showZipWorking(false);
  setLongIslandPrompt(zipPrompt);
  requestKeyboard('zip');
  zipInput.focus();
  setZipStage(flow, 'prompt');
}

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
  setZipStage(flow, 'finishing', 'Enter');
  zipInput.readOnly = true;
  zipWorkingTimer = setTimeout(() => showZipWorking(true), ZIP_WORKING_DELAY_MS);
  const result = await window.xeni.zipFinish(zipInput.value).catch(() => null);
  if (zipFlow !== flow || flow.stage !== 'finishing') return;
  const ok = Boolean(result && result.ok === true);
  zipLog(flow, `finish ${ok ? 'ok' : 'failed'}`);
  await closeZipPrompt(flow, !ok);
}

// Esc (while it is being made too): the zip is deleted, nothing is added.
function cancelZip() {
  const flow = zipFlow;
  if (!flow || (flow.stage !== 'prompt' && flow.stage !== 'finishing')) return;
  window.xeni.zipCancel();
  closeZipPrompt(flow, false, 'Esc').catch((err) => resetZipFlow(flow, `error closing: ${err && err.message}`));
}

// The island slides back to what it covered, the keyboard goes back, and a docked Xeni goes
// home to its dock. failed: the mascot shakes (and main drops the zip, if it still has one).
async function closeZipPrompt(flow, failed, why) {
  if (zipFlow !== flow || flow.stage === 'closing') return;
  const shown = flow.stage === 'prompt' || flow.stage === 'finishing';
  setZipStage(flow, 'closing', why || (failed ? 'failed' : 'finished'));
  if (failed) window.xeni.zipCancel();
  showZipWorking(false);
  zipInput.blur();
  releaseKeyboard('zip');
  if (failed) shakeMascot();
  if (shown) setLongIslandPrompt(null);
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
    confirmZip().catch((err) => flow && resetZipFlow(flow, `error finishing: ${err && err.message}`));
  } else if (event.key === 'Escape') {
    event.preventDefault();
    cancelZip();
  }
});

// Clicking the island (after clicking another app, say) gives the field the keyboard again.
zipPrompt.addEventListener('pointerdown', () => {
  if (!zipFlow || (zipFlow.stage !== 'prompt' && zipFlow.stage !== 'finishing')) return;
  window.xeni.keyboard(true);
  requestAnimationFrame(() => zipInput.focus());
});

// From main: progress while scanning and writing (each one re-arms the watchdog after Enter), or
// a failure (the prompt closes with a shake; after Enter, zipFinish answers that itself).
window.xeni.onZipStatus((status) => {
  const flow = zipFlow;
  if (!flow || !status || typeof status !== 'object') return;
  if (status.state === 'progress' && typeof status.progress === 'number' && Number.isFinite(status.progress)) {
    setZipProgress(status.progress);
    if (flow.stage === 'finishing') armZipWatchdog(flow);
  } else if (status.state === 'failed' && flow.stage !== 'finishing') {
    zipLog(flow, 'main: failed');
    closeZipPrompt(flow, true).catch((err) => resetZipFlow(flow, `error closing: ${err && err.message}`));
  }
});
