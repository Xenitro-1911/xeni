// Reminders: the editor in island 2's .rem-editor-slot (agent A; docs/reminders-contract.md).
// One step at a time, nothing scrolls:
//   1 Title   quick add (parse.js reads it as it is typed) and a one-line preview of what was
//             understood. For an existing reminder: its title
//   2 When    a date chip (the calendar's month picker, bus.pickDate), a time field ("17:00",
//             "5pm") and "No date"; relative chips 15m, 30m, 1h and custom minutes. What quick
//             add found is filled in here, and follows it until changed by hand
//   3 Repeat  once, daily, weekly, monthly (a repeat needs a date)
//   4 Finish  a summary and Save; for an existing reminder also Mark done and Delete (a second
//             press within DELETE_CONFIRM_MS)
// Closed, the slot shows the calendar's selected day as rows (day-list.js), or with no day
// selected one line, "Select a reminder or tap +".
// Below the steps, always, a nav row: Back, the position dots (the notch slides' dots), Next
// (Save on the last step) and × (cancel). All steps share one draft, so going back loses
// nothing. The steps slide sideways (styles: list.css); the ones not shown are inert.
//   - wheel and two-finger swipes (either axis) over the editor: one step per gesture (app.js
//     createSwipe), and no new step until the slide is over (STEP_COOLDOWN_MS); they never
//     leave the editor (the calendar's week change never sees them)
//   - keys: Enter on step 1 saves at once (type "call mom tomorrow 5pm", Enter); Enter on the
//     other steps goes on (saves on the last); → / ← go on / back (inside a text field only from
//     its end / its start); Esc cancels
//   - while the editor is open it sets data-rem-editor="open" on .rem-panel: the calendar's
//     strip folds to a thin header (reminders.css, calendar.css), giving the editor the room
// The keyboard is asked for as the zip name prompt does it: requested at once (the open is the
// user's click on Xeni), the field focused with preventScroll, and if Windows refuses, after
// FOCUS_HINT_MS the field says "Click to type" (a click on it asks again, ctx.keyboardField).
// Leaving step 1 blurs the field (the keyboard stays held, so the keys above still work). It is
// given back when the editor closes or the window loses focus. A day picked in the calendar
// (rem:day-selected) is the date a new reminder starts with.
// Loaded after parse.js (window.XENI_REM_PARSE) and app.js (createSwipe, requestKeyboard,
// releaseKeyboard, shakeMascot).
//
// Timers: the "Click to type" hint, the Delete confirmation and the step cooldown, all cleared
// on close.

