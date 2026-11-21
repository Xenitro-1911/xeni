// Text snippets (F12): the notch island's input prompt for a snippet's input area. Main asks
// for it (xeni:snippet-ask { token, id, hint }: snippet-flow.js) when a snippet with an input
// area is clicked or dropped somewhere; this asks for the text and answers (the text, or null).
// It works like the zip name prompt:
//   - the open panel collapses first; docked as the small circle, Xeni first visits the notch
//     (zipVisitNotch, whenNotchShown: the zip prompt's own) and goes back afterwards
//     (zipLeaveNotch)
//   - the long island turns into a text field (system.js setLongIslandPrompt) with the
//     placeholder text as its hint
//   - the keyboard is first asked for as the zip prompt does it (keyboard-handoff.js: request,
//     the field focused with preventScroll; "Click to type" after SNIPPET_PROMPT_HINT_MS if Windows
//     refused; a click asks again, a late focus is taken; the field is focused again if the window
//     has focus and the field not); the prompt shows once the notch is laid out (whenNotchShown,
//     whichever way Xeni came); external drops additionally request a one-shot guarded field
//     click after the slide if ordinary focus failed; given back when it closes
//   - Enter answers with the text (empty: a shake), Esc cancels; main's xeni:snippet-ask-end
//     (its own time limit) closes it unanswered. A drag of the mascot cancels it
//   - while it is up the panel doesn't open (app.js), drops are ignored (shelf.js), Settings and
//     the zip prompt can't start; reminder alerts wait and xeni:island-free lets them go after
// It never starts while the zip prompt, Settings or another prompt has the island: it answers
// null at once (the mascot shakes).
// Globals for the other files: snippetPromptActive (app.js, shelf.js, settings/panel.js).
// Loaded after app.js, system.js, zip.js and snippets.js.
//
// Timers: the collapse and slide waits (as zip.js) and the handoff's one-shot hint timer.

const SNIPPET_PROMPT_COLLAPSE_MS = 260; // the panel's collapse (as zip.js)
const SNIPPET_PROMPT_SLIDE_MS = 250; // the island's slide (styles.css)
const SNIPPET_PROMPT_HINT_MS = 300; // as the zip prompt's ZIP_FOCUS_HINT_MS
const SNIPPET_PROMPT_HOLDER = 'snippet';
const SNIPPET_PROMPT_FOCUS_RETRIES = 6; // the field is focused again this many times (every ..._RETRY_MS)
const SNIPPET_PROMPT_FOCUS_RETRY_MS = 60; // if document.activeElement still isn't it
// Safety net (the zip flow's idea: zip.js zipSafetyCheck): while a prompt exists, one check per
// second resets a stale one, so a stuck prompt can never keep the panel from opening or Xeni from
// going home.
const SNIPPET_PROMPT_SAFETY_TICK_MS = 1000;
const SNIPPET_PROMPT_OPEN_LIMIT_MS = 8000; // from the ask to the field showing (collapse, trip, layout)
const SNIPPET_PROMPT_CLOSE_LIMIT_MS = 3000; // from Enter / Esc to the prompt being gone

// { token, stage: 'opening' | 'open' | 'closing', stageAt, visited, hint }
let snippetAsk = null;

function snippetPromptActive() {
  return snippetAsk !== null;
}

const snippetPrompt = document.createElement('div');
snippetPrompt.className = 'ni-snippet';
const snippetPromptInput = document.createElement('input');
snippetPromptInput.className = 'snippet-prompt-input';
snippetPromptInput.type = 'text';
snippetPromptInput.maxLength = 10000;
snippetPromptInput.spellcheck = false;
snippetPromptInput.autocomplete = 'off';
snippetPromptInput.setAttribute('aria-label', 'Snippet input');
snippetPrompt.append(snippetPromptInput);

const snippetPromptWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function snippetPromptBlocked() {
  return (
    (typeof zipBusy === 'function' && zipBusy()) ||
    islandPromptHeld ||
    (typeof settingsActive === 'function' && settingsActive()) ||
    (longIsland.prompt !== null && longIsland.prompt !== snippetPrompt && !longIsland.prompt.classList.contains('rem-notch-alert'))
  );
}

function setSnippetPromptHint(clickHint) {
  const hint = snippetAsk && snippetAsk.hint ? snippetAsk.hint : 'Type the text';
  snippetPromptInput.placeholder = clickHint ? `Click to type · ${hint}` : hint;
  snippetPrompt.classList.toggle('needs-click', clickHint);
}

