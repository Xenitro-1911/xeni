// Text snippets (F12): the notch island's input prompt for a snippet's input area. Main asks
// for it (xeni:snippet-ask { token, id, hint }: snippet-flow.js) when a snippet with an input
// area is clicked or dropped somewhere; this asks for the text and answers (the text, or null).
// It works like the zip name prompt:
//   - the open panel collapses first; docked as the small circle, Xeni first visits the notch
//     (zipVisitNotch, whenNotchShown: the zip prompt's own) and goes back afterwards
//     (zipLeaveNotch)
//   - the long island turns into a text field (system.js setLongIslandPrompt) with the
//     placeholder text as its hint
//   - the keyboard is asked for exactly as the zip prompt does it (requestKeyboard, the field
//     focused with preventScroll; "Click to type" after SNIPPET_PROMPT_HINT_MS if Windows refused;
//     a click on the field asks again, a late focus is taken); given back when it closes
//   - Enter answers with the text (empty: a shake), Esc cancels; main's xeni:snippet-ask-end
//     (its own time limit) closes it unanswered. A drag of the mascot cancels it
//   - while it is up the panel doesn't open (app.js), drops are ignored (shelf.js), Settings and
//     the zip prompt can't start; reminder alerts wait and xeni:island-free lets them go after
// It never starts while the zip prompt, Settings or another prompt has the island: it answers
// null at once (the mascot shakes).
// Globals for the other files: snippetPromptActive (app.js, shelf.js, settings/panel.js).
// Loaded after app.js, system.js, zip.js and snippets.js.
//
// Timers: the collapse and slide waits and the "Click to type" hint, all one-shot.

const SNIPPET_PROMPT_COLLAPSE_MS = 260; // the panel's collapse (as zip.js)
const SNIPPET_PROMPT_SLIDE_MS = 250; // the island's slide (styles.css)
const SNIPPET_PROMPT_HINT_MS = 300; // as the zip prompt's ZIP_FOCUS_HINT_MS
const SNIPPET_PROMPT_HOLDER = 'snippet';

// { token, stage: 'opening' | 'open' | 'closing', visited, hint }
let snippetAsk = null;
let snippetPromptHintTimer = null;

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

// The keyboard: asked for, never waited for (as takeZipKeyboard).
function takeSnippetPromptKeyboard(ask) {
  requestKeyboard(SNIPPET_PROMPT_HOLDER);
  snippetPromptInput.focus({ preventScroll: true });
  clearTimeout(snippetPromptHintTimer);
  snippetPromptHintTimer = setTimeout(() => {
    snippetPromptHintTimer = null;
    if (snippetAsk !== ask || ask.stage !== 'open' || document.hasFocus()) return;
    setSnippetPromptHint(true);
  }, SNIPPET_PROMPT_HINT_MS);
}

async function openSnippetPrompt(request) {
  const ask = { token: request.token, stage: 'opening', visited: false, hint: typeof request.hint === 'string' ? request.hint : '' };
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
    const arrived = await window.xeni.zipVisitNotch().catch(() => false);
    if (snippetAsk !== ask) {
      // Ended on the way: back to the dock now that it has arrived (as the zip prompt does).
      if (arrived === true && !stage.classList.contains('dragging')) {
        startSettling();
        window.xeni.zipLeaveNotch();
      }
      return;
    }
    ask.visited = arrived === true;
    if (!ask.visited) {
      answerSnippetPrompt(null);
      return;
    }
    await whenNotchShown(); // zip.js
    if (!current()) return;
  }
  snippetPromptInput.value = '';
  setSnippetPromptHint(false);
  ask.stage = 'open';
  setLongIslandPrompt(snippetPrompt);
  takeSnippetPromptKeyboard(ask);
}

// Answers main (text, or null to cancel) and closes.
function answerSnippetPrompt(typed) {
  const ask = snippetAsk;
  if (!ask || ask.stage === 'closing') return;
  window.xeni.snippets.answer(ask.token, typed);
  closeSnippetPrompt(ask);
}

async function closeSnippetPrompt(ask) {
  if (snippetAsk !== ask || ask.stage === 'closing') return;
  const shown = ask.stage === 'open';
  ask.stage = 'closing';
  clearTimeout(snippetPromptHintTimer);
  snippetPromptHintTimer = null;
  snippetPrompt.classList.remove('needs-click');
  snippetPromptInput.blur();
  releaseKeyboard(SNIPPET_PROMPT_HOLDER);
  if (shown && longIsland.prompt === snippetPrompt) setLongIslandPrompt(null);
  if (ask.visited && !stage.classList.contains('dragging')) {
    await snippetPromptWait(SNIPPET_PROMPT_SLIDE_MS); // the slide back first, then home
    startSettling();
    window.xeni.zipLeaveNotch();
  }
  if (snippetAsk === ask) snippetAsk = null;
  document.dispatchEvent(new Event('xeni:island-free')); // held reminder alerts may show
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
snippetPrompt.addEventListener('pointerdown', () => {
  if (!snippetAsk || snippetAsk.stage !== 'open') return;
  window.xeni.keyboard(true);
  requestAnimationFrame(() => snippetPromptInput.focus({ preventScroll: true }));
});

// The window got the focus (granted late, or after a click): the field takes it, the hint goes.
window.addEventListener('focus', () => {
  if (!snippetAsk || snippetAsk.stage !== 'open') return;
  setSnippetPromptHint(false);
  if (document.activeElement !== snippetPromptInput) snippetPromptInput.focus({ preventScroll: true });
});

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
  openSnippetPrompt(request).catch(() => answerSnippetPrompt(null));
});

window.xeni.snippets.onAskEnd((request) => {
  if (snippetAsk && request && request.token === snippetAsk.token) closeSnippetPrompt(snippetAsk);
});
