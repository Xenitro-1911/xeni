// Mascot skins in the page (docs/skins-contract.md). Main loads and checks the skins
// (src/main/skins.js); this puts the chosen one into the mascot:
//   - the skin's SVG text is parsed as SVG (DOMParser, never as HTML), cleaned again here
//     (only drawing elements are kept; on* and style attributes, href and url() that point
//     anywhere but "#...", and javascript: go), and its children replace #mascot's children. The
//     <svg id="mascot"> element itself stays, so its classes (blink, yawn, mouth-open, chewing,
//     zip-mode, mic-on, ...) and listeners carry on through a switch: nothing is re-attached
//   - afterwards app.js finds the eyes again (rebindMascotParts) and xeni:mascot-skin tells
//     privacy.js to put its sticks back behind the new body; everything else follows from CSS
//     classes on ancestors (status light, lock badge, tints, mouths, the docked dot's scale)
//   - the skin's colours go on .mascot-wrap as --skin-glow (the body glow), --skin-accent (the
//     sticks' nubs), --skin-tint-holding and --skin-tint-zip (the nubs with a full shelf / in zip
//     mode); styles.css falls back to today's colours
// The first skin is put in before the page reports ready (app.js waits for it, at most 1 s).
// Every later change (Settings, or main) swaps it live. Nothing animates because of a swap.
// Loaded right after app.js (mascot, mascotWrap, rebindMascotParts).

