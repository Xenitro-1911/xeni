// Text snippets (F12): the layer in island 1, the editor and the preview in island 2. Main keeps
// the list (src/main/snippets.js) and takes snippets out (src/main/snippet-flow.js); this shows
// them and reports. Snippets are named by id; all text is set with textContent.
//   - launcher: a gold star. Its layer is a honeycomb (dotgrid.js, like Projects): a "+" first,
//     then one amber dot per snippet with its name's first letter
//   - hover a dot SNIPPET_PREVIEW_DELAY_MS: island 2 shows its name and full text (monospace,
//     the input area highlighted); it goes when the hover ends
//   - click: copied to the clipboard (main), a check flashes on the dot. With an input area, the
//     notch prompt asks for it first (snippet-prompt.js) and the filled-in text is copied
//   - drag a dot out (an HTML drag): it carries only SNIPPET_DRAG_TYPE, never text, for every
//     snippet. Main hears the start and the end and does the rest, whatever the target did: unless
//     released over Xeni itself, the text is delivered at the release point (after the prompt for
//     an input area); then a check on the mascot. Nothing is ever removed by dragging
//   - "+" or Edit (right-click menu: Edit, Remove): the editor in island 2: Name, Shortcut
//     (monospace; tabs and line breaks kept, Tab types a tab), "Make input" (the selection
//     becomes the input area, highlighted; marking again moves it), "Clear input", Save,
//     Cancel. The marked area follows the text as it is edited (snippet-text.js adjustRange).
//     It holds the panel open; Esc, Cancel, the panel closing, the layer closing or another
//     island 2 view cancel it without saving
// The editor takes the keyboard the way the zip name prompt does (keyboard-handoff.js: request,
// the Name field focused with preventScroll and its text selected when editing, "Click to type"
// when Windows refuses, a click anywhere on it asks again) and gives it back when it closes,
// however it closes. Tab moves Name to Shortcut, Esc cancels.
// Globals for the other files: snippetsDraggingOut (app.js, shelf.js).
// Loaded after app.js, dotgrid.js, launcher.js and projects.js (createDotGrid, registerFeature,
// FEATURE_COLORS, svgIcon, claimIsland2, PLUS_ICON, requestKeyboard, releaseKeyboard,
// holdPanelOpen, releasePanelHold, shakeMascot, isExpanded, reportUiState, reducedMotion) and
// ../shared/snippet-text.js.
//
// Timers: the preview delay, the "Click to type" hint and the check flashes' ends; none at rest.

const SNIPPET_PREVIEW_DELAY_MS = 150;
const SNIPPET_FOCUS_HINT_MS = 300;
const SNIPPET_DRAG_TYPE = 'application/x-xeni-snippet';
const SNIPPET_EDITOR_HOLDER = 'snippet-editor';
// Shades of amber, picked by the snippet's place in the list; dark text on the light ones.
const SNIPPET_COLORS = ['#f2a516', '#d98b0b', '#f5b942', '#c27410', '#e89a1c', '#ffc65a', '#b8690c', '#eaa830'];
const SNIPPET_FORM_ERRORS = {
  name: 'Give it a name (1 to 40 characters)',
  text: 'The shortcut needs 1 to 10,000 characters',
  input: 'The input area is outside the text',
  full: 'You can keep up to 100 snippets',
  missing: 'This snippet no longer exists',
};

const STAR_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.6l2.5 5.2 5.7.8-4.1 4 1 5.7L12 16.6l-5.1 2.7 1-5.7-4.1-4 5.7-.8z"/></svg>';
const SNIPPET_CHECK_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 12.5l4.2 4.2 8.8-9.4"/></svg>';

const snipRules = window.XENI_SNIPPET_TEXT;
let snippetsList = [];
let snippetsLayerOpen = false;
let snippetDraggingId = null;
let snippetPreviewTimer = null;
let snippetMenuFor = null;
const snippetDots = new Map(); // id -> dot element

const snipEl = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

// Used by app.js (the window stays clickable while it is dragged out) and shelf.js (no drop on
// Xeni meanwhile).
function snippetsDraggingOut() {
  return snippetDraggingId !== null;
}

// --- The layer (island 1) ----------------------------------------------------------------------------

