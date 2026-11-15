// Tests for the reminders quick-add parser (src/renderer/reminders/parse.js) and the shared date
// helpers it uses. Plain node, no dependencies:  node tests/reminders-parse.test.js
// Not packaged (the build takes src/** and package.json only). Times are checked in local time,
// so the tests hold in any time zone.

const assert = require('assert');
const path = require('path');
const { parse } = require(path.join(__dirname, '../src/renderer/reminders/parse.js'));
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

// A local moment.
const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
// What a result's dueAt is, in local parts: "YYYY-MM-DD HH:MM".
function when(result) {
  assert.ok(result.dueAt, 'expected a dueAt');
  const date = new Date(result.dueAt);
  const two = (n) => String(n).padStart(2, '0');
  return `${dates.toKey(date)} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// Saturday 14 November 2026, 10:30 local.
const NOW = local(2026, 11, 14, 10, 30);

test('call mom tomorrow 5pm', () => {
  const r = parse('call mom tomorrow 5pm', NOW);
  assert.strictEqual(r.title, 'call mom');
  assert.strictEqual(when(r), '2026-11-15 17:00');
  assert.strictEqual(r.repeat, 'none');
});

test('in 30 min', () => {
  const r = parse('stretch in 30 min', NOW);
  assert.strictEqual(r.title, 'stretch');
  assert.strictEqual(new Date(r.dueAt).getTime() - NOW.getTime(), 30 * 60000);
});

test('in 2 hours / in an hour / in half an hour', () => {
  assert.strictEqual(new Date(parse('x in 2 hours', NOW).dueAt).getTime() - NOW.getTime(), 2 * 3600000);
  assert.strictEqual(new Date(parse('x in an hour', NOW).dueAt).getTime() - NOW.getTime(), 3600000);
  assert.strictEqual(new Date(parse('x in half an hour', NOW).dueAt).getTime() - NOW.getTime(), 1800000);
});

test('fri 9:00 (next Friday)', () => {
  const r = parse('standup fri 9:00', NOW);
  assert.strictEqual(r.title, 'standup');
  assert.strictEqual(when(r), '2026-11-20 09:00');
});

test('weekday today: later today if still ahead, else next week', () => {
  assert.strictEqual(when(parse('sat 11:00', NOW)), '2026-11-14 11:00');
  assert.strictEqual(when(parse('sat 9:00', NOW)), '2026-11-21 09:00');
});

test('15 dec 14:00', () => {
  const r = parse('dentist 15 dec 14:00', NOW);
  assert.strictEqual(r.title, 'dentist');
  assert.strictEqual(when(r), '2026-12-15 14:00');
});

test('dec 15 and 15th december', () => {
  assert.strictEqual(when(parse('dec 15 2pm', NOW)), '2026-12-15 14:00');
  assert.strictEqual(when(parse('15th december 2pm', NOW)), '2026-12-15 14:00');
});

test('every day 8am', () => {
  const r = parse('vitamins every day 8am', NOW);
  assert.strictEqual(r.title, 'vitamins');
  assert.strictEqual(r.repeat, 'daily');
  assert.strictEqual(when(r), '2026-11-15 08:00'); // 8am today has passed
});

test('every monday 9am', () => {
  const r = parse('team sync every monday 9am', NOW);
  assert.strictEqual(r.title, 'team sync');
  assert.strictEqual(r.repeat, 'weekly');
  assert.strictEqual(when(r), '2026-11-16 09:00');
});

test('daily / weekly / monthly words', () => {
  assert.strictEqual(parse('water plants weekly', NOW).repeat, 'weekly');
  assert.strictEqual(parse('pay rent monthly 1 dec', NOW).repeat, 'monthly');
  assert.strictEqual(when(parse('pay rent monthly 1 dec', NOW)), '2026-12-01 09:00');
});

test('past times roll forward to tomorrow', () => {
  assert.strictEqual(when(parse('walk 9am', NOW)), '2026-11-15 09:00');
  assert.strictEqual(when(parse('walk 10:30', NOW)), '2026-11-15 10:30'); // exactly now counts as passed
  assert.strictEqual(when(parse('walk 11pm', NOW)), '2026-11-14 23:00');
});

test('a past date this year rolls to next year; with a year it is kept', () => {
  assert.strictEqual(when(parse('party 3 jan', NOW)), '2027-01-03 09:00');
  assert.strictEqual(when(parse('party 3 jan 2026', NOW)), '2026-01-03 09:00');
  assert.strictEqual(when(parse('party 2026-01-03', NOW)), '2026-01-03 09:00');
});

test('month and year rollover', () => {
  const lastDay = local(2026, 11, 30, 22, 0);
  assert.strictEqual(when(parse('x tomorrow', lastDay)), '2026-12-01 09:00');
  assert.strictEqual(when(parse('x 9pm', lastDay)), '2026-12-01 21:00');
  const newYearsEve = local(2026, 12, 31, 23, 50);
  assert.strictEqual(when(parse('x tomorrow 8am', newYearsEve)), '2027-01-01 08:00');
  assert.strictEqual(when(parse('x in 20 min', newYearsEve)), '2027-01-01 00:10');
  assert.strictEqual(when(parse('x mon', newYearsEve)), '2027-01-04 09:00');
});

test('dates that do not exist are not understood', () => {
  const r = parse('x 31 nov', NOW);
  assert.strictEqual(r.dueAt, null);
  assert.strictEqual(r.title, 'x 31 nov');
  assert.strictEqual(parse('x 2026-02-30', NOW).dueAt, null);
});

test('29 feb: only in a leap year', () => {
  // 2027 has no 29 Feb; from mid-2027 the next one is 2028.
  assert.strictEqual(parse('x 29 feb', local(2027, 6, 1)).dueAt, null); // 2027-02-29 doesn't exist
  assert.strictEqual(when(parse('x 29 feb', local(2028, 1, 10))), '2028-02-29 09:00');
});

test('24h and am/pm', () => {
  assert.strictEqual(when(parse('x 17:45', NOW)), '2026-11-14 17:45');
  assert.strictEqual(when(parse('x 5:45pm', NOW)), '2026-11-14 17:45');
  assert.strictEqual(when(parse('x 5:45 p.m.', NOW)), '2026-11-14 17:45');
  assert.strictEqual(when(parse('x 12am', NOW)), '2026-11-15 00:00');
  assert.strictEqual(when(parse('x 12pm', NOW)), '2026-11-14 12:00');
  assert.strictEqual(when(parse('x noon', NOW)), '2026-11-14 12:00');
  assert.strictEqual(when(parse('x midnight', NOW)), '2026-11-15 00:00');
  assert.strictEqual(when(parse('x at 18', NOW)), '2026-11-14 18:00');
  assert.strictEqual(parse('x 13pm', NOW).dueAt, null); // not a clock time
  assert.strictEqual(parse('x 25:00', NOW).dueAt, null);
});

test('tonight, today', () => {
  assert.strictEqual(when(parse('x tonight', NOW)), '2026-11-14 20:00');
  assert.strictEqual(when(parse('x today 3pm', NOW)), '2026-11-14 15:00');
  assert.strictEqual(when(parse('x today 8am', NOW)), '2026-11-14 08:00'); // as written
});

test('no date: undated, repeat none', () => {
  const r = parse('buy milk', NOW);
  assert.deepStrictEqual(r, { title: 'buy milk', dueAt: null, repeat: 'none' });
  assert.deepStrictEqual(parse('', NOW), { title: '', dueAt: null, repeat: 'none' });
});

test('joining words at the ends go', () => {
  assert.strictEqual(parse('meeting at 5pm', NOW).title, 'meeting');
  assert.strictEqual(parse('call bob on fri', NOW).title, 'call bob');
});

test('DST: wall-clock time is kept across the change', () => {
  // Whatever the zone, 09:00 local stays 09:00 local a week later.
  const r = parse('x every monday 9am', local(2026, 3, 25, 12));
  const next = dates.nextOccurrence(r.dueAt, 'weekly');
  assert.strictEqual(new Date(next).getHours(), 9);
});

console.log(`reminders parse: ${passed} tests passed`);
