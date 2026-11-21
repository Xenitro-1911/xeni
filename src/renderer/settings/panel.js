// Settings: the panel (docs/settings-contract.md). One big panel in place of the expanded notch
// panel: the mascot at its top-left, the category sidebar under it (registry.js), and the shown
// category's content on the right with its title and a close button.
//
// Opening (the menu's Settings, toggleSettings):
//   1. the open panel collapses (and the lock goes); a docked Xeni (any edge, the bottom dot,
//      any display) first visits the notch of its display, as the zip prompt does
//      (zipVisitNotch, whenNotchShown)
//   2. main gives the window the Settings panel's layout (window.xeni.settingsOpen: the same
//      resize path as every layout; app.js setGeometry sizes the shape for it, the collapsed
//      pill staying where it is)
//   3. the panel expands with the shape's own animation, staged (settings.css): the background
//      first, then the mascot, then the contents (~320 ms). It is held open (holdPanelOpen):
//      moving away never collapses it, and the lost-mouseleave watchdog leaves it alone
//   4. the keyboard is asked for as the zip prompt does it (focus with preventScroll); Esc
//      closes, Up / Down move through the sidebar. Without the keyboard (Windows refused, or
//      another app took it), a click on the panel asks again
// Closing (×, Esc, the menu's Settings again): the reverse (contents, then the shape), main's
// normal layout again (settingsClose), the keyboard given back (focus returns to the window
// that had it), and a docked Xeni goes home (zipLeaveNotch). A drag of the mascot meanwhile ends
// it at once where it is: main ends the visit with the drag (xeni:drag-start), so Xeni stays
// where it is dropped. Either way, xeni:island-free tells the reminder alerts they may show.
// While it is up: drops are ignored (shelf.js), reminder alerts wait (reminders-notch.js), the
// mascot's click doesn't lock, and hover doesn't expand anything (app.js); other features keep
// running in the background, their islands hidden (settings.css). It can't open while the zip
// prompt or a reminder alert has the island (the menu item is greyed then).
// Globals for the other files: toggleSettings, settingsActive, settingsExpandBlocked,
// settingsBlockedByPrompt.
// Loaded after app.js, launcher.js, zip.js and the reminders scripts, and after registry.js
// and ui.js (index.html); the categories register after it.
//
// Timers: only the waits below, each bounded.

const SETTINGS_COLLAPSE_MS = 260; // the panel's collapse, before the next step (as zip.js)
const SETTINGS_LAYOUT_WAIT_MS = 1500; // the most to wait for the renderer to lay out a new view
const SETTINGS_FOCUS_HINT_MS = 300;
const SETTINGS_HOLDER = 'settings';
const SETTINGS_CLOSE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';

// 'closed' | 'opening' | 'open' | 'closing'
let settingsState = 'closed';
let settingsVisited = false; // a docked Xeni came to the notch for it
let settingsRun = 0; // the current open/close, so a stale step stops
let settingsSelected = null; // the category shown (kept between openings)
let settingsSidebar = null;
let settingsShown = null; // { id, hide } of the category shown
let settingsExpanding = false;

// --- Globals for app.js, shelf.js, reminders-notch.js -------------------------------------------

// The Settings panel is opening, up or closing.
function settingsActive() {
  return settingsState !== 'closed';
}

// Hover (or anything else) may not expand the panel: Settings does that itself.
function settingsExpandBlocked() {
  return settingsState !== 'closed' && !settingsExpanding;
}

// The zip prompt or a reminder alert has the island: Settings can't open now.
function settingsBlockedByPrompt() {
  return (
    (typeof zipBusy === 'function' && zipBusy()) ||
    islandPromptHeld ||
    (typeof snippetPromptActive === 'function' && snippetPromptActive()) ||
    Boolean(window.XeniReminders && typeof window.XeniReminders.alertShowing === 'function' && window.XeniReminders.alertShowing())
  );
}

function toggleSettings() {
  if (settingsState === 'open') closeSettings();
  else if (settingsState === 'closed') openSettings();
}

// --- The DOM ---------------------------------------------------------------------------------------

const settingsEl = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const settingsPanel = settingsEl('div', 'settings-panel');
settingsPanel.setAttribute('role', 'dialog');
settingsPanel.setAttribute('aria-label', 'Settings');
const settingsNav = settingsEl('div', 'settings-nav');
settingsNav.setAttribute('role', 'listbox');
settingsNav.setAttribute('aria-label', 'Settings categories');
settingsNav.tabIndex = 0; // the panel's keyboard target (Up / Down, Esc)
const settingsMain = settingsEl('div', 'settings-main');
const settingsHead = settingsEl('div', 'settings-head');
const settingsTitle = settingsEl('div', 'settings-title');
const settingsCloseButton = settingsEl('button', 'settings-close');
settingsCloseButton.type = 'button';
settingsCloseButton.tabIndex = -1;
settingsCloseButton.setAttribute('aria-label', 'Close settings');
settingsCloseButton.append(svgIcon(SETTINGS_CLOSE_ICON));
settingsCloseButton.addEventListener('mousedown', (event) => event.preventDefault());
settingsCloseButton.addEventListener('click', () => closeSettings());
settingsHead.append(settingsTitle, settingsCloseButton);
const settingsBody = settingsEl('div', 'settings-body');
settingsMain.append(settingsHead, settingsBody);
settingsPanel.append(settingsNav, settingsMain);
document.getElementById('surface').append(settingsPanel);

