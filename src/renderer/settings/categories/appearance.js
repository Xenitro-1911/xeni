// Settings category: Appearance (docs/settings-contract.md, docs/skins-contract.md).
//   Mascot style: a cover-flow carousel of the loaded skins (window.xeni.skins.list()). The centre
//   card is large (the preview, the name, the glow and accent colours, and "Applied" or "Use this
//   skin"); the previous and next skins sit on either side, smaller, dimmed and turned a little,
//   behind it. With 3 or more skins it wraps around; with fewer it stops at the ends (that arrow
//   is disabled). Dots and "3 / 7" under it.
//   - moving only previews: the arrows; Left / Right while the carousel has the focus; the wheel
//     or a two-finger swipe over it (one skin per gesture, app.js createSwipe, and at most one
//     per COOLDOWN_MS: carousel-math.js createGate); a click on a side card; a drag of DRAG_PX or
//     more. The wheel never leaves the carousel. Up / Down and Esc are the panel's, untouched
//   - applying: a click on the centre card, or Enter / Space with the carousel focused, sets the
//     skin through skins.setModes (xeni:skin-modes-set). Main owns mode selection and rendering.
//     The applied card has the blue outline and a check badge
//   - it opens centred on the saved skin for the selected mode and follows IPC changes
//   - a preview that doesn't load: a neutral placeholder with the skin's initial
// Motion (settings.css, the Web Animations API): moving ~350 ms (transform and opacity only), the
// centre card's small pop as it settles, the apply glow pulse and the badge's spring, the cards'
// staggered entrance. Reduced motion: short opacity fades only. will-change only while a move
// runs. Nothing runs at rest: no loops, no timers but the one that ends a move's will-change.
// Motion and the mode subscription stop when the category is hidden (api.onHide).
// Loaded after carousel-math.js (window.XENI_CAROUSEL_MATH) and app.js (createSwipe,
// reducedMotion).

