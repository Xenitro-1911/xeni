// Load with mascot-liquid.css. window.playLiquid(mascotOrWrap, { duration: 700, strength: 1 })
// returns a promise; a repeat retargets the live spring and all callers resolve on settling.
// No skin paths, eye transforms, tint styles, indicator styles or resting filters are changed.
(function (root) {
  'use strict';
  const SVG = 'http://www.w3.org/2000/svg';
  const active = new WeakMap();
  const protectedParts = '.status-light, .status-glyph, .lock-badge, .privacy-sticks, .skin-ghost';
  let nextId = 0;

  function playLiquid(mascotEl, options = {}) {
    const mascot = mascotEl?.namespaceURI === SVG && mascotEl.localName === 'svg' ? mascotEl
      : mascotEl?.querySelector?.('svg.mascot, svg');
    if (!mascot || !mascot.isConnected) return Promise.resolve();
    const view = mascot.ownerDocument.defaultView;
    if (!view || view.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      active.get(mascot)?.finish();
      return Promise.resolve();
    }
    const duration = Number.isFinite(options?.duration) ? Math.max(650, Math.min(750, options.duration)) : 700;
    const strength = Number.isFinite(options?.strength) ? Math.max(0, Math.min(1, options.strength)) : 1;
    if (!strength) { active.get(mascot)?.finish(); return Promise.resolve(); }
    const running = active.get(mascot);
    if (running) return running.restart(duration, strength);

    const doc = mascot.ownerDocument;
    const make = (tag, attributes = {}) => {
      const node = doc.createElementNS(SVG, tag);
      for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
      return node;
    };
    let id;
    do { id = `xeni-liquid-${++nextId}`; } while (doc.getElementById?.(id));
    const defs = make('defs', { 'data-mascot-liquid': '' });
    const filter = make('filter', { id, 'color-interpolation-filters': 'sRGB',
      filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse' });
    // Displacement and bounds share SVG user units, not device pixels. Chromium scales and
    // rasterizes both with the SVG on live page zoom/DPR changes; multiplying by DPR here
    // would amplify Large mode twice and break the containment padding below. The active
    // RAF already repaints the filter; at rest the filter is removed entirely.
    const noise = make('feTurbulence', { type: 'fractalNoise', baseFrequency: '.065 .095',
      numOctaves: 1, seed: 7, result: 'ripple' });
    const displacement = make('feDisplacementMap', { in: 'SourceGraphic', in2: 'ripple',
      scale: 0, xChannelSelector: 'R', yChannelSelector: 'G' });
    filter.append(noise, displacement);
    defs.append(filter);
    const layers = [];
    let frame = 0, fallback = null, observer = null, done = false;
    let start = view.performance.now(), milliseconds = duration, amount = strength;
    let q0 = 0, v0 = 2.15 * strength, ripple0 = 0;
    let bounds, minimum, ripplePeak;
    const waiters = [];
    const omega = Math.PI * 7 / .7; // 3.5 oscillations over the default 700 ms
    const damping = 7;

    function finish() {
      if (done) return;
      done = true;
      view.cancelAnimationFrame(frame);
      view.clearTimeout(fallback);
      observer?.disconnect();
      doc.removeEventListener('visibilitychange', visibility);
      view.removeEventListener('pagehide', finish);
      // Restore only containers still in this skin. A skin swap must not resurrect old art.
      for (const layer of layers) {
        if (!layer.parentNode) continue;
        layer.removeAttribute('filter');
        layer.removeAttribute('transform');
        const parent = layer.parentNode;
        while (layer.firstChild) parent.insertBefore(layer.firstChild, layer);
        layer.remove();
      }
      defs.remove();
      active.delete(mascot);
      for (const resolve of waiters) resolve();
      waiters.length = 0;
    }
    function visibility() { if (doc.hidden) finish(); }

    // Wrap whole artwork runs, never the blink/glance parts individually. Exclude live
    // indicators and their backing circle; their geometry/animations stay exactly as before.
    function wrap(parent) {
      const children = Array.from(parent.children);
      const pinned = new Set();
      for (const child of children) {
        if (child.matches('.status-light') && child.previousElementSibling?.localName === 'circle') pinned.add(child.previousElementSibling);
      }
      let layer = null;
      for (const child of children) {
        if (['defs', 'title', 'desc', 'metadata'].includes(child.localName) || child.matches(protectedParts) || pinned.has(child)) {
          layer = null;
          continue;
        }
        if (child.querySelector(protectedParts)) {
          layer = null;
          wrap(child);
          continue;
        }
        if (!layer) {
          layer = make('g', { class: 'mascot-liquid-layer' });
          parent.insertBefore(layer, child);
          layers.push(layer);
        }
        layer.append(child);
      }
    }

    function state(now) {
      const t = Math.max(0, (now - start) / 1000);
      const phase = Math.min(1, t * 1000 / milliseconds);
      const decay = Math.exp(-damping * t);
      const a = q0, b = (v0 + damping * q0) / omega;
      const cosine = Math.cos(omega * t), sine = Math.sin(omega * t);
      // A smooth tail takes the spring to exactly zero, rather than snapping on cleanup.
      const tail = 1 - phase * phase;
      const q = decay * (a * cosine + b * sine) * tail;
      const velocity = decay * ((b * omega - damping * a) * cosine - (a * omega + damping * b) * sine) * tail
        - decay * (a * cosine + b * sine) * 2 * phase * 1000 / milliseconds;
      const attack = Math.min(1, t / .065);
      const blend = attack * attack * (3 - 2 * attack);
      const ripple = (ripple0 * (1 - blend) + ripplePeak * amount * blend * Math.exp(-5 * t)) * tail * tail;
      return { phase, q, velocity, ripple };
    }
    function paint(now) {
      if (done) return;
      try {
        if (!mascot.isConnected || layers.some(layer => !mascot.contains(layer))) { finish(); return; }
        const { phase, q, ripple } = state(now);
        if (phase >= 1) { finish(); return; }
        displacement.setAttribute('scale', String(ripple));
        for (const layer of layers) {
          const box = bounds.get(layer);
          const edge = ripple / Math.min(box.width, box.height);
          // Inner padding is entirely in the transform: no layout shift and no overflow clip.
          // The denominator bounds squash/stretch AND worst-case displacement on each side.
          const reserve = (1 + Math.sqrt(q * q + edge * edge)) * (1 + edge);
          const sx = (1 + q) / reserve, sy = (1 - q) / reserve;
          // CSS supplies the bottom-centre fill-box origin; the small upward offset also
          // reserves the displacement margin below that anchor, without clipping pixels.
          layer.style.transform = `translateY(${-ripple / 2 * sy}px) scale(${sx}, ${sy})`;
        }
        frame = view.requestAnimationFrame(paint);
      } catch { finish(); }
    }
    function watchdog() {
      view.clearTimeout(fallback);
      fallback = view.setTimeout(finish, milliseconds + 100);
    }
    function restart(nextDuration, strength) {
      if (done) return Promise.resolve();
      const now = view.performance.now();
      const current = state(now);
      q0 = current.q;
      v0 = Math.max(-2.4, Math.min(2.4, current.velocity + 2.15 * strength));
      ripple0 = current.ripple;
      start = now;
      milliseconds = nextDuration;
      amount = strength;
      watchdog();
      return new Promise(resolve => waiters.push(resolve));
    }
    try {
      wrap(mascot);
      if (!layers.length) { finish(); return Promise.resolve(); }
      bounds = new Map();
      for (const layer of layers) {
        const box = layer.getBBox(); // read geometry once, never inside the animation loop
        bounds.set(layer, { x: box.x, y: box.y, width: Math.max(1, box.width), height: Math.max(1, box.height) });
      }
      minimum = Math.min(...Array.from(bounds.values(), box => Math.min(box.width, box.height)));
      ripplePeak = Math.min(1.8, minimum * .025);
      const boxes = Array.from(bounds.values());
      const left = Math.min(...boxes.map(box => box.x)) - 8, top = Math.min(...boxes.map(box => box.y)) - 8;
      filter.setAttribute('x', String(left)); filter.setAttribute('y', String(top));
      filter.setAttribute('width', String(Math.max(...boxes.map(box => box.x + box.width)) - left + 8));
      filter.setAttribute('height', String(Math.max(...boxes.map(box => box.y + box.height)) - top + 8));
      mascot.append(defs);
      for (const layer of layers) layer.setAttribute('filter', `url(#${id})`);
      observer = new view.MutationObserver(() => finish());
      observer.observe(mascot, { childList: true }); // a live skin/privacy remount ends this effect safely
      doc.addEventListener('visibilitychange', visibility);
      view.addEventListener('pagehide', finish);
      active.set(mascot, { restart, finish });
      watchdog();
      frame = view.requestAnimationFrame(paint);
      return new Promise(resolve => waiters.push(resolve));
    } catch { finish(); return Promise.resolve(); }
  }

  root.playLiquid = playLiquid;
  if (typeof module === 'object' && module.exports) module.exports = { playLiquid };
})(typeof window === 'object' ? window : globalThis);