// The keyboard: the zip prompt's own handoff (keyboard-handoff.js): asked for, never waited for;
// the field is focused with preventScroll; "Click to type" if Windows refused; a click asks again;
// a late window focus is taken. It is active only while the prompt is open.
const snippetPromptHandoff = window.XENI_KEYBOARD_HANDOFF.createKeyboardHandoff({
  holder: SNIPPET_PROMPT_HOLDER,
  hintMs: SNIPPET_PROMPT_HINT_MS,
  isActive: () => snippetAsk !== null && snippetAsk.stage === 'open',
  request: requestKeyboard,
  release: releaseKeyboard,
  ask: () => window.xeni.keyboard(true),
  focusField: () => snippetPromptInput.focus({ preventScroll: true }),
  fieldFocused: () => document.activeElement === snippetPromptInput,
  blurField: () => snippetPromptInput.blur(),
  hasFocus: () => document.hasFocus(),
  setHint: (on) => setSnippetPromptHint(on),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  requestFrame: (fn) => requestAnimationFrame(fn),
});

async function openSnippetPrompt(request) {
  const ask = { token: request.token, stage: 'opening', stageAt: performance.now(), visited: false, hint: typeof request.hint === 'string' ? request.hint : '' };
  snippetAsk = ask;
  const current = () => snippetAsk === ask && ask.stage === 'opening';
  if (isExpanded()) {
    clearLock();
    collapse();
    await snippetPromptWait(SNIPPET_PROMPT_COLLAPSE_MS);
    if (!current()) return;
  }
  if (isCircle()) {
    startSettling();
    const arrived = await window.xeni.zipVisitNotch('snippet').catch(() => false);
    if (snippetAsk !== ask) {
      // Ended on the way: back to the dock now that it has arrived (as the zip prompt does).
      if (arrived === true && !stage.classList.contains('dragging')) {
        startSettling();
        window.xeni.zipLeaveNotch('snippet');
      }
      return;
    }
    ask.visited = arrived === true;
    if (!ask.visited) {
      answerSnippetPrompt(null);
      return;
    }
  }
  // The notch laid out and its intro over (zip.js whenNotchShown: at once when it already is): the
  // moment the field can show and keep the text cursor. Event-driven, no fixed delay.
  await whenNotchShown();
  if (!current()) return;
  snippetPromptInput.value = '';
  setSnippetPromptHint(false);
  ask.stage = 'open';
  ask.stageAt = performance.now();
  setLongIslandPrompt(snippetPrompt);
  snippetPromptHandoff.take();
  if (request.drop === true) {
    // Let the island finish sliding before clicking its field. Cancellation invalidates both
    // this callback and main's one-shot token. No delayed input after the prompt closes.
    await snippetPromptWait(SNIPPET_PROMPT_SLIDE_MS);
    if (snippetAsk !== ask || ask.stage !== 'open') return;
    const rect = snippetPromptInput.getBoundingClientRect();
    // Main takes the keyboard for the window (foreground helper), answering { ok, reason? }; it
    // shows the reason in a toast when it fails. Either way the field is focused here, again a few
    // times if the page's focus hasn't moved; when main failed (or Windows still gives the window
    // no focus) the prompt stays open with "Click to type": a click on it asks again.
    window.xeni.snippets.promptKeyboard(ask.token, {
      x: rect.x, y: rect.y, width: rect.width, height: rect.height,
    }).catch(() => ({ ok: false })).then((result) => {
      if (snippetAsk !== ask || ask.stage !== 'open') return;
      if (!(result === true || (result && result.ok === true))) setSnippetPromptHint(true);
      const focusField = (retries) => {
        if (snippetAsk !== ask || ask.stage !== 'open') return;
        snippetPromptInput.focus({ preventScroll: true });
        if (document.activeElement === snippetPromptInput || retries <= 0) return;
        setTimeout(() => focusField(retries - 1), SNIPPET_PROMPT_FOCUS_RETRY_MS);
      };
      focusField(SNIPPET_PROMPT_FOCUS_RETRIES);
      setTimeout(() => {
        if (snippetAsk !== ask || ask.stage !== 'open') return;
        const focused = document.hasFocus();
        setSnippetPromptHint(!focused);
      }, SNIPPET_PROMPT_HINT_MS);
    });
  }
}

// Answers main (text, or null to cancel) and closes.
function answerSnippetPrompt(typed) {
  const ask = snippetAsk;
  if (!ask || ask.stage === 'closing') return;
  closeSnippetPrompt(ask);
  // Release the keyboard before main starts the paste click, so hand-back cannot steal it.
  window.xeni.snippets.answer(ask.token, typed);
}

