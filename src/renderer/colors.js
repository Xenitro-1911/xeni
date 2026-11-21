// Eyedropper (renderer): the "Eyedropper" dot of the launcher (first layer) and its layer in
// island 1. The colour store, the picker overlay and the IPC are not here (main and preload own
// them); this file only shows and drives them through window.xeni:
//   colorsList(), colorsPickSingle(), colorsPickPalette(), colorsRemove(id), colorsCopy(id, index?),
//   onColorsChanged(cb), onColorPickEnded(cb).
// Items: { id, kind: 'single', hex, createdAt } | { id, kind: 'palette', hexes: [...], createdAt }.
//
// The layer: a back button (like the shelf's), the top half is two glass buttons, Single and
// Palette; the bottom half is a dot grid (the shared one: zoom and pan as everywhere) of the saved
// colours, newest first. A single colour is a dot of its colour, a palette a pie of its colours in
// pick order; very light or dark ones get a thin neutral ring.
//   - Single / Palette: collapse the panel the way the screen OCR dot does (starts only once the
//     button is up, a frame later), then ask main to pick. Locked until onColorPickEnded (15 s
//     fallback); presses while locked do nothing.
//   - click (under 4 px of movement) a single dot: copies its hex, the dot shows a check mark and a
//     pulse for 600 ms (the shelf's); hover it for 0.5 s: a big swatch and the hex in island 2.
//   - click a palette dot: island 2 lists every colour; clicking one copies it (same check mark).
//   - right-click a dot: Remove.
// Colours are only ever used after the #rrggbb check below; all text is set with textContent.
// Loaded after app.js, dotgrid.js, launcher.js and shelf.js, whose globals it uses (createDotGrid,
// registerFeature, FEATURE_COLORS, svgIcon, claimIsland2, collapse, isExpanded).

