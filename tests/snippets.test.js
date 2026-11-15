// Tests for the text snippets' shared rules (src/shared/snippet-text.js). Plain node, no
// dependencies:  node tests/snippets.test.js
// Not packaged (the build takes src/** and package.json only).

const assert = require('assert');
const path = require('path');
const t = require(path.join(__dirname, '../src/shared/snippet-text.js'));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

const TEXT = 'git commit -m "CUSTOM"';
const RANGE = { start: 15, end: 21 }; // CUSTOM
// An edit: replace [from, to) of text with insert; returns the new text and the adjusted range.
function edit(text, range, from, to, insert) {
  const next = text.slice(0, from) + insert + text.slice(to);
  return { text: next, range: t.adjustRange(range, text, next) };
}
const marked = (text, range) => (range ? text.slice(range.start, range.end) : null);

test('the git commit example', () => {
  assert.strictEqual(t.inputHint(TEXT, RANGE), 'CUSTOM');
  assert.strictEqual(t.fillInput(TEXT, RANGE, 'fix the build'), 'git commit -m "fix the build"');
});

test('limits and names', () => {
  assert.deepStrictEqual(t.LIMITS, { snippets: 100, textChars: 10000, nameChars: 40 });
  assert.strictEqual(t.cleanName('  Git\tcommit  '), 'Git commit');
  assert.strictEqual(t.cleanName(''), null);
  assert.strictEqual(t.cleanName('x'.repeat(41)), null);
  assert.strictEqual(t.cleanName('x'.repeat(40)), 'x'.repeat(40));
  assert.strictEqual(t.isText('a\tb\nc'), true);
  assert.strictEqual(t.isText(''), false);
  assert.strictEqual(t.isText('x'.repeat(10001)), false);
  assert.strictEqual(t.isText('x'.repeat(10000)), true);
});

test('cleanRange', () => {
  assert.deepStrictEqual(t.cleanRange({ start: 0, end: 3 }, 'abc'), { start: 0, end: 3 });
  assert.strictEqual(t.cleanRange({ start: 2, end: 2 }, 'abc'), null);
  assert.strictEqual(t.cleanRange({ start: 0, end: 4 }, 'abc'), null);
  assert.strictEqual(t.cleanRange({ start: -1, end: 2 }, 'abc'), null);
  assert.strictEqual(t.cleanRange({ start: 0.5, end: 2 }, 'abc'), null);
  assert.strictEqual(t.cleanRange(null, 'abc'), null);
});

test('an edit before the range moves it', () => {
  const r = edit(TEXT, RANGE, 0, 0, 'sudo ');
  assert.strictEqual(marked(r.text, r.range), 'CUSTOM');
  const d = edit(TEXT, RANGE, 0, 4, '');
  assert.strictEqual(marked(d.text, d.range), 'CUSTOM');
});

test('typing right at its start goes before it, at its end after it', () => {
  const s = edit(TEXT, RANGE, 15, 15, 'X');
  assert.strictEqual(marked(s.text, s.range), 'CUSTOM');
  const e = edit(TEXT, RANGE, 21, 21, 'X');
  assert.strictEqual(marked(e.text, e.range), 'CUSTOM');
});

test('an edit after it leaves it', () => {
  const r = edit(TEXT, RANGE, 22, 22, ' --amend');
  assert.deepStrictEqual(r.range, RANGE);
});

test('an edit inside it grows or shrinks it', () => {
  const g = edit(TEXT, RANGE, 18, 18, 'XX');
  assert.strictEqual(marked(g.text, g.range), 'CUSXXTOM');
  const s = edit(TEXT, RANGE, 16, 19, '');
  assert.strictEqual(marked(s.text, s.range), 'COM');
  const gone = edit(TEXT, RANGE, 15, 21, '');
  assert.strictEqual(gone.range, null);
});

test('an edit over an edge keeps what is left', () => {
  // Over its start: '-m "CUS' replaced by 'Q'.
  const a = edit(TEXT, RANGE, 11, 18, 'Q');
  assert.strictEqual(marked(a.text, a.range), 'TOM');
  // Over its end: 'TOM"' replaced by 'Z'.
  const b = edit(TEXT, RANGE, 18, 22, 'Z');
  assert.strictEqual(marked(b.text, b.range), 'CUS');
  // Over all of it.
  const c = edit(TEXT, RANGE, 10, 22, 'x');
  assert.strictEqual(c.range, null);
});

test('a paste replacing a selection inside it', () => {
  const r = edit(TEXT, RANGE, 15, 18, 'MY');
  assert.strictEqual(marked(r.text, r.range), 'MYTOM');
});

test('repeated characters are found correctly', () => {
  const text = 'aaaaaa';
  const range = { start: 2, end: 4 };
  const r = edit(text, range, 0, 0, 'a');
  assert.strictEqual(r.text, 'aaaaaaa');
  assert.ok(r.range && r.range.end - r.range.start === 2, 'still two characters');
});

test('fillInput without a range leaves the text', () => {
  assert.strictEqual(t.fillInput('abc', null, 'x'), 'abc');
  assert.strictEqual(t.fillInput('abc', { start: 0, end: 1 }, 5), 'abc');
});

console.log(`snippets: ${passed} tests passed`);
