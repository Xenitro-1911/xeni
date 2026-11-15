// Reminders: the editor in island 2's .rem-editor-slot (agent A; docs/reminders-contract.md).
//   - closed: one line, "Select a reminder or tap +"
//   - rem:edit { id: null } (the list's "+"): a new reminder. The first field is quick add: what
//     is typed is read by parse.js as it is typed, with a one-line preview of what was
//     understood, and the When and Repeat rows follow it until they are changed by hand
//   - rem:edit { id }: that reminder, its title in the first field
//   - When: a date (the button asks the calendar, bus.pickDate) and a time ("17:00", "5pm"), or a
//     relative choice (15 min, 30 min, 1 h, or custom minutes), resolved to an absolute dueAt on
//     save; × clears it (undated). Repeat chips: once, daily, weekly, monthly (a repeat needs a
//     date). Buttons: Save, Cancel, and for an existing one Mark done (Undo) and Delete (a second
//     press within DELETE_CONFIRM_MS)
//   - Enter saves, Esc cancels. Save, Cancel, Done and Delete close the editor
// The keyboard is asked for as the zip name prompt does it: requested at once (the open is the
// user's click on Xeni), the field focused with preventScroll, and if Windows refuses, after
// FOCUS_HINT_MS the field says "Click to type" (a click on it asks again, ctx.keyboardField).
// It is given back when the editor closes or the window loses focus. The slot scrolls when the
// rows don't fit (reminders.css), and goes back to the top on every open. A day picked in the
// calendar (rem:day-selected) is the date a new reminder starts with.
// Loaded after parse.js (window.XENI_REM_PARSE) and app.js (requestKeyboard, releaseKeyboard,
// shakeMascot).
//
// Timers: the "Click to type" hint and the Delete confirmation, both cleared on close.

