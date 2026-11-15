// Tests for the editor's time mask (src/renderer/reminders/time-mask.js) and the shared
// occurrencesInRange (src/shared/reminders-dates.js). Plain node, no dependencies:
//   node tests/reminders-time-dates.test.js
// Not packaged (the build takes src/** and package.json only). Dates are local, so the tests
// hold in any time zone.

const assert = require('assert');
const path = require('path');
const time = require(path.join(__dirname, '../src/renderer/reminders/time-mask.js'));
const dates = require(path.join(__dirname, '../src/shared/reminders-dates.js'));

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

// Typing characters one by one at the end, as the field would see them.
function type(keys) {
  let value = '';
  for (const key of keys) value = time.mask(value + key).value;
  return value;
}

// --- The time mask ------------------------------------------------------------------------------

test('0211 -> 02:11, 1430 -> 14:30', () => {
  assert.strictEqual(type('0211'), '02:11');
  assert.strictEqual(type('1430'), '14:30');
});

test('the colon comes after two hour digits', () => {
  assert.strictEqual(type('1'), '1');
  assert.strictEqual(type('14'), '14:');
  assert.strictEqual(type('143'), '14:3');
});

test('a first hour digit of 3 to 9 is padded at once', () => {
  assert.strictEqual(type('5'), '05:');
  assert.strictEqual(type('530'), '05:30');
  assert.strictEqual(type('9'), '09:');
  assert.strictEqual(type('2'), '2'); // 2 can still be 20 to 23
});

test('a first minute digit of 6 to 9 is padded', () => {
  assert.strictEqual(type('147'), '14:07');
  assert.strictEqual(type('1475'), '14:07'); // complete: no more digits
  assert.strictEqual(type('145'), '14:5');
});

test('hours and minutes are clamped', () => {
  assert.strictEqual(type('25'), '23:');
  assert.strictEqual(type('2959'), '23:59');
  assert.strictEqual(type('1459'), '14:59');
});

test('a typed colon works', () => {
  assert.strictEqual(type('2:'), '02:');
  assert.strictEqual(type('2:15'), '02:15');
  assert.strictEqual(type('14:'), '14:'); // the colon was already there
  assert.strictEqual(time.mask('14::').value, '14:');
});

test('anything else is dropped; at most hh:mm', () => {
  assert.strictEqual(type('1a4b3c0'), '14:30');
  assert.strictEqual(time.mask('14:3099').value, '14:30');
});

test('deleting: back to the hours, the colon can go', () => {
  assert.strictEqual(time.mask('14:').value, '14:');
  assert.strictEqual(time.mask('1').value, '1');
  assert.strictEqual(time.mask('').value, '');
  assert.strictEqual(time.mask('14:3').value, '14:3');
});

test('the caret stays after the same digits (editing in the middle)', () => {
  // "14:30", a 2 typed after the 1 (caret 1 -> raw "124:30", caret 2): "12:43", caret after the 2.
  const result = time.mask('124:30', 2);
  assert.strictEqual(result.value, '12:43');
  assert.strictEqual(result.caret, 3); // after "12:" (past the colon)
  // A digit removed in the middle: "14:30" -> delete the 4 -> raw "1:30", caret 1.
  const removed = time.mask('1:30', 1, true);
  assert.strictEqual(removed.value, '01:30');
  assert.strictEqual(removed.caret, 2);
  // At the end: the caret goes to the end.
  assert.deepStrictEqual(time.mask('143', 3), { value: '14:3', caret: 4 });
});

test('complete on blur or Enter', () => {
  assert.strictEqual(time.complete('14'), '14:00');
  assert.strictEqual(time.complete('14:'), '14:00');
  assert.strictEqual(time.complete('14:3'), '14:30');
  assert.strictEqual(time.complete('7'), '07:00');
  assert.strictEqual(time.complete('02:11'), '02:11');
  assert.strictEqual(time.complete(''), '');
  assert.strictEqual(time.complete('ab'), null);
});