(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SKIN_ID = /^[a-z0-9-]{1,24}$/;
  const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
  const TINT_TARGET_ID = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
  // Drawing elements only (no script, foreignObject, image, style, a, ...).
  const ALLOWED = new Set([
    'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc',
    'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path',
    'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern',
    'filter', 'feGaussianBlur', 'feOffset', 'feBlend', 'feColorMatrix', 'feComposite', 'feFlood',
    'feMerge', 'feMergeNode', 'feMorphology', 'feDropShadow',
  ]);
  const COLOURS = [
    ['glow', '--skin-glow'],
    ['accent', '--skin-accent'],
    ['tintHolding', '--skin-tint-holding'],
    ['tintZip', '--skin-tint-zip'],
  ];

  let shownId = null;
  // Independent of main's skin files/IPC, so even a failed first load has visible artwork.
  const FALLBACK = {
    id: 'classic', glow: '#3ddc84', accent: '#eceef3', tintHolding: '#c3e0fd', tintZip: '#ffd9e8',
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72">
      <defs>
        <linearGradient id="mascot-shade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0.45" stop-color="#ffffff"/><stop offset="1" stop-color="#dfe3ea"/>
        </linearGradient>
      </defs>
      <rect x="6" y="8" width="62" height="60" rx="22" fill="url(#mascot-shade)"/>
      <rect class="shelf-tint" x="6" y="8" width="62" height="60" rx="22" fill="#c3e0fd"/>
      <rect class="zip-tint" x="6" y="8" width="62" height="60" rx="22" fill="#ffd9e8"/>
      <g class="eyes" id="eyes" fill="#141518">
        <ellipse class="eye" cx="30.5" cy="42" rx="3.4" ry="5"/>
        <ellipse class="eye" cx="43.5" cy="42" rx="3.4" ry="5"/>
      </g>
      <ellipse class="yawn-mouth" cx="37" cy="53" rx="3" ry="3.6" fill="#141518"/>
      <ellipse class="drop-mouth" cx="37" cy="53" rx="3.8" ry="4.4" fill="#141518"/>
      <circle cx="13" cy="14" r="9" fill="#000"/>
      <circle class="status-light" cx="13" cy="14" r="7"/>
      <g class="status-glyph"/>
      <g class="lock-badge">
        <circle cx="61" cy="14" r="9" fill="#000"/>
        <circle cx="61" cy="14" r="7" fill="#2a2a2e"/>
        <path class="lock-shackle" d="M59.4 13.2 V11.6 a1.6 1.6 0 0 1 3.2 0 V13.2" fill="none" stroke="#fff" stroke-width="1.1" stroke-linecap="round"/>
        <rect class="lock-body" x="58.2" y="13" width="5.6" height="4.4" rx="1" fill="#fff"/>
      </g>
    </svg>`,
  };

  const badValue = (value) => /javascript\s*:/i.test(value) || /url\(\s*['"]?(?!#)/i.test(value) || /@import/i.test(value);

  // Keeps drawing elements and safe attributes only (in place).
  function clean(node) {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        if (child.namespaceURI !== SVG_NS || !ALLOWED.has(child.localName)) {
          child.remove();
          continue;
        }
        for (const attr of Array.from(child.attributes)) {
          const name = attr.name.toLowerCase();
          const local = attr.localName.toLowerCase();
          const link = local === 'href';
          if (name.startsWith('on') || name === 'style' || (link && !attr.value.startsWith('#')) || badValue(attr.value)) {
            child.removeAttributeNode(attr);
          }
        }
        clean(child);
      } else if (child.nodeType !== Node.TEXT_NODE && child.nodeType !== Node.COMMENT_NODE) {
        child.remove();
      }
    }
  }

  function nextLocalId(root, base) {
    let id = base;
    let suffix = 1;
    while (root.querySelector(`#${id}`)) id = `${base}-${suffix++}`;
    return id;
  }

  function removeClassName(el, name) {
    const classes = (el.getAttribute('class') || '').split(/\s+/).filter((value) => value && value !== name);
    if (classes.length) el.setAttribute('class', classes.join(' '));
    else el.removeAttribute('class');
  }

  // The skin keeps drawing its own blue/pink overlay geometry. For each target, its layers move
  // into defs and are used just after that artwork with a clip of its shape. This makes a tint
  // visible even when the target originally painted over the old full-mascot overlay (as Lime's
  // face plate does), while later details such as eyes stay above it. The wrappers retain the
  // existing classes, so CSS opacity and timing remain unchanged. This only touches the newly
  // parsed SVG before it replaces the old skin, leaving no clip or mask after a live switch.
  function clipTintsToTargets(root, tintTarget) {
    if (!Array.isArray(tintTarget) || !tintTarget.length) return;
    const targets = tintTarget
      .filter((id) => TINT_TARGET_ID.test(id))
      .map((id) => root.querySelector(`#${id}`))
      .filter(Boolean);
    if (!targets.length) return;

    const doc = root.ownerDocument;
    let defs = root.querySelector(':scope > defs');
    if (!defs) {
      defs = doc.createElementNS(SVG_NS, 'defs');
      root.insertBefore(defs, root.firstChild);
    }

    const overlays = [];
    for (const className of ['shelf-tint', 'zip-tint']) {
      const layers = Array.from(root.querySelectorAll(`.${className}`));
      if (!layers.length) continue;
      const content = doc.createElementNS(SVG_NS, 'g');
      content.setAttribute('id', nextLocalId(root, `skin-${className}-content`));
      for (const layer of layers) {
        removeClassName(layer, className);
        content.append(layer);
      }
      defs.append(content);
      overlays.push({ className, contentId: content.getAttribute('id') });
    }
    if (!overlays.length) return;

    for (const target of targets) {
      const targetId = target.getAttribute('id');
      const clipId = nextLocalId(root, 'skin-tint-target');
      const clip = doc.createElementNS(SVG_NS, 'clipPath');
      clip.setAttribute('id', clipId);
      const targetUse = doc.createElementNS(SVG_NS, 'use');
      targetUse.setAttribute('href', `#${targetId}`);
      clip.append(targetUse);
      defs.append(clip);

      let after = target;
      for (const { className, contentId } of overlays) {
        const layer = doc.createElementNS(SVG_NS, 'g');
        layer.setAttribute('class', className);
        layer.setAttribute('clip-path', `url(#${clipId})`);
        const use = doc.createElementNS(SVG_NS, 'use');
        use.setAttribute('href', `#${contentId}`);
        layer.append(use);
        target.parentNode.insertBefore(layer, after.nextSibling);
        after = layer;
      }
    }
  }

  // The skin from main ({ id, svg, glow, accent, tintHolding, tintZip, tintTarget }) into the mascot.
  // Returns whether it was put in (a bad one leaves the mascot as it is).
  function applySkin(skin) {
    if (!skin || typeof skin !== 'object' || typeof skin.svg !== 'string' || !SKIN_ID.test(skin.id)) return false;
    const doc = new DOMParser().parseFromString(skin.svg, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.namespaceURI !== SVG_NS || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return false;
    const box = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (box.length !== 4 || box[0] !== 0 || box[1] !== 0 || box[2] !== 72 || box[3] !== 72) return false;
    clean(root);
    if (!root.querySelector('#eyes')) return false;
    clipTintsToTargets(root, skin.tintTarget);
    mascot.replaceChildren(...Array.from(root.childNodes).map((node) => document.importNode(node, true)));
    for (const [key, property] of COLOURS) {
      if (typeof skin[key] === 'string' && HEX.test(skin[key])) mascotWrap.style.setProperty(property, skin[key]);
      else mascotWrap.style.removeProperty(property); // styles.css: today's colour
    }
    mascotWrap.dataset.skin = skin.id;
    shownId = skin.id;
    rebindMascotParts(); // app.js: the eyes again (and the first one lets the page report ready)
    document.dispatchEvent(new Event('xeni:mascot-skin')); // privacy.js: the sticks behind the body
    return true;
  }

  function showSkin(skin) {
    try {
      if (applySkin(skin)) return true;
    } catch {
      // Treat parsing/DOM failures like rejected artwork, including on the first load.
    }
    console.warn('[xeni] skins: the chosen skin could not be shown; using Classic');
    applySkin(FALLBACK);
    return false;
  }

  // Appearance uses rendered state, rather than main's saved selection, for its badge.
  window.XeniSkins = Object.freeze({ apply: showSkin, currentId: () => shownId });
  applySkin(FALLBACK);
  window.xeni.skins
    .get()
    .then((skin) => {
      showSkin(skin);
    })
    .catch(() => showSkin(null))
    .finally(() => rebindMascotParts()); // ready either way (app.js)

  window.xeni.skins.onChanged((skin) => {
    showSkin(skin);
  });
})();
