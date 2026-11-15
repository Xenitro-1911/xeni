// Text snippets (F12): the pure rules shared by the main process (require) and the renderer
// (<script>, as window.XENI_SNIPPET_TEXT). No state, no I/O. Lengths and offsets are JavaScript
// string indexes (UTF-16 code units), the same as a textarea's selectionStart / selectionEnd.
//
//   LIMITS                       100 snippets, 10,000 characters of text, names up to 40
//   cleanName(value)             trimmed, control characters removed, 1 to 40 characters; or null
//   isText(value)                a string of 1 to 10,000 characters (stored exactly as typed:
//                                tabs and line breaks kept)
//   cleanRange(range, text)      { start, end } of whole numbers with 0 <= start < end <= length,
//                                else null (the input area, "CUSTOM" in git commit -m "CUSTOM")
//   adjustRange(range, oldText, newText)
//                                the range after an edit, so the marked area stays on the same text:
//                                an edit before it moves it, inside it grows or shrinks it, after it
//                                (or touching its end) leaves it; one that overlaps an edge keeps
//                                what is left of it; null once nothing of it is left
//   fillInput(text, range, typed)  the text with the range replaced by what was typed
//   inputHint(text, range)       the marked part (the prompt's hint)
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_SNIPPET_TEXT = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const LIMITS = Object.freeze({ snippets: 100, textChars: 10000, nameChars: 40 });

  function cleanName(value) {
    if (typeof value !== 'string' || value.length > 4 * LIMITS.nameChars) return null;
    // eslint-disable-next-line no-control-regex
    const name = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
    const chars = Array.from(name).length;
    return chars >= 1 && chars <= LIMITS.nameChars ? name : null;
  }

  const isText = (value) => typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.textChars;

  function cleanRange(range, text) {
    if (!range || typeof range !== 'object' || typeof text !== 'string') return null;
    const { start, end } = range;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) return null;
    return { start, end };
  }

  function adjustRange(range, oldText, newText) {
    const r = cleanRange(range, oldText);
    if (!r || typeof newText !== 'string') return null;
    if (oldText === newText) return r;
    // The edit: old [a, b) became new [a, a + inserted), found from the common prefix and suffix.
    let a = 0;
    const max = Math.min(oldText.length, newText.length);
    while (a < max && oldText[a] === newText[a]) a++;
    let suffix = 0;
    while (suffix < max - a && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix++;
    const b = oldText.length - suffix;
    const inserted = newText.length - suffix - a; // the new text's length at [a, ...)
    const delta = newText.length - oldText.length;
    const { start, end } = r;
    let next;
    if (b <= start) {
      // Before it, or ending at its start (typing right at its start too): it moves.
      next = { start: start + delta, end: end + delta };
    } else if (a >= end) {
      // After it, or starting at its end: unchanged.
      next = { start, end };
    } else if (a >= start && b <= end) {
      // Inside it: it grows or shrinks (to nothing: gone).
      next = { start, end: end + delta };
    } else if (a < start && b < end) {
      // Over its start: what is left of it starts after the new text.
      next = { start: a + inserted, end: end + delta };
    } else if (a >= start && b >= end) {
      // Over its end: what is left of it ends where the edit begins.
      next = { start, end: a };
    } else {
      return null; // over all of it
    }
    return cleanRange(next, newText);
  }

  function fillInput(text, range, typed) {
    const r = cleanRange(range, text);
    if (!r || typeof typed !== 'string') return text;
    return text.slice(0, r.start) + typed + text.slice(r.end);
  }

  function inputHint(text, range) {
    const r = cleanRange(range, text);
    return r ? text.slice(r.start, r.end) : '';
  }

  return Object.freeze({ LIMITS, cleanName, isText, cleanRange, adjustRange, fillInput, inputHint });
});