test('paste', () => {
  assert.strictEqual(time.paste('0211'), '02:11');
  assert.strictEqual(time.paste('211'), '02:11');
  assert.strictEqual(time.paste('2:11'), '02:11');
  assert.strictEqual(time.paste('02:11'), '02:11');
  assert.strictEqual(time.paste(' 14 '), '14:00');
  assert.strictEqual(time.paste('2:5'), '02:05');
  assert.strictEqual(time.paste('2399'), '23:59');
  assert.strictEqual(time.paste('noon'), null);
});

test('toClock', () => {
  assert.deepStrictEqual(time.toClock('02:11'), { hour: 2, minute: 11 });
  assert.strictEqual(time.toClock('14:'), null);
});

// --- occurrencesInRange ---------------------------------------------------------------------------

const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const keysOf = (r, start, end) => dates.occurrencesInRange(r, start, end).map((o) => o.key);

test('not repeating: only its own day', () => {
  const r = { dueAt: local(2026, 11, 18, 9).toISOString(), repeat: 'none' };
  assert.deepStrictEqual(keysOf(r, '2026-11-16', '2026-11-22'), ['2026-11-18']);
  assert.deepStrictEqual(keysOf(r, '2026-11-19', '2026-11-22'), []);
  assert.deepStrictEqual(keysOf({ dueAt: null, repeat: 'none' }, '2026-11-16', '2026-11-22'), []);
});

test('daily: from its first day on, never before', () => {
  const r = { dueAt: local(2026, 11, 15, 8).toISOString(), repeat: 'daily' };
  assert.deepStrictEqual(keysOf(r, '2026-11-09', '2026-11-17'), ['2026-11-15', '2026-11-16', '2026-11-17']);
  const occ = dates.occurrencesInRange(r, '2026-11-15', '2026-11-15');
  assert.strictEqual(occ.length, 1);
  assert.strictEqual(occ[0].at, r.dueAt); // the stored one is exactly dueAt
  assert.strictEqual(keysOf(r, '2027-03-01', '2027-03-31').length, 31); // far ahead: the jump
});

test('weekly: the same weekday', () => {
  const r = { dueAt: local(2026, 11, 16, 9).toISOString(), repeat: 'weekly' }; // a Monday
  assert.deepStrictEqual(keysOf(r, '2026-11-01', '2026-12-06'), ['2026-11-16', '2026-11-23', '2026-11-30']);
});

test('monthly: the same day, the last day of shorter months', () => {
  const r = { dueAt: local(2026, 1, 31, 9).toISOString(), repeat: 'monthly' };
  assert.deepStrictEqual(keysOf(r, '2026-01-01', '2026-05-31'), ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30', '2026-05-31']);
  const leap = { dueAt: local(2028, 1, 31, 9).toISOString(), repeat: 'monthly' };
  assert.deepStrictEqual(keysOf(leap, '2028-02-01', '2028-02-29'), ['2028-02-29']);
  // A month view (six weeks): the 15th of two months.
  const mid = { dueAt: local(2026, 10, 15, 9).toISOString(), repeat: 'monthly' };
  assert.deepStrictEqual(keysOf(mid, '2026-10-26', '2026-12-06'), ['2026-11-15']);
});

test('local wall-clock time is kept (DST)', () => {
  const r = { dueAt: local(2026, 3, 20, 9).toISOString(), repeat: 'daily' };
  for (const occ of dates.occurrencesInRange(r, '2026-03-20', '2026-04-05')) assert.strictEqual(new Date(occ.at).getHours(), 9);
});

test('bad input gives nothing', () => {
  const r = { dueAt: local(2026, 11, 15, 8).toISOString(), repeat: 'daily' };
  assert.deepStrictEqual(dates.occurrencesInRange(r, '2026-11-20', '2026-11-10'), []);
  assert.deepStrictEqual(dates.occurrencesInRange(r, 'nope', '2026-11-10'), []);
  assert.deepStrictEqual(dates.occurrencesInRange(null, '2026-11-10', '2026-11-12'), []);
});

console.log(`reminders time and dates: ${passed} tests passed`);
