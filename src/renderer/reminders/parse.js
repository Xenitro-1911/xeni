// Reminders: the quick-add parser (agent A). A pure function, no state, no I/O:
//   parse(text, now) -> { title, dueAt (ISO string | null), repeat ('none' | 'daily' |
//   'weekly' | 'monthly') }
// Loaded by the page (<script>, as window.XENI_REM_PARSE, after reminders-dates.js) and by plain
// node for its test (require), like src/shared/reminders-dates.js.
//
// Understood (case-insensitive, anywhere in the text; what is understood is cut from the title):
//   relative   "in 30 min", "in 2 hours", "in an hour", "in half an hour", "in 3 days"
//   day        "today", "tonight" (20:00 unless a time is given), "tomorrow" / "tmrw" / "tmr",
//              a weekday ("fri", "on friday", "next fri"), a date ("15 dec", "dec 15",
//              "15 december 2027", "2026-12-15")
//   time       "5pm", "5:30 pm", "17:00", "9:00", "at 9" (24 h), "noon", "midnight"
//   repeat     "every day" / "daily", "every week" / "weekly", "every month" / "monthly",
//              "every monday" (weekly, on Mondays)
// Rules (local time; `now` is a Date, a timestamp or an ISO string, default the current time):
//   - a time with no day: today, or tomorrow if that moment has passed
//   - a weekday: its next date (today only if the moment is still ahead)
//   - a date with no year: this year, or next year if it has passed; with a year: as given
//   - a day with no time: 09:00
//   - a repeat with no day or time: from today at 09:00 (rolled forward like a time)
//   - "today 8am" after 8: kept as written (in the past)
//   - a date that doesn't exist ("31 nov") is not understood and stays in the title
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../../shared/reminders-dates.js'));
  } else {
    root.XENI_REM_PARSE = factory(root.XENI_REM_DATES);
  }
})(typeof self !== 'undefined' ? self : this, function (dates) {
  const DEFAULT_HOUR = 9;
  const TONIGHT_HOUR = 20;
  const MAX_TEXT = 400;

  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const MONTH_WORD = '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\\.?';
  // Weekday words, Sunday first (Date#getDay order).
  const WEEKDAYS = [
    ['sunday', 'sun'],
    ['monday', 'mon'],
    ['tuesday', 'tues', 'tue'],
    ['wednesday', 'wed'],
    ['thursday', 'thurs', 'thur', 'thu'],
    ['friday', 'fri'],
    ['saturday', 'sat'],
  ];
  const WEEKDAY_WORD = `(${WEEKDAYS.flat().join('|')})`;

  const weekdayOf = (word) => WEEKDAYS.findIndex((names) => names.includes(word.toLowerCase()));
  const monthOf = (word) => MONTHS.indexOf(word.toLowerCase().replace('.', '').slice(0, 3));

  function toDate(value) {
    if (value === undefined) return new Date();
    if (value instanceof Date) return new Date(value.getTime());
    const date = new Date(typeof value === 'string' ? Date.parse(value) : value);
    return Number.isFinite(date.getTime()) ? date : new Date();
  }

  // A real local day, or null.
  function validDay(year, month, day) {
    const date = new Date(year, month, day);
    return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day ? date : null;
  }

  const at = (day, time) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), time.hour, time.minute);

  // 12-hour clock to 24: 12am is 0, 12pm is 12. null if it isn't a clock time.
  function clock(hour, minute, meridiem) {
    if (minute > 59) return null;
    if (meridiem) {
      if (hour < 1 || hour > 12) return null;
      const pm = meridiem[0] === 'p';
      return { hour: (hour % 12) + (pm ? 12 : 0), minute };
    }
    return hour <= 23 ? { hour, minute } : null;
  }

  function parse(text, nowInput) {
    const now = toDate(nowInput);
    const source = typeof text === 'string' ? text.slice(0, MAX_TEXT) : '';
    let rest = source;
    // Each understood piece is blanked out of `rest` (same length, so later matches keep their
    // places), then the title is what remains.
    const take = (pattern, handle) => {
      const match = pattern.exec(rest);
      if (!match) return false;
      if (handle(match) === false) return false;
      rest = rest.slice(0, match.index) + ' '.repeat(match[0].length) + rest.slice(match.index + match[0].length);
      return true;
    };

    let repeat = 'none';
    let repeatWeekday = null;
    let relativeMs = null;
    let day = null; // a local Date at 00:00
    let rollYear = false; // a date written without a year: next year once it has passed
    let weekday = null;
    let time = null;
    let tonight = false;

    // Repeats.
    take(new RegExp(`\\bevery\\s+${WEEKDAY_WORD}\\b`, 'i'), (m) => {
      repeat = 'weekly';
      repeatWeekday = weekdayOf(m[1]);
    }) ||
      take(/\b(?:every\s+(day|week|month)|(daily|weekly|monthly))\b/i, (m) => {
        const word = (m[1] || m[2]).toLowerCase();
        repeat = word.startsWith('da') ? 'daily' : word.startsWith('week') ? 'weekly' : 'monthly';
      });

    // Relative.
    take(/\bin\s+(half\s+an?|an?|\d+(?:\.\d+)?)\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i, (m) => {
      const amountWord = m[1].toLowerCase();
      const amount = amountWord.startsWith('half') ? 0.5 : amountWord === 'a' || amountWord === 'an' ? 1 : Number(amountWord);
      const unit = m[2].toLowerCase();
      const unitMs = unit.startsWith('d') ? 86400000 : unit.startsWith('h') ? 3600000 : 60000;
      if (!(amount > 0) || amount * unitMs > 366 * 86400000) return false;
      relativeMs = Math.round(amount * unitMs);
    });

    // Dates.
    take(/\b(\d{4})-(\d{2})-(\d{2})\b/, (m) => {
      const found = validDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      if (!found) return false;
      day = found;
    }) ||
      take(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_WORD}(?:\\s+(\\d{4}))?(?![\\w:])`, 'i'), (m) => {
        const year = m[3] ? Number(m[3]) : now.getFullYear();
        const found = validDay(year, monthOf(m[2]), Number(m[1]));
        if (!found) return false;
        day = found;
        rollYear = !m[3];
      }) ||
      take(new RegExp(`\\b${MONTH_WORD}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?![\\w:])`, 'i'), (m) => {
        const year = m[3] ? Number(m[3]) : now.getFullYear();
        const found = validDay(year, monthOf(m[1]), Number(m[2]));
        if (!found) return false;
        day = found;
        rollYear = !m[3];
      });

    if (!day) {
      take(/\b(today|tonight|tomorrow|tmrw|tmr)\b/i, (m) => {
        const word = m[1].toLowerCase();
        const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        if (word === 'today' || word === 'tonight') {
          day = base;
          tonight = word === 'tonight';
        } else {
          day = dates.addDays(base, 1);
        }
      }) ||
        take(new RegExp(`\\b(?:(?:on|next)\\s+)?${WEEKDAY_WORD}\\b`, 'i'), (m) => {
          weekday = weekdayOf(m[1]);
        });
    }

    // Times.
    take(/\b(?:at\s+)?(noon|midday|midnight)\b/i, (m) => {
      time = { hour: m[1].toLowerCase() === 'midnight' ? 0 : 12, minute: 0 };
    }) ||
      take(/\b(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?!\w)/i, (m) => {
        time = clock(Number(m[1]), m[2] ? Number(m[2]) : 0, m[3].toLowerCase());
        if (!time) return false;
      }) ||
      take(/\b(?:at\s+)?(\d{1,2}):(\d{2})\b/i, (m) => {
        time = clock(Number(m[1]), Number(m[2]), null);
        if (!time) return false;
      }) ||
      take(/\bat\s+(\d{1,2})\b/i, (m) => {
        time = clock(Number(m[1]), 0, null);
        if (!time) return false;
      });

    if (repeatWeekday !== null && weekday === null && !day) weekday = repeatWeekday;
    if (tonight && !time) time = { hour: TONIGHT_HOUR, minute: 0 };

    // The moment.
    let due = null;
    if (relativeMs !== null) {
      due = new Date(now.getTime() + relativeMs);
    } else if (day || weekday !== null || time || repeat !== 'none') {
      const clockTime = time || { hour: DEFAULT_HOUR, minute: 0 };
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      if (day) {
        due = at(day, clockTime);
        if (rollYear && due.getTime() <= now.getTime()) {
          // A date this year that has passed: next year (skipped if that day doesn't exist then).
          const next = validDay(day.getFullYear() + 1, day.getMonth(), day.getDate());
          if (next) due = at(next, clockTime);
        }
      } else if (weekday !== null) {
        const ahead = (weekday - today.getDay() + 7) % 7;
        due = at(dates.addDays(today, ahead), clockTime);
        if (due.getTime() <= now.getTime()) due = at(dates.addDays(today, ahead + 7), clockTime);
      } else {
        due = at(today, clockTime);
        if (due.getTime() <= now.getTime()) due = at(dates.addDays(today, 1), clockTime);
      }
    }

    // The title: what is left, tidied (dangling joining words at the ends go).
    let title = rest.replace(/\s+/g, ' ').trim();
    for (let changed = true; changed; ) {
      const before = title;
      title = title.replace(/^(?:at|on|in|by|for|,|-|–)\s+/i, '').replace(/\s+(?:at|on|in|by|for|,|-|–)$/i, '').replace(/[\s,;:–-]+$/, '').trim();
      changed = title !== before;
    }
    return { title, dueAt: due ? due.toISOString() : null, repeat: due ? repeat : 'none' };
  }

  return Object.freeze({ parse });
});
