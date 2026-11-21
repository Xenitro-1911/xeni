// Reminders in the collapsed notch (agent C; docs/reminders-contract.md).
//   - circle slide (circle.js 'reminders', last in the circle's wheel cycle): shown while any
//     reminder is unfinished: their count inside a full, solid light-blue glowing ring. The ring
//     is inside the item's own slide, so it is clipped to the circle, slides with it and never
//     paints over another item or the dots
//   - long island "next" slide (system.js setLongIslandNext; after media and the system line):
//     "Title · 15:30" for the soonest unfinished reminder due within NEXT_WINDOW_MS (another
//     day's: "Title · Tue 09:00"); none, no slide. A click opens the panel, the reminders view
//     and that reminder's editor (openFromNotch); the media halves never see it (show-system)
//   - alerts: onDue and onMissed ("N missed reminders") wait in a queue and show one at a time as a
//     long island prompt (system.js setLongIslandPrompt): a springy grow of the island (one CSS
//     animation), the title and Done / Snooze 10 min, and a loud ALARM (generated tones, below)
//     that lasts as long as the alert, ALERT_MS = 20 s. Reminders firing together (within
//     ALERT_GROUP_MS) are ONE combined alert with ONE alarm (their titles in one line, no buttons;
//     a click opens the reminders view); the bookkeeping, and every way an alert ends, is the pure
//     reminder-alert-core.js (tested). An alert ends, and its alarm with it, on a click on it
//     (one reminder: its editor opens; combined or missed: the reminders view), Done, Snooze, Esc
//     while it shows (only heard when Xeni already has the keyboard: the alert never asks for it,
//     so it never takes it from the app in use), the reminder being marked done elsewhere, or its
//     20 s; the reminder is left as it is. Their buttons take clicks through the prompt's pointer
//     rules (main's click-through follows the real cursor over the pill).
//     Held while the zip prompt has the island (until zip.js's xeni:island-free), while the panel
//     is open, while Xeni is moved or its notch is still settling, and paused (silenced, back to
//     the front of the queue, shown again quietly) if one of those starts mid-alert. Docked as the
//     small circle, Xeni visits the notch for them as the zip prompt does (zipVisitNotch,
//     whenNotchShown) and goes back once the queue is empty and the panel is closed
//     (zipLeaveNotch); a drag ends the visit (main)
// Loaded after reminder-alert-core.js, circle.js, system.js, zip.js and app.js (setCircleItem, setLongIslandNext,
// setLongIslandPrompt, longIsland, niMediaPart, stage, isExpanded, isCircle, startSettling,
// zipBusy, islandPromptHeld, whenNotchShown, reducedMotion).
//
// Timers: one timeout for when the next slide changes (a reminder entering the window or
// passing), the shown alert's ALERT_MS, and the short gap between two alerts. The alarm is
// scheduled on the audio clock (no timer or frame loop). Nothing polls.