window.XeniReminders.modules.editorView = {
  init(ctx) {
    const { bus, dates, api } = ctx;
    const model = window.XeniReminders.model;
    const { parse } = window.XENI_REM_PARSE;
    const FOCUS_HINT_MS = 300;
    const DELETE_CONFIRM_MS = 3000;
    const DEFAULT_HOUR = 9;
    const MAX_CUSTOM_MINUTES = 7 * 24 * 60;
    const RELATIVE = [15, 30, 60];
    const REPEAT_LABELS = { none: 'Once', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
    const KEYBOARD_HOLDER = 'reminders-editor';

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const button = (className, text) => {
      const node = el('button', `rem-btn ${className}`, text);
      node.type = 'button';
      node.tabIndex = -1; // the keyboard stays in the fields
      node.addEventListener('mousedown', (event) => event.preventDefault());
      return node;
    };
    const input = (className, placeholder, maxLength) => {
      const node = el('input', `rem-input ${className}`);
      node.type = 'text';
      node.placeholder = placeholder;
      node.maxLength = maxLength;
      node.spellcheck = false;
      node.autocomplete = 'off';
      ctx.keyboardField(node);
      return node;
    };

    // --- The DOM ---------------------------------------------------------------------------------

    const empty = el('div', 'rem-empty', 'Select a reminder or tap +');
    const form = el('div', 'rem-form');
    form.hidden = true;

    const mainField = input('rem-main', 'Call mom tomorrow 5pm', 200);
    const preview = el('div', 'rem-preview');

    const whenRow = el('div', 'rem-row rem-when');
    const dateButton = button('rem-date', 'Date');
    const timeField = input('rem-time', 'Time', 8);
    const relButtons = RELATIVE.map((minutes) => {
      const chip = button('rem-chip', minutes < 60 ? `${minutes}m` : `${minutes / 60}h`);
      chip.dataset.minutes = String(minutes);
      return chip;
    });
    const customField = input('rem-custom', 'min', 5);
    customField.inputMode = 'numeric';
    const clearButton = button('rem-clear', '×');
    clearButton.setAttribute('aria-label', 'No date');
    whenRow.append(dateButton, timeField, ...relButtons, customField, clearButton);

    const repeatRow = el('div', 'rem-row rem-repeat');
    const repeatChips = dates.REPEATS.map((repeat) => {
      const chip = button('rem-chip', REPEAT_LABELS[repeat]);
      chip.dataset.repeat = repeat;
      return chip;
    });
    repeatRow.append(...repeatChips);

    const actionRow = el('div', 'rem-row rem-actions');
    const saveButton = button('rem-save', 'Save');
    const cancelButton = button('rem-cancel', 'Cancel');
    const doneButton = button('rem-done', 'Done');
    const deleteButton = button('rem-delete', 'Delete');
    actionRow.append(saveButton, cancelButton, doneButton, deleteButton);

    form.append(mainField, preview, whenRow, repeatRow, actionRow);
    ctx.root.append(empty, form);

    // --- State -------------------------------------------------------------------------------------

    // editing: null (closed) | { id: string | null (new), done, original (the reminder) }
    let editing = null;
    // The When and Repeat rows. date: "YYYY-MM-DD" | null, time: { hour, minute } | null, rel:
    // minutes | null. whenManual / repeatManual: changed by hand (quick add no longer drives it).
    let draft = null;
    let presetDay = null; // the calendar's selected day
    let saving = false;
    let openToken = 0; // the latest open (an older one still loading gives way)
    let focusHintTimer = null;
    let deleteTimer = null;

    const two = (n) => String(n).padStart(2, '0');
    const clockText = (time) => (time ? `${two(time.hour)}:${two(time.minute)}` : '');

    // "17:00", "9", "9:30", "5pm", "5.30 pm" -> { hour, minute }, or null.
    function parseClock(text) {
      const match = /^\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*$/i.exec(text);
      if (!match) return null;
      let hour = Number(match[1]);
      const minute = match[2] ? Number(match[2]) : 0;
      if (minute > 59) return null;
      if (match[3]) {
        if (hour < 1 || hour > 12) return null;
        hour = (hour % 12) + (match[3][0].toLowerCase() === 'p' ? 12 : 0);
      } else if (hour > 23) {
        return null;
      }
      return { hour, minute };
    }

    function newDraft() {
      return { date: presetDay, time: null, rel: null, repeat: 'none', whenManual: false, repeatManual: false };
    }

    function draftFrom(r) {
      const due = r.dueAt ? new Date(r.dueAt) : null;
      return {
        date: due ? dates.toKey(due) : null,
        time: due ? { hour: due.getHours(), minute: due.getMinutes() } : null,
        rel: null,
        repeat: r.repeat,
        whenManual: false,
        repeatManual: false,
      };
    }

    // The When row as a moment: relative from now; a date at its time (09:00 without one); a time
    // alone today, or tomorrow once it has passed. null: undated.
    function resolveDraftDue(now) {
      if (draft.rel) return new Date(now + draft.rel * 60000);
      const time = draft.time || { hour: DEFAULT_HOUR, minute: 0 };
      if (draft.date) {
        const day = dates.parseKey(draft.date);
        return day ? new Date(day.getFullYear(), day.getMonth(), day.getDate(), time.hour, time.minute) : null;
      }
      if (!draft.time) return null;
      const today = new Date(now);
      let due = new Date(today.getFullYear(), today.getMonth(), today.getDate(), time.hour, time.minute);
      if (due.getTime() <= now) due = dates.addDays(due, 1);
      return due;
    }

    // What a new reminder would be saved as now: quick add drives what wasn't changed by hand.
    function newValues(now) {
      const parsed = parse(mainField.value, now);
      const title = parsed.title || mainField.value.trim();
      let due;
      if (draft.whenManual) due = resolveDraftDue(now);
      else if (parsed.dueAt) due = new Date(parsed.dueAt);
      else due = resolveDraftDue(now); // the preset day, if any
      const repeat = draft.repeatManual ? draft.repeat : parsed.repeat;
      return { title, dueAt: due ? due.toISOString() : null, repeat: due ? repeat : 'none' };
    }

    // --- Rendering ------------------------------------------------------------------------------------

    function dayLabel(key) {
      const day = dates.parseKey(key);
      if (!day) return 'Date';
      const today = new Date();
      if (dates.isSameDay(day, today)) return 'Today';
      if (dates.isSameDay(day, dates.addDays(today, 1))) return 'Tomorrow';
      return day.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    }

    function momentLabel(iso) {
      const due = new Date(iso);
      return `${dayLabel(dates.toKey(due))} ${clockText({ hour: due.getHours(), minute: due.getMinutes() })}`;
    }

    // The quick add preview: "Call mom · Tomorrow 17:00 · Daily".
    function renderPreview() {
      if (!editing || editing.id !== null) return;
      const values = newValues(Date.now());
      const parts = [values.title || '…', values.dueAt ? momentLabel(values.dueAt) : 'No date'];
      if (values.repeat !== 'none') parts.push(REPEAT_LABELS[values.repeat]);
      preview.textContent = parts.join(' · ');
    }

    // The When and Repeat rows follow quick add (for a new reminder) until changed by hand.
    function syncFromQuickAdd() {
      if (!editing || editing.id !== null) return;
      const parsed = parse(mainField.value, Date.now());
      if (!draft.whenManual) {
        if (parsed.dueAt) {
          const due = new Date(parsed.dueAt);
          draft.date = dates.toKey(due);
          draft.time = { hour: due.getHours(), minute: due.getMinutes() };
        } else {
          draft.date = presetDay;
          draft.time = null;
        }
        draft.rel = null;
      }
      if (!draft.repeatManual) draft.repeat = parsed.repeat;
    }

    function renderRows() {
      const dated = Boolean(draft.rel || draft.date || draft.time);
      dateButton.textContent = draft.rel ? `In ${draft.rel} min` : draft.date ? dayLabel(draft.date) : 'Date';
      dateButton.classList.toggle('set', Boolean(draft.date || draft.rel));
      if (document.activeElement !== timeField) timeField.value = draft.rel ? '' : clockText(draft.time);
      timeField.disabled = Boolean(draft.rel);
      for (const chip of relButtons) chip.classList.toggle('on', draft.rel === Number(chip.dataset.minutes));
      const custom = draft.rel && !RELATIVE.includes(draft.rel);
      if (document.activeElement !== customField) customField.value = custom ? String(draft.rel) : '';
      customField.classList.toggle('on', Boolean(custom));
      clearButton.hidden = !dated;
      for (const chip of repeatChips) {
        chip.classList.toggle('on', (dated ? draft.repeat : 'none') === chip.dataset.repeat);
        chip.disabled = !dated && chip.dataset.repeat !== 'none';
      }
    }

    function render() {
      const open = editing !== null;
      empty.hidden = open;
      form.hidden = !open;
      if (!open) return;
      const isNew = editing.id === null;
      form.classList.toggle('rem-new', isNew);
      preview.hidden = !isNew;
      doneButton.hidden = isNew;
      deleteButton.hidden = isNew;
      doneButton.textContent = editing.done ? 'Undo' : 'Done';
      renderRows();
      renderPreview();
    }

    // --- The keyboard (as the zip name prompt asks for it) -------------------------------------------

    function setHint(on) {
      mainField.placeholder = on ? 'Click to type' : editing && editing.id === null ? 'Call mom tomorrow 5pm' : 'Title';
      form.classList.toggle('needs-click', on);
    }

    function takeKeyboard() {
      requestKeyboard(KEYBOARD_HOLDER);
      mainField.focus({ preventScroll: true });
      clearTimeout(focusHintTimer);
      focusHintTimer = setTimeout(() => {
        focusHintTimer = null;
        if (editing && !document.hasFocus()) setHint(true);
      }, FOCUS_HINT_MS);
    }

    function giveKeyboardBack() {
      clearTimeout(focusHintTimer);
      focusHintTimer = null;
      if (form.contains(document.activeElement)) document.activeElement.blur();
      releaseKeyboard(KEYBOARD_HOLDER);
    }

    // Granted late (or after a click): the field takes it, the hint goes.
    window.addEventListener('focus', () => {
      if (!editing) return;
      setHint(false);
      if (!form.contains(document.activeElement)) mainField.focus({ preventScroll: true });
    });

    // Another app took the focus: the keyboard is given back (a click on a field asks again).
    window.addEventListener('blur', () => releaseKeyboard(KEYBOARD_HOLDER));

    // --- Opening, saving, closing --------------------------------------------------------------------

    function resetDelete() {
      clearTimeout(deleteTimer);
      deleteTimer = null;
      deleteButton.textContent = 'Delete';
      deleteButton.classList.remove('confirm');
    }

    async function open(id) {
      const token = ++openToken;
      resetDelete();
      saving = false;
      if (id === null) {
        editing = { id: null, done: false, original: null };
        draft = newDraft();
        mainField.value = '';
      } else {
        const list = await api.list().catch(() => null);
        if (token !== openToken) return;
        const found = Array.isArray(list) ? list.find((r) => r.id === id && model.isReminder(r)) : null;
        if (!found) {
          close();
          return;
        }
        editing = { id, done: found.done, original: found };
        draft = draftFrom(found);
        mainField.value = found.title;
      }
      setHint(false);
      render();
      ctx.root.scrollTop = 0; // back to the top, then the field (focused with preventScroll)
      takeKeyboard();
    }

    function close() {
      ++openToken;
      editing = null;
      draft = null;
      saving = false;
      resetDelete();
      giveKeyboardBack();
      setHint(false);
      render();
    }

    // The result of a call: closes on success, shakes on a refusal.
    async function finish(promise) {
      if (saving) return;
      const session = editing;
      saving = true;
      const result = await Promise.resolve(promise).catch(() => null);
      if (editing !== session) return; // closed or reopened meanwhile
      saving = false;
      if (!result) {
        shakeMascot();
        return;
      }
      close();
    }

    function save() {
      if (!editing || saving) return;
      const now = Date.now();
      if (editing.id === null) {
        const values = newValues(now);
        if (!values.title) {
          shakeMascot();
          return;
        }
        finish(api.create(values));
        return;
      }
      const title = mainField.value.trim();
      if (!title) {
        shakeMascot();
        return;
      }
      const original = editing.original;
      const patch = {};
      if (title !== original.title) patch.title = title;
      if (draft.whenManual) {
        const due = resolveDraftDue(now);
        const dueAt = due ? due.toISOString() : null;
        if (dueAt !== original.dueAt) patch.dueAt = dueAt;
      }
      const dated = 'dueAt' in patch ? patch.dueAt !== null : original.dueAt !== null;
      const repeat = dated ? draft.repeat : 'none';
      if (repeat !== original.repeat) patch.repeat = repeat;
      if (!Object.keys(patch).length) {
        close();
        return;
      }
      finish(api.update(editing.id, patch));
    }

    // --- Inputs ----------------------------------------------------------------------------------------

    mainField.addEventListener('input', () => {
      if (!editing) return;
      if (editing.id === null) {
        syncFromQuickAdd();
        renderRows();
        renderPreview();
      }
    });

    timeField.addEventListener('input', () => {
      if (!editing) return;
      const text = timeField.value.trim();
      const time = text ? parseClock(text) : null;
      timeField.classList.toggle('invalid', Boolean(text) && !time);
      if (text && !time) return;
      draft.time = time;
      draft.rel = null;
      draft.whenManual = true;
      renderRows();
      renderPreview();
    });

    customField.addEventListener('input', () => {
      if (!editing) return;
      const text = customField.value.trim();
      const minutes = Number(text);
      const valid = /^\d+$/.test(text) && minutes >= 1 && minutes <= MAX_CUSTOM_MINUTES;
      customField.classList.toggle('invalid', Boolean(text) && !valid);
      if (!valid) return;
      draft.rel = minutes;
      draft.date = null;
      draft.time = null;
      draft.whenManual = true;
      renderRows();
      renderPreview();
    });

    for (const chip of relButtons) {
      chip.addEventListener('click', () => {
        if (!editing) return;
        const minutes = Number(chip.dataset.minutes);
        draft.rel = draft.rel === minutes ? null : minutes;
        draft.date = null;
        draft.time = null;
        draft.whenManual = true;
        renderRows();
        renderPreview();
      });
    }

    clearButton.addEventListener('click', () => {
      if (!editing) return;
      draft.date = null;
      draft.time = null;
      draft.rel = null;
      draft.whenManual = true;
      renderRows();
      renderPreview();
    });

    dateButton.addEventListener('click', async () => {
      if (!editing) return;
      const session = editing;
      const initial = draft.date || presetDay || dates.toKey(new Date());
      const picked = await bus.pickDate(initial);
      if (editing !== session || !picked) return;
      draft.date = picked;
      draft.rel = null;
      draft.whenManual = true;
      renderRows();
      renderPreview();
      mainField.focus({ preventScroll: true });
    });

    for (const chip of repeatChips) {
      chip.addEventListener('click', () => {
        if (!editing || chip.disabled) return;
        draft.repeat = chip.dataset.repeat;
        draft.repeatManual = true;
        renderRows();
        renderPreview();
      });
    }

    saveButton.addEventListener('click', save);
    cancelButton.addEventListener('click', close);
    doneButton.addEventListener('click', () => {
      if (editing && editing.id) finish(api.setDone(editing.id, !editing.done));
    });
    deleteButton.addEventListener('click', () => {
      if (!editing || !editing.id) return;
      if (!deleteTimer) {
        deleteButton.textContent = 'Sure?';
        deleteButton.classList.add('confirm');
        deleteTimer = setTimeout(resetDelete, DELETE_CONFIRM_MS);
        return;
      }
      resetDelete();
      finish(api.remove(editing.id));
    });

    form.addEventListener('keydown', (event) => {
      if (!editing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        save();
      }
    });

    // The wheel (and a two-finger swipe) over the editor scrolls the editor slot natively and goes
    // no further: nothing around it (the calendar, the panel) ever sees it.
    ctx.root.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });

    // --- Events -----------------------------------------------------------------------------------------

    bus.on('rem:edit', ({ id }) => {
      open(id);
    });
    bus.on('rem:day-selected', ({ date }) => {
      presetDay = date;
      if (editing && editing.id === null && !draft.whenManual) {
        syncFromQuickAdd();
        renderRows();
        renderPreview();
      }
    });
    ctx.onViewChange((isOpen) => {
      if (!isOpen && editing) close();
    });
    // The reminder being edited went (deleted from the list's menu): the editor closes.
    api.onChanged(async () => {
      if (!editing || editing.id === null) return;
      const session = editing;
      const list = await api.list().catch(() => null);
      if (editing !== session || !Array.isArray(list)) return;
      const found = list.find((r) => r.id === session.id && model.isReminder(r));
      if (!found) {
        close();
        return;
      }
      session.done = found.done;
      session.original = found; // a save compares with what is stored now
      render();
    });

    render();
  },
};
