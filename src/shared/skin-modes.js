// Mascot skins per mode: the rules, shared by the main process (require) and the page (<script>,
// as window.XENI_SKIN_MODES). Pure functions, no Electron, no DOM.
//
// The setting `skinModes`:
//   { mode: 'single' | 'perMode', single: skinId, default: skinId, zip: skinId, holding: skinId }
//   single   one skin everywhere: blue tint while the shelf holds items, pink in zip mode
//   perMode  Default, Zip mode and Holding items each have their own skin (no two the same) and
//            the tints are off, since the skin itself shows the mode
//
//   resolveSkin(skinModes, { zipMode, holdingItems }) -> { skinId, tint: 'none' | 'blue' | 'pink' }
//     perMode priority when states overlap: zip mode > holding items > default. In single mode
//     the tint follows the same priority (the pink replaces the blue). Never throws: a malformed
//     config resolves to its `single` skin, else 'classic'
//
//   validateSkinModes(skinModes, availableSkinIds) -> { ok, value, errors }
//     value    the repaired config: always complete, every id one that is available, and (when
//              there are enough skins) default / zip / holding all different
//     ok       whether the config was acceptable as given. The mode must be given; a skin field
//              that is absent (undefined or null) is not an error, it is filled in: that is the
//              first switch to "per mode",
//              where Default becomes the current skin (`single`) and Zip / Holding the first two
//              other available skins, in the order of availableSkinIds. An unknown skin id, an
//              unknown mode, a duplicate between the three modes (in perMode) or too few skins
//              for perMode (fewer than 3) are errors (errors: readable strings); `value` then
//              holds the repair (fallback skins, the later duplicate replaced, mode 'single' if
//              perMode cannot be satisfied)
//     In single mode the three per-mode fields are only repaired quietly (unknown or duplicate
//     ids replaced, no errors), so a saved config is always fully valid.

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_SKIN_MODES = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const SKIN_ID = /^[a-z0-9-]{1,24}$/;
  const SLOTS = ['default', 'zip', 'holding'];
  const FALLBACK_ID = 'classic';

  const isId = (value) => typeof value === 'string' && SKIN_ID.test(value);
  const missing = (value) => value === undefined || value === null;

  function resolveSkin(skinModes, state) {
    const config = skinModes && typeof skinModes === 'object' ? skinModes : {};
    const zipMode = Boolean(state && state.zipMode);
    const holdingItems = Boolean(state && state.holdingItems);
    const single = isId(config.single) ? config.single : FALLBACK_ID;
    if (config.mode === 'perMode') {
      const slot = zipMode ? 'zip' : holdingItems ? 'holding' : 'default';
      return { skinId: isId(config[slot]) ? config[slot] : single, tint: 'none' };
    }
    return { skinId: single, tint: zipMode ? 'pink' : holdingItems ? 'blue' : 'none' };
  }

  function validateSkinModes(skinModes, availableSkinIds) {
    const errors = [];
    const ids = [];
    for (const id of Array.isArray(availableSkinIds) ? availableSkinIds : []) {
      if (isId(id) && !ids.includes(id)) ids.push(id);
    }
    const available = (id) => isId(id) && ids.includes(id);
    const fallback = ids.includes(FALLBACK_ID) ? FALLBACK_ID : ids[0] || FALLBACK_ID;

    let source = skinModes;
    if (source === null || typeof source !== 'object' || Array.isArray(source)) {
      errors.push('skinModes must be an object');
      source = {};
    }

    let mode = source.mode;
    if (mode !== 'single' && mode !== 'perMode') {
      errors.push('mode must be "single" or "perMode"'); // absent too: a config always says its mode
      mode = 'single';
    }

    let single = source.single;
    if (!available(single)) {
      if (!missing(single)) errors.push('single: that skin is not available');
      single = fallback;
    }

    // Default, Zip, Holding: keep what is valid and unique, in that order (the first user of a
    // skin keeps it); everything else is filled in below.
    const strict = mode === 'perMode';
    const used = new Set();
    const picks = {};
    for (const slot of SLOTS) {
      const wanted = source[slot];
      if (available(wanted) && !used.has(wanted)) {
        picks[slot] = wanted;
        used.add(wanted);
        continue;
      }
      if (strict && !missing(wanted)) {
        errors.push(available(wanted) ? `${slot}: that skin is already used by another mode` : `${slot}: that skin is not available`);
      }
      picks[slot] = null;
    }

    // Fill: Default prefers the current skin; the others take the first skin not used yet.
    const free = (preferred) => (preferred && available(preferred) && !used.has(preferred) ? preferred : ids.find((id) => !used.has(id)));
    let cycle = 0;
    for (const slot of SLOTS) {
      if (picks[slot]) continue;
      let pick = free(slot === 'default' ? single : null);
      if (!pick) {
        pick = ids.length ? ids[cycle++ % ids.length] : fallback; // fewer skins than modes: reuse
      }
      picks[slot] = pick;
      used.add(pick);
    }

    if (mode === 'perMode' && ids.length < SLOTS.length) {
      errors.push('Different skin per mode needs at least 3 skins');
      mode = 'single';
    }

    return {
      ok: errors.length === 0,
      value: { mode, single, default: picks.default, zip: picks.zip, holding: picks.holding },
      errors,
    };
  }

  return Object.freeze({ resolveSkin, validateSkinModes });
});
