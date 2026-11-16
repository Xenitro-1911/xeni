// Reminders: the launcher entry and the two views' containers (the foundation; agent-owned
// modules fill them). docs/reminders-contract.md is the contract.
//   - launcher: a teal bell on the home layer. Clicking it opens island 1's reminders layer
//     (.rem-list-view, filled by list-view.js) and island 2's reminders view (.rem-panel: the
//     .rem-calendar-slot on top, calendar/index.js, and the .rem-editor-slot below it,
//     editor-view.js). Leaving the layer, another view claiming island 2, or the panel opening
//     again closes the island 2 view (like the timer and System views)
//   - main's openFromNotch relay (onOpenRequest): the panel opens (if it can), then both views,
//     then rem:edit { id } for the editor
//   - every registered module (bus.js namespace) gets init(ctx) once, here; one that throws is
//     reported and the rest still start. ctx.onViewChange(fn) tells them when the views open
//     and close (fn(true) / fn(false), once per change)
// Loaded after app.js and launcher.js (registerFeature, FEATURE_COLORS, claimIsland2,
// openFeature, isExpanded, expand, requestKeyboard, holdPanelOpen, releasePanelHold) and after
// the other reminders scripts.
//
// No timers: main's events drive everything.

(function () {
  const { bus, dates, modules } = window.XeniReminders;
  const api = window.xeni.reminders;

  const BELL_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6.4 16.6h11.2l-1.3-1.9V10.6a4.3 4.3 0 0 0-8.6 0v4.1z"/><path d="M10.4 19.2a1.8 1.8 0 0 0 3.2 0"/></svg>';

  const el = (tag, className) => {
    const node = document.createElement(tag);
    node.className = className;
    return node;
  };

  // Island 1: the reminders layer (launcher.js mounts it, with the back button).
  const listView = el('div', 'rem-list-view');

  // Island 2: the reminders view, two slots.
  const panel = el('div', 'rem-panel');
  panel.hidden = true;
  const calendarSlot = el('div', 'rem-calendar-slot');
  const countdownLine = el('div', 'rem-countdown'); // the time left of the hovered reminder
  const editorSlot = el('div', 'rem-editor-slot');
  panel.append(calendarSlot, countdownLine, editorSlot);
  document.querySelector('.island-2 .island-content').append(panel);

  let viewOpen = false;
  let upcoming = 0; // how many reminders there are, for the dot's preview line
  const viewListeners = new Set();

  // Every module hears the views open and close (onViewChange), once per change.
  function setViewOpen(open) {
    if (open === viewOpen) return;
    viewOpen = open;
    panel.hidden = !open;
    for (const fn of Array.from(viewListeners)) {
      try {
        fn(open);
      } catch (err) {
        console.error('[xeni] reminders: a view listener failed:', err);
      }
    }
  }

  function openView() {
    claimIsland2('reminders');
    setViewOpen(true);
  }

  function closeView() {
    setViewOpen(false);
  }

  function onViewChange(fn) {
    if (typeof fn !== 'function') throw new TypeError('onViewChange needs a function');
    viewListeners.add(fn);
    return () => viewListeners.delete(fn);
  }

  // A text field that needs the keyboard (the window takes no focus on a click): marked for
  // app.js, and a press asks right away, focusing the field once the window has the keyboard.
  function keyboardField(field) {
    field.dataset.needsKeyboard = '';
    field.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      requestKeyboard('field');
      focusFieldWhenWindowFocused(field); // app.js: one pending field, one handler
    });
  }

  // Keeps the panel open while true (an open editor, a picker), per holder name.
  function holdPanel(holder, on) {
    const name = `reminders:${String(holder)}`;
    if (on) holdPanelOpen(name);
    else releasePanelHold(name);
  }

  // Opens the panel (when Xeni allows it: not while dragged, settling or held by the zip
  // prompt), both views, and the editor for id (null: the views only). Whether it opened.
  function openReminders(id) {
    if (!isExpanded()) expand();
    if (!isExpanded()) return false;
    openFeature('reminders', 'notch');
    if (id !== null) bus.emit('rem:edit', { id });
    return true;
  }

  // --- The hover countdown --------------------------------------------------------------------------
  // One line under the calendar bar (its space is always reserved, so nothing jumps; reminders.css
  // hides it, and takes its space back, while the editor or the month view has the island). A
  // module shows it with ctx.countdown.show(reminder) when a reminder is hovered (the I1 dots, the
  // day rows) and hides it with hide() when the hover ends. While a reminder is hovered it is
  // redrawn once a second (setInterval, started by show and cleared by hide: no timer otherwise)
  // from the shared rules (src/shared/reminders-countdown.js: the scheduler's own due moment),
  // and the reminder is read again when main says the list changed. A finished reminder shows
  // nothing. The line fades in and out (opacity).
  const countdownRules = window.XENI_REM_COUNTDOWN;
  const COUNTDOWN_TICK_MS = 1000;
  let hovered = null; // the hovered reminder (a copy of what list() gave)
  let countdownTimer = null;
  let countdownObserver = null;
  let countdownText = '';

  // The line has no room (the editor or the month view has the island): nothing is shown or run.
  const countdownBlocked = () => panel.dataset.remEditor === 'open' || panel.dataset.remCalendar === 'month';

  function drawCountdown() {
    const text = hovered && !countdownBlocked() ? countdownRules.countdownText(hovered, Date.now()) : null;
    if (text === null) {
      countdownLine.classList.remove('on'); // fades out; the old text stays until it has
      return;
    }
    if (text !== countdownText) {
      countdownText = text;
      countdownLine.textContent = text;
    }
    countdownLine.classList.add('on');
  }

  function stopCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
    if (countdownObserver) countdownObserver.disconnect();
    countdownObserver = null;
  }

  function hideCountdown() {
    hovered = null;
    stopCountdown();
    drawCountdown();
  }

  function showCountdown(reminder) {
    if (!reminder || typeof reminder !== 'object' || typeof reminder.id !== 'string') return;
    stopCountdown();
    hovered = { ...reminder };
    if (countdownBlocked()) {
      hovered = null;
      drawCountdown();
      return;
    }
    drawCountdown();
    countdownTimer = setInterval(drawCountdown, COUNTDOWN_TICK_MS);
    // The editor or the month view opening while hovered (a click): the line goes and the tick stops.
    countdownObserver = new MutationObserver(() => {
      if (countdownBlocked()) hideCountdown();
    });
    countdownObserver.observe(panel, { attributes: true, attributeFilter: ['data-rem-editor', 'data-rem-calendar'] });
  }

  // A change in the list (snooze, completed, an edit) while hovered: the reminder is read again.
  async function refreshHovered() {
    if (!hovered) return;
    const id = hovered.id;
    const list = await api.list().catch(() => null);
    if (!hovered || hovered.id !== id || !Array.isArray(list)) return;
    const found = list.find((r) => r.id === id);
    if (found) hovered = { ...found };
    else hideCountdown();
    drawCountdown();
  }

  async function refreshCount() {
    const items = await api.list().catch(() => null);
    if (Array.isArray(items)) upcoming = items.length;
  }

  registerFeature({
    id: 'reminders',
    label: 'Reminders',
    icon: BELL_ICON,
    color: FEATURE_COLORS.reminders,
    detail: () => (upcoming ? `${upcoming} reminder${upcoming === 1 ? '' : 's'}` : 'No reminders yet'),
    content: listView,
    onOpen: openView,
    onClose: closeView,
    closeView,
    onPanelShown: closeView,
  });

  const base = {
    bus,
    dates,
    api,
    slots: Object.freeze({ list: listView, calendar: calendarSlot, editor: editorSlot, panel }),
    isViewOpen: () => viewOpen,
    onViewChange,
    countdown: Object.freeze({ show: showCountdown, hide: hideCountdown }),
    openReminders,
    keyboardField,
    holdPanel,
  };
  const roots = { listView, editorView: editorSlot, calendar: calendarSlot, notch: null };
  for (const [name, root] of Object.entries(roots)) {
    const module = modules[name];
    if (!module || typeof module.init !== 'function') continue;
    try {
      module.init(Object.freeze({ ...base, root }));
    } catch (err) {
      console.error(`[xeni] reminders: ${name} failed to start:`, err);
    }
  }

  api.onOpenRequest((request) => {
    if (!request || typeof request !== 'object') return;
    const id = typeof request.id === 'string' ? request.id : null;
    openReminders(id);
  });
  api.onChanged(refreshCount);
  api.onChanged(refreshHovered);
  onViewChange((open) => {
    if (!open) {
      hideCountdown();
      clearPendingFieldFocus();
    }
  });
  // app.js collapse() clears the countdown with the panel: no 1 s interval survives it.
  window.XeniReminders.hideCountdown = hideCountdown;
  refreshCount();
})();
