// Settings: the pure index and gesture logic of the Appearance carousel (categories/appearance.js).
// No DOM, no timers, no state of its own. Loaded by the page (<script>, as
// window.XENI_CAROUSEL_MATH) and by plain node for a test (require).
//   wraps(count)                         3 or more items wrap around (after the last, the first)
//   step(index, delta, count)            the index delta places on (wrapping, or clamped)
//   canStep(index, delta, count)         whether that moves at all (for the arrows)
//   offsetOf(i, current, count)          where item i sits relative to the current one: 0 the
//                                        centre, -1 / 1 the sides, ...; wrapping, the nearest way
//                                        round (an even count's far side counts as +)
//   createGate(cooldownMs)               (now) -> whether a step may happen at time now (ms); a
//                                        step that may happen starts the cooldown
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_CAROUSEL_MATH = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const isCount = (count) => Number.isInteger(count) && count > 0;
  const wraps = (count) => isCount(count) && count >= 3;

  function step(index, delta, count) {
    if (!isCount(count) || !Number.isInteger(index) || !Number.isInteger(delta)) return 0;
    const from = Math.max(0, Math.min(count - 1, index));
    if (wraps(count)) return (((from + delta) % count) + count) % count;
    return Math.max(0, Math.min(count - 1, from + delta));
  }

  function canStep(index, delta, count) {
    return isCount(count) && count > 1 && step(index, delta, count) !== Math.max(0, Math.min(count - 1, index));
  }

  function offsetOf(i, current, count) {
    let offset = i - current;
    if (!wraps(count)) return offset;
    offset = ((offset % count) + count) % count;
    if (offset > count / 2) offset -= count;
    return offset;
  }

  function createGate(cooldownMs) {
    let last = -Infinity;
    return (now) => {
      if (!Number.isFinite(now) || now - last < cooldownMs) return false;
      last = now;
      return true;
    };
  }

  return Object.freeze({ wraps, step, canStep, offsetOf, createGate });
});