(function () {
  const HEX = /^#[0-9a-f]{6}$/i;
  const MAX_ITEMS = 100;
  const CLICK_MAX_MOVE_PX = 4;
  const HOVER_DELAY_MS = 500;
  const COPIED_MS = 600;
  const PICK_LOCK_MAX_MS = 15000; // main ends a pick itself; this only covers a lost message
  const NOTE_MS = 2500;

  const PALETTE_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5c-4.7 0-8.5 3.4-8.5 7.9 0 4.2 3.2 7.1 7 7.1h1.2c1 0 1.6-.8 1.6-1.6 0-.5-.2-.8-.5-1.2-.3-.4-.5-.7-.5-1.2 0-.9.7-1.6 1.6-1.6h1.6c2.4 0 4.2-1.6 4.2-3.8 0-3.1-3.6-5.6-8.7-5.6z"/><circle cx="7.8" cy="11" r="1.1" fill="currentColor" stroke="none"/><circle cx="10.4" cy="7.6" r="1.1" fill="currentColor" stroke="none"/><circle cx="14.6" cy="7.6" r="1.1" fill="currentColor" stroke="none"/><circle cx="17" cy="10.9" r="1.1" fill="currentColor" stroke="none"/></svg>';
  const PIPETTE_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6 4 4M16.5 3.5a2.1 2.1 0 0 1 3 3l-2.3 2.3-3-3zM13.2 7.8 5 16v3h3l8.2-8.2"/></svg>';
  const SWATCHES_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="7" height="7" rx="1.8"/><rect x="13" y="4" width="7" height="7" rx="1.8"/><rect x="4" y="13" width="7" height="7" rx="1.8"/><rect x="13" y="13" width="7" height="7" rx="1.8"/></svg>';
  const CHECK_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m6 12.5 4 4 8-9"/></svg>';

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // --- Colours ---------------------------------------------------------------------------------------

  function luminance(hex) {
    const channel = (offset) => {
      const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  }

  const isExtreme = (hex) => {
    const l = luminance(hex);
    return l < 0.05 || l > 0.85;
  };
  const checkColor = (hex) => (luminance(hex) > 0.4 ? '#000' : '#fff'); // whichever contrasts

  // A pie of equal slices in pick order, from the top, clockwise.
  function pie(hexes) {
    if (hexes.length === 1) return hexes[0];
    const step = 100 / hexes.length;
    const stops = hexes.map((hex, i) => `${hex} ${(i * step).toFixed(3)}% ${((i + 1) * step).toFixed(3)}%`);
    return `conic-gradient(${stops.join(', ')})`;
  }

  // What the store sends, checked again: only well-formed items, newest first.
  function cleanItems(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
      const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : 0;
      if (item.kind === 'single' && typeof item.hex === 'string' && HEX.test(item.hex)) {
        out.push({ id: item.id, kind: 'single', hex: item.hex.toLowerCase(), createdAt });
      } else if (item.kind === 'palette' && Array.isArray(item.hexes)) {
        const hexes = item.hexes.filter((h) => typeof h === 'string' && HEX.test(h)).map((h) => h.toLowerCase());
        if (hexes.length) out.push({ id: item.id, kind: 'palette', hexes, createdAt });
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  }

  // --- State -----------------------------------------------------------------------------------------

  let items = [];
  let layerOpen = false;
  let pickPending = false;
  let pickTimer = null;
  let hoverId = null; // the single colour whose swatch is shown in island 2
  let hoverTimer = null;
  let paletteId = null; // the palette whose colours are listed in island 2
  let menuFor = null;
  let noteTimer = null;
  let press = null; // { id, pointerId, x, y } of the press on a dot
  const dots = new Map(); // id -> { el, item, flashTimer }

  // --- The layer -------------------------------------------------------------------------------------

  const content = el('div', 'color-content');
  const top = el('div', 'color-top');
  const gridWrap = el('div', 'color-grid-wrap');
  const grid = createDotGrid('color-grid');
  gridWrap.append(grid.el);
  const empty = el('div', 'color-empty', 'Saved colours appear here');
  const note = el('div', 'color-note');
  note.hidden = true;
  const menu = el('div', 'wall-menu'); // the wallpapers' small menu (same look)
  menu.setAttribute('role', 'menu');
  const menuRemove = el('div', 'wall-menu-item', 'Remove');
  menuRemove.setAttribute('role', 'menuitem');
  menu.append(menuRemove);

  function pickButton(label, icon, kind) {
    const button = el('button', 'color-btn');
    button.type = 'button';
    button.tabIndex = -1; // never takes the keyboard
    button.append(svgIcon(icon), el('span', 'color-btn-label', label));
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', (event) => {
      if (event.button === 0) startPick(kind);
    });
    return button;
  }
  top.append(pickButton('Single', PIPETTE_ICON, 'single'), pickButton('Palette', SWATCHES_ICON, 'palette'));
  content.append(top, gridWrap, empty, note, menu);

  // --- Starting a pick (the screen OCR dot's way) ----------------------------------------------------

  let buttonsDown = 0;
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    window.addEventListener(type, (event) => {
      buttonsDown = event.buttons;
    }, true);
  }

  // No pointer capture may be left behind when the window hides for the pick.
  function releaseCaptures() {
    const targets = [document.body, document.documentElement, ...document.querySelectorAll('.dot-grid')];
    for (const node of targets) {
      try {
        if (node.hasPointerCapture(1)) node.releasePointerCapture(1);
      } catch {
        /* no such pointer */
      }
    }
  }

  // Only once the button is fully up, and a frame later.
  function whenButtonsUp(then) {
    const go = () => requestAnimationFrame(() => requestAnimationFrame(then));
    if (buttonsDown === 0) {
      go();
      return;
    }
    const wait = (event) => {
      if (event.buttons !== 0) return;
      window.removeEventListener('pointerup', wait, true);
      window.removeEventListener('pointercancel', wait, true);
      go();
    };
    window.addEventListener('pointerup', wait, true);
    window.addEventListener('pointercancel', wait, true);
  }

  function setLocked(locked) {
    top.classList.toggle('locked', locked);
  }

  function endPick() {
    pickPending = false;
    clearTimeout(pickTimer);
    pickTimer = null;
    setLocked(false);
  }

  window.xeni.onColorPickEnded?.(endPick);

  function startPick(kind) {
    if (pickPending) return;
    if (items.length >= MAX_ITEMS) {
      showNote(`Colour board full (${MAX_ITEMS})`);
      return;
    }
    const ask = kind === 'single' ? window.xeni.colorsPickSingle : window.xeni.colorsPickPalette;
    if (typeof ask !== 'function') return;
    pickPending = true;
    setLocked(true);
    pickTimer = setTimeout(endPick, PICK_LOCK_MAX_MS);
    hideRight();
    releaseCaptures();
    whenButtonsUp(() => {
      collapse(); // app.js: the panel folds away; main hides Xeni and shows the picker
      Promise.resolve()
        .then(() => ask.call(window.xeni))
        .then((result) => {
          const full = result === 'full' || (result && typeof result === 'object' && (result.error === 'full' || result.reason === 'full'));
          if (full) {
            endPick();
            showNote(`Colour board full (${MAX_ITEMS})`);
          } else if (result && typeof result === 'object' && result.ok === false) {
            endPick(); // refused: no pick is running
          }
        })
        .catch(endPick);
    });
  }

  function showNote(text) {
    note.textContent = text;
    note.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      note.hidden = true;
    }, NOTE_MS);
  }

  // --- The dots --------------------------------------------------------------------------------------

  function makeDot(id) {
    const dot = el('div', 'grid-dot color-dot');
    dot.setAttribute('role', 'button');
    dot.dataset.id = id;
    dot.addEventListener('pointerdown', (event) => {
      if (event.button === 2) {
        event.stopPropagation(); // the dot's own menu, not the panel's right-drag
        return;
      }
      if (event.button === 0) press = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    });
    dot.addEventListener('pointerup', (event) => {
      if (event.button === 2) {
        openMenu(id, event);
        return;
      }
      onRelease(event, id);
    });
    dot.addEventListener('pointercancel', () => {
      press = null;
    });
    dot.addEventListener('mouseenter', () => scheduleHover(id));
    dot.addEventListener('mouseleave', endHover);
    return dot;
  }

  function fillDot(dot, item) {
    const node = dot.el;
    dot.item = item;
    const hexes = item.kind === 'single' ? [item.hex] : item.hexes;
    node.style.background = pie(hexes);
    node.classList.toggle('outlined', hexes.some(isExtreme));
    node.setAttribute('aria-label', item.kind === 'single' ? `Colour ${item.hex}` : `Palette of ${hexes.length} colours`);
  }

  function rebuildDots() {
    const seen = new Set();
    const elements = [];
    for (const item of items) {
      let dot = dots.get(item.id);
      if (!dot) {
        dot = { el: makeDot(item.id), item, flashTimer: null };
        dots.set(item.id, dot);
      }
      fillDot(dot, item);
      elements.push(dot.el);
      seen.add(item.id);
    }
    for (const [id, dot] of dots) {
      if (!seen.has(id)) {
        clearTimeout(dot.flashTimer);
        dots.delete(id);
      }
    }
    grid.setDots(elements); // removes the rest
    empty.hidden = items.length > 0;
    grid.schedule();
  }

  function accept(list) {
    items = cleanItems(list);
    if (menuFor && !dots.has(menuFor)) closeMenu();
    rebuildDots();
    if (paletteId && !items.some((item) => item.id === paletteId)) {
      paletteId = null;
      syncRight();
    }
    if (hoverId && !items.some((item) => item.id === hoverId)) endHover();
  }

  function refresh() {
    return Promise.resolve()
      .then(() => window.xeni.colorsList())
      .then((list) => accept(Array.isArray(list) ? list : list && list.items))
      .catch(() => {});
  }

  window.xeni.onColorsChanged?.((list) => {
    if (Array.isArray(list)) accept(list);
    else refresh();
  });

  // --- Click, copy and the check mark ----------------------------------------------------------------

  function onRelease(event, id) {
    const p = press;
    press = null;
    if (!p || p.id !== id || p.pointerId !== event.pointerId || event.button !== 0) return;
    if (Math.hypot(event.clientX - p.x, event.clientY - p.y) >= CLICK_MAX_MOVE_PX) return;
    const item = dots.get(id)?.item;
    if (!item) return;
    if (item.kind === 'single') copy(id, undefined, () => flashDot(id, item.hex));
    else openPalette(id);
  }

  function copy(id, index, done) {
    Promise.resolve()
      .then(() => (index === undefined ? window.xeni.colorsCopy(id) : window.xeni.colorsCopy(id, index)))
      .then((copied) => {
        if (copied === true) done();
      })
      .catch(() => {});
  }

  // A check mark (white or black, whichever contrasts) and a soft pulse, then the colour again.
  function flashDot(id, hex) {
    const dot = dots.get(id);
    if (!dot) return;
    clearTimeout(dot.flashTimer);
    const node = dot.el;
    node.classList.remove('copied');
    void node.offsetWidth; // restart the pulse on a second click
    node.classList.add('copied');
    const mark = el('span', 'color-check');
    mark.style.color = checkColor(hex);
    mark.append(svgIcon(CHECK_ICON));
    node.replaceChildren(mark);
    dot.flashTimer = setTimeout(() => {
      node.classList.remove('copied');
      node.replaceChildren();
    }, COPIED_MS);
  }

  function flashSwatch(chip, hex) {
    clearTimeout(chip.flashTimer);
    chip.classList.remove('copied');
    void chip.offsetWidth;
    chip.classList.add('copied');
    const mark = el('span', 'color-check');
    mark.style.color = checkColor(hex);
    mark.append(svgIcon(CHECK_ICON));
    chip.replaceChildren(mark);
    chip.flashTimer = setTimeout(() => {
      chip.classList.remove('copied');
      chip.replaceChildren();
    }, COPIED_MS);
  }

  // --- The menu (right-click a dot) ------------------------------------------------------------------

  function openMenu(id, event) {
    endHover();
    menuFor = id;
    const rect = content.getBoundingClientRect();
    const scale = rect.width ? content.offsetWidth / rect.width : 1;
    const x = (event.clientX - rect.left) * scale;
    const y = (event.clientY - rect.top) * scale;
    menu.classList.add('open');
    menu.style.left = `${Math.max(4, Math.min(x, content.offsetWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, content.offsetHeight - menu.offsetHeight - 4))}px`;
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

  menuRemove.addEventListener('click', () => {
    const id = menuFor;
    closeMenu();
    if (!id) return;
    Promise.resolve()
      .then(() => window.xeni.colorsRemove(id))
      .catch(() => {});
  });

  // --- Island 2: the swatch preview and the palette list ---------------------------------------------

  const island2 = document.querySelector('.island-2 .island-content');

  const preview = el('div', 'color-preview');
  preview.hidden = true;
  const previewSwatch = el('div', 'color-preview-swatch');
  const previewHex = el('div', 'color-preview-hex');
  preview.append(previewSwatch, previewHex);

  const palette = el('div', 'color-palette');
  palette.hidden = true;
  island2.append(preview, palette);

  // What island 2 shows: the hovered swatch, else the open palette, else nothing of ours.
  function syncRight() {
    const showHover = layerOpen && hoverId !== null;
    const showPalette = layerOpen && !showHover && paletteId !== null;
    preview.hidden = !showHover;
    palette.hidden = !showPalette;
    if (showHover || showPalette) claimIsland2('colors');
  }

  function hideRight() {
    clearTimeout(hoverTimer);
    hoverTimer = null;
    hoverId = null;
    paletteId = null;
    preview.hidden = true;
    palette.hidden = true;
  }

  function scheduleHover(id) {
    clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      const item = dots.get(id)?.item;
      if (!layerOpen || !isExpanded() || menuFor || !item || item.kind !== 'single') return;
      hoverId = id;
      previewSwatch.style.background = item.hex;
      previewSwatch.classList.toggle('outlined', isExtreme(item.hex));
      previewHex.textContent = item.hex.toUpperCase();
      syncRight();
    }, HOVER_DELAY_MS);
  }

  function endHover() {
    clearTimeout(hoverTimer);
    hoverTimer = null;
    if (hoverId === null) return;
    hoverId = null;
    syncRight();
  }

  function openPalette(id) {
    const item = dots.get(id)?.item;
    if (!item || item.kind !== 'palette') return;
    endHover();
    if (paletteId === id) {
      paletteId = null; // a second click on the same palette closes its list
      syncRight();
      return;
    }
    paletteId = id;
    renderPalette(item);
    syncRight();
    palette.scrollTop = 0;
  }

  function renderPalette(item) {
    const rows = [el('div', 'color-palette-title', `Palette · ${item.hexes.length} colour${item.hexes.length === 1 ? '' : 's'}`)];
    item.hexes.forEach((hex, index) => {
      const row = el('div', 'color-swatch-row');
      row.setAttribute('role', 'button');
      row.setAttribute('aria-label', `Copy ${hex}`);
      const chip = el('span', 'color-swatch-chip');
      chip.style.background = hex;
      chip.classList.toggle('outlined', isExtreme(hex));
      row.append(chip, el('span', 'color-swatch-hex', hex.toUpperCase()));
      let swatchPress = null;
      row.addEventListener('pointerdown', (event) => {
        if (event.button === 0) swatchPress = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      });
      row.addEventListener('pointerup', (event) => {
        const p = swatchPress;
        swatchPress = null;
        if (!p || p.pointerId !== event.pointerId || event.button !== 0) return;
        if (Math.hypot(event.clientX - p.x, event.clientY - p.y) >= CLICK_MAX_MOVE_PX) return;
        copy(item.id, index, () => flashSwatch(chip, hex));
      });
      row.addEventListener('pointercancel', () => {
        swatchPress = null;
      });
      rows.push(row);
    });
    palette.replaceChildren(...rows);
  }

  // --- Registering -----------------------------------------------------------------------------------

  registerFeature({
    id: 'colors',
    label: 'Eyedropper',
    icon: PALETTE_ICON,
    color: FEATURE_COLORS.colors,
    badge: () => null,
    detail: () => (items.length ? `${items.length} saved colour${items.length === 1 ? '' : 's'}` : 'Pick a colour from the screen'),
    content,
    onOpen: () => {
      layerOpen = true;
      refresh();
      grid.schedule();
    },
    onClose: () => {
      layerOpen = false;
      press = null;
      closeMenu();
      hideRight();
    },
    // Another feature's view takes island 2: ours go.
    closeView: () => {
      hideRight();
    },
  });

  refresh();
})();