const snippetsContent = snipEl('div', 'snippets-content');
const snippetsGrid = createDotGrid('snippets-grid');
const snippetMenu = snipEl('div', 'snip-menu');
snippetMenu.setAttribute('role', 'menu');
const snippetMenuEdit = snipEl('div', 'snip-menu-item', 'Edit');
const snippetMenuRemove = snipEl('div', 'snip-menu-item snip-menu-danger', 'Remove');
for (const item of [snippetMenuEdit, snippetMenuRemove]) item.setAttribute('role', 'menuitem');
snippetMenu.append(snippetMenuEdit, snippetMenuRemove);
snippetsContent.append(snippetsGrid.el, snippetMenu);

const snippetAddDot = snipEl('div', 'grid-dot snippet-add');
snippetAddDot.setAttribute('role', 'button');
snippetAddDot.setAttribute('aria-label', 'New snippet');
snippetAddDot.append(svgIcon(PLUS_ICON));
snippetAddDot.addEventListener('click', () => openSnippetEditor(null));

function snippetColor(index) {
  return SNIPPET_COLORS[index % SNIPPET_COLORS.length];
}

function makeSnippetDot(id) {
  const dot = snipEl('div', 'grid-dot snippet-dot');
  dot.setAttribute('role', 'button');
  dot.draggable = true;
  dot.dataset.id = id;
  const letter = snipEl('span', 'snippet-letter');
  const check = snipEl('span', 'snippet-check');
  check.append(svgIcon(SNIPPET_CHECK_ICON));
  dot.append(letter, check);
  dot.addEventListener('mouseenter', () => scheduleSnippetPreview(id));
  dot.addEventListener('mouseleave', hideSnippetPreview);
  dot.addEventListener('click', (event) => {
    if (event.button === 0) copySnippet(id);
  });
  // Right button: the dot's own menu (and not the panel's right-drag).
  dot.addEventListener('pointerdown', (event) => {
    if (event.button === 2) event.stopPropagation();
  });
  dot.addEventListener('pointerup', (event) => {
    if (event.button === 2) openSnippetMenu(id, event);
  });
  dot.addEventListener('dragstart', (event) => onSnippetDragStart(event, id));
  dot.addEventListener('dragend', (event) => onSnippetDragEnd(event, id));
  return dot;
}

function rebuildSnippetDots() {
  const seen = new Set();
  const dots = snippetsList.map((snippet, index) => {
    let dot = snippetDots.get(snippet.id);
    if (!dot) {
      dot = makeSnippetDot(snippet.id);
      snippetDots.set(snippet.id, dot);
    }
    const color = snippetColor(index);
    dot.style.setProperty('--dot-color', color);
    dot.classList.toggle('light', ['#f5b942', '#ffc65a', '#f2a516', '#eaa830'].includes(color));
    dot.querySelector('.snippet-letter').textContent = (Array.from(snippet.name)[0] || '?').toUpperCase();
    dot.setAttribute('aria-label', snippet.name);
    seen.add(snippet.id);
    return dot;
  });
  for (const id of snippetDots.keys()) if (!seen.has(id)) snippetDots.delete(id);
  snippetsGrid.setDots([snippetAddDot, ...dots]); // removes the rest
  if (snippetMenuFor && !seen.has(snippetMenuFor)) closeSnippetMenu();
}

function acceptSnippets(list) {
  if (!Array.isArray(list)) return;
  snippetsList = list.filter(
    (s) => s && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.text === 'string',
  );
  rebuildSnippetDots();
}

function snippetById(id) {
  return snippetsList.find((s) => s.id === id) || null;
}

// A brief check on an element (the dot, or the mascot): opacity and scale only.
function flashCheck(check) {
  if (!check) return;
  for (const animation of check.getAnimations()) animation.cancel();
  const frames = reducedMotion.matches
    ? [{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 1, offset: 0.75 }, { opacity: 0 }]
    : [
        { opacity: 0, transform: 'scale(0.6)' },
        { opacity: 1, transform: 'scale(1.08)', offset: 0.22 },
        { opacity: 1, transform: 'scale(1)', offset: 0.75 },
        { opacity: 0, transform: 'scale(1)' },
      ];
  check.animate(frames, { duration: 900, easing: 'ease-out' });
}