window.XeniReminders.modules.editorView = {
  init(ctx) {
    const { bus, dates, api } = ctx;
    const model = window.XeniReminders.model;
    const { parse } = window.XENI_REM_PARSE;
    const timeMask = window.XENI_REM_TIME;
    const panel = ctx.slots.panel;
    const FOCUS_HINT_MS = 300;
    const DELETE_CONFIRM_MS = 3000;
    const STEP_COOLDOWN_MS = 200; // a little past the slide (list.css, 180 ms)
    const DEFAULT_HOUR = 9;
    const MAX_CUSTOM_MINUTES = 7 * 24 * 60;
    const RELATIVE = [15, 30, 60];
    const REPEAT_LABELS = { none: 'Once', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };
    const STEP_NAMES = ['Title', 'When', 'Repeat', 'Finish'];
    const LAST_STEP = STEP_NAMES.length - 1;
    const KEYBOARD_HOLDER = 'reminders-editor';
    const NEW_PLACEHOLDER = 'Call mom tomorrow 5pm';

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const button = (className, text, label) => {
      const node = el('button', `rem-btn ${className}`, text);
      node.type = 'button';
      node.tabIndex = -1; // the keyboard stays where it is
      if (label) node.setAttribute('aria-label', label);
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
    const editor = el('div', 'rem-editor');
    editor.hidden = true;
    const viewport = el('div', 'rem-steps');
    const track = el('div', 'rem-steps-track');
    viewport.append(track);

    // Step 1: Title.
    const titleStep = el('div', 'rem-step rem-step-title');
    const mainField = input('rem-main', NEW_PLACEHOLDER, 200);
    const preview = el('div', 'rem-preview');
    titleStep.append(mainField, preview);

    // Step 2: When.
    const whenStep = el('div', 'rem-step rem-step-when');
    const whenRow = el('div', 'rem-row');
    const dateChip = button('rem-chip rem-date', 'Date', 'Pick a date');
    const timeField = input('rem-time', 'hh:mm', 5);
    timeField.inputMode = 'numeric';
    const noDateChip = button('rem-chip rem-nodate', 'No date');
    whenRow.append(dateChip, timeField, noDateChip);
    const relRow = el('div', 'rem-row');
    const relChips = RELATIVE.map((minutes) => {
      const chip = button('rem-chip', minutes < 60 ? `${minutes}m` : `${minutes / 60}h`, `In ${minutes} minutes`);
      chip.dataset.minutes = String(minutes);
      return chip;
    });
    const customField = input('rem-custom', 'min', 5);
    customField.inputMode = 'numeric';
    relRow.append(...relChips, customField);
    whenStep.append(whenRow, relRow);

    // Step 3: Repeat.
    const repeatStep = el('div', 'rem-step rem-step-repeat');
    const repeatRow = el('div', 'rem-row');
    const repeatChips = dates.REPEATS.map((repeat) => {
      const chip = button('rem-chip', REPEAT_LABELS[repeat]);
      chip.dataset.repeat = repeat;
      return chip;
    });
    repeatRow.append(...repeatChips);
    repeatStep.append(repeatRow);

    // Step 4: Finish.
    const finishStep = el('div', 'rem-step rem-step-finish');
    const summary = el('div', 'rem-summary');
    const finishRow = el('div', 'rem-row');
    const saveButton = button('rem-chip rem-save', 'Save');
    const doneButton = button('rem-chip rem-complete', 'Mark done'); // completes it: a one-time reminder is deleted, a repeating one moves on
    const deleteButton = button('rem-chip rem-delete', 'Delete');
    finishRow.append(saveButton, doneButton, deleteButton);
    finishStep.append(summary, finishRow);

    const steps = [titleStep, whenStep, repeatStep, finishStep];
    track.append(...steps);

    // The nav row.
    const nav = el('div', 'rem-nav');
    const backButton = button('rem-nav-btn rem-back', '‹', 'Back');
    const navMid = el('div', 'rem-nav-mid');
    const dots = el('div', 'rem-nav-dots');
    const dotEls = STEP_NAMES.map(() => el('span', 'ni-dot'));
    dots.append(...dotEls);
    const stepName = el('span', 'rem-nav-name');
    navMid.append(dots, stepName);
    const nextButton = button('rem-nav-btn rem-next', '›', 'Next');
    const closeButton = button('rem-nav-btn rem-close', '×', 'Cancel');
    nav.append(backButton, navMid, nextButton, closeButton);

    editor.append(viewport, nav);
    // The selected day's list (day-list.js): shown in the slot while no reminder is edited.
    const dayList = window.XeniReminders.createDayList(ctx);
    ctx.root.append(empty, dayList.el, editor);

    // --- State -------------------------------------------------------------------------------------

    // editing: null (closed) | { id: string | null (new), original (the reminder) }
    let editing = null;
    // The shared draft of every step. date: "YYYY-MM-DD" | null, time: { hour, minute } | null,
    // rel: minutes | null. *Manual: changed by hand (quick add, or a change elsewhere, no longer
    // drives it). The title lives in mainField.
    let draft = null;
    let step = 0;
    let presetDay = null; // the calendar's selected day
    let saving = false;
    let openToken = 0; // the latest open (an older one still loading gives way)
    let focusHintTimer = null;
    let deleteTimer = null;
    let cooldownTimer = null;

    const two = (n) => String(n).padStart(2, '0');
    const clockText = (time) => (time ? `${two(time.hour)}:${two(time.minute)}` : '');

    function newDraft() {
      return { date: presetDay, time: null, rel: null, repeat: 'none', whenManual: false, repeatManual: false, titleTouched: false };
    }

    // The When and Repeat parts of a stored reminder.
    function whenFrom(r) {
      const due = r.dueAt ? new Date(r.dueAt) : null;
      return {
        date: due ? dates.toKey(due) : null,
        time: due ? { hour: due.getHours(), minute: due.getMinutes() } : null,
        rel: null,
      };
    }

    function draftFrom(r) {
      return { ...whenFrom(r), repeat: r.repeat, whenManual: false, repeatManual: false, titleTouched: false };
    }

    // The When step as a moment: relative from now; a date at its time (09:00 without one); a
    // time alone today, or tomorrow once it has passed. null: undated.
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

    // What would be saved now: { title, dueAt, repeat }. For a new reminder quick add drives
    // what wasn't changed by hand (parsed again now, so "in 30 min" counts from the save).
    function values(now) {
      if (editing.id === null) {
        const parsed = parse(mainField.value, now);
        const title = parsed.title || mainField.value.trim();
        const due = draft.whenManual ? resolveDraftDue(now) : parsed.dueAt ? new Date(parsed.dueAt) : resolveDraftDue(now);
        const repeat = draft.repeatManual ? draft.repeat : parsed.repeat;
        return { title, dueAt: due ? due.toISOString() : null, repeat: due ? repeat : 'none' };
      }
      const original = editing.original;
      let dueAt = original.dueAt;
      if (draft.whenManual) {
        const due = resolveDraftDue(now);
        dueAt = due ? due.toISOString() : null;
      }
      return { title: mainField.value.trim(), dueAt, repeat: dueAt ? draft.repeat : 'none' };
    }

    // --- Rendering ------------------------------------------------------------------------------------

    function dayLabel(key, short) {
      const day = dates.parseKey(key);
      if (!day) return 'Date';
      const today = new Date();
      if (!short && dates.isSameDay(day, today)) return 'Today';
      if (!short && dates.isSameDay(day, dates.addDays(today, 1))) return 'Tomorrow';
      return day.toLocaleDateString(undefined, short ? { day: 'numeric', month: 'short' } : { weekday: 'short', day: 'numeric', month: 'short' });
    }

    function momentLabel(iso) {
      const due = new Date(iso);
      return `${dayLabel(dates.toKey(due))} ${clockText({ hour: due.getHours(), minute: due.getMinutes() })}`;
    }

    // "Call mom · Tomorrow 17:00 · Daily"
    function summaryText() {
      const v = values(Date.now());
      const parts = [v.title || '…', v.dueAt ? momentLabel(v.dueAt) : 'No date'];
      if (v.repeat !== 'none') parts.push(REPEAT_LABELS[v.repeat]);
      return parts.join(' · ');
    }

    // The When and Repeat steps follow quick add (for a new reminder) until changed by hand.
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

    function renderSteps() {
      const dated = Boolean(draft.rel || draft.date || draft.time);
      // When.
      dateChip.textContent = draft.rel ? `In ${draft.rel} min` : draft.date ? dayLabel(draft.date, true) : 'Date';
      dateChip.classList.toggle('on', Boolean(draft.date));
      if (document.activeElement !== timeField) timeField.value = draft.rel ? '' : clockText(draft.time);
      timeField.disabled = Boolean(draft.rel);
      noDateChip.classList.toggle('on', !dated);
      for (const chip of relChips) chip.classList.toggle('on', draft.rel === Number(chip.dataset.minutes));
      const custom = draft.rel && !RELATIVE.includes(draft.rel);
      if (document.activeElement !== customField) customField.value = custom ? String(draft.rel) : '';
      customField.classList.toggle('on', Boolean(custom));
      // Repeat.
      for (const chip of repeatChips) {
        chip.classList.toggle('on', (dated ? draft.repeat : 'none') === chip.dataset.repeat);
        chip.disabled = !dated && chip.dataset.repeat !== 'none';
      }
      // Title preview and Finish.
      const text = summaryText();
      preview.textContent = text;
      summary.textContent = text;
    }

    function renderNav() {
      track.style.transform = `translateX(${-step * 100}%)`;
      steps.forEach((element, index) => {
        element.inert = index !== step;
      });
      dotEls.forEach((dot, index) => dot.classList.toggle('current', index === step));
      stepName.textContent = STEP_NAMES[step];
      backButton.disabled = step === 0;
      const last = step === LAST_STEP;
      nextButton.textContent = last ? 'Save' : '›';
      nextButton.setAttribute('aria-label', last ? 'Save' : 'Next');
      nextButton.classList.toggle('rem-nav-save', last);
    }

    function render() {
      const open = editing !== null;
      // Closed: the selected day's reminders, or with no day selected the one-line hint.
      const showDay = !open && presetDay !== null;
      empty.hidden = open || showDay;
      dayList.setVisible(showDay);
      editor.hidden = !open;
      if (open) panel.dataset.remEditor = 'open';
      else delete panel.dataset.remEditor;
      if (!open) return;
      const isNew = editing.id === null;
      editor.classList.toggle('rem-new', isNew);
      doneButton.hidden = isNew;
      deleteButton.hidden = isNew;
      renderSteps();
      renderNav();
    }

    // --- Steps ------------------------------------------------------------------------------------------

    function goTo(next) {
      if (!editing) return;
      const target = Math.max(0, Math.min(LAST_STEP, next));
      if (target === step) return;
      step = target;
      // Off step 1 the field can't be typed into unseen: it gives up the focus (the keyboard stays
      // held, so the keys still work). Back on step 1 it takes it again.
      if (step !== 0 && editor.contains(document.activeElement)) document.activeElement.blur();
      renderNav();
      if (step === 0) mainField.focus({ preventScroll: true });
      clearTimeout(cooldownTimer);
      cooldownTimer = setTimeout(() => {
        cooldownTimer = null;
      }, STEP_COOLDOWN_MS);
    }

    // One step per gesture (createSwipe), either axis (the larger), none during the cooldown.
    const swipe = createSwipe((direction) => {
      if (cooldownTimer) return;
      goTo(step + direction);
    });

    editor.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (!editing) return;
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      swipe({ deltaY: horizontal ? event.deltaX : event.deltaY, deltaMode: event.deltaMode, timeStamp: event.timeStamp });
    }, { passive: false });

    // Nothing over the editor slot (the empty line too) ever reaches the calendar or the panel.
    ctx.root.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });

    // --- The keyboard (as the zip name prompt asks for it) -------------------------------------------

    function setHint(on) {
      mainField.placeholder = on ? 'Click to type' : editing && editing.id === null ? NEW_PLACEHOLDER : 'Title';
      editor.classList.toggle('needs-click', on);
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
      if (editor.contains(document.activeElement)) document.activeElement.blur();
      releaseKeyboard(KEYBOARD_HOLDER);
    }

    // Granted late (or after a click): on step 1 the field takes it; the hint goes.
    window.addEventListener('focus', () => {
      if (!editing) return;
      setHint(false);
      if (step === 0 && !editor.contains(document.activeElement)) mainField.focus({ preventScroll: true });
    });

    // Another app took the focus: the keyboard is given back (a click on a field asks again).
    window.addEventListener('blur', () => releaseKeyboard(KEYBOARD_HOLDER));

    // The editor's keys, on the document while it is open (off step 1 nothing has the focus).
    // A pick in the calendar handles Esc first (capture) and stops it there.
    function caretAt(field, end) {
      if (field.selectionStart !== field.selectionEnd) return false;
      return end ? field.selectionEnd === field.value.length : field.selectionStart === 0;
    }

    function onKey(event) {
      if (!editing || event.defaultPrevented) return;
      const target = event.target;
      const field = target instanceof HTMLInputElement && editor.contains(target) ? target : null;
      if (!field && target !== document.body && !editor.contains(target)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (step === 0 || step === LAST_STEP) save();
        else goTo(step + 1);
      } else if (event.key === 'ArrowRight' && (!field || caretAt(field, true))) {
        event.preventDefault();
        goTo(step + 1);
      } else if (event.key === 'ArrowLeft' && (!field || caretAt(field, false))) {
        event.preventDefault();
        goTo(step - 1);
      }
    }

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
        editing = { id: null, original: null };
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
        editing = { id, original: found };
        draft = draftFrom(found);
        mainField.value = found.title;
      }
      step = 0;
      document.removeEventListener('keydown', onKey);
      document.addEventListener('keydown', onKey);
      ctx.holdPanel('editor', true); // an open editor keeps the panel (and its draft) open
      setHint(false);
      render();
      takeKeyboard();
    }

    function close() {
      ++openToken;
      editing = null;
      draft = null;
      saving = false;
      step = 0;
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
      resetDelete();
      document.removeEventListener('keydown', onKey);
      giveKeyboardBack();
      ctx.holdPanel('editor', false); // a set: releasing when nothing is held is harmless
      setHint(false);
      render();
      // Back on step 1 while hidden (display: none, so no slide shows): the next open starts there.
      renderNav();
    }

    // The result of a call: closes on success, shakes on a refusal. One that comes back after
    // the editor closed or opened another reminder changes nothing here.
    async function finish(promise) {
      if (saving) return;
      const session = editing;
      saving = true;
      const result = await Promise.resolve(promise).catch(() => null);
      if (editing !== session) return;
      saving = false;
      if (!result) {
        shakeMascot();
        return;
      }
      close();
    }

    function save() {
      if (!editing || saving) return;
      const v = values(Date.now());
      if (!v.title) {
        shakeMascot();
        goTo(0);
        return;
      }
      if (editing.id === null) {
        finish(api.create(v));
        return;
      }
      const original = editing.original;
      const patch = {};
      if (v.title !== original.title) patch.title = v.title;
      if (v.dueAt !== original.dueAt) patch.dueAt = v.dueAt;
      if (v.repeat !== original.repeat) patch.repeat = v.repeat;
      if (!Object.keys(patch).length) {
        close();
        return;
      }
      finish(api.update(editing.id, patch));
    }

    // --- Inputs ----------------------------------------------------------------------------------------

    mainField.addEventListener('input', () => {
      if (!editing) return;
      draft.titleTouched = true;
      syncFromQuickAdd();
      renderSteps();
    });

    // A change by hand on the When step.
    function setWhen(change) {
      if (!editing) return;
      Object.assign(draft, change, { whenManual: true });
      renderSteps();
    }

    // The time field: digits only, 24 h, the colon by itself (time-mask.js). The draft takes the
    // time once it is complete ("hh:mm"), or when the field is emptied; a partial one ("14") is
    // completed ("14:00") when the field is left (blur: also on Enter or a step change).
    function takeTime(value) {
      if (value === '') {
        if (draft.time) setWhen({ time: null, rel: null });
        return;
      }
      const clock = timeMask.toClock(value);
      if (clock) setWhen({ time: clock, rel: null });
    }

    timeField.addEventListener('input', (event) => {
      if (!editing) return;
      const deleting = typeof event.inputType === 'string' && event.inputType.startsWith('delete');
      const { value, caret } = timeMask.mask(timeField.value, timeField.selectionStart, deleting);
      if (value !== timeField.value) {
        timeField.value = value;
        timeField.setSelectionRange(caret, caret);
      }
      takeTime(value);
    });

    // Backspace right after the colon takes the colon and the hour digit before it together (the
    // mask would put a lone colon straight back).
    timeField.addEventListener('keydown', (event) => {
      if (event.key !== 'Backspace' || !editing) return;
      const at = timeField.selectionStart;
      if (at !== timeField.selectionEnd || at < 2 || timeField.value[at - 1] !== ':') return;
      event.preventDefault();
      const raw = timeField.value.slice(0, at - 2) + timeField.value.slice(at);
      const { value, caret } = timeMask.mask(raw, at - 2, true);
      timeField.value = value;
      timeField.setSelectionRange(caret, caret);
      takeTime(value);
    });

    timeField.addEventListener('paste', (event) => {
      if (!editing) return;
      event.preventDefault();
      const pasted = timeMask.paste(event.clipboardData ? event.clipboardData.getData('text') : '');
      if (!pasted) return;
      timeField.value = pasted;
      timeField.setSelectionRange(pasted.length, pasted.length);
      takeTime(pasted);
    });

    timeField.addEventListener('blur', () => {
      if (!editing) return;
      const completed = timeMask.complete(timeField.value);
      if (completed === null) {
        timeField.value = clockText(draft.time); // back to the last good time
        return;
      }
      timeField.value = completed;
      takeTime(completed);
    });

    customField.addEventListener('input', () => {
      if (!editing) return;
      const text = customField.value.trim();
      const minutes = Number(text);
      const valid = /^\d+$/.test(text) && minutes >= 1 && minutes <= MAX_CUSTOM_MINUTES;
      customField.classList.toggle('invalid', Boolean(text) && !valid);
      if (valid) setWhen({ rel: minutes, date: null, time: null });
    });

    for (const chip of relChips) {
      chip.addEventListener('click', () => {
        if (!editing) return;
        const minutes = Number(chip.dataset.minutes);
        setWhen({ rel: draft.rel === minutes ? null : minutes, date: null, time: null });
      });
    }

    noDateChip.addEventListener('click', () => setWhen({ date: null, time: null, rel: null }));

    dateChip.addEventListener('click', async () => {
      if (!editing) return;
      const session = editing;
      const initial = draft.date || presetDay || dates.toKey(new Date());
      const picked = await bus.pickDate(initial);
      if (editing !== session || !picked) return;
      setWhen({ date: picked, rel: null });
    });

    for (const chip of repeatChips) {
      chip.addEventListener('click', () => {
        if (!editing || chip.disabled) return;
        draft.repeat = chip.dataset.repeat;
        draft.repeatManual = true;
        renderSteps();
      });
    }

    backButton.addEventListener('click', () => goTo(step - 1));
    nextButton.addEventListener('click', () => {
      if (step === LAST_STEP) save();
      else goTo(step + 1);
    });
    closeButton.addEventListener('click', close);
    saveButton.addEventListener('click', save);
    doneButton.addEventListener('click', () => {
      if (editing && editing.id) finish(api.setDone(editing.id));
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

    // --- Events -----------------------------------------------------------------------------------------

    bus.on('rem:edit', ({ id }) => {
      open(id);
    });
    bus.on('rem:day-selected', ({ date }) => {
      presetDay = date;
      dayList.setDay(date);
      if (editing && editing.id === null && !draft.whenManual) {
        syncFromQuickAdd();
        renderSteps();
      }
      if (!editing) render(); // the day list or the hint
    });
    ctx.onViewChange((isOpen) => {
      if (!isOpen && editing) close();
    });
    // A change elsewhere (an alert's Done or Snooze, the list's menu): the editor follows what is
    // stored, except what was changed by hand here; deleted, it closes.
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
      session.original = found; // a save compares with what is stored now
      if (!draft.whenManual) Object.assign(draft, whenFrom(found));
      if (!draft.repeatManual) draft.repeat = found.repeat;
      if (!draft.titleTouched && document.activeElement !== mainField) mainField.value = found.title;
      render();
    });

    // The panel closing (it is held open, but a drag, Settings or a prompt can still take it away,
    // as snippets.js handles it): the editor closes with it, so nothing hidden keeps the keyboard.
    new MutationObserver(() => {
      if (editing && !isExpanded()) close();
    }).observe(stage, { attributes: true, attributeFilter: ['class'] });

    render();
  },
};
