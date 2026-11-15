// Reminders in the collapsed notch (agent C; docs/reminders-contract.md).
//   - circle slide (circle.js 'reminders', last in the circle's wheel cycle): shown while any
//     reminder is unfinished. The unfinished count, over a ring that fills white to blue by
//     today's progress: done today / (done today + unfinished due today or overdue); with
//     nothing due today a faint thin ring. The ring is inside the item's own slide, so it is
//     clipped to the circle, slides with it and never paints over another item or the dots
//   - long island "next" slide (system.js setLongIslandNext; after media and the system line):
//     "Title · 15:30" for the soonest unfinished reminder due within NEXT_WINDOW_MS (another
//     day's: "Title · Tue 09:00"); none, no slide. A click opens the panel, the reminders view
//     and that reminder's editor (openFromNotch); the media halves never see it (show-system)
//   - alerts: onDue (one per reminder) and onMissed ("N missed reminders") wait in a queue and
//     show one at a time as a long island prompt (system.js setLongIslandPrompt): a springy
//     grow of the island (one CSS animation), the title and Done / Snooze 10 min (a missed
//     message opens the reminders view when clicked), and a short soft chime (three rising
//     triangle notes, unlike the timer's two sine notes). Each goes after ALERT_MS, leaving the
//     reminder as it is. They never ask for the keyboard; their buttons take clicks through the
//     prompt's pointer rules (main's click-through follows the real cursor over the pill).
//     Held while the zip prompt has the island (until zip.js's xeni:island-free), while the panel
//     is open, while Xeni is moved or its notch is still settling, and paused (back to the front
//     of the queue) if one of those starts mid-alert. Docked as the small circle, Xeni visits the
//     notch for them as the zip prompt does (zipVisitNotch, whenNotchShown) and goes back once
//     the queue is empty and the panel is closed (zipLeaveNotch); a drag ends the visit (main)
// Loaded after circle.js, system.js, zip.js and app.js (setCircleItem, setLongIslandNext,
// setLongIslandPrompt, longIsland, niMediaPart, stage, isExpanded, isCircle, startSettling,
// zipBusy, islandPromptHeld, whenNotchShown, reducedMotion).
//
// Timers: one timeout for when the next slide changes (a reminder entering the window or
// passing), the shown alert's ALERT_MS, and the short gap between two alerts. Nothing polls.

