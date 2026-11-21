// Reminders: pure date helpers, shared by the main process (require) and the renderer (<script>,
// as window.XENI_REM_DATES). No state, no timers, no I/O.
//
//   date key   a local calendar day as "YYYY-MM-DD" (the calendar's unit). Weeks start on Monday
//   dueAt      a moment as an ISO 8601 UTC string ("2026-11-14T09:30:00.000Z")
//   repeat     'none' | 'daily' | 'weekly' | 'monthly'; occurrences keep the local wall-clock
//              time across DST changes (they are stepped with local Date setters)
// Every function returns a new value and never changes its arguments. Bad input gives null
// (or false for isSameDay) instead of throwing.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_REM_DATES = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const REPEATS = Object.freeze(['none', 'daily', 'weekly', 'monthly']);
  const KEY = /^(\d{4})-(\d{2})-(\d{2})$/;
  const DAY_MS = 86400000;
  const MAX_STEPS = 1000; // after the direct jump, at most this many single steps

  const isDate = (value) => value instanceof Date && Number.isFinite(value.getTime());
  const two = (n) => String(n).padStart(2, '0');

  // A Date from a Date, a timestamp or an ISO string; null if it isn't a real moment.
  function toDate(value) {
    if (isDate(value)) return new Date(value.getTime());
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
    if (typeof value === 'string' && value.length <= 40) {
      const time = Date.parse(value);
      return Number.isFinite(time) ? new Date(time) : null;
    }
    return null;
  }

  // The local day of a moment: "YYYY-MM-DD".
  function toKey(value) {
    const date = toDate(value);
    if (!date) return null;
    return `${String(date.getFullYear()).padStart(4, '0')}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  }

  // "YYYY-MM-DD" -> that local day at 00:00, or null (also for days that don't exist: 2026-02-30).
  function parseKey(key) {
    if (typeof key !== 'string') return null;
    const match = KEY.exec(key);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    const date = new Date(year, month, day);
    if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return null;
    return date;
  }

  const isKey = (key) => parseKey(key) !== null;

  // n calendar days later (or earlier), same local wall-clock time.
  function addDays(value, n) {
    const date = toDate(value);
    if (!date || !Number.isInteger(n)) return null;
    date.setDate(date.getDate() + n);
    return date;
  }

  // n calendar months later (or earlier), same local wall-clock time; a day past the target
  // month's end becomes its last day (Jan 31 + 1 month = Feb 28/29). anchorDay (1 to 31, optional):
  // the day of the month the series is on, when value already carries a clamped day (Feb 28 of a
  // series on the 31st): the result goes to anchorDay again (Mar 31).
  function addMonths(value, n, anchorDay) {
    const date = toDate(value);
    if (!date || !Number.isInteger(n)) return null;
    const day = Number.isInteger(anchorDay) && anchorDay >= 1 && anchorDay <= 31 ? Math.max(anchorDay, date.getDate()) : date.getDate();
    date.setDate(1);
    date.setMonth(date.getMonth() + n);
    const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
    date.setDate(Math.min(day, last));
    return date;
  }

  // The Monday (00:00 local) of the week holding this moment.
  function startOfWeek(value) {
    const date = toDate(value);
    if (!date) return null;
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    return start;
  }

  // The same local day (Dates, timestamps, ISO strings or date keys).
  function isSameDay(a, b) {
    const keyOf = (value) => (typeof value === 'string' && KEY.test(value) ? (isKey(value) ? value : null) : toKey(value));
    const ka = keyOf(a);
    return ka !== null && ka === keyOf(b);
  }

  // Occurrence k of a repeating moment (k steps after it).
  function stepOf(base, repeat, k, anchorDay) {
    if (repeat === 'daily') return addDays(base, k);
    if (repeat === 'weekly') return addDays(base, 7 * k);
    return addMonths(base, k, anchorDay);
  }

  // The next occurrence of dueAt (ISO) that is strictly after `after` (a Date, timestamp or ISO;
  // default: dueAt itself, so one step on). ISO string, or null for repeat 'none', a bad dueAt
  // or a bad repeat. Every occurrence is counted from dueAt itself, so within one call a monthly
  // Jan 31 gives Feb 28, Mar 31, Apr 30, ... A stored dueAt can carry a clamped day (Feb 28):
  // anchorDay (optional) is the series' own day of the month (31), so it comes back (Mar 31).
  function nextOccurrence(dueAt, repeat, after, anchorDay) {
    const base = toDate(dueAt);
    if (!base || !REPEATS.includes(repeat) || repeat === 'none') return null;
    const limit = after === undefined ? base : toDate(after);
    if (!limit) return null;
    const period = repeat === 'daily' ? DAY_MS : repeat === 'weekly' ? 7 * DAY_MS : 31 * DAY_MS;
    // Jump close first (one step short of the estimate, which a DST hour can't push past the
    // answer), then single steps.
    let k = Math.max(1, Math.floor((limit.getTime() - base.getTime()) / period) - 1);
    for (let steps = 0; steps < MAX_STEPS; steps++, k++) {
      const next = stepOf(base, repeat, k, anchorDay);
      if (!next) return null;
      if (next.getTime() > limit.getTime()) return next.toISOString();
    }
    return null;
  }

  // The occurrences of a reminder ({ dueAt, repeat }) on the local days from startKey to endKey,
  // both included: [{ key: "YYYY-MM-DD", at: ISO }] in order. Undated: none. Not repeating: its
  // dueAt, if it falls on those days. Repeating: dueAt itself, then every step after it, never
  // before it (a series starts at its stored dueAt): daily every day, weekly the same weekday,
  // monthly the same day of the month (the last day of a shorter month), each at dueAt's local
  // wall-clock time. Only the range is computed (a direct jump close to its start first).
  const MAX_RANGE_STEPS = 400; // a 42-day month view needs at most 44 daily steps

  function occurrencesInRange(reminder, startKey, endKey) {
    const first = parseKey(startKey);
    const last = parseKey(endKey);
    if (!reminder || typeof reminder !== 'object' || !first || !last || last.getTime() < first.getTime()) return [];
    const base = typeof reminder.dueAt === 'string' ? toDate(reminder.dueAt) : null;
    if (!base) return [];
    const from = first.getTime();
    const end = addDays(last, 1).getTime(); // the start of the day after the range
    const out = [];
    const take = (date) => out.push({ key: toKey(date), at: date.toISOString() });
    const repeat = REPEATS.includes(reminder.repeat) ? reminder.repeat : 'none';
    if (repeat === 'none') {
      if (base.getTime() >= from && base.getTime() < end) take(base);
      return out;
    }
    const period = repeat === 'daily' ? DAY_MS : repeat === 'weekly' ? 7 * DAY_MS : 31 * DAY_MS;
    let k = Math.max(0, Math.floor((from - base.getTime()) / period) - 1);
    for (let steps = 0; steps < MAX_RANGE_STEPS; steps++, k++) {
      const date = stepOf(base, repeat, k, reminder.anchorDay);
      if (!date || date.getTime() >= end) break;
      if (date.getTime() >= from) take(date);
    }
    return out;
  }

  return Object.freeze({ REPEATS, toKey, parseKey, isKey, addDays, addMonths, startOfWeek, isSameDay, nextOccurrence, occurrencesInRange });
});
