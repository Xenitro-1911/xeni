// Reminders in the notch: the bookkeeping of the alert, apart from the page (agent C;
// docs/reminders-contract.md). Pure: no DOM, no timers, no audio; time comes in as an argument.
// Loaded by the page (<script>, as window.XENI_REM_ALERT_CORE) and by plain node for its test
// (require). reminders-notch.js owns the page side: the alert's element, its 20 s timer, the
// sound, the island and the keys; it asks this what to do.
//
// Items: { kind: 'due', reminders: [reminder, ...], queuedAt, chimed } (one reminder: its own
// alert with Done and Snooze; several: ONE combined alert) | { kind: 'missed', count, chimed }.
//
// Grouping: reminders that fire together become one alert and one sound. A reminder due within
// groupMs of the alert being shown, or of an alert still waiting to be shown, joins it (the shown
// alert's text changes, its sound and its timer carry on); otherwise it is a new alert. A
// reminder already in an alert (or waiting) is not added twice.
// Sound: an item starts its sound once, the first time it is shown (show() says startSound); an
// alert shown again after a pause comes back quietly; and whatever ends the shown alert ends its
// sound (every stop() says stopSound), so two sounds never overlap: alerts are shown one at a
// time.
// Stop reasons (stop(reason)): 'timeout' (its time ran out), 'click' (a click on the alert),
// 'done' (its Done button), 'snooze', 'esc' (Esc while it shows), 'reminder-done' (completed or
// deleted elsewhere, a repeating one moved on: reminderDone, sync), 'paused' (something took the island: it goes back to the front of
// the queue and is shown again, quietly, later).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_REM_ALERT_CORE = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const REASONS = Object.freeze(['timeout', 'click', 'done', 'snooze', 'esc', 'reminder-done', 'paused']);

  function createAlertCore({ groupMs = 1500 } = {}) {
    const queue = [];
    let shown = null; // { item, shownAt }

    const hasId = (item, id) => item.kind === 'due' && item.reminders.some((r) => r.id === id);

    return {
      groupMs,
      queue,
      shown: () => shown,
      pending: () => queue.length,

      // A reminder fired. Returns 'duplicate' | 'merged-shown' | 'merged-queued' | 'queued'.
      addDue(reminder, now) {
        if (shown && hasId(shown.item, reminder.id)) return 'duplicate';
        if (queue.some((item) => hasId(item, reminder.id))) return 'duplicate';
        if (shown && shown.item.kind === 'due' && now - shown.shownAt <= groupMs) {
          shown.item.reminders.push(reminder);
          return 'merged-shown';
        }
        const last = queue[queue.length - 1];
        if (last && last.kind === 'due' && now - last.queuedAt <= groupMs) {
          last.reminders.push(reminder);
          return 'merged-queued';
        }
        queue.push({ kind: 'due', reminders: [reminder], queuedAt: now, chimed: false });
        return 'queued';
      },

      addMissed(count) {
        queue.push({ kind: 'missed', count, chimed: false });
      },

      // The next item to show (taken out of the queue), or null.
      take() {
        return queue.shift() || null;
      },

      // It could not be shown after all (the island is busy): back to the front.
      putBack(item) {
        queue.unshift(item);
      },

      // The item is on screen now. startSound: its sound starts (the first time only).
      show(item, now) {
        shown = { item, shownAt: now };
        const startSound = !item.chimed;
        item.chimed = true;
        return { startSound };
      },

      // The shown alert ends, for a reason (REASONS). Always stops its sound. null if none shown.
      stop(reason) {
        if (!shown) return null;
        const { item } = shown;
        shown = null;
        const requeue = reason === 'paused';
        if (requeue) queue.unshift(item);
        return { item, reason, stopSound: true, requeue };
      },

      // A reminder was marked done (or deleted) elsewhere. Returns what changed: { ended: true }
      // when it was the shown alert's only reminder (the alert and its sound end: stop result),
      // { changed: true } when the shown alert lost one of several (its text changes; sound and
      // timer carry on), {} otherwise. Waiting items lose it quietly.
      reminderDone(id) {
        for (let at = queue.length - 1; at >= 0; at--) {
          const item = queue[at];
          if (!hasId(item, id)) continue;
          item.reminders = item.reminders.filter((r) => r.id !== id);
          if (!item.reminders.length) queue.splice(at, 1);
        }
        if (!shown || !hasId(shown.item, id)) return {};
        shown.item.reminders = shown.item.reminders.filter((r) => r.id !== id);
        if (shown.item.reminders.length) return { changed: true };
        return { ended: this.stop('reminder-done') };
      },

      // The list as it is now: reminders in an alert (shown or waiting) that are gone from it
      // (completed and deleted, or deleted) or that moved to another time (a repeating one
      // completed: its next date) leave their alert, as reminderDone does. { ended, changed }.
      sync(list) {
        const byId = new Map(list.map((r) => [r.id, r]));
        const finished = (r) => {
          const now = byId.get(r.id);
          return !now || (typeof r.dueAt === 'string' && now.dueAt !== r.dueAt);
        };
        const ids = new Set();
        if (shown && shown.item.kind === 'due') for (const r of shown.item.reminders) if (finished(r)) ids.add(r.id);
        for (const item of queue) if (item.kind === 'due') for (const r of item.reminders) if (finished(r)) ids.add(r.id);
        const out = { ended: null, changed: false };
        for (const id of ids) {
          const result = this.reminderDone(id);
          if (result.ended) out.ended = result.ended;
          else if (result.changed) out.changed = true;
        }
        return out;
      },

      // Forget everything (Xeni closing).
      clear() {
        queue.length = 0;
        shown = null;
      },
    };
  }

  return Object.freeze({ createAlertCore, REASONS });
});
