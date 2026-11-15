// Reminders: shared read-only helpers over the reminders list() returns (foundation), so the
// list, the calendar and the notch agree on what a reminder's state is. Pure; no state.
//   window.XeniReminders.model.momentOf(r)        the due moment (snoozedUntil, else dueAt) of
//                                                 an undone reminder, as an ISO string, or null
//   window.XeniReminders.model.statusOf(r, now?)  'done' | 'overdue' | 'pending' | 'undated'
//   window.XeniReminders.model.dayKeyOf(r)        the local "YYYY-MM-DD" of dueAt, or null
//   window.XeniReminders.model.isReminder(r)      the shape list() promises (defensive)
//   window.XeniReminders.model.occurrenceStatus(r, at, now?)  the state of one occurrence
//                                                 (dates.occurrencesInRange) of r
// Loaded right after bus.js.

(function () {
  const root = window.XeniReminders;
  const { dates } = root;

  const isIso = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));

  function isReminder(r) {
    return Boolean(
      r &&
        typeof r === 'object' &&
        typeof r.id === 'string' &&
        typeof r.title === 'string' &&
        (r.dueAt === null || isIso(r.dueAt)) &&
        (r.snoozedUntil === null || isIso(r.snoozedUntil)) &&
        typeof r.done === 'boolean' &&
        dates.REPEATS.includes(r.repeat),
    );
  }

  function momentOf(r) {
    if (r.done) return null;
    return r.snoozedUntil || r.dueAt || null;
  }

  function statusOf(r, now = Date.now()) {
    if (r.done) return 'done';
    const moment = momentOf(r);
    if (!moment) return 'undated';
    return Date.parse(moment) <= now ? 'overdue' : 'pending';
  }

  function dayKeyOf(r) {
    return r.dueAt ? dates.toKey(r.dueAt) : null;
  }

  // The state of one occurrence (dates.occurrencesInRange: { key, at }). The stored one (at ===
  // dueAt) is the reminder's own state; a later one of a repeating series is overdue once its
  // moment has passed while the series is still undone, else pending.
  function occurrenceStatus(r, at, now = Date.now()) {
    if (at === r.dueAt) return statusOf(r, now);
    if (r.done) return 'done';
    return Date.parse(at) <= now ? 'overdue' : 'pending';
  }

  root.model = Object.freeze({ isReminder, momentOf, statusOf, dayKeyOf, occurrenceStatus });
})();
