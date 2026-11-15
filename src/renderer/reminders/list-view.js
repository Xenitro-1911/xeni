// Reminders: the list in island 1 (agent A; docs/reminders-contract.md).
//   - a "Reminders" header, and ALL the reminders (whatever day the calendar has selected; that
//     day's list is in island 2, day-list.js) as round dots in the shared dot grid (dotgrid.js: the launcher's honeycomb,
//     zoom and pan): a "+" first, then overdue, pending and undated ones. Each dot shows
//     the first letters of its title; colour by state (model.statusOf): blue pending, red
//     overdue, grey undated. Hovering a dot shows its title in the header
//   - click: rem:edit { id } (the "+": { id: null }, a new one). Right-click: a small menu with
//     Mark done (a one-time reminder is deleted, a repeating one moves to its next date), Snooze 10 min
//     and Delete. A reminder that goes (done, deleted) fades out, then the others close the gap
//   - hovering a dot shows the time left in island 2 (ctx.countdown, feature.js); rem:edit marks
//     the dot being edited
// Data: list() on start, on onChanged, on onDue (an overdue colour) and when the view opens.
// Loaded after dotgrid.js and launcher.js (createDotGrid, svgIcon), projects.js (PLUS_ICON) and app.js (shakeMascot).
//
// No timers: everything follows an event.

