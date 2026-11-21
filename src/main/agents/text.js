// Text from an agent is untrusted: control characters are removed, it is cut to a length, and
// it is only ever shown as plain text. No HTML is ever built from it.

// Control characters, plus the Unicode line and paragraph separators (code points 8232, 8233).
const SEPARATORS = String.fromCharCode(0x2028, 0x2029);
// eslint-disable-next-line no-control-regex
const CONTROL = new RegExp(`[\\u0000-\\u001f\\u007f-\\u009f${SEPARATORS}]`, 'g');
// eslint-disable-next-line no-control-regex
const CONTROL_KEEP_NEWLINE = new RegExp(`[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f${SEPARATORS}]`, 'g');

// One line: control characters and line breaks become spaces, runs of spaces collapse.
function oneLine(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.slice(0, max * 4).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  return truncate(text, max);
}

// Several lines allowed (line breaks kept), other control characters removed.
function multiLine(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.slice(0, max * 4).replace(/\r\n?/g, '\n').replace(CONTROL_KEEP_NEWLINE, ' ').trim();
  return truncate(text, max);
}

function truncate(text, max) {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

// The last part of a path (file or folder name), never the whole path.
function baseName(value) {
  if (typeof value !== 'string') return '';
  const parts = value.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

module.exports = { oneLine, multiLine, truncate, baseName };
