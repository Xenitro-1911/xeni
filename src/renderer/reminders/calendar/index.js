// Reminders: the calendar in island 2's .rem-calendar-slot (agent B; docs/reminders-contract.md).
//   - week strip (default): ‹ seven days from Monday › and the month toggle. Today is
//     highlighted, the selected day outlined; under each day up to three dots, one per state
//     present that day (red overdue, blue pending, green done). The arrows and the wheel move
//     a week. Clicking a day emits rem:day-selected { date }, clicking it again { date: null }
//   - month view: replaces the strip in the same slot, which grows to the whole of island 2
//     (data-rem-calendar="month" on .rem-panel: reminders.css hides the editor under it).
//     Monday first, six weeks, same dots; the arrows and the wheel change the month. Clicking a
//     day selects it and goes back to the strip, on that day's week
//   - pick mode (rem:pick-date { initial, resolve }): the month view opens on initial's month
//     with initial outlined; clicking a day calls resolve(date) and closes it; Esc or the toggle
//     calls resolve(null). One pick at a time: a new one answers the old with null first, and so
//     does the view closing
//   - folded: while the editor is open (data-rem-editor="open" on .rem-panel) the strip gives
//     way to a thin header with one date (the edited reminder's day, else the selected day,
//     else today) and the wheel does nothing there; the month view and pick mode work as above
// Markers: list() is read on start, onChanged, onDue and when the view opens; each render works
// out the dots for the days it shows only (dates.occurrencesInRange: a repeating reminder on every
// day it occurs from its stored dueAt on, never before; model.occurrenceStatus). The switch between the two views is a ~150 ms fade (styles in
// calendar.css); nothing animates otherwise.
// Loaded after app.js (createSwipe).

