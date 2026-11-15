// Tests for the hover countdown text (src/shared/reminders-countdown.js). Plain node, no
// dependencies:  node tests/reminders-countdown.test.js
// Not packaged (the build takes src/** and package.json only). Dates are local, so the tests hold
// in any time zone.

const assert = require('assert');
const path = require('path');
const c = require(path.join(__dirname, '../src/shared/reminders-countdown.js'));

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

const NOW = new Date(2026, 10, 14, 10, 30, 0).getTime(); // Sat 14 Nov 2026, 10:30:00 local
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (ms) => new Date(NOW + ms).toISOString();
const reminder = (over = {}) => ({ id: 'a', title: 't', dueAt: at(HOUR), repeat: 'none', done: false, snoozedUntil: null, ...over });

test('each range of the future', () => {
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(2 * DAY + 3 * HOUR + 10 * MIN) }), NOW), 'in 2d 3h');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(2 * HOUR + 15 * MIN + 30 * SEC) }), NOW), 'in 2h 15m');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(14 * MIN + 40 * SEC) }), NOW), 'in 14 min');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(40 * SEC) }), NOW), 'in 40s');
});

test('whole units: no "0" remainder', () => {
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(2 * DAY) }), NOW), 'in 2d');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(2 * HOUR) }), NOW), 'in 2h');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(MIN) }), NOW), 'in 1 min');
});

test('the last minute counts down by the second and never shows 0s before it is due', () => {
  const r = reminder({ dueAt: at(60 * SEC) });
  assert.strictEqual(c.countdownText(r, NOW), 'in 1 min');
  assert.strictEqual(c.countdownText(r, NOW + 1 * SEC), 'in 59s');
  assert.strictEqual(c.countdownText(r, NOW + 30 * SEC), 'in 30s');
  assert.strictEqual(c.countdownText(r, NOW + 59 * SEC), 'in 1s');
  assert.strictEqual(c.countdownText(r, NOW + 59.2 * SEC), 'in 1s');
  assert.strictEqual(c.countdownText(r, NOW + 60 * SEC), 'due now');
});

test('overdue counts up in the same units', () => {
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(-10 * MIN) }), NOW), 'overdue 10 min');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(-12 * SEC) }), NOW), 'overdue 12s');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(-(2 * HOUR + 5 * MIN)) }), NOW), 'overdue 2h 5m');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(-(3 * DAY + 4 * HOUR)) }), NOW), 'overdue 3d 4h');
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(-500) }), NOW), 'due now');
});

test('no time set; a finished reminder shows nothing', () => {
  assert.strictEqual(c.countdownText(reminder({ dueAt: null }), NOW), 'No time set');
  assert.strictEqual(c.countdownText(reminder({ done: true }), NOW), null);
  assert.strictEqual(c.countdownText(reminder({ done: true, dueAt: null }), NOW), null);
  assert.strictEqual(c.countdownText(null, NOW), null);
});

test('the scheduler\'s moment: a snooze replaces the due time', () => {
  const r = reminder({ dueAt: at(-HOUR), snoozedUntil: at(10 * MIN) });
  assert.strictEqual(c.dueMoment(r), NOW + 10 * MIN);
  assert.strictEqual(c.countdownText(r, NOW), 'in 10 min');
  // The snooze passed too: overdue from the snooze, as the scheduler fires at it.
  assert.strictEqual(c.countdownText(reminder({ dueAt: at(-HOUR), snoozedUntil: at(-5 * MIN) }), NOW), 'overdue 5 min');
  assert.strictEqual(c.dueMoment(reminder({ done: true })), null);
  assert.strictEqual(c.dueMoment(reminder({ dueAt: null })), null);
});

test('a repeating reminder counts to its next occurrence', () => {
  // Its stored moment is ahead: that is its next one.
  assert.strictEqual(c.countdownText(reminder({ repeat: 'daily', dueAt: at(3 * HOUR) }), NOW), 'in 3h');
  // The moment passed 2 hours ago (not marked done): the next daily one is 22 hours from now.
  assert.strictEqual(c.countdownText(reminder({ repeat: 'daily', dueAt: at(-2 * HOUR) }), NOW), 'in 22h');
  // Weekly, passed 1 day ago: 6 days away.
  assert.strictEqual(c.countdownText(reminder({ repeat: 'weekly', dueAt: at(-DAY) }), NOW), 'in 6d');
  // Several periods behind: still the first one after now.
  assert.strictEqual(c.countdownText(reminder({ repeat: 'daily', dueAt: at(-(5 * DAY + 2 * HOUR)) }), NOW), 'in 22h');
});

test('the target is the same moment "Mark done" moves a repeating reminder to', () => {
  const dates = require(path.join(__dirname, '../src/shared/reminders-dates.js'));
  const r = reminder({ repeat: 'weekly', dueAt: at(-2 * DAY) });
  const next = dates.nextOccurrence(r.dueAt, r.repeat, Math.max(NOW, Date.parse(r.dueAt)));
  assert.strictEqual(c.targetOf(r, NOW).at, Date.parse(next));
});

test('formatSpan', () => {
  assert.strictEqual(c.formatSpan(0), '0s');
  assert.strictEqual(c.formatSpan(59), '59s');
  assert.strictEqual(c.formatSpan(60), '1 min');
  assert.strictEqual(c.formatSpan(3599), '59 min');
  assert.strictEqual(c.formatSpan(3600), '1h');
  assert.strictEqual(c.formatSpan(86399), '23h 59m');
  assert.strictEqual(c.formatSpan(86400), '1d');
  assert.strictEqual(c.formatSpan(-5), '0s');
});

console.log(`reminders countdown: ${passed} tests passed`);