window.XeniReminders.modules.listView = {
  init(ctx) {
    const { bus, api } = ctx;
    const model = window.XeniReminders.model;
    const SNOOZE_MINUTES = 10;

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };

    const head = el('div', 'rem-list-head', 'Reminders');
    const grid = createDotGrid('rem-grid');
    const menu = el('div', 'rem-menu');
    menu.setAttribute('role', 'menu');
    const menuDone = el('div', 'rem-menu-item', 'Mark done');
    const menuSnooze = el('div', 'rem-menu-item', `Snooze ${SNOOZE_MINUTES} min`);
    const menuDelete = el('div', 'rem-menu-item rem-menu-danger', 'Delete');
    for (const item of [menuDone, menuSnooze, menuDelete]) item.setAttribute('role', 'menuitem');
    menu.append(menuDone, menuSnooze, menuDelete);
    ctx.root.append(head, grid.el, menu);

    const addDot = el('div', 'grid-dot rem-dot rem-add');
    addDot.setAttribute('role', 'button');
    addDot.setAttribute('aria-label', 'New reminder');
    addDot.append(svgIcon(PLUS_ICON));
    addDot.addEventListener('click', () => bus.emit('rem:edit', { id: null }));
    addDot.addEventListener('mouseenter', () => showHeadText('New reminder'));
    addDot.addEventListener('mouseleave', restoreHead);

    let items = []; // the last list()
    let editingId = null;
    let menuFor = null; // the reminder whose menu is open
    let refreshToken = 0;
    let hoverId = null; // the reminder whose dot is hovered (its countdown shows in island 2)
    const dots = new Map(); // id -> dot element

    // --- The header ----------------------------------------------------------------------------

    function showHeadText(text) {
      head.textContent = text;
    }

    function restoreHead() {
      head.textContent = 'Reminders';
    }

    // --- Dots -----------------------------------------------------------------------------------

    // The first letters of the title: of its first two words, or its first two characters.
    function initials(title) {
      const words = title.trim().split(/\s+/).filter(Boolean);
      const letters = words.length >= 2 ? Array.from(words[0])[0] + Array.from(words[1])[0] : Array.from(words[0] || '?').slice(0, 2).join('');
      return letters.toUpperCase();
    }

    const STATUS_ORDER = { overdue: 0, pending: 1, undated: 2 };

    function dotFor(r) {
      let dot = dots.get(r.id);
      if (!dot) {
        dot = el('div', 'grid-dot rem-dot');
        dot.setAttribute('role', 'button');
        dot.dataset.id = r.id;
        dot.addEventListener('click', (event) => {
          if (event.button === 0) bus.emit('rem:edit', { id: dot.dataset.id });
        });
        // Right button: the dot's own menu (and not the panel's right-drag).
        dot.addEventListener('pointerdown', (event) => {
          if (event.button === 2) event.stopPropagation();
        });
        dot.addEventListener('pointerup', (event) => {
          if (event.button === 2) openMenu(dot.dataset.id, event);
        });
        dot.addEventListener('mouseenter', () => {
          const found = items.find((item) => item.id === dot.dataset.id);
          if (!found) return;
          showHeadText(found.title);
          hoverId = found.id;
          ctx.countdown.show(found); // the time left, in island 2 under the calendar bar
        });
        dot.addEventListener('mouseleave', () => {
          restoreHead();
          hoverId = null;
          ctx.countdown.hide();
        });
        dots.set(r.id, dot);
      }
      const status = model.statusOf(r);
      dot.dataset.status = status;
      dot.classList.toggle('editing', r.id === editingId);
      dot.setAttribute('aria-label', `${r.title} (${status})`);
      dot.textContent = initials(r.title);
      return dot;
    }

    function render(closeGap = false) {
      const now = Date.now();
      const shown = items
        .map((r, index) => ({ r, index, status: model.statusOf(r, now) }))
        .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.index - b.index)
        .map(({ r }) => dotFor(r));
      for (const [id, dot] of dots) {
        if (!items.some((r) => r.id === id)) dots.delete(id); // gone: setDots removes its element
        else if (!shown.includes(dot)) dot.remove();
      }
      grid.setDots([addDot, ...shown]);
      // After a dot went: the rest glide into the gap (the grid's own transform transition).
      if (closeGap && !reducedMotion.matches) grid.el.classList.add('smooth');
      if (menuFor && !items.some((r) => r.id === menuFor)) closeMenu();
      // The dots are reused, so the line stays while the cursor is on the same dot; only a dot that
      // went (deleted, filtered) ends it, as its mouseleave never comes.
      if (hoverId && !items.some((r) => r.id === hoverId)) {
        hoverId = null;
        ctx.countdown.hide();
      }
      restoreHead();
    }

    // A dot that is going (its reminder was completed or deleted) fades out first (opacity and
    // scale only); then the list is laid out again and the others close the gap.
    function fadeOutDot(dot) {
      const quick = reducedMotion.matches;
      const frames = quick ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 1, scale: 1 }, { opacity: 0, scale: 0.55 }];
      return dot.animate(frames, { duration: quick ? 100 : 170, easing: 'ease-out', fill: 'forwards' }).finished.catch(() => {});
    }

    let applyToken = 0;

    function applyItems(next) {
      items = next;
      const present = new Set(items.map((r) => r.id));
      const leaving = [];
      for (const [id, dot] of dots) if (!present.has(id) && dot.isConnected) leaving.push(dot);
      const token = ++applyToken;
      if (!leaving.length) {
        render();
        return;
      }
      Promise.all(leaving.map(fadeOutDot)).then(() => {
        if (token === applyToken) render(true); // a newer change has its own render
      });
    }

    async function refresh() {
      const token = ++refreshToken;
      const list = await api.list().catch(() => null);
      if (token !== refreshToken || !Array.isArray(list)) return;
      applyItems(list.filter(model.isReminder));
    }

    // --- The menu ------------------------------------------------------------------------------

    function openMenu(id, event) {
      const r = items.find((item) => item.id === id);
      if (!r) return;
      menuFor = id;
      const rect = ctx.root.getBoundingClientRect();
      const scale = rect.width ? ctx.root.offsetWidth / rect.width : 1;
      const x = (event.clientX - rect.left) * scale;
      const y = (event.clientY - rect.top) * scale;
      menu.classList.add('open');
      menu.style.left = `${Math.max(4, Math.min(x, ctx.root.offsetWidth - menu.offsetWidth - 4))}px`;
      menu.style.top = `${Math.max(4, Math.min(y, ctx.root.offsetHeight - menu.offsetHeight - 4))}px`;
      document.addEventListener('pointerdown', onPointerDownAroundMenu, true);
    }

    function closeMenu() {
      menuFor = null;
      menu.classList.remove('open');
      document.removeEventListener('pointerdown', onPointerDownAroundMenu, true);
    }

    function onPointerDownAroundMenu(event) {
      if (!menu.contains(event.target)) closeMenu();
    }

    // A menu action: the menu closes first; a refused change shakes the mascot.
    function menuAction(run) {
      const id = menuFor;
      closeMenu();
      if (!id) return;
      Promise.resolve(run(id))
        .then((result) => {
          if (!result) shakeMascot();
        })
        .catch(() => shakeMascot());
    }

    menuDone.addEventListener('click', () => menuAction((id) => api.setDone(id)));
    menuSnooze.addEventListener('click', () => menuAction((id) => api.snooze(id, SNOOZE_MINUTES)));
    menuDelete.addEventListener('click', () => menuAction((id) => api.remove(id)));

    // --- Events ---------------------------------------------------------------------------------

    bus.on('rem:edit', ({ id }) => {
      editingId = id;
      for (const [dotId, dot] of dots) dot.classList.toggle('editing', dotId === id);
    });
    ctx.onViewChange((open) => {
      if (open) {
        refresh();
        grid.schedule();
      } else {
        closeMenu();
        editingId = null;
        for (const dot of dots.values()) dot.classList.remove('editing');
      }
    });
    // The island's size changes with the layout (horizontal or vertical panel): lay out again.
    new ResizeObserver(() => grid.schedule()).observe(grid.el);
    api.onChanged(refresh);
    api.onDue(refresh);
    refresh();
  },
};
