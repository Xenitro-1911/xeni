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
//     skin (window.xeni.skins.set); the mascot changes at once (skins.js), whatever it is doing.
//     The applied card has the blue outline and a check badge
//   - it opens centred on the rendered skin, and follows successful renderer skin changes
//   - a preview that doesn't load: a neutral placeholder with the skin's initial
// Motion (settings.css, the Web Animations API): moving ~350 ms (transform and opacity only), the
// centre card's small pop as it settles, the apply glow pulse and the badge's spring, the cards'
// staggered entrance. Reduced motion: short opacity fades only. will-change only while a move
// runs. Nothing runs at rest: no loops, no timers but the one that ends a move's will-change.
// Everything is cancelled when the category is hidden (api.onHide); its listeners are all on its
// own elements, which go with it.
// Loaded after carousel-math.js (window.XENI_CAROUSEL_MATH) and app.js (createSwipe,
// reducedMotion).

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
    let drag = null; // { pointerId, x, card, moved }
    const cards = []; // { root, inner, glow, badge, label, offset }
    const gate = math.createGate(COOLDOWN_MS);
    const reduced = () => typeof reducedMotion === 'object' && reducedMotion.matches;

    // --- The DOM -------------------------------------------------------------------------------

    const picker = el('div', 'skin-picker');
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
    picker.append(ui.heading('Mascot style'), carousel);
    container.append(picker);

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
        card.root.style.opacity = distance === 0 ? '1' : distance === 1 ? '0.5' : '0';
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
        card.root.classList.toggle('applied', on);
        card.root.setAttribute('aria-pressed', String(on));
        card.label.textContent = on ? 'Applied' : 'Use this skin';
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
      if (!alive || applying || !skins.length) return;
      const skin = skins[current];
      const card = cards[current];
      if (skin.id === applied) {
        applyFeedback(card);
        return;
      }
      applying = true;
      const answer = await window.xeni.skins.set(skin.id).catch(() => null);
      if (!alive) { applying = false; return; }
      if (!answer || answer.ok !== true) {
        applying = false;
        shakeMascot();
        return;
      }
      // IPC confirms the selection, not that its SVG survived renderer validation.
      const selected = await window.xeni.skins.get().catch(() => null);
      if (!alive) { applying = false; return; }
      const rendered = window.XeniSkins.apply(selected);
      applying = false;
      applied = window.XeniSkins.currentId();
      renderApplied();
      if (!rendered || applied !== skin.id) {
        shakeMascot();
        announce(`Couldn't apply ${skin.name}; showing ${skins.find((s) => s.id === applied)?.name || 'Classic'}`);
        return;
      }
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

    window.xeni.skins.list()
      .then((list) => {
        if (!alive) return;
        const clean = Array.isArray(list)
          ? list.filter((s) => s && typeof s.id === 'string' && SKIN_ID.test(s.id) && typeof s.name === 'string' && s.name)
          : [];
        if (!clean.length) {
          picker.replaceChildren(ui.heading('Mascot style'), ui.note('No skins found'));
          return;
        }
        build(clean, window.XeniSkins.currentId());
      })
      .catch(() => {
        if (alive) picker.replaceChildren(ui.heading('Mascot style'), ui.note('No skins found'));
      });

    // Only actual SVG application moves the badge; a saved setting is not confirmation.
    const onSkinApplied = () => {
      if (!alive) return;
      const id = window.XeniSkins.currentId();
      if (id === applied) return;
      applied = id;
      const index = skins.findIndex((skin) => skin.id === applied);
      if (!applying && index >= 0 && index !== current) goTo(index);
      else renderApplied();
    };
    document.addEventListener('xeni:mascot-skin', onSkinApplied);

    // Hidden (another category, or Settings closing): everything stops; the elements go with it.
    api.onHide(() => {
      alive = false;
      document.removeEventListener('xeni:mascot-skin', onSkinApplied);
      clearTimeout(movingTimer);
      movingTimer = null;
      drag = null;
      for (const card of cards) {
        for (const target of [card.inner, card.glow, card.badge]) for (const animation of target.getAnimations()) animation.cancel();
      }
    });
  },
});