window.XeniReminders.modules.notch = {
  init(ctx) {
    const { dates, api } = ctx;
    const model = window.XeniReminders.model;
    const NEXT_WINDOW_MS = 24 * 60 * 60 * 1000;
    const NEXT_SLACK_MS = 50;
    const ALERT_MS = 12000;
    const ALERT_GAP_MS = 350;
    // After the zip prompt frees the island: past its slide back (ZIP_SLIDE_MS) and its visual
    // check (ZIP_VISUAL_FIRST_CHECK_MS, 400 ms), so the two never overlap.
    const ISLAND_FREE_WAIT_MS = 450;
    const SNOOZE_MINUTES = 10;
    const MAX_COUNT_SHOWN = 99;

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const two = (n) => String(n).padStart(2, '0');

    // --- The circle slide ------------------------------------------------------------------------

    // Two SVG rings over each other (reminders-notch.css): the faint track, and the arc (one solid
    // light-blue stroke from 12 o'clock, clockwise, its length set by stroke-dashoffset; its glow
    // is a drop-shadow on its own SVG, so the track never glows). Then the count.
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const RING_BOX = 22; // viewBox units = design px (the SVG is 22 px, centred in the 32 px circle)
    const RING_R = 9.5; // with the 3 px stroke the ring's outer edge is 11 px from the centre
    const RING_LENGTH = 2 * Math.PI * RING_R;

    function ringSvg(className) {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('class', className);
      svg.setAttribute('viewBox', `0 0 ${RING_BOX} ${RING_BOX}`);
      svg.setAttribute('aria-hidden', 'true');
      const circle = document.createElementNS(SVG_NS, 'circle');
      circle.setAttribute('cx', String(RING_BOX / 2));
      circle.setAttribute('cy', String(RING_BOX / 2));
      circle.setAttribute('r', String(RING_R));
      circle.setAttribute('fill', 'none');
      svg.append(circle);
      return { svg, circle };
    }

    const circleItem = el('div', 'rem-notch-circle');
    const circleTrack = ringSvg('rem-notch-track');
    const circleArc = ringSvg('rem-notch-arc');
    circleArc.circle.setAttribute('transform', `rotate(-90 ${RING_BOX / 2} ${RING_BOX / 2})`);
    circleArc.circle.setAttribute('stroke-dasharray', RING_LENGTH.toFixed(2));
    circleArc.circle.style.strokeDashoffset = RING_LENGTH.toFixed(2); // empty until the first value
    const circleCount = el('span', 'rem-notch-count');
    circleItem.append(circleTrack.svg, circleArc.svg, circleCount);

    function renderCircle(list, now) {
      const unfinished = list.filter((r) => !r.done);
      if (!unfinished.length) {
        setCircleItem('reminders', null);
        return;
      }
      const today = dates.toKey(now);
      const tomorrow = dates.addDays(dates.parseKey(today), 1).getTime();
      const doneToday = list.filter((r) => r.done && r.doneAt && dates.toKey(r.doneAt) === today).length;
      const dueToday = unfinished.filter((r) => {
        const moment = model.momentOf(r);
        return moment && Date.parse(moment) < tomorrow;
      }).length;
      const total = doneToday + dueToday;
      circleItem.classList.toggle('idle', total === 0);
      // The arc's length; the change animates (stroke-dashoffset transition, 300 ms).
      const progress = total ? doneToday / total : 0;
      circleArc.circle.style.strokeDashoffset = (RING_LENGTH * (1 - progress)).toFixed(2);
      circleCount.textContent = unfinished.length > MAX_COUNT_SHOWN ? `${MAX_COUNT_SHOWN}+` : String(unfinished.length);
      circleCount.classList.toggle('wide', circleCount.textContent.length > 2); // "99+"
      circleItem.setAttribute('aria-label', `${unfinished.length} unfinished reminders`);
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
      renderCircle(clean, now);
      renderNext(clean, now);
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

    const queue = []; // { kind: 'due', reminder } | { kind: 'missed', count }
    let shown = null; // { item, timer } while an alert is up
    let starting = false; // an alert is being checked before it shows
    let gapTimer = null;
    const visit = { going: false, here: false }; // a docked Xeni's trip to the notch

    // Something else has the island, or it can't be seen: alerts wait.
    function held() {
      return (
        (typeof zipBusy === 'function' && zipBusy()) ||
        islandPromptHeld ||
        isExpanded() ||
        stage.classList.contains('dragging') ||
        stage.classList.contains('notch-intro') ||
        document.documentElement.classList.contains('swapping') ||
        (longIsland.prompt !== null && longIsland.prompt !== alertEl)
      );
    }

    function enqueue(item) {
      if (item.kind === 'due') {
        const id = item.reminder.id;
        if (shown && shown.item.kind === 'due' && shown.item.reminder.id === id) return;
        const at = queue.findIndex((queued) => queued.kind === 'due' && queued.reminder.id === id);
        if (at >= 0) queue.splice(at, 1);
      }
      queue.push(item);
      pump();
    }

    // Shows the next alert when it can; goes home after a visit once there is nothing left.
    function pump() {
      if (shown || starting || gapTimer || visit.going) return;
      if (!queue.length) {
        if (visit.here && !isExpanded() && !stage.classList.contains('dragging')) leaveNotch();
        return;
      }
      if (held()) return; // an event calls pump again (observers below)
      if (isCircle()) {
        goToNotch();
        return;
      }
      showAlert(queue.shift());
    }

    async function goToNotch() {
      visit.going = true;
      startSettling();
      const arrived = await window.xeni.zipVisitNotch().catch(() => false);
      visit.going = false;
      visit.here = arrived === true;
      if (!visit.here) return; // couldn't go: the alerts wait for the next change
      await whenNotchShown();
      pump();
    }

    function leaveNotch() {
      visit.here = false;
      startSettling();
      window.xeni.zipLeaveNotch();
    }

    async function showAlert(item) {
      if (item.kind === 'due') {
        // Done or gone meanwhile (marked from the list, another alert): skipped.
        starting = true;
        const list = await api.list().catch(() => null);
        starting = false;
        const now = Array.isArray(list) ? list.find((r) => r.id === item.reminder.id) : item.reminder;
        if (!now || now.done) {
          pump();
          return;
        }
        item = { kind: 'due', reminder: now, chimed: item.chimed };
        if (shown || held() || isCircle()) {
          queue.unshift(item);
          pump();
          return;
        }
      }
      const due = item.kind === 'due';
      alertTitle.textContent = due ? item.reminder.title : `${item.count} missed reminder${item.count === 1 ? '' : 's'}`;
      alertEl.classList.toggle('missed', !due);
      alertActions.hidden = !due;
      shown = { item, timer: setTimeout(() => dismiss(false), ALERT_MS) };
      setLongIslandPrompt(alertEl);
      niMediaPart.classList.remove('rem-liquid');
      void niMediaPart.offsetWidth; // restart the motion
      niMediaPart.classList.add('rem-liquid');
      // Once per alert: one paused and shown again comes back quietly.
      if (!item.chimed) playChime();
      item.chimed = true;
    }

    // The alert goes. again: it comes back first in the queue (paused, not dismissed).
    function dismiss(again) {
      if (!shown) return;
      const { item, timer } = shown;
      clearTimeout(timer);
      shown = null;
      if (again) queue.unshift(item);
      niMediaPart.classList.remove('rem-liquid');
      if (longIsland.prompt === alertEl) setLongIslandPrompt(null);
      clearTimeout(gapTimer);
      gapTimer = setTimeout(() => {
        gapTimer = null;
        pump();
      }, ALERT_GAP_MS);
    }

    // An action on the shown alert: the alert goes first.
    function act(run) {
      if (!shown || shown.item.kind !== 'due') return;
      const id = shown.item.reminder.id;
      dismiss(false);
      Promise.resolve(run(id)).catch(() => {});
    }

    alertDone.addEventListener('click', (event) => {
      event.stopPropagation();
      act((id) => api.setDone(id, true));
    });
    alertSnooze.addEventListener('click', (event) => {
      event.stopPropagation();
      act((id) => api.snooze(id, SNOOZE_MINUTES));
    });
    // The rest of the alert: a missed message opens the reminders view; a reminder its editor.
    alertEl.addEventListener('click', (event) => {
      if (event.button !== 0 || !shown) return;
      const { item } = shown;
      dismiss(false);
      api.openFromNotch(item.kind === 'due' ? item.reminder.id : null);
    });

    // --- The chime ---------------------------------------------------------------------------------------
    // Three short rising triangle notes (C6, E6, G6), quieter than the timer's two sine notes. The
    // audio context is suspended again once they have played.

    let chimeContext = null;
    let chimeVoices = 0;

    function playChime() {
      try {
        if (!chimeContext) chimeContext = new AudioContext();
        chimeContext.resume().catch(() => {});
        const start = chimeContext.currentTime + 0.03;
        for (const [frequency, offset] of [[1046.5, 0], [1318.5, 0.09], [1568, 0.18]]) {
          const oscillator = chimeContext.createOscillator();
          const gain = chimeContext.createGain();
          oscillator.type = 'triangle';
          oscillator.frequency.value = frequency;
          const at = start + offset;
          gain.gain.setValueAtTime(0.0001, at);
          gain.gain.exponentialRampToValueAtTime(0.07, at + 0.012);
          gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.34);
          oscillator.connect(gain).connect(chimeContext.destination);
          oscillator.start(at);
          oscillator.stop(at + 0.36);
          chimeVoices++;
          oscillator.onended = () => {
            try {
              oscillator.disconnect();
              gain.disconnect();
            } catch {
              // Already disconnected.
            }
            chimeVoices--;
            if (!chimeVoices && chimeContext) chimeContext.suspend().catch(() => {});
          };
        }
      } catch {
        // No audio: the alert still shows.
      }
    }

    // --- Watching what holds alerts ---------------------------------------------------------------------
    // Stage classes (expand, collapse, drag, notch or circle, the intro) and the slot's (another
    // prompt taking the island): an alert that can't be seen any more is paused; anything that
    // may free the island tries the queue again.

    function onIslandChange() {
      // A drag ends a visit (main forgets it): there is no way back to take.
      if (stage.classList.contains('dragging')) visit.here = false;
      if (shown && (held() || isCircle() || longIsland.prompt !== alertEl)) dismiss(true);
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

    // --- Events from main ----------------------------------------------------------------------------------

    api.onChanged(refresh);
    api.onDue((reminder) => {
      refresh();
      if (model.isReminder(reminder)) enqueue({ kind: 'due', reminder });
    });
    api.onMissed((missed) => {
      const count = missed && Number.isInteger(missed.count) ? missed.count : 0;
      if (count > 0) enqueue({ kind: 'missed', count });
    });
    refresh();
  },
};