async function closeSnippetPrompt(ask) {
  if (snippetAsk !== ask || ask.stage === 'closing') return;
  const shown = ask.stage === 'open';
  ask.stage = 'closing';
  ask.stageAt = performance.now();
  snippetPromptHandoff.release(); // the hint goes, the field is blurred, the keyboard goes back
  if (shown && longIsland.prompt === snippetPrompt) setLongIslandPrompt(null);
  if (ask.visited && !stage.classList.contains('dragging')) {
    await snippetPromptWait(SNIPPET_PROMPT_SLIDE_MS); // the slide back first, then home
    startSettling();
    window.xeni.zipLeaveNotch('snippet');
  }
  if (snippetAsk === ask) snippetAsk = null;
  stopSnippetPromptSafety();
  document.dispatchEvent(new Event('xeni:island-free')); // held reminder alerts may show
}

// --- Safety net ------------------------------------------------------------------------------------

let snippetSafetyTimer = null;

function startSnippetPromptSafety() {
  if (snippetSafetyTimer === null) snippetSafetyTimer = setInterval(snippetPromptSafetyCheck, SNIPPET_PROMPT_SAFETY_TICK_MS);
}

function stopSnippetPromptSafety() {
  clearInterval(snippetSafetyTimer);
  snippetSafetyTimer = null;
}

// Resets a prompt that is stale: it never showed, its field is gone, or it won't finish closing.
// (A prompt waiting for the user's text is not stale: main's own time limit ends that one.)
function snippetPromptSafetyCheck() {
  const ask = snippetAsk;
  if (!ask) {
    stopSnippetPromptSafety();
    return;
  }
  const age = performance.now() - ask.stageAt;
  let stale = null;
  if (ask.stage === 'opening' && age > SNIPPET_PROMPT_OPEN_LIMIT_MS) stale = 'the prompt did not show';
  else if (ask.stage === 'open' && longIsland.prompt !== snippetPrompt) stale = 'the prompt is not showing';
  else if (ask.stage === 'closing' && age > SNIPPET_PROMPT_CLOSE_LIMIT_MS) stale = 'the prompt did not finish closing';
  if (!stale) return;
  console.warn(`[xeni] snippet prompt reset: ${stale}`);
  if (ask.stage !== 'closing') {
    answerSnippetPrompt(null); // main ends the flow; the visit (if any) goes home
    shakeMascot();
    return;
  }
  // Stuck closing: let go of everything now.
  snippetAsk = null;
  stopSnippetPromptSafety();
  if (longIsland.prompt === snippetPrompt) setLongIslandPrompt(null);
  if (ask.visited && !stage.classList.contains('dragging')) {
    startSettling();
    window.xeni.zipLeaveNotch('snippet');
  }
  document.dispatchEvent(new Event('xeni:island-free'));
}

snippetPromptInput.addEventListener('keydown', (event) => {
  if (!snippetAsk || snippetAsk.stage !== 'open') return;
  if (event.key === 'Enter') {
    event.preventDefault();
    if (!snippetPromptInput.value) {
      shakeMascot();
      return;
    }
    answerSnippetPrompt(snippetPromptInput.value);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    answerSnippetPrompt(null);
  }
});

// A click on the prompt (Windows refused the focus, or another app took it): the keyboard again,
// as the zip prompt does it.
snippetPrompt.addEventListener('pointerdown', () => snippetPromptHandoff.pointerAsk());

// The window got the focus (granted late, or after a click): the field takes it, the hint goes.
window.addEventListener('focus', () => snippetPromptHandoff.windowFocus());

// A drag of the mascot cancels it (main ends the visit with the drag).
new MutationObserver(() => {
  if (snippetAsk && snippetAsk.stage !== 'closing' && stage.classList.contains('dragging')) answerSnippetPrompt(null);
}).observe(stage, { attributes: true, attributeFilter: ['class'] });

window.xeni.snippets.onAsk((request) => {
  if (!request || typeof request !== 'object' || typeof request.token !== 'string') return;
  if (snippetAsk || snippetPromptBlocked()) {
    window.xeni.snippets.answer(request.token, null);
    shakeMascot();
    return;
  }
  startSnippetPromptSafety();
  openSnippetPrompt(request).catch(() => answerSnippetPrompt(null));
});

window.xeni.snippets.onAskEnd((request) => {
  if (snippetAsk && request && request.token === snippetAsk.token) closeSnippetPrompt(snippetAsk);
});
