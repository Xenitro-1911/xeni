// Reminders: the editor's 24-hour time field mask (agent A). Pure functions, no state, no I/O.
// Loaded by the page (<script>, as window.XENI_REM_TIME) and by plain node for its test
// (require), like src/shared/reminders-dates.js.
//   mask(text, caret, deleting)  the field while typing -> { value, caret }: digits only (a
//                      typed ":" is kept as the separator), "hh:mm" at most. After two hour
//                      digits the colon comes by itself; a first hour digit of 3 to 9 is padded
//                      at once ("5" -> "05:"), a first minute digit of 6 to 9 too ("1407" stays,
//                      "147" -> "14:07"); hours over 23 become 23. "2:" -> "02:". The caret stays
//                      after the same digits it was after (past the colon
//                      when typing; before it after a deletion)
//   complete(value)    on blur or Enter: "14" or "14:" -> "14:00", "14:3" -> "14:30", "7" ->
//                      "07:00"; "" stays ""; anything else -> null
//   paste(text)        a pasted time: "0211", "211", "2:11", "02:11", "14" -> "hh:mm", or null
//   toClock(value)     "hh:mm" -> { hour, minute }, or null
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_REM_TIME = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const MAX_TEXT = 16;
  const digitsOf = (text) => text.replace(/\D/g, '');
  const two = (n) => String(n).padStart(2, '0');

  // Hours and minutes from digits (and a typed colon), with the padding and clamping above.
  function split(text) {
    // A colon with more than two digits before it (a digit typed into the hours): the digits
    // flow on across it instead, as if no colon had been typed.
    const typedColon = text.indexOf(':');
    const colon = typedColon >= 0 && digitsOf(text.slice(0, typedColon)).length <= 2 ? typedColon : -1;
    let hours;
    let minutes;
    let padHours = false;
    if (colon >= 0) {
      hours = digitsOf(text.slice(0, colon)).slice(0, 2);
      minutes = digitsOf(text.slice(colon + 1));
      if (hours.length === 1) {
        hours = `0${hours}`;
        padHours = true;
      }
    } else {
      const digits = digitsOf(text);
      if (digits.length && digits[0] >= '3') {
        hours = `0${digits[0]}`;
        minutes = digits.slice(1);
        padHours = true;
      } else {
        hours = digits.slice(0, 2);
        minutes = digits.slice(2);
      }
    }
    minutes = minutes.slice(0, 2);
    let padMinutes = false;
    if (minutes.length && minutes[0] >= '6') {
      minutes = `0${minutes[0]}`;
      padMinutes = true;
    }
    if (hours.length === 2 && Number(hours) > 23) hours = '23';
    if (minutes.length === 2 && Number(minutes) > 59) minutes = '59';
    return { hours, minutes, padHours, padMinutes };
  }

  function mask(text, caret, deleting = false) {
    const raw = String(text || '').slice(0, MAX_TEXT);
    const at = Number.isInteger(caret) ? Math.max(0, Math.min(raw.length, caret)) : raw.length;
    const { hours, minutes, padHours, padMinutes } = split(raw);
    const value = hours.length === 2 ? `${hours}:${minutes}` : hours;
    if (at >= raw.length) return { value, caret: value.length };
    // The caret goes after the same digits it was after (a padding "0" counts with its digit).
    const before = digitsOf(raw.slice(0, at)).length;
    const rawHourDigits = padHours ? 1 : Math.min(2, before);
    let target = before + (padHours && before >= 1 ? 1 : 0);
    if (padMinutes && before >= rawHourDigits + 1) target += 1;
    let position = 0;
    for (let seen = 0; position < value.length && seen < target; position++) if (value[position] !== ':') seen++;
    // Typing on past the colon; a deletion leaves the caret before it.
    if (value[position] === ':' && target >= 2 && !deleting) position++;
    return { value, caret: Math.min(position, value.length) };
  }

  function complete(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const match = /^(\d{1,2})(?::(\d{0,2}))?$/.exec(text);
    if (!match) return null;
    const hour = Math.min(23, Number(match[1]));
    const minuteText = match[2] || '';
    const minute = minuteText.length === 0 ? 0 : minuteText.length === 1 ? Math.min(59, Number(minuteText) * 10) : Math.min(59, Number(minuteText));
    return `${two(hour)}:${two(minute)}`;
  }

  function paste(text) {
    const trimmed = String(text || '').trim().slice(0, MAX_TEXT);
    let match = /^(\d{1,2})[:.](\d{1,2})$/.exec(trimmed);
    if (match) return complete(`${match[1]}:${match[2].length === 1 ? `0${match[2]}` : match[2]}`);
    match = /^\d{1,4}$/.exec(trimmed);
    if (!match) return null;
    if (trimmed.length <= 2) return complete(trimmed);
    if (trimmed.length === 3) return complete(`${trimmed[0]}:${trimmed.slice(1)}`);
    return complete(`${trimmed.slice(0, 2)}:${trimmed.slice(2)}`);
  }

  function toClock(value) {
    const match = /^(\d{2}):(\d{2})$/.exec(String(value || ''));
    if (!match) return null;
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    return hour <= 23 && minute <= 59 ? { hour, minute } : null;
  }

  return Object.freeze({ mask, complete, paste, toClock });
});