// The mascot's check: an element of the wrap (outside the skin's SVG, so a skin swap keeps it).
const mascotSnippetCheck = snipEl('div', 'mascot-snippet-check');
mascotSnippetCheck.append(svgIcon(SNIPPET_CHECK_ICON));
mascotWrap.append(mascotSnippetCheck);

// --- The menu (right-click a dot) ----------------------------------------------------------------------

function openSnippetMenu(id, event) {
  if (!snippetById(id)) return;
  hideSnippetPreview();
  snippetMenuFor = id;
  const rect = snippetsContent.getBoundingClientRect();
  const scale = rect.width ? snippetsContent.offsetWidth / rect.width : 1;
  const x = (event.clientX - rect.left) * scale;
  const y = (event.clientY - rect.top) * scale;
  snippetMenu.classList.add('open');
  snippetMenu.style.left = `${Math.max(4, Math.min(x, snippetsContent.offsetWidth - snippetMenu.offsetWidth - 4))}px`;
  snippetMenu.style.top = `${Math.max(4, Math.min(y, snippetsContent.offsetHeight - snippetMenu.offsetHeight - 4))}px`;
  document.addEventListener('pointerdown', onPointerDownAroundSnippetMenu, true);
}

function closeSnippetMenu() {
  snippetMenuFor = null;
  snippetMenu.classList.remove('open');
  document.removeEventListener('pointerdown', onPointerDownAroundSnippetMenu, true);
}

function onPointerDownAroundSnippetMenu(event) {
  if (!snippetMenu.contains(event.target)) closeSnippetMenu();
}

snippetMenuEdit.addEventListener('click', () => {
  const id = snippetMenuFor;
  closeSnippetMenu();
  if (id) openSnippetEditor(id);
});

snippetMenuRemove.addEventListener('click', () => {
  const id = snippetMenuFor;
  closeSnippetMenu();
  if (!id) return;
  if (snippetEditor.id === id) closeSnippetEditor();
  window.xeni.snippets
    .remove(id)
    .then((ok) => {
      if (!ok) shakeMascot();
    })
    .catch(() => shakeMascot());
});

// --- The preview (island 2) -----------------------------------------------------------------------------

const snippetPreview = snipEl('div', 'snippet-preview');
snippetPreview.hidden = true;
const snippetPreviewName = snipEl('div', 'snippet-preview-name');
const snippetPreviewText = snipEl('div', 'snippet-preview-text');
snippetPreview.append(snippetPreviewName, snippetPreviewText);
const island2Content = document.querySelector('.island-2 .island-content');
island2Content.append(snippetPreview);

// The text with its input area highlighted (three text nodes, the middle one in a <mark>).
function fillHighlighted(target, text, range) {
  const r = snipRules.cleanRange(range, text);
  if (!r) {
    target.replaceChildren(document.createTextNode(text));
    return;
  }
  const mark = snipEl('mark', 'snippet-input', text.slice(r.start, r.end));
  target.replaceChildren(document.createTextNode(text.slice(0, r.start)), mark, document.createTextNode(text.slice(r.end)));
}

function scheduleSnippetPreview(id) {
  clearTimeout(snippetPreviewTimer);
  snippetPreviewTimer = setTimeout(() => showSnippetPreview(id), SNIPPET_PREVIEW_DELAY_MS);
}

function hideSnippetPreview() {
  clearTimeout(snippetPreviewTimer);
  snippetPreviewTimer = null;
  snippetPreview.hidden = true;
  snippetPreviewName.textContent = '';
  snippetPreviewText.replaceChildren();
}

function showSnippetPreview(id) {
  snippetPreviewTimer = null;
  const snippet = snippetById(id);
  if (!snippet || !snippetsLayerOpen || !isExpanded() || snippetEditor.open || snippetMenuFor || snippetDraggingId) return;
  snippetPreviewName.textContent = snippet.name;
  fillHighlighted(snippetPreviewText, snippet.text, snippet.input);
  snippetPreview.hidden = false;
}

// --- The editor (island 2) -------------------------------------------------------------------------------