window.XeniReminders.modules.calendar = {
  init(ctx) {
    const { bus, dates, api } = ctx;
    const model = window.XeniReminders.model;
    const panel = ctx.slots.panel;
    const WEEKDAY_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
    const STATUS_DOTS = ['overdue', 'pending', 'done'];

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const button = (className, text, label) => {
      const node = el('button', `rem-cal-btn ${className}`, text);
      node.type = 'button';
      node.tabIndex = -1;
      if (label) node.setAttribute('aria-label', label);
      node.addEventListener('mousedown', (event) => event.preventDefault()); // never takes the focus
      return node;
    };

    // --- The DOM ------------------------------------------------------------------------------------

    const week = el('div', 'rem-cal-week');
    const weekPrev = button('rem-cal-arrow', '‹', 'Previous week');
    const weekDays = el('div', 'rem-cal-week-days');
    const weekNext = button('rem-cal-arrow', '›', 'Next week');
    const monthToggle = button('rem-cal-toggle', '', 'Month view');
    monthToggle.append(el('span', 'rem-cal-toggle-icon'));
    week.append(weekPrev, weekDays, weekNext, monthToggle);

    const month = el('div', 'rem-cal-month');
    const monthHead = el('div', 'rem-cal-month-head');
    const monthPrev = button('rem-cal-arrow', '‹', 'Previous month');
    const monthTitle = el('div', 'rem-cal-month-title');
    const monthNext = button('rem-cal-arrow', '›', 'Next month');
    const weekToggle = button('rem-cal-toggle rem-cal-close', '×', 'Back to the week');
    monthHead.append(monthPrev, monthTitle, monthNext, weekToggle);
    const monthLetters = el('div', 'rem-cal-letters');
    monthLetters.append(...WEEKDAY_LETTERS.map((letter) => el('span', '', letter)));
    const monthGrid = el('div', 'rem-cal-grid');
    month.append(monthHead, monthLetters, monthGrid);

    // While the editor is open (data-rem-editor="open" on .rem-panel) the strip folds into this
    // thin header (calendar.css): the reminder's day (when editing one), else the selected day,
    // else today.
    const compact = el('div', 'rem-cal-compact');
    const compactText = el('span', 'rem-cal-compact-text');
    compact.append(el('span', 'rem-cal-compact-dot'), compactText);

    ctx.root.append(week, month, compact);

    // --- State ---------------------------------------------------------------------------------------

    const todayStart = () => {
      const now = new Date();
      return new Date(now.getFullYear(), now.getMonth(), now.getDate());
    };
    let weekStart = dates.startOfWeek(todayStart()); // the strip's Monday
    let monthCursor = new Date(weekStart.getFullYear(), weekStart.getMonth(), 1); // the month shown
    let view = 'week';
    let selected = null; // "YYYY-MM-DD" | null
    let pick = null; // { resolve, initial } while picking
    let markers = new Map(); // key -> Set of states
    let refreshToken = 0;
    let items = []; // the last list()
    let editingId = null; // the reminder the editor has open (rem:edit), for the folded header

    // --- Rendering -----------------------------------------------------------------------------------

    // A day cell (both views): its number, and its dots.
    function dayCell(day, { letter, inMonth }) {
      const key = dates.toKey(day);
      const cell = button('rem-cal-day', '', day.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }));
      cell.dataset.key = key;
      if (letter) cell.append(el('span', 'rem-cal-letter', letter));
      cell.append(el('span', 'rem-cal-num', String(day.getDate())));
      const dots = el('span', 'rem-cal-dots');
      const states = markers.get(key);
      if (states) for (const state of STATUS_DOTS) if (states.has(state)) dots.append(el('span', `rem-cal-dot ${state}`));
      cell.append(dots);
      cell.classList.toggle('today', dates.isSameDay(day, new Date()));
      cell.classList.toggle('selected', key === (pick ? pick.initial : selected));
      cell.classList.toggle('outside', inMonth === false);
      return cell;
    }

    // The dots for the days shown: every occurrence there (a repeating series on each of its
    // days from its stored dueAt on, dates.occurrencesInRange), up to three states a day.
    function markersFor(firstDay, dayCount) {
      const startKey = dates.toKey(firstDay);
      const endKey = dates.toKey(dates.addDays(firstDay, dayCount - 1));
      const now = Date.now();
      const found = new Map();
      for (const r of items) {
        for (const occurrence of dates.occurrencesInRange(r, startKey, endKey)) {
          if (!found.has(occurrence.key)) found.set(occurrence.key, new Set());
          found.get(occurrence.key).add(model.occurrenceStatus(r, occurrence.at, now));
        }
      }
      return found;
    }

    function renderWeek() {
      markers = markersFor(weekStart, 7);
      weekDays.replaceChildren(...WEEKDAY_LETTERS.map((letter, index) => dayCell(dates.addDays(weekStart, index), { letter })));
    }

    function renderMonth() {
      const first = monthCursor;
      monthTitle.textContent = pick ? `Pick a date · ${first.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })}` : first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
      const start = dates.startOfWeek(first);
      markers = markersFor(start, 42);
      const cells = [];
      for (let index = 0; index < 42; index++) {
        const day = dates.addDays(start, index);
        cells.push(dayCell(day, { inMonth: day.getMonth() === first.getMonth() }));
      }
      monthGrid.replaceChildren(...cells);
    }

    function renderCompact() {
      const edited = editingId ? items.find((r) => r.id === editingId) : null;
      const key = (edited && model.dayKeyOf(edited)) || selected || dates.toKey(new Date());
      const day = dates.parseKey(key);
      const isToday = dates.isSameDay(day, new Date());
      const label = day.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
      compactText.textContent = isToday ? `Today · ${label}` : label;
      compact.classList.toggle('today', isToday);
    }

    function render() {
      ctx.root.dataset.view = view;
      renderCompact();
      ctx.root.classList.toggle('picking', Boolean(pick));
      if (view === 'month') panel.dataset.remCalendar = 'month';
      else delete panel.dataset.remCalendar;
      monthToggle.setAttribute('aria-pressed', String(view === 'month'));
      renderWeek();
      if (view === 'month') renderMonth();
    }

    async function refresh() {
      const token = ++refreshToken;
      const list = await api.list().catch(() => null);
      if (token !== refreshToken || !Array.isArray(list)) return;
      items = list.filter(model.isReminder);
      render(); // the dots are worked out for the days shown (markersFor)
    }

    // --- Views ------------------------------------------------------------------------------------------

    function showWeekOf(day) {
      weekStart = dates.startOfWeek(day);
    }

    function openMonth(onDay) {
      const day = onDay || weekStart;
      monthCursor = new Date(day.getFullYear(), day.getMonth(), 1);
      view = 'month';
      render();
    }

    function closeMonth() {
      view = 'week';
      render();
    }

    // The pending pick (if any) is answered and over.
    function endPick(value) {
      if (!pick) return;
      const { resolve } = pick;
      pick = null;
      document.removeEventListener('keydown', onPickKey, true);
      resolve(value);
    }

    function onPickKey(event) {
      if (event.key !== 'Escape' || !pick) return;
      event.preventDefault();
      event.stopPropagation(); // the editor under it keeps its form
      endPick(null);
      closeMonth();
    }

    function step(direction) {
      if (view === 'month') monthCursor = new Date(monthCursor.getFullYear(), monthCursor.getMonth() + direction, 1);
      else weekStart = dates.addDays(weekStart, 7 * direction);
      render();
    }

    // --- Input -------------------------------------------------------------------------------------------

    weekPrev.addEventListener('click', () => step(-1));
    weekNext.addEventListener('click', () => step(1));
    monthPrev.addEventListener('click', () => step(-1));
    monthNext.addEventListener('click', () => step(1));
    monthToggle.addEventListener('click', () => openMonth(selected ? dates.parseKey(selected) : weekStart));
    weekToggle.addEventListener('click', () => {
      endPick(null);
      closeMonth();
    });

    // A click on a day (both views; the cells are rebuilt, so the slot listens).
    ctx.root.addEventListener('click', (event) => {
      const cell = event.target instanceof Element ? event.target.closest('.rem-cal-day') : null;
      if (!cell || !ctx.root.contains(cell)) return;
      const key = cell.dataset.key;
      const day = dates.parseKey(key);
      if (!day) return;
      if (pick) {
        showWeekOf(day);
        endPick(key);
        closeMonth();
        return;
      }
      if (view === 'month') {
        selected = key;
        showWeekOf(day);
        closeMonth();
        bus.emit('rem:day-selected', { date: key });
        return;
      }
      selected = selected === key ? null : key;
      render();
      bus.emit('rem:day-selected', { date: selected });
    });

    // The wheel: a week (or a month) per swipe (app.js createSwipe). Over the folded header (the
    // editor is open, the strip hidden) it does nothing.
    const swipe = createSwipe((direction) => step(direction));
    ctx.root.addEventListener('wheel', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (view === 'week' && panel.dataset.remEditor === 'open') return;
      swipe(event);
    }, { passive: false });

    // --- Events ------------------------------------------------------------------------------------------

    bus.on('rem:edit', ({ id }) => {
      editingId = id;
      renderCompact();
    });

    bus.on('rem:pick-date', ({ initial, resolve }) => {
      endPick(null); // one pick at a time
      pick = { resolve, initial };
      document.addEventListener('keydown', onPickKey, true);
      openMonth(dates.parseKey(initial));
    });

    ctx.onViewChange((open) => {
      if (open) {
        // Back on today's week (the day may have changed since), the selection kept.
        showWeekOf(selected ? dates.parseKey(selected) : todayStart());
        refresh();
        return;
      }
      endPick(null);
      view = 'week';
      render();
    });

    api.onChanged(refresh);
    api.onDue(refresh);
    refresh();
  },
};