window.XeniReminders.modules.notch = {
  init(ctx) {
    const { dates, api } = ctx;
    const model = window.XeniReminders.model;
    const NEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
    const NEXT_SLACK_MS = 50;
    const ALERT_MS = 20000; // an alert's time, and the alarm's
    const ALERT_GROUP_MS = 1500; // reminders firing within this of each other are one alert, one alarm
    const ALERT_GAP_MS = 350;
    // After the zip prompt frees the island: past its slide back (ZIP_SLIDE_MS) and its visual
    // check (ZIP_VISUAL_FIRST_CHECK_MS, 400 ms), so the two never overlap.
    const ISLAND_FREE_WAIT_MS = 450;
    const SNOOZE_MINUTES = 10;

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const two = (n) => String(n).padStart(2, '0');

    // --- The circle slide ------------------------------------------------------------------------

    // One full SVG ring (reminders-notch.css: solid #6fd3ff, 3 px, a blue glow) around the count of
    // unfinished reminders. No arc, no progress: shown at all, it is the whole circle.
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const RING_BOX = 22; // viewBox units = design px (the SVG is 22 px, centred in the 32 px circle)
    const RING_R = 9.5; // with the 3 px stroke the ring's outer edge is 11 px from the centre

    const circleItem = el('div', 'rem-notch-circle');
    const ring = document.createElementNS(SVG_NS, 'svg');
    ring.setAttribute('class', 'rem-notch-ring');
    ring.setAttribute('viewBox', `0 0 ${RING_BOX} ${RING_BOX}`);
    ring.setAttribute('aria-hidden', 'true');
    const ringCircle = document.createElementNS(SVG_NS, 'circle');
    ringCircle.setAttribute('cx', String(RING_BOX / 2));
    ringCircle.setAttribute('cy', String(RING_BOX / 2));
    ringCircle.setAttribute('r', String(RING_R));
    ringCircle.setAttribute('fill', 'none');
    ring.append(ringCircle);
    const circleCount = el('span', 'rem-notch-count');
    circleItem.append(ring, circleCount);

    // The count and the ring are the reminders that exist (src/shared/reminders-circle.js): a
    // finished one is deleted, so when the last one goes the slide, and its ring, go too.
    function renderCircle(list) {
      const state = window.XENI_REM_CIRCLE.circleState(list);
      if (!state.ring) {
        setCircleItem('reminders', null);
        return;
      }
      circleCount.textContent = state.label;
      circleCount.classList.toggle('wide', state.label.length > 2); // "99+"
      circleItem.setAttribute('aria-label', `${state.count} reminders`);
      // startedAt 0: a newer timer or shelf item is never pushed aside by an update here.
      setCircleItem('reminders', circleItem, 0);
    }

    // --- The long island's next slide -----------------------------------------------------------------

    const nextSlide = el('div', 'rem-notch-next');
    nextSlide.setAttribute('role', 'button');
    const nextText = el('span', 'rem-notch-next-text');
    nextSlide.append(nextText);
    let nextId = null;
    let nextTimer = null;

    function timeLabel(moment, now) {
      const date = new Date(moment);
      const clock = `${two(date.getHours())}:${two(date.getMinutes())}`;
      if (dates.isSameDay(date, now)) return clock;
      return `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${clock}`;
    }

    function renderNext(list, now) {
      clearTimeout(nextTimer);
      nextTimer = null;
      let next = null;
      let nextAt = Infinity;
      let enterAt = Infinity; // the soonest one beyond the window enters it then
      for (const r of list) {
        const moment = model.momentOf(r);
        if (!moment) continue;
        const at = Date.parse(moment);
        if (at <= now) continue;
        if (at - now <= NEXT_WINDOW_MS) {
          if (at < nextAt) {
            nextAt = at;
            next = r;
          }
        } else {
          enterAt = Math.min(enterAt, at - NEXT_WINDOW_MS);
        }
      }
      if (next) {
        nextId = next.id;
        nextText.textContent = `${next.title} · ${timeLabel(model.momentOf(next), now)}`;
        nextSlide.setAttribute('aria-label', nextText.textContent);
        setLongIslandNext(nextSlide);
      } else {
        nextId = null;
        setLongIslandNext(null);
      }
      // One timeout: when the shown one passes, the next one comes within the window, or (for
      // another day's) its day starts, so "Sun 09:00" becomes "09:00" at midnight.
      let dayStarts = Infinity;
      if (next) {
        const day = dates.parseKey(dates.toKey(nextAt));
        if (day && day.getTime() > now) dayStarts = day.getTime();
      }
      const wake = Math.min(nextAt, enterAt, dayStarts);
      if (Number.isFinite(wake)) nextTimer = setTimeout(refresh, Math.min(0x7fffffff, wake - now + NEXT_SLACK_MS));
    }

    nextSlide.addEventListener('click', (event) => {
      if (event.button !== 0 || !nextId) return;
      event.stopPropagation();
      api.openFromNotch(nextId);
    });

    // --- Data -------------------------------------------------------------------------------------------

    let refreshToken = 0;

    async function refresh() {
      const token = ++refreshToken;
      const list = await api.list().catch(() => null);
      if (token !== refreshToken || !Array.isArray(list)) return;
      const clean = list.filter(model.isReminder);
      const now = Date.now();
      renderCircle(clean);
      renderNext(clean, now);
      dropFinished(clean); // an alert for a reminder completed elsewhere ends, and its alarm
    }

    // --- The alert ---------------------------------------------------------------------------------------

    const alertEl = el('div', 'rem-notch-alert');
    const alertTitle = el('span', 'rem-notch-alert-title');
    const alertActions = el('span', 'rem-notch-alert-actions');
    const alertButton = (className, text) => {
      const node = el('button', `rem-notch-alert-btn ${className}`, text);
      node.type = 'button';
      node.tabIndex = -1; // never takes the keyboard
      node.addEventListener('mousedown', (event) => event.preventDefault());
      return node;
    };
    const alertDone = alertButton('rem-notch-done', 'Done');
    const alertSnooze = alertButton('rem-notch-snooze', `Snooze ${SNOOZE_MINUTES}m`);
    alertActions.append(alertDone, alertSnooze);
    alertEl.append(el('span', 'rem-notch-alert-dot'), alertTitle, alertActions);

    // What is queued and shown, and every way an alert ends, is the pure core
    // (reminder-alert-core.js, tested): this file shows what it says. One alert at a time, so one
    // alarm at a time.
    const core = window.XENI_REM_ALERT_CORE.createAlertCore({ groupMs: ALERT_GROUP_MS });
    let alertTimer = null; // the shown alert's ALERT_MS timer (exists only while one is up)
    let starting = false; // an alert is being checked before it shows
    let gapTimer = null;
    const visit = { going: false, here: false }; // a docked Xeni's trip to the notch

    // Something else has the island, or it can't be seen: alerts wait.
    function held() {
      return (
        (typeof zipBusy === 'function' && zipBusy()) ||
        islandPromptHeld ||
        (typeof settingsActive === 'function' && settingsActive()) || // the Settings panel (until xeni:island-free)
        isExpanded() ||
        stage.classList.contains('dragging') ||
        stage.classList.contains('notch-intro') ||
        document.documentElement.classList.contains('swapping') ||
        // Another prompt has the island, except the agents' permission card, which a reminder may
        // pre-empt (the card comes back after it: agents-notch.js)
        (longIsland.prompt !== null && longIsland.prompt !== alertEl && !longIsland.prompt.classList.contains('agents-card'))
      );
    }

    // A reminder fired: its own alert, or part of the one that fired with it (one combined alert,
    // one alarm).
    function enqueueDue(reminder) {
      const result = core.addDue(reminder, Date.now());
      if (result === 'merged-shown') renderShown();
      else if (result !== 'duplicate') {
        heldNotified = false; // a new item gets its own fallback
        pump();
      }
    }

    function enqueueMissed(count) {
      core.addMissed(count);
      heldNotified = false;
      pump();
    }

    // The fallback for an alert held back (the panel is open or locked, a prompt has the island):
    // after HELD_FALLBACK_MS a short chime and the mascot's wake-up say something is waiting; the
    // alert itself still shows (loud, as ever) once the island is free. One timer, armed only
    // when none runs (pump runs on every class change, so it is never re-armed there), and once
    // per queued item (heldNotified).
    const HELD_FALLBACK_MS = 10000;
    let heldTimer = null;
    let heldNotified = false;

    function clearHeldFallback() {
      clearTimeout(heldTimer);
      heldTimer = null;
    }

    function armHeldFallback() {
      if (heldTimer !== null || heldNotified) return;
      heldTimer = setTimeout(() => {
        heldTimer = null;
        if (!core.pending() || core.shown() || !held()) return;
        heldNotified = true;
        playHeldChime();
        wakeUp(); // app.js: a short yawn and blink where Xeni is
      }, HELD_FALLBACK_MS);
    }

    // Shows the next alert when it can; goes home after a visit once there is nothing left.
    function pump() {
      if (core.shown() || starting || gapTimer || visit.going) return;
      if (!core.pending()) {
        clearHeldFallback();
        heldNotified = false;
        if (visit.here && !isExpanded() && !stage.classList.contains('dragging')) leaveNotch();
        return;
      }
      if (held()) {
        armHeldFallback();
        return; // an event calls pump again (observers below)
      }
      if (isCircle()) {
        goToNotch();
        return;
      }
      showAlert(core.take());
    }

    async function goToNotch() {
      visit.going = true;
      startSettling();
      const arrived = await window.xeni.zipVisitNotch('reminders').catch(() => false);
      visit.going = false;
      visit.here = arrived === true;
      if (!visit.here) return; // couldn't go: the alerts wait for the next change
      await whenNotchShown();
      pump();
    }

    function leaveNotch() {
      visit.here = false;
      startSettling();
      window.xeni.zipLeaveNotch('reminders');
    }

    // The shown alert's words: one reminder (its title, with Done and Snooze), several (one line
    // naming them, no buttons: a click opens the reminders view), or the missed message.
    function renderShown() {
      const current = core.shown();
      if (!current) return;
      const { item } = current;
      const single = item.kind === 'due' && item.reminders.length === 1;
      if (item.kind === 'missed') {
        alertTitle.textContent = `${item.count} missed reminder${item.count === 1 ? '' : 's'}`;
      } else if (single) {
        alertTitle.textContent = item.reminders[0].title;
      } else {
        alertTitle.textContent = `${item.reminders.length} reminders · ${item.reminders.map((r) => r.title).join(' · ')}`;
      }
      alertEl.classList.toggle('missed', item.kind === 'missed');
      alertActions.hidden = !single;
    }

    async function showAlert(item) {
      if (item.kind === 'due') {
        // Completed or deleted meanwhile (from the list): left out; nothing left: skipped.
        starting = true;
        const list = await api.list().catch(() => null);
        starting = false;
        if (Array.isArray(list)) {
          item.reminders = item.reminders.map((r) => list.find((x) => x.id === r.id)).filter(Boolean);
        }
        if (!item.reminders.length) {
          pump();
          return;
        }
        if (core.shown() || held() || isCircle()) {
          core.putBack(item);
          pump();
          return;
        }
      }
      const { startSound } = core.show(item, Date.now());
      clearHeldFallback();
      heldNotified = false;
      renderShown();
      alertTimer = setTimeout(() => dismiss('timeout'), ALERT_MS);
      document.addEventListener('keydown', onAlertKey);
      setLongIslandPrompt(alertEl);
      niMediaPart.classList.remove('rem-liquid');
      void niMediaPart.offsetWidth; // restart the motion
      niMediaPart.classList.add('rem-liquid');
      // Once per alert, for ALERT_MS: one paused and shown again comes back quietly.
      if (startSound) startAlarm(ALERT_MS / 1000);
    }

    // The shown alert ends, for a reason (the core's stop reasons); its alarm always ends with it.
    function dismiss(reason) {
      afterStop(core.stop(reason));
    }

    function afterStop(result) {
      if (!result) return;
      // Ended without Done or Snooze (timeout, Esc, a click): a repeating reminder moves on (main
      // ignores one that does not repeat or has moved already).
      if (['timeout', 'esc', 'click'].includes(result.reason) && result.item.kind === 'due') {
        for (const r of result.item.reminders) api.alertEnded(r.id);
      }
      clearTimeout(alertTimer);
      alertTimer = null;
      stopAlarm();
      document.removeEventListener('keydown', onAlertKey);
      niMediaPart.classList.remove('rem-liquid');
      if (longIsland.prompt === alertEl) setLongIslandPrompt(null);
      clearTimeout(gapTimer);
      gapTimer = setTimeout(() => {
        gapTimer = null;
        pump();
      }, ALERT_GAP_MS);
    }

    // Esc while the alert is up ends it. The alert never takes the keyboard, so this only reaches
    // the page when Xeni has it for something else; the listener exists only while an alert is up.
    function onAlertKey(event) {
      if (event.key === 'Escape' && core.shown()) dismiss('esc');
    }

    // Reminders completed or deleted elsewhere end their alert, and the alarm with it (a one-time
    // one is gone from the list; a repeating one has moved to its next date); one of several is
    // taken out of the combined alert.
    function dropFinished(list) {
      const result = core.sync(list);
      if (result.ended) afterStop(result.ended);
      else if (result.changed) renderShown();
    }

    // An action on the shown alert (one reminder): the alert goes first.
    function act(reason, run) {
      const current = core.shown();
      if (!current || current.item.kind !== 'due' || current.item.reminders.length !== 1) return;
      const id = current.item.reminders[0].id;
      dismiss(reason);
      Promise.resolve(run(id)).catch(() => {});
    }

    alertDone.addEventListener('click', (event) => {
      event.stopPropagation();
      act('done', (id) => api.setDone(id, true));
    });
    alertSnooze.addEventListener('click', (event) => {
      event.stopPropagation();
      act('snooze', (id) => api.snooze(id, SNOOZE_MINUTES));
    });
    // The rest of the alert: a click ends it (and its alarm). One reminder: its editor opens; the
    // combined and the missed alerts: the reminders view.
    alertEl.addEventListener('click', (event) => {
      const current = core.shown();
      if (event.button !== 0 || !current) return;
      const { item } = current;
      dismiss('click');
      api.openFromNotch(item.kind === 'due' && item.reminders.length === 1 ? item.reminders[0].id : null);
    });

    // --- The alarm -----------------------------------------------------------------------------------------
    // Generated tones (Web Audio, no sound file): a rising A5 - E6 - A6 figure, each note a loud
    // triangle with a square of the same pitch under it for bite, repeated every ALARM_PERIOD_S for the
    // alert's whole time, all scheduled on the audio clock when the alert shows (no timer or
    // frame loop while it plays; stopAlarm cuts it off). This app's own level is at its
    // maximum: the master gain is 1 and the notes peak at 0.84 of full scale, with a limiter
    // (DynamicsCompressor) after them so the layers never clip. It does not touch the Windows
    // volume or any other app's (a web page can't). The timer and pomodoro beeps (timers.js,
    // their own 0.12 level and two soft sine notes) are unchanged. The audio context is suspended
    // again once nothing plays.
    const ALARM_PERIOD_S = 1.25;
    const ALARM_NOTE_S = 0.24;
    const ALARM_NOTES = [[880, 0], [1318.5, 0.16], [1760, 0.32]];
    const ALARM_FADE_S = 0.04; // a stop fades out over this, so it never clicks
    let alarmContext = null;
    let alarm = null; // { context, master, limiter, voices: [oscillator, ...], ended }

    function startAlarm(seconds) {
      stopAlarm();
      try {
        if (!alarmContext) alarmContext = new AudioContext();
        const context = alarmContext;
        context.resume().catch(() => {});
        const master = context.createGain();
        master.gain.value = 1; // the app's own level: the maximum
        const limiter = context.createDynamicsCompressor();
        limiter.threshold.value = -2;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.002;
        limiter.release.value = 0.12;
        master.connect(limiter);
        limiter.connect(context.destination);
        const instance = { context, master, limiter, voices: [], ended: 0 };
        const start = context.currentTime + 0.05;
        const repeats = Math.max(1, Math.floor(seconds / ALARM_PERIOD_S));
        const voice = (type, frequency, at, peak) => {
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          oscillator.type = type;
          oscillator.frequency.value = frequency;
          gain.gain.setValueAtTime(0.0001, at);
          gain.gain.exponentialRampToValueAtTime(peak, at + 0.012);
          gain.gain.exponentialRampToValueAtTime(0.0001, at + ALARM_NOTE_S);
          oscillator.connect(gain);
          gain.connect(master);
          oscillator.start(at);
          oscillator.stop(at + ALARM_NOTE_S + 0.02);
          oscillator.onended = () => {
            try {
              oscillator.disconnect();
              gain.disconnect();
            } catch {
              // Already disconnected.
            }
            if (++instance.ended === instance.voices.length) endAlarm(instance);
          };
          instance.voices.push(oscillator);
        };
        for (let repeat = 0; repeat < repeats; repeat++) {
          for (const [frequency, offset] of ALARM_NOTES) {
            const at = start + repeat * ALARM_PERIOD_S + offset;
            voice('triangle', frequency, at, 0.62);
            voice('square', frequency, at, 0.22);
          }
        }
        alarm = instance;
      } catch {
        // No audio: the alert still shows.
      }
    }

    // Everything it scheduled has played (or been cut off): its nodes go, the context rests.
    function endAlarm(instance) {
      try {
        instance.master.disconnect();
        instance.limiter.disconnect();
      } catch {
        // Already disconnected.
      }
      if (alarm === instance) alarm = null;
      if (!alarm && alarmContext) alarmContext.suspend().catch(() => {});
    }

    // The held-alert chime: three soft notes, far quieter than the alarm, on the alarm's context.
    // It never touches `alarm`, so a real alert starting or stopping is unaffected.
    function playHeldChime() {
      try {
        if (!alarmContext) alarmContext = new AudioContext();
        const context = alarmContext;
        context.resume().catch(() => {});
        const start = context.currentTime + 0.05;
        let ended = 0;
        const notes = [[880, 0], [1318.5, 0.18], [1760, 0.36]];
        for (const [frequency, offset] of notes) {
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          const at = start + offset;
          oscillator.type = 'sine';
          oscillator.frequency.value = frequency;
          gain.gain.setValueAtTime(0.0001, at);
          gain.gain.exponentialRampToValueAtTime(0.25, at + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.3);
          oscillator.connect(gain).connect(context.destination);
          oscillator.start(at);
          oscillator.stop(at + 0.32);
          oscillator.onended = () => {
            try {
              oscillator.disconnect();
              gain.disconnect();
            } catch {
              // Already disconnected.
            }
            if (++ended === notes.length && !alarm) context.suspend().catch(() => {});
          };
        }
      } catch {
        // No audio: the mascot's wake-up still shows it.
      }
    }

    // Cuts the alarm off now (a short fade, then every pending note is stopped on the audio clock).
    function stopAlarm() {
      const instance = alarm;
      if (!instance) return;
      alarm = null;
      try {
        const now = instance.context.currentTime;
        instance.master.gain.cancelScheduledValues(now);
        instance.master.gain.setTargetAtTime(0, now, ALARM_FADE_S / 4);
        for (const oscillator of instance.voices) {
          try {
            oscillator.stop(now + ALARM_FADE_S);
          } catch {
            // Already stopped.
          }
        }
      } catch {
        endAlarm(instance);
      }
    }

    // --- Watching what holds alerts ---------------------------------------------------------------------
    // Stage classes (expand, collapse, drag, notch or circle, the intro) and the slot's (another
    // prompt taking the island): an alert that can't be seen any more is paused; anything that
    // may free the island tries the queue again.

    function onIslandChange() {
      // A drag ends a visit (main forgets it): there is no way back to take.
      if (stage.classList.contains('dragging')) visit.here = false;
      if (core.shown() && (held() || isCircle() || longIsland.prompt !== alertEl)) dismiss('paused');
      else pump();
    }

    new MutationObserver(onIslandChange).observe(stage, { attributes: true, attributeFilter: ['class'] });
    new MutationObserver(onIslandChange).observe(niMediaPart, { attributes: true, attributeFilter: ['class'] });
    new MutationObserver(onIslandChange).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('xeni:island-free', () => {
      clearTimeout(gapTimer);
      gapTimer = setTimeout(() => {
        gapTimer = null;
        pump();
      }, ISLAND_FREE_WAIT_MS);
    });

    // For the Settings menu item (app.js): an alert is up, or about to be.
    window.XeniReminders.alertShowing = () => Boolean(core.shown() || starting);

    // --- Events from main ----------------------------------------------------------------------------------

    api.onChanged(refresh);
    api.onDue((reminder) => {
      refresh();
      if (model.isReminder(reminder)) enqueueDue(reminder);
    });
    api.onMissed((missed) => {
      const count = missed && Number.isInteger(missed.count) ? missed.count : 0;
      if (count > 0) enqueueMissed(count);
    });
    refresh();
  },
};