const snippetEditor = { open: false, id: null, range: null, lastText: '', saving: false, selectOnFocus: false };
const snippetEditorEl = snipEl('div', 'snippet-editor');
snippetEditorEl.hidden = true;
const editorName = snipEl('input', 'snippet-field snippet-name');
editorName.type = 'text';
editorName.placeholder = 'Name';
editorName.maxLength = 40;
editorName.spellcheck = false;
editorName.autocomplete = 'off';
const editorTextWrap = snipEl('div', 'snippet-text-wrap');
const editorBackdrop = snipEl('div', 'snippet-backdrop');
const editorBackdropInner = snipEl('div', 'snippet-backdrop-inner');
editorBackdrop.append(editorBackdropInner);
const editorText = snipEl('textarea', 'snippet-field snippet-text');
editorText.placeholder = 'Shortcut text, e.g. git commit -m "CUSTOM"';
editorText.spellcheck = false;
editorText.maxLength = 10000;
editorText.wrap = 'soft';
editorTextWrap.append(editorBackdrop, editorText);
const editorRow = snipEl('div', 'snippet-row');
const snippetButton = (className, text) => {
  const node = snipEl('button', `snippet-btn ${className}`, text);
  node.type = 'button';
  node.tabIndex = -1;
  node.addEventListener('mousedown', (event) => event.preventDefault()); // the field keeps the focus
  return node;
};
const editorMakeInput = snippetButton('snippet-make-input', 'Make input');
const editorClearInput = snippetButton('snippet-clear-input', 'Clear input');
const editorCancel = snippetButton('snippet-cancel', 'Cancel');
const editorSave = snippetButton('snippet-save', 'Save');
editorRow.append(editorMakeInput, editorClearInput, snipEl('span', 'snippet-row-gap'), editorCancel, editorSave);
// The editor's one hint / error line (under the buttons). Text wider than the line scrolls like a
// bus destination sign (below); the text itself is in the inner span, the only thing that moves.
const editorError = snipEl('div', 'snippet-error');
const editorErrorText = snipEl('span', 'snippet-error-text');
editorError.append(editorErrorText);
snippetEditorEl.append(editorName, editorTextWrap, editorRow, editorError);

// --- The hint line's marquee ------------------------------------------------------------------------------
// Wider than its box: pause SNIPPET_MARQUEE_PAUSE_MS at the start, scroll left at
// SNIPPET_MARQUEE_PX_PER_S until the end shows, pause, a short ease back, and again, for as long as
// the message is shown. Fits: it doesn't move. One infinite animation of translateX, created when
// a message is set and cancelled when it is cleared, the editor closes or the line is resized; a
// ResizeObserver watches the line only while a message is shown. Reduced motion: no movement, the
// line shows its ellipsis (and the full text as a tooltip).
const SNIPPET_MARQUEE_PAUSE_MS = 1000;
const SNIPPET_MARQUEE_PX_PER_S = 30;
const SNIPPET_MARQUEE_RETURN_MS = 300;
let errorMarquee = null; // the running Animation
let errorObserver = null;
let errorWidth = 0; // the line's width when the marquee was last worked out

function stopErrorMarquee() {
  if (errorMarquee) {
    errorMarquee.cancel();
    errorMarquee = null;
  }
  editorError.classList.remove('marquee');
}

function startErrorMarquee() {
  stopErrorMarquee();
  errorWidth = editorError.clientWidth;
  if (!editorErrorText.textContent || errorWidth <= 0 || reducedMotion.matches) return;
  editorError.classList.add('marquee'); // the text at its natural width, to measure it
  const distance = editorErrorText.offsetWidth - errorWidth;
  if (distance <= 1) {
    editorError.classList.remove('marquee'); // it fits: still
    return;
  }
  const travel = (distance / SNIPPET_MARQUEE_PX_PER_S) * 1000;
  const total = SNIPPET_MARQUEE_PAUSE_MS * 2 + travel + SNIPPET_MARQUEE_RETURN_MS;
  const endAt = (SNIPPET_MARQUEE_PAUSE_MS + travel) / total;
  const leaveAt = (SNIPPET_MARQUEE_PAUSE_MS * 2 + travel) / total;
  errorMarquee = editorErrorText.animate(
    [
      { transform: 'translateX(0)', offset: 0 },
      { transform: 'translateX(0)', offset: SNIPPET_MARQUEE_PAUSE_MS / total }, // pause, then scroll (linear)
      { transform: `translateX(${-distance}px)`, offset: endAt },
      { transform: `translateX(${-distance}px)`, offset: leaveAt, easing: 'ease-in-out' }, // pause, then back
      { transform: 'translateX(0)', offset: 1 },
    ],
    { duration: total, iterations: Infinity },
  );
}

