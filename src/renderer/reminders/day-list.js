// Reminders: the selected day's list in island 2's .rem-editor-slot (agent A;
// docs/reminders-contract.md). editor-view.js creates it and shows it whenever no reminder is
// being edited and the calendar has a day selected (rem:day-selected).
//   - one 28 px row per occurrence on that day, sorted by time: a status dot (blue pending, red
//     overdue, green done, grey undated; model.occurrenceStatus), hh:mm, the title (ellipsis),
//     and a small repeat icon for a repeating one. A repeating series appears on every day it
//     occurs (dates.occurrencesInRange); a row for one of its later occurrences opens the whole
//     series like the stored one (there is no Done on a row)
//   - a click on a row: rem:edit { id }, the editor for that reminder
//   - nothing that day: "Nothing on Mon 16 Nov"
//   - longer than the slot: the list (and only it) scrolls vertically, snapping to rows, with a
//     thin dark scrollbar; it stops at its ends (overscroll-behavior: contain). A mouse wheel
//     notch moves one row; a trackpad scrolls natively (snapped). The wheel never leaves the
//     slot (editor-view.js stops it there), so the calendar's week never changes from here
// Data: list() when the day changes, on onChanged and onDue, and when the view opens.
// Loaded after model.js and launcher.js (svgIcon), before editor-view.js.
//
// No timers.

window.XeniReminders.createDayList = function createDayList(ctx) {
  const { bus, dates, api } = ctx;
  const model = window.XeniReminders.model;
  const ROW_PX = 28; // list.css .rem-dayrow
  const REPEAT_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 0 1 13.7-5.6L20 8.7"/><path d="M20 4v4.7h-4.7"/><path d="M20 12a8 8 0 0 1-13.7 5.6L4 15.3"/><path d="M4 20v-4.7h4.7"/></svg>';

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const two = (n) => String(n).padStart(2, '0');

  const root = el('div', 'rem-daylist');
  root.hidden = true;
  const scroller = el('div', 'rem-daylist-rows');
  const empty = el('div', 'rem-daylist-empty');
  root.append(scroller, empty);

  let day = null; // "YYYY-MM-DD" | null
  let visible = false;
  let refreshToken = 0;

  function row(r, occurrence, now) {
    const at = new Date(occurrence.at);
    const status = model.occurrenceStatus(r, occurrence.at, now);
    const node = el('button', 'rem-dayrow');
    node.type = 'button';
    node.tabIndex = -1; // never takes the focus
    node.dataset.id = r.id;
    node.dataset.status = status;
    node.addEventListener('mousedown', (event) => event.preventDefault());
    node.addEventListener('mouseenter', () => ctx.countdown.show(r)); // the time left, under the calendar bar
    node.addEventListener('mouseleave', () => ctx.countdown.hide());
    node.append(el('span', 'rem-dayrow-dot'), el('span', 'rem-dayrow-time', `${two(at.getHours())}:${two(at.getMinutes())}`), el('span', 'rem-dayrow-title', r.title));
    if (r.repeat !== 'none') {
      const icon = el('span', 'rem-dayrow-repeat');
      icon.append(svgIcon(REPEAT_ICON));
      node.append(icon);
    }
    node.setAttribute('aria-label', `${r.title}, ${status}${r.repeat !== 'none' ? `, repeats ${r.repeat}` : ''}`);
    return { node, at: at.getTime() };
  }

  // A row that goes (its reminder was completed or deleted) fades out (opacity and scale), then
  // the list is laid out again and the rows below slide up into the gap (a translateY from where
  // each was to where it is: transform only). Reduced motion: no fade, no slide.
  let renderToken = 0;

  function render(items) {
    if (!day) return;
    const token = ++renderToken;
    const now = Date.now();
    const rows = [];
    for (const r of items) {
      for (const occurrence of dates.occurrencesInRange(r, day, day)) rows.push(row(r, occurrence, now));
    }
    rows.sort((a, b) => a.at - b.at);
    const keep = new Set(rows.map((item) => item.node.dataset.id));
    const leaving = reducedMotion.matches || scroller.hidden ? [] : Array.from(scroller.children).filter((node) => !keep.has(node.dataset.id));
    if (!leaving.length) {
      apply(rows, false);
      return;
    }
    Promise.all(
      leaving.map((node) => {
        node.style.pointerEvents = 'none';
        return node.animate([{ opacity: 1, scale: 1 }, { opacity: 0, scale: 0.92 }], { duration: 160, easing: 'ease-out', fill: 'forwards' }).finished.catch(() => {});
      }),
    ).then(() => {
      if (token === renderToken) apply(rows, true); // a newer change has its own render
    });
  }

  function apply(rows, slide) {
    ctx.countdown.hide(); // the row under the cursor may be gone
    const before = new Map(Array.from(scroller.children).map((node) => [node.dataset.id, node.offsetTop]));
    scroller.replaceChildren(...rows.map((item) => item.node));
    scroller.hidden = !rows.length;
    empty.hidden = rows.length > 0;
    const date = dates.parseKey(day);
    empty.textContent = `Nothing on ${date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}`;
    if (!slide || reducedMotion.matches) return;
    for (const { node } of rows) {
      const was = before.get(node.dataset.id);
      const delta = was === undefined ? 0 : was - node.offsetTop;
      if (delta) node.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }], { duration: 180, easing: 'ease-out' });
    }
  }

  async function refresh() {
    if (!day) return;
    const token = ++refreshToken;
    const list = await api.list().catch(() => null);
    if (token !== refreshToken || !Array.isArray(list)) return;
    render(list.filter(model.isReminder));
  }

  // A click on a row (rows are rebuilt, so the list listens).
  scroller.addEventListener('click', (event) => {
    const node = event.target instanceof Element ? event.target.closest('.rem-dayrow') : null;
    if (node && node.dataset.id) bus.emit('rem:edit', { id: node.dataset.id });
  });

  // A mouse wheel notch (lines, or a big pixel step) moves one row, snapped; a trackpad's small
  // deltas scroll natively (snapped by list.css).
  scroller.addEventListener('wheel', (event) => {
    const notch = event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || (Math.abs(event.deltaY) >= 50 && Math.abs(event.deltaX) < 1);
    if (!notch || !event.deltaY) return;
    event.preventDefault();
    scroller.scrollBy({ top: Math.sign(event.deltaY) * ROW_PX, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  }, { passive: false });

  api.onChanged(refresh);
  api.onDue(refresh);
  ctx.onViewChange((open) => {
    if (open) refresh();
  });

  return {
    el: root,
    // The day shown (null: none). A new day starts at the top.
    setDay(key) {
      const next = key && dates.isKey(key) ? key : null;
      if (next === day) return;
      day = next;
      scroller.scrollTop = 0;
      refresh();
    },
    setVisible(on) {
      visible = Boolean(on) && day !== null;
      root.hidden = !visible;
    },
  };
};
