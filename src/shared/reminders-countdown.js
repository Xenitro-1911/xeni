// Reminders: the "time left" line shown while a reminder is hovered (docs/reminders-contract.md).
// Pure, no timers, no I/O: loaded by the page (<script>, as window.XENI_REM_COUNTDOWN, after
// reminders-dates.js) and by plain node for its test (require).
//
//   dueMoment(r)         the moment the scheduler fires at (src/main/reminders.js momentOf): the
//                        reminder's snoozedUntil, else its dueAt; null for an undated one. Epoch
//                        ms, or null
//   targetOf(r, now)     what to count towards, in epoch ms:
//                          null                 no such reminder: show nothing (a finished one is
//                                               deleted, so it is never hovered)
//                          { none: true }       no time set
//                          { at }               the moment. A repeating reminder whose moment has
//                                               passed counts to its next occurrence: the very
//                                               call "Mark done" makes (reminders.js setDone:
//                                               nextOccurrence(dueAt, repeat, max(now, dueAt)))
//   countdownText(r, now)  the line: null (nothing), "No time set", "in 2d 3h", "in 2h 15m",
//                        "in 14 min", "in 40s" (the last minute counts down by the second),
//                        "due now", or "overdue 10 min" (the same units, counting up)
//   formatSpan(seconds)  "40s" (under a minute), "14 min", "2h 15m" / "2h", "2d 3h" / "2d"
// Future spans round the seconds up (a countdown never shows 0s before it is due), every longer
// unit rounds down (14 min 40 s is "14 min"); overdue spans round down.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./reminders-dates.js'));
  } else {
    root.XENI_REM_COUNTDOWN = factory(root.XENI_REM_DATES);
  }
})(typeof self !== 'undefined' ? self : this, function (dates) {
  function dueMoment(r) {
    if (!r) return null;
    const iso = r.snoozedUntil || r.dueAt;
    if (typeof iso !== 'string') return null;
    const time = Date.parse(iso);
    return Number.isFinite(time) ? time : null;
  }

  function targetOf(r, now) {
    if (!r) return null;
    const moment = dueMoment(r);
    if (moment === null) return { none: true };
    const repeating = r.repeat && r.repeat !== 'none' && typeof r.dueAt === 'string';
    if (repeating && moment <= now) {
      const base = Date.parse(r.dueAt);
      const next = Number.isFinite(base) ? dates.nextOccurrence(r.dueAt, r.repeat, Math.max(now, base)) : null;
      if (next) return { at: Date.parse(next) };
    }
    return { at: moment };
  }

  function formatSpan(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    if (s < 60) return `${s}s`;
    const minutes = Math.floor(s / 60);
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
      const rest = minutes % 60;
      return rest ? `${hours}h ${rest}m` : `${hours}h`;
    }
    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    return restHours ? `${days}d ${restHours}h` : `${days}d`;
  }

  function countdownText(r, now) {
    const target = targetOf(r, now);
    if (target === null) return null;
    if (target.none) return 'No time set';
    const diff = target.at - now;
    if (diff > 0) return `in ${formatSpan(Math.ceil(diff / 1000))}`;
    const ago = Math.floor(-diff / 1000);
    return ago < 1 ? 'due now' : `overdue ${formatSpan(ago)}`;
  }

  return Object.freeze({ dueMoment, targetOf, formatSpan, countdownText });
});
