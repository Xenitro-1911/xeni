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
  const editorSlot = el('div', 'rem-editor-slot');
  panel.append(calendarSlot, editorSlot);
  document.querySelector('.island-2 .island-content').append(panel);

  let viewOpen = false;
  let upcoming = 0; // undone reminders, for the dot's preview line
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
      if (!document.hasFocus()) window.addEventListener('focus', () => field.focus({ preventScroll: true }), { once: true });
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

  async function refreshCount() {
    const items = await api.list().catch(() => null);
    if (Array.isArray(items)) upcoming = items.filter((r) => !r.done).length;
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
  refreshCount();
})();
