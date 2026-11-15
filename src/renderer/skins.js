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

  // The skin from main ({ id, svg, glow, accent, tintHolding, tintZip }) into the mascot.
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

  window.xeni.skins
    .get()
    .then((skin) => {
      if (!applySkin(skin)) console.warn('[xeni] skins: the chosen skin could not be shown');
    })
    .catch(() => {})
    .finally(() => rebindMascotParts()); // ready either way (app.js)

  window.xeni.skins.onChanged((skin) => {
    if (skin && skin.id !== shownId && !applySkin(skin)) console.warn('[xeni] skins: that skin could not be shown');
  });
})();