// Sets the message ('' clears it) and starts or stops its marquee; nothing runs for an empty line.
function setEditorError(text) {
  editorErrorText.textContent = text;
  editorError.title = reducedMotion.matches ? text : '';
  if (errorObserver) {
    errorObserver.disconnect();
    errorObserver = null;
  }
  if (!text) {
    stopErrorMarquee();
    return;
  }
  startErrorMarquee();
  // The line changes width with the layout (horizontal or vertical panel): work it out again.
  errorObserver = new ResizeObserver(() => {
    if (editorError.clientWidth !== errorWidth) startErrorMarquee();
  });
  errorObserver.observe(editorError);
}

reducedMotion.addEventListener('change', () => {
  if (editorErrorText.textContent) setEditorError(editorErrorText.textContent);
});
island2Content.append(snippetEditorEl);


// The backdrop draws the same text as the textarea (same font, wrapping and padding), with the
// input area highlighted; the textarea above it is see-through. It follows the textarea's own
// scroll by a transform (it is never a scroll container itself).
function renderEditorText() {
  fillHighlighted(editorBackdropInner, `${editorText.value}\n`, snippetEditor.range);
  editorClearInput.disabled = !snippetEditor.range;
  syncEditorScroll();
}

function syncEditorScroll() {
  editorBackdropInner.style.transform = `translate(${-editorText.scrollLeft}px, ${-editorText.scrollTop}px)`;
}

// The text changed (typed, pasted, cut, a tab): the input area follows it.
function onEditorTextChanged() {
  const now = editorText.value;
  snippetEditor.range = snipRules.adjustRange(snippetEditor.range, snippetEditor.lastText, now);
  snippetEditor.lastText = now;
  setEditorError('');
  renderEditorText();
}

editorText.addEventListener('input', onEditorTextChanged);
editorText.addEventListener('scroll', syncEditorScroll);

editorText.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return;
  if (event.shiftKey) {
    event.preventDefault();
    editorName.focus({ preventScroll: true }); // Shift+Tab: back to the name
    return;
  }
  event.preventDefault(); // a tab is typed, not a focus move
  editorText.setRangeText('\t', editorText.selectionStart, editorText.selectionEnd, 'end');
  onEditorTextChanged();
});

editorMakeInput.addEventListener('click', () => {
  const start = editorText.selectionStart;
  const end = editorText.selectionEnd;
  if (!(end > start)) {
    setEditorError('Select the part of the text that should be the input');
    editorText.focus({ preventScroll: true });
    return;
  }
  snippetEditor.range = { start, end };
  setEditorError('');
  renderEditorText();
  editorText.focus({ preventScroll: true });
});

editorClearInput.addEventListener('click', () => {
  snippetEditor.range = null;
  renderEditorText();
});

editorCancel.addEventListener('click', () => closeSnippetEditor());

editorSave.addEventListener('click', () => saveSnippetEditor());

editorName.addEventListener('input', () => {
  snippetEditor.selectOnFocus = false; // typed: the text is no longer "untouched"
  setEditorError('');
});

// Enter on the name saves. Tab moves Name to Shortcut (and Shift+Tab back); inside the Shortcut a
// Tab is typed (see the textarea's own handler). Both are explicit, so the focus never travels
// anywhere else on the page.
editorName.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    saveSnippetEditor();
  } else if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    event.preventDefault();
    editorText.focus({ preventScroll: true });
  }
});

// Esc cancels the editor wherever the focus is (also when it is nowhere in it: a button was
// pressed, or the keyboard came late). A mascot menu open on top gets its own Esc first (app.js).
function onSnippetEditorKey(event) {
  if (!snippetEditor.open || event.defaultPrevented || event.key !== 'Escape') return;
  if (menuOpen) return;
  event.preventDefault();
  closeSnippetEditor();
}