// --- Categories --------------------------------------------------------------------------------------

function hideSettingsCategory() {
  if (!settingsShown) return;
  const { hide } = settingsShown;
  settingsShown = null;
  hide();
  settingsBody.replaceChildren();
}

function showSettingsCategory(id) {
  const category = window.XeniSettings.categories().find((c) => c.id === id);
  if (!category || !settingsSidebar) return;
  if (settingsShown && settingsShown.id === id) return;
  hideSettingsCategory();
  settingsSelected = id;
  const row = settingsSidebar.select(id);
  settingsTitle.textContent = category.title;
  const { api, hide } = window.XeniSettings.categoryApi(window.XeniSettings.ui);
  settingsShown = { id, hide };
  try {
    category.render(settingsBody, api);
  } catch (err) {
    console.error(`[xeni] settings: ${id} failed to render:`, err);
  }
  // The selected row in view (the sidebar is the only thing that scrolls; set directly, so
  // nothing around it can scroll).
  if (row) {
    const top = row.offsetTop;
    const bottom = top + row.offsetHeight;
    if (top < settingsNav.scrollTop) settingsNav.scrollTop = top;
    else if (bottom > settingsNav.scrollTop + settingsNav.clientHeight) settingsNav.scrollTop = bottom - settingsNav.clientHeight;
  }
}

function buildSettingsSidebar() {
  settingsSidebar = window.XeniSettings.initSidebar(settingsNav, (id) => showSettingsCategory(id));
  const first = settingsSidebar.ids.includes(settingsSelected) ? settingsSelected : settingsSidebar.ids[0];
  if (first) showSettingsCategory(first);
}

function moveSettingsSelection(step) {
  if (!settingsSidebar || !settingsSidebar.ids.length) return;
  const ids = settingsSidebar.ids;
  const at = Math.max(0, ids.indexOf(settingsSelected));
  showSettingsCategory(ids[Math.max(0, Math.min(ids.length - 1, at + step))]);
}

// --- Keyboard ------------------------------------------------------------------------------------------

let settingsFocusTimer = null;

function takeSettingsKeyboard() {
  requestKeyboard(SETTINGS_HOLDER);
  settingsNav.focus({ preventScroll: true });
  clearTimeout(settingsFocusTimer);
  settingsFocusTimer = setTimeout(() => {
    settingsFocusTimer = null;
    if (settingsState === 'open' && !document.hasFocus()) settingsPanel.classList.add('needs-click');
  }, SETTINGS_FOCUS_HINT_MS);
}

function giveSettingsKeyboardBack() {
  clearTimeout(settingsFocusTimer);
  settingsFocusTimer = null;
  settingsPanel.classList.remove('needs-click');
  if (settingsPanel.contains(document.activeElement)) document.activeElement.blur();
  releaseKeyboard(SETTINGS_HOLDER);
}

function onSettingsKey(event) {
  if (settingsState !== 'open' || event.defaultPrevented) return;
  if (event.key === 'Escape') {
    if (menuOpen) return; // app.js closes the menu first
    event.preventDefault();
    closeSettings();
    return;
  }
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
  event.preventDefault();
  moveSettingsSelection(event.key === 'ArrowDown' ? 1 : -1);
}

// Granted late: the sidebar takes it, the hint goes.
function onSettingsWindowFocus() {
  if (settingsState !== 'open') return;
  settingsPanel.classList.remove('needs-click');
  if (!settingsPanel.contains(document.activeElement)) settingsNav.focus({ preventScroll: true });
}

// Another app took it: given back (so closing later never pulls the focus to an old window). A
// click on the panel asks again.
function onSettingsWindowBlur() {
  if (settingsState === 'open') releaseKeyboard(SETTINGS_HOLDER);
}

settingsPanel.addEventListener('pointerdown', (event) => {
  if (settingsState !== 'open' || event.button !== 0) return;
  requestKeyboard(SETTINGS_HOLDER);
  if (!document.hasFocus()) window.xeni.keyboard(true); // a real click on Xeni: Windows allows it
  if (!(event.target instanceof HTMLInputElement)) requestAnimationFrame(() => {
    if (settingsState === 'open' && !settingsPanel.contains(document.activeElement)) settingsNav.focus({ preventScroll: true });
  });
});