(function () {
  let lastTab = 'mascot'; // 'mascot' | 'other': kept while Settings stays open
  function modeBridge() {
    const skins = window.xeni.skins;
    if (typeof skins.getModes === 'function' && typeof skins.setModes === 'function'
        && typeof skins.onModesChanged === 'function') {
      return { get: () => skins.getModes(), set: value => skins.setModes(value),
        onChanged: callback => skins.onModesChanged(callback) };
    }
    // Compatibility while the parallel backend still exposes its original namespace.
    return window.xeni.skinModes;
  }
  // Older preload listeners do not return an unsubscribe function. Keep one bridge
  // listener for the page and remove category subscribers on hide instead.
  const modeSubscribers = new Set();
  let listening = false;
  function subscribeModes(callback) {
    const bridge = modeBridge();
    if (!bridge || typeof bridge.onChanged !== 'function') return () => {};
    if (!listening) {
      bridge.onChanged(value => {
        for (const subscriber of modeSubscribers) subscriber(value);
      });
      listening = true;
    }
    modeSubscribers.add(callback);
    return () => modeSubscribers.delete(callback);
  }

window.XeniSettings.registerCategory({
  id: 'appearance',
  title: 'Appearance',
  order: 20,
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><path d="M12 3.8a8.2 8.2 0 0 0 0 16.4z" fill="currentColor"/></svg>',
  render(container, api) {
    const { ui } = api;
    const math = window.XENI_CAROUSEL_MATH;
    const PREVIEW = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/;
    const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
    const SKIN_ID = /^[a-z0-9-]{1,24}$/;
    const COOLDOWN_MS = 200;
    const DRAG_PX = 40;
    const MOVE_MS = 350; // settings.css .skin-card transition
    const SIDE_SCALE = 0.7;
    const FAR_SCALE = 0.55;
    const SIDE_TILT_DEG = 12;
    const STAGGER_MS = 40;
    const CHECK_ICON =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 12.5l4.2 4.2 8.8-9.4"/></svg>';
    const ARROW_ICON = (d) =>
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };

    // --- State ---------------------------------------------------------------------------------

    let skins = []; // from list(), checked
    let current = 0; // the centre card's index
    let applied = null; // the applied skin's id
    let alive = true; // false once the category is hidden
    let movingTimer = null;
    let applying = false;
    let loading = true;
    let revision = 0;
    let editing = 'default';
    let modes = { mode: 'single', single: window.XeniSkins.currentId(), default: null, zip: null, holding: null };
    const modeNames = { default: 'Default', zip: 'Zip mode', holding: 'Holding items' };
    const modeRows = new Map();
    const selectedSlot = () => modes.mode === 'perMode' ? editing : 'single';
    const usedBy = (id) => modes.mode === 'perMode'
      ? Object.keys(modeNames).find(key => key !== editing && modes[key] === id) : null;
    let drag = null; // { pointerId, x, card, moved }
    const cards = []; // { root, inner, glow, badge, label, offset }
    const gate = math.createGate(COOLDOWN_MS);
    const reduced = () => typeof reducedMotion === 'object' && reducedMotion.matches;

    // --- The DOM -------------------------------------------------------------------------------

    const picker = el('div', 'skin-picker');
    const modeSwitch = ui.selectRow({ label: 'Skin selection', value: 'single',
      options: [{ value: 'single', label: 'Same skin everywhere' }, { value: 'perMode', label: 'Different skin per mode' }],
      onChange: changeMode });
    modeSwitch.el.classList.add('skin-mode-switch');
    const modeGroup = el('div', 'skin-mode-rows');
    modeGroup.setAttribute('role', 'radiogroup');
    modeGroup.setAttribute('aria-label', 'Choose a mode to style');
    for (const [key, title] of Object.entries(modeNames)) {
      const row = el('button', 'skin-mode-row');
      row.type = 'button';
      row.setAttribute('role', 'radio');
      const preview = el('span', 'skin-mode-preview');
      preview.setAttribute('aria-hidden', 'true');
      const text = el('span', 'skin-mode-text');
      const name = el('span', 'skin-mode-name');
      text.append(el('span', 'skin-mode-title', title), name);
      row.append(preview, text);
      row.addEventListener('mousedown', event => event.preventDefault());
      row.addEventListener('click', () => selectMode(key));
      row.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const keys = Object.keys(modeNames), at = keys.indexOf(editing);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? keys.length - 1
          : (at + (event.key === 'ArrowRight' ? 1 : -1) + keys.length) % keys.length;
        selectMode(keys[next]);
        modeRows.get(keys[next]).row.focus({ preventScroll: true });
      });
      modeRows.set(key, { row, preview, name, previewId: null });
      modeGroup.append(row);
    }
    const errors = el('div', 'skin-mode-errors');
    errors.setAttribute('role', 'status');
    errors.setAttribute('aria-live', 'polite');
    errors.hidden = true;
    const pickerHeading = ui.heading('Mascot style');
    const carousel = el('div', 'skin-carousel');
    carousel.tabIndex = 0;
    carousel.setAttribute('role', 'region');
    carousel.setAttribute('aria-roledescription', 'carousel');
    carousel.setAttribute('aria-label', 'Mascot style');
    const stage = el('div', 'skin-stage');
    const prevButton = el('button', 'skin-arrow skin-arrow-prev');
    const nextButton = el('button', 'skin-arrow skin-arrow-next');
    for (const [button, label, d] of [[prevButton, 'Previous skin', 'M14.5 6 8.5 12l6 6'], [nextButton, 'Next skin', 'M9.5 6l6 6-6 6']]) {
      button.type = 'button';
      button.tabIndex = -1;
      button.setAttribute('aria-label', label);
      button.append(svgIcon(ARROW_ICON(d)));
    }
    const foot = el('div', 'skin-foot');
    const dots = el('div', 'skin-dots');
    dots.setAttribute('aria-hidden', 'true');
    const counter = el('div', 'skin-counter');
    foot.append(dots, counter);
    const live = el('div', 'skin-live');
    live.setAttribute('aria-live', 'polite');
    carousel.append(stage, prevButton, nextButton, foot, live);
    picker.append(modeSwitch.el, modeGroup, errors, pickerHeading, carousel);

    // Other: Large size, the page zoom (main owns it: getUiScale / setUiScale(1 | 1.15) /
    // onUiScaleChanged). Room for more non-mascot appearance settings.
    const xeni = window.xeni;
    const LARGE_SCALE = 1.15;
    const largeSize = ui.toggleRow({
      label: 'Large size (115%)',
      description: 'Makes all of Xeni 15% bigger',
      value: false,
      disabled: typeof xeni.setUiScale !== 'function',
      onChange: (on) => {
        Promise.resolve(xeni.setUiScale(on ? LARGE_SCALE : 1)).catch(() => {
          if (alive) largeSize.set(!on);
        });
      },
    });
    const isLarge = (value) => Number(value) > 1.01;
    if (typeof xeni.getUiScale === 'function') {
      Promise.resolve(xeni.getUiScale()).then((value) => { if (alive) largeSize.set(isLarge(value)); }).catch(() => {});
    }
    if (typeof xeni.onUiScaleChanged === 'function') {
      xeni.onUiScaleChanged((value) => { if (alive) largeSize.set(isLarge(value)); });
    }
    const otherPane = el('div', 'appearance-pane appearance-other');
    otherPane.append(ui.heading('Size'), largeSize.el);

    // The page-level tabs; the last one stays while Settings is up (this script lives as long).
    const page = el('div', 'appearance-page');
    const tabs = ui.selectRow({ label: 'Appearance section', value: lastTab,
      options: [{ value: 'mascot', label: 'Mascot' }, { value: 'other', label: 'Other' }],
      onChange: showTab });
    tabs.el.classList.add('appearance-tabs');
    function showTab(value) {
      lastTab = value === 'other' ? 'other' : 'mascot';
      picker.hidden = lastTab !== 'mascot';
      otherPane.hidden = lastTab !== 'other';
    }
    page.append(tabs.el, picker, otherPane);
    showTab(lastTab);
    container.append(page);

    function showErrors(value) {
      const messages = [];
      function collect(item, key = '') {
        if (typeof item === 'string' && item) messages.push(`${modeNames[key] ? modeNames[key] + ': ' : ''}${item}`);
        else if (Array.isArray(item)) item.forEach(entry => collect(entry, key));
        else if (item && typeof item === 'object') Object.entries(item).forEach(([field, entry]) => collect(entry, field));
      }
      collect(value);
      errors.textContent = messages.join(' ');
      errors.hidden = messages.length === 0;
    }

    function syncModes(center = false) {
      applied = modes[selectedSlot()];
      modeSwitch.set(modes.mode);
      modeSwitch.el.querySelectorAll('button').forEach(button => { button.disabled = loading || applying; });
      modeGroup.hidden = modes.mode !== 'perMode';
      picker.classList.toggle('per-mode', modes.mode === 'perMode');
      pickerHeading.textContent = modes.mode === 'perMode' ? `Mascot style · ${modeNames[editing]}` : 'Mascot style';
      carousel.setAttribute('aria-label', pickerHeading.textContent);
      carousel.setAttribute('aria-busy', String(loading || applying));
      for (const [key, item] of modeRows) {
        const skin = skins.find(entry => entry.id === modes[key]);
        item.row.classList.toggle('selected', key === editing);
        item.row.setAttribute('aria-checked', String(key === editing));
        item.row.setAttribute('aria-label', `${modeNames[key]}: ${skin?.name || 'No skin selected'}`);
        item.row.tabIndex = key === editing ? 0 : -1;
        item.row.disabled = loading || applying;
        item.name.textContent = skin?.name || 'No skin selected';
        if (item.previewId !== (skin?.id || null)) {
          item.previewId = skin?.id || null;
          item.preview.replaceChildren();
          const fallback = el('span', 'skin-mode-initial', Array.from(skin?.name || '?')[0]);
          item.preview.append(fallback);
          if (skin && typeof skin.preview === 'string' && PREVIEW.test(skin.preview)) {
            const img = el('img', 'skin-mode-img');
            img.alt = ''; img.draggable = false;
            img.addEventListener('load', () => { fallback.hidden = true; });
            img.addEventListener('error', () => { img.remove(); fallback.hidden = false; });
            img.src = skin.preview;
            item.preview.append(img);
          }
        }
      }
      if (center && skins.length) {
        const index = skins.findIndex(skin => skin.id === applied);
        if (index >= 0 && index !== current) { goTo(index); return; }
      }
      renderApplied();
    }

    function receiveModes(value, center = true) {
      const next = value?.value || value;
      if (!next || !['single', 'perMode'].includes(next.mode)) return false;
      const clean = { mode: next.mode };
      for (const key of ['single', ...Object.keys(modeNames)]) {
        if (next[key] !== null && !(typeof next[key] === 'string' && SKIN_ID.test(next[key]))) return false;
        clean[key] = next[key];
      }
      modes = clean;
      syncModes(center);
      return true;
    }

    async function saveModes(patch) {
      if (!alive || loading || applying) { syncModes(); return false; }
      applying = true;
      const before = revision;
      syncModes();
      showErrors(null);
      let answer;
      try { answer = await modeBridge().set({ ...modes, ...patch }); } catch { /* inline error below */ }
      if (!alive) return false;
      applying = false;
      const valid = answer?.value && (revision === before ? receiveModes(answer.value) : true);
      syncModes();
      if (!answer || answer.ok !== true || !valid) {
        showErrors(answer?.errors && Object.keys(answer.errors).length ? answer.errors : "Couldn't save skin selection. Try again.");
        return false;
      }
      showErrors(answer.errors);
      return true;
    }

    function selectMode(key) {
      if (loading || applying || !modeNames[key]) return;
      editing = key;
      showErrors(null);
      syncModes(true);
    }

    function changeMode(mode) {
      if (mode === modes.mode || loading || applying) { syncModes(); return; }
      void saveModes({ mode });
    }
    syncModes();

    // --- Cards ---------------------------------------------------------------------------------

    function makeCard(skin, index) {
      const root = el('div', 'skin-card');
      root.dataset.index = String(index);
      root.setAttribute('role', 'button');
      root.setAttribute('aria-label', skin.name);
      const inner = el('div', 'skin-card-inner');
      const glow = el('div', 'skin-card-glow');
      const art = el('div', 'skin-card-art');
      const placeholder = el('div', 'skin-card-placeholder', Array.from(skin.name)[0] || '?');
      art.append(placeholder);
      if (typeof skin.preview === 'string' && PREVIEW.test(skin.preview)) {
        const img = document.createElement('img');
        img.className = 'skin-card-img';
        img.alt = '';
        img.draggable = false;
        img.addEventListener('load', () => art.classList.add('loaded'));
        img.addEventListener('error', () => {
          img.remove();
          art.classList.remove('loaded');
        });
        img.src = skin.preview;
        art.append(img);
      }
      const name = el('div', 'skin-card-name', skin.name);
      const chips = el('div', 'skin-card-chips');
      for (const key of ['glow', 'accent']) {
        if (typeof skin[key] !== 'string' || !HEX.test(skin[key])) continue;
        const chip = el('span', 'skin-chip');
        chip.style.background = skin[key];
        chip.title = `${key === 'glow' ? 'Glow' : 'Accent'} ${skin[key]}`;
        chips.append(chip);
      }
      const label = el('div', 'skin-card-label');
      const badge = el('div', 'skin-card-badge');
      badge.append(svgIcon(CHECK_ICON));
      inner.append(glow, art, name, chips, label, badge);
      root.append(inner);
      return { root, inner, glow, badge, label, offset: null };
    }

    // Each card at its place around the centre: transform and opacity only (inline, so the
    // transition in settings.css moves them). A card that would jump more than one place (the
    // wrap with 3 skins) moves without a transition, so nothing crosses the centre.
    function layout() {
      const count = skins.length;
      cards.forEach((card, index) => {
        const offset = math.offsetOf(index, current, count);
        const distance = Math.abs(offset);
        const visible = distance <= 1;
        const jump = card.offset !== null && Math.abs(offset - card.offset) > 1 && (visible || Math.abs(card.offset) <= 1);
        const scale = distance === 0 ? 1 : distance === 1 ? SIDE_SCALE : FAR_SCALE;
        const tilt = offset === 0 ? 0 : offset < 0 ? SIDE_TILT_DEG : -SIDE_TILT_DEG;
        const shift = Math.max(-2, Math.min(2, offset));
        if (jump) card.root.classList.add('instant');
        card.root.style.transform = `translate(-50%, -50%) translateX(calc(var(--skin-step) * ${shift})) scale(${scale}) rotateY(${reduced() ? 0 : tilt}deg)`;
        card.root.style.zIndex = String(3 - Math.min(distance, 2));
        card.root.classList.toggle('center', distance === 0);
        card.root.classList.toggle('side', distance === 1);
        card.root.classList.toggle('far', distance > 1);
        card.root.setAttribute('aria-hidden', String(!visible));
        if (jump) {
          void card.root.offsetWidth; // the jump lands before transitions come back
          card.root.classList.remove('instant');
        }
        card.offset = offset;
      });
      renderApplied();
      prevButton.disabled = !math.canStep(current, -1, count);
      nextButton.disabled = !math.canStep(current, 1, count);
      Array.from(dots.children).forEach((dot, index) => dot.classList.toggle('current', index === current));
      counter.textContent = `${current + 1} / ${count}`;
    }

    function renderApplied() {
      cards.forEach((card, index) => {
        const on = skins[index].id === applied;
        const owner = usedBy(skins[index].id);
        const distance = Math.abs(card.offset ?? 0);
        card.root.style.opacity = distance === 0 ? (owner ? '0.42' : '1') : distance === 1 ? (owner ? '0.25' : '0.5') : '0';
        card.root.classList.toggle('applied', on);
        card.root.classList.toggle('unavailable', Boolean(owner));
        card.root.setAttribute('aria-disabled', String(Boolean(owner) || loading || applying));
        card.root.setAttribute('aria-label', owner ? `${skins[index].name}, used by ${modeNames[owner]}` : skins[index].name);
        card.root.setAttribute('aria-pressed', String(on));
        card.label.textContent = owner ? modeNames[owner] : on ? 'Applied' : 'Use this skin';
      });
    }

    function announce(text) {
      live.textContent = text;
    }

    // --- Motion ----------------------------------------------------------------------------------

    // will-change only while a move runs.
    function markMoving() {
      carousel.classList.add('moving');
      clearTimeout(movingTimer);
      movingTimer = setTimeout(() => {
        movingTimer = null;
        carousel.classList.remove('moving');
      }, MOVE_MS + 60);
    }

    // The centre card's pop as it settles (its inner part, so the move's transform is untouched).
    function pop(card) {
      if (reduced()) return;
      for (const animation of card.inner.getAnimations()) animation.cancel();
      card.inner.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(1.04)', offset: 0.45 }, { transform: 'scale(1)' }],
        { duration: 300, delay: MOVE_MS * 0.55, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    }

    // Applied: a soft glow pulse and the check badge springing in.
    function applyFeedback(card) {
      if (reduced()) {
        card.badge.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: 'ease-out' });
        return;
      }
      card.glow.animate([{ opacity: 0 }, { opacity: 1, offset: 0.35 }, { opacity: 0 }], { duration: 400, easing: 'ease-out' });
      card.badge.animate(
        [{ transform: 'scale(0)' }, { transform: 'scale(1.18)', offset: 0.6 }, { transform: 'scale(1)' }],
        { duration: 320, easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)' },
      );
    }

    // Opening: the cards that show fade and slide in, one after another.
    function entrance() {
      const shown = cards.filter((card) => Math.abs(card.offset) <= 1).sort((a, b) => a.offset - b.offset);
      shown.forEach((card, order) => {
        const frames = reduced()
          ? [{ opacity: 0 }, { opacity: 1 }]
          : [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }];
        card.inner.animate(frames, { duration: reduced() ? 120 : 250, delay: reduced() ? 0 : order * STAGGER_MS, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' });
      });
    }

    // --- Moving and applying ---------------------------------------------------------------------

    function goTo(index) {
      if (!alive || !skins.length) return;
      const next = math.step(index, 0, skins.length);
      if (next === current) return;
      current = next;
      markMoving();
      layout();
      pop(cards[current]);
      announce(`${skins[current].name}, ${current + 1} of ${skins.length}`);
    }

    function go(delta) {
      if (!skins.length || !math.canStep(current, delta, skins.length)) return;
      goTo(math.step(current, delta, skins.length));
    }

    async function applyCurrent() {
      if (!alive || loading || applying || !skins.length) return;
      const skin = skins[current];
      const card = cards[current];
      const owner = usedBy(skin.id);
      if (owner) { showErrors(`${skin.name} is already used by ${modeNames[owner]}. Choose another skin.`); return; }
      if (skin.id === applied) {
        applyFeedback(card);
        return;
      }
      const slot = selectedSlot();
      if (!(await saveModes({ [slot]: skin.id })) || !alive || modes[slot] !== skin.id) return;
      applyFeedback(card);
      announce(`${skin.name} applied`);
    }

    // --- Input -----------------------------------------------------------------------------------

    // The carousel keeps the focus (preventScroll) for Left / Right and Enter / Space; the panel's
    // own keys (Up / Down, Esc) still reach it, nothing here stops them.
    const focusCarousel = () => carousel.focus({ preventScroll: true });

    for (const [button, delta] of [[prevButton, -1], [nextButton, 1]]) {
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        focusCarousel();
        go(delta);
      });
    }

    carousel.addEventListener('mousedown', (event) => {
      if (event.target instanceof Element && event.target.closest('.skin-arrow')) return;
      event.preventDefault(); // no focus-by-click (it could scroll); focused below, without
      focusCarousel();
    });

    carousel.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        go(event.key === 'ArrowRight' ? 1 : -1);
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        applyCurrent();
      }
    });

    // The wheel and two-finger swipes (either axis, the larger): one skin per gesture and per
    // cooldown. Stopped here, so they never reach anything else.
    const swipe = createSwipe((direction) => {
      if (gate(performance.now())) go(direction);
    });
    carousel.addEventListener('wheel', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      swipe({ deltaY: horizontal ? event.deltaX : event.deltaY, deltaMode: event.deltaMode, timeStamp: event.timeStamp });
    }, { passive: false });

    // Press: a drag of DRAG_PX or more moves one skin; a press without one is a click (on the
    // centre card: apply; on a side card: bring it to the centre).
    stage.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || drag) return;
      const card = event.target instanceof Element ? event.target.closest('.skin-card') : null;
      drag = { pointerId: event.pointerId, x: event.clientX, card, moved: false };
      try {
        stage.setPointerCapture(event.pointerId);
      } catch {
        // Without capture the release may be missed; lostpointercapture / pointercancel end it.
      }
    });
    stage.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId || drag.moved) return;
      const dx = event.clientX - drag.x;
      if (Math.abs(dx) < DRAG_PX) return;
      drag.moved = true;
      go(dx < 0 ? 1 : -1);
    });
    stage.addEventListener('pointerup', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const { card, moved } = drag;
      drag = null;
      if (moved || !card || !stage.contains(card)) return;
      const index = Number(card.dataset.index);
      if (!Number.isInteger(index) || !cards[index]) return;
      const offset = cards[index].offset;
      if (offset === 0) applyCurrent();
      else if (Math.abs(offset) === 1) goTo(index);
    });
    const endDrag = (event) => {
      if (drag && event.pointerId === drag.pointerId) drag = null;
    };
    stage.addEventListener('pointercancel', endDrag);
    stage.addEventListener('lostpointercapture', endDrag);

    // --- Data ------------------------------------------------------------------------------------

    function build(list, appliedId) {
      skins = list;
      applied = appliedId;
      const at = skins.findIndex((skin) => skin.id === appliedId);
      current = at >= 0 ? at : 0;
      cards.length = 0;
      skins.forEach((skin, index) => cards.push(makeCard(skin, index)));
      stage.replaceChildren(...cards.map((card) => card.root));
      dots.replaceChildren(...skins.map(() => el('span', 'skin-dot')));
      carousel.classList.toggle('single', skins.length < 2);
      // The first layout lands without a transition; then the entrance.
      carousel.classList.add('instant-all');
      layout();
      void stage.offsetWidth;
      carousel.classList.remove('instant-all');
      entrance();
    }

    const initialRevision = revision;
    const unsubscribeModes = subscribeModes(value => {
      if (!alive) return;
      if (receiveModes(value)) { revision++; showErrors(null); }
    });
    Promise.all([window.xeni.skins.list(), Promise.resolve().then(() => modeBridge().get()).catch(() => null)])
      .then(([list, value]) => {
        if (!alive) return;
        const clean = Array.isArray(list)
          ? list.filter((s) => s && typeof s.id === 'string' && SKIN_ID.test(s.id) && typeof s.name === 'string' && s.name)
          : [];
        if (!clean.length) {
          loading = false;
          showErrors('No skins found');
          syncModes();
          return;
        }
        if (revision === initialRevision && !receiveModes(value, false)) showErrors("Couldn't load skin selections. Close Appearance and try again.");
        else loading = false;
        build(clean, modes[selectedSlot()]);
        syncModes();
      })
      .catch(() => {
        if (alive) showErrors("Couldn't load skins. Close Appearance and try again.");
      });

    // Hidden (another category, or Settings closing): everything stops; the elements go with it.
    api.onHide(() => {
      alive = false;
      if (typeof unsubscribeModes === 'function') unsubscribeModes();
      clearTimeout(movingTimer);
      movingTimer = null;
      drag = null;
      for (const card of cards) {
        for (const target of [card.inner, card.glow, card.badge]) for (const animation of target.getAnimations()) animation.cancel();
      }
    });
  },
});
})();