// --- The keyboard (the zip name prompt's handoff, keyboard-handoff.js) ----------------------------------
// The editor's one keyboard holder. The Name field gets the keyboard and the text cursor by
// itself when the editor opens (selected, when it holds an existing snippet's name); Windows may
// refuse the focus: after SNIPPET_FOCUS_HINT_MS the name says "Click to type", and a click
// anywhere on the editor asks again (main is asked unconditionally, as the zip prompt does it)
// and focuses the field. The fields are NOT marked data-needs-keyboard (the zip input isn't): no
// second keyboard holder, and a window blur doesn't drop the keyboard. Given back by
// closeSnippetEditor, whichever way it closes (Cancel, Save, Esc, the panel, the layer).
const snippetHandoff = window.XENI_KEYBOARD_HANDOFF.createKeyboardHandoff({
  holder: SNIPPET_EDITOR_HOLDER,
  hintMs: SNIPPET_FOCUS_HINT_MS,
  isActive: () => snippetEditor.open,
  request: requestKeyboard,
  release: releaseKeyboard,
  ask: () => window.xeni.keyboard(true),
  focusField: () => {
    editorName.focus({ preventScroll: true });
    if (snippetEditor.selectOnFocus) editorName.select();
  },
  fieldFocused: () => snippetEditorEl.contains(document.activeElement),
  blurField: () => {
    if (snippetEditorEl.contains(document.activeElement)) document.activeElement.blur();
  },
  hasFocus: () => document.hasFocus(),
  setHint: (on) => {
    editorName.placeholder = on ? 'Click to type' : 'Name';
    snippetEditorEl.classList.toggle('needs-click', on);
  },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  requestFrame: (fn) => requestAnimationFrame(fn),
});

// A press anywhere on the editor (a field, the background; the buttons keep the focus where it is
// but still ask): the keyboard again, as the zip prompt's pointerdown.
snippetEditorEl.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  snippetEditor.selectOnFocus = false; // the user is placing the cursor: no select-all any more
  snippetHandoff.pointerAsk();
});

// The window got the focus (granted late, or after a click): the field takes it, the hint goes.
window.addEventListener('focus', () => snippetHandoff.windowFocus());

function openSnippetEditor(id) {
  const snippet = id ? snippetById(id) : null;
  if (id && !snippet) return;
  hideSnippetPreview();
  closeSnippetMenu();
  claimIsland2('snippets');
  snippetEditor.open = true;
  snippetEditor.id = snippet ? snippet.id : null;
  snippetEditor.saving = false;
  editorName.value = snippet ? snippet.name : '';
  editorText.value = snippet ? snippet.text : '';
  snippetEditor.lastText = editorText.value;
  snippetEditor.range = snippet ? snipRules.cleanRange(snippet.input, snippet.text) : null;
  editorText.scrollTop = 0;
  setEditorError('');
  editorSave.textContent = snippet ? 'Save' : 'Add';
  snippetEditorEl.hidden = false;
  renderEditorText();
  snippetEditor.selectOnFocus = Boolean(snippet); // Edit: the existing name selected
  document.removeEventListener('keydown', onSnippetEditorKey);
  document.addEventListener('keydown', onSnippetEditorKey);
  holdPanelOpen(SNIPPET_EDITOR_HOLDER);
  snippetHandoff.take();
}

// Cancel, Esc, saved, the panel or the layer closing, another island 2 view: nothing is saved.
function closeSnippetEditor() {
  if (!snippetEditor.open) return;
  snippetEditor.open = false;
  snippetEditor.id = null;
  snippetEditor.range = null;
  snippetEditor.saving = false;
  setEditorError(''); // no marquee for a hidden editor
  snippetEditor.selectOnFocus = false;
  document.removeEventListener('keydown', onSnippetEditorKey);
  snippetHandoff.release(); // the keyboard goes back, whichever way the editor closed
  snippetEditorEl.hidden = true;
  releasePanelHold(SNIPPET_EDITOR_HOLDER);
}