function listenSettingsKeys(on) {
  document.removeEventListener('keydown', onSettingsKey);
  window.removeEventListener('focus', onSettingsWindowFocus);
  window.removeEventListener('blur', onSettingsWindowBlur);
  if (!on) return;
  document.addEventListener('keydown', onSettingsKey);
  window.addEventListener('focus', onSettingsWindowFocus);
  window.addEventListener('blur', onSettingsWindowBlur);
}

// --- Waits ---------------------------------------------------------------------------------------------

const settingsWait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Resolves once the page shows the view asked for (the Settings layout, or not), the resize
// handshake done, or after SETTINGS_LAYOUT_WAIT_MS.
function whenSettingsLayout(wanted) {
  const done = () => stage.classList.contains('settings-layout') === wanted && !document.documentElement.classList.contains('swapping');
  if (done()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (done()) finish(true);
    });
    const timer = setTimeout(() => finish(done()), SETTINGS_LAYOUT_WAIT_MS);
    const finish = (value) => {
      observer.disconnect();
      clearTimeout(timer);
      resolve(value);
    };
    observer.observe(stage, { attributes: true, attributeFilter: ['class'] });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  });
}

function announceSettingsIslandFree() {
  document.dispatchEvent(new Event('xeni:island-free'));
}

// --- Open and close ------------------------------------------------------------------------------------

async function openSettings() {
  if (settingsState !== 'closed' || settling || stage.classList.contains('dragging')) return;
  if (settingsBlockedByPrompt()) {
    shakeMascot();
    return;
  }
  const run = ++settingsRun;
  const current = () => run === settingsRun && settingsState === 'opening';
  settingsState = 'opening';
  settingsVisited = false;
  clearLock();
  if (isExpanded()) {
    collapse();
    await settingsWait(SETTINGS_COLLAPSE_MS);
    if (!current()) return;
  }
  // Docked anywhere (an edge, the bottom dot, any display): to that display's notch first.
  if (isCircle()) {
    startSettling();
    const arrived = await window.xeni.zipVisitNotch('settings').catch(() => false);
    if (!current()) {
      // Ended on the way (a drag): nothing more; main's drag ended the visit.
      return;
    }
    if (arrived !== true) {
      settingsAbort();
      return;
    }
    settingsVisited = true;
    await whenNotchShown(); // zip.js
    if (!current()) return;
  }
  const ok = await window.xeni.settingsOpen().catch(() => false);
  if (!current()) return;
  if (ok !== true || !(await whenSettingsLayout(true)) || !current()) {
    await settingsFinishClose(run);
    return;
  }
  stage.classList.add('settings-open');
  buildSettingsSidebar();
  holdPanelOpen(SETTINGS_HOLDER);
  settingsState = 'open';
  settingsExpanding = true;
  expand();
  settingsExpanding = false;
  if (!isExpanded()) {
    // Refused (something else holds Xeni): back the way it came.
    closeSettings();
    return;
  }
  listenSettingsKeys(true);
  takeSettingsKeyboard();
}

function closeSettings() {
  if (settingsState !== 'open') return;
  const run = ++settingsRun;
  settingsState = 'closing';
  listenSettingsKeys(false);
  giveSettingsKeyboardBack();
  releasePanelHold(SETTINGS_HOLDER);
  stage.classList.remove('settings-open'); // the contents fade first (settings.css)
  collapse();
  settingsWait(SETTINGS_COLLAPSE_MS)
    .then(() => settingsFinishClose(run))
    .catch(() => settingsAbort());
}

// After the collapse (or a failed open): main's normal layout again, then home if docked.
async function settingsFinishClose(run) {
  if (run !== settingsRun) return;
  settingsState = 'closing';
  hideSettingsCategory();
  stage.classList.remove('settings-open');
  // Main answers at once when its Settings layout is already gone (a drag replaced it).
  await window.xeni.settingsClose().catch(() => false);
  await whenSettingsLayout(false);
  if (run !== settingsRun) return;
  if (settingsVisited && !stage.classList.contains('dragging')) {
    startSettling();
    window.xeni.zipLeaveNotch('settings');
  }
  settingsDone();
}

// Ends everything at once, wherever it was (a drag, a failed step): no way back is taken.
function settingsAbort() {
  ++settingsRun;
  listenSettingsKeys(false);
  giveSettingsKeyboardBack();
  releasePanelHold(SETTINGS_HOLDER);
  hideSettingsCategory();
  stage.classList.remove('settings-open');
  settingsDone();
}

function settingsDone() {
  settingsState = 'closed';
  settingsVisited = false;
  settingsExpanding = false;
  announceSettingsIslandFree(); // reminder alerts held back may show now
}

// A drag of the mascot ends it where it is (main ends the visit with the drag; its layouts
// replace the Settings one).
new MutationObserver(() => {
  if (settingsState !== 'closed' && stage.classList.contains('dragging')) settingsAbort();
}).observe(stage, { attributes: true, attributeFilter: ['class'] });