async function saveSnippetEditor() {
  if (!snippetEditor.open || snippetEditor.saving) return;
  const name = snipRules.cleanName(editorName.value);
  const text = editorText.value;
  if (!name) {
    setEditorError(SNIPPET_FORM_ERRORS.name);
    shakeMascot();
    return;
  }
  if (!snipRules.isText(text)) {
    setEditorError(SNIPPET_FORM_ERRORS.text);
    shakeMascot();
    return;
  }
  if (!snippetEditor.id && snippetsList.length >= snipRules.LIMITS.snippets) {
    setEditorError(SNIPPET_FORM_ERRORS.full);
    shakeMascot();
    return;
  }
  snippetEditor.saving = true;
  const id = snippetEditor.id;
  const answer = await window.xeni.snippets.save({ id, name, text, input: snippetEditor.range }).catch(() => null);
  if (!snippetEditor.open || snippetEditor.id !== id) return; // closed or reopened meanwhile
  snippetEditor.saving = false;
  if (!answer || answer.ok !== true) {
    setEditorError(SNIPPET_FORM_ERRORS[answer && answer.reason] || "Couldn't save the snippet");
    shakeMascot();
    return;
  }
  closeSnippetEditor();
}

// The panel closing (it holds it open, but a collapse can still come: a drag, the lock) cancels it.
new MutationObserver(() => {
  if (snippetEditor.open && !isExpanded()) closeSnippetEditor();
}).observe(stage, { attributes: true, attributeFilter: ['class'] });

// --- Taking a snippet out --------------------------------------------------------------------------------

// A click: main copies it (asking for the input area first, if it has one).
function copySnippet(id) {
  hideSnippetPreview();
  window.xeni.snippets
    .copy(id)
    .then((answer) => {
      if (!answer || answer.ok !== true) shakeMascot();
    })
    .catch(() => shakeMascot());
}

function onSnippetDragStart(event, id) {
  hideSnippetPreview();
  closeSnippetMenu();
  const snippet = snippetById(id);
  if (!snippet || snippetDraggingId !== null) {
    event.preventDefault();
    return;
  }
  snippetDraggingId = id;
  reportUiState(); // main keeps the window interactive while it is dragged out
  // Never text: only the private type, for every snippet. Apps that accept a drop and then ignore
  // it (a terminal, a chat input) can't swallow it; main places the text itself when it ends.
  const transfer = event.dataTransfer;
  transfer.setData(SNIPPET_DRAG_TYPE, id);
  transfer.effectAllowed = 'copy';
  window.xeni.snippets.dragStart(id);
}

function onSnippetDragEnd(event, id) {
  if (snippetDraggingId !== id) return;
  snippetDraggingId = null;
  reportUiState();
  // Whatever the target did: main reads the cursor and places it (or cancels over Xeni itself).
  window.xeni.snippets.dragEnd(id);
}

window.xeni.snippets.onDone((result) => {
  if (!result || typeof result !== 'object' || typeof result.id !== 'string') return;
  if (result.cancelled) return;
  if (!result.ok) {
    shakeMascot();
    return;
  }
  if (result.purpose === 'copy') {
    const dot = snippetDots.get(result.id);
    flashCheck(dot && dot.isConnected ? dot.querySelector('.snippet-check') : null);
  } else {
    flashCheck(mascotSnippetCheck);
  }
});

// --- The layer's life -------------------------------------------------------------------------------------

function closeSnippetViews() {
  hideSnippetPreview();
  closeSnippetEditor();
}

function onSnippetsLayerOpen() {
  snippetsLayerOpen = true;
  claimIsland2('snippets'); // island 2 is this layer's: its preview and editor
  snippetsGrid.schedule();
  window.xeni.snippets.list().then(acceptSnippets).catch(() => {});
}

function onSnippetsLayerClose() {
  snippetsLayerOpen = false;
  closeSnippetMenu();
  closeSnippetViews();
}

registerFeature({
  id: 'snippets',
  label: 'Snippets',
  icon: STAR_ICON,
  color: FEATURE_COLORS.snippets,
  detail: () => {
    const count = snippetsList.length;
    return count ? `${count} snippet${count === 1 ? '' : 's'}` : 'Save text you paste often';
  },
  content: snippetsContent,
  onOpen: onSnippetsLayerOpen,
  onClose: onSnippetsLayerClose,
  closeView: closeSnippetViews,
  onPanelShown: closeSnippetViews,
});

window.xeni.snippets.onList(acceptSnippets);
window.xeni.snippets.list().then(acceptSnippets).catch(() => {});
rebuildSnippetDots();
