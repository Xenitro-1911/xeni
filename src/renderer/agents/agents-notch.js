// Xeni Agents in the page, part 4: the notch. Two things on the long island (the media slot).
//
// 1. The sessions page: a slide of the long island's wheel cycle after the system line (order:
//    media, system, sessions, then the next reminder), present only while at least one session
//    exists, never switched to by itself. One slot per session: state dot, agent initial, project
//    name, tool or summary (ellipsis) and the time in that state; at most 4 slots, then "+N".
//    Same slide and position dots as the other pages (system.js setLongIslandSessions). The times
//    update once a second only while the page is the one shown.
//
// 2. The permission alarm (a request of kind permission or question in the snapshot):
//    - normal: the docked mascot travels to the notch (the zip name prompt's trip: zipVisitNotch,
//      back with zipLeaveNotch) and the long island shows a card: agent glyph, profile name,
//      project, tool and the one-line summary, with Allow and Deny in liquid glass. Several
//      requests queue: the oldest is shown, with "1 of N". A click calls agents:resolve; the card
//      takes no keyboard focus. A request that disappears from the snapshot (answered in the
//      terminal, cancelled) leaves the card at once. Nothing times out. When the queue is empty the
//      card slides away (back to the page it covered) and the mascot goes back
//    - pink zip mode: no trip and no card. The long island shakes once (about 400 ms) with a brief
//      red glow (about 600 ms), at most once every 5 seconds, when a request arrives; the request
//      waits and the light stays red. Leaving zip mode runs the normal alarm. The sessions page
//      shows the card in place in the slot of the oldest request's session
//    - held while the zip name prompt, a snippet prompt, the Settings panel, a reminder alert or the
//      open panel has the island (the reminder alert's own rules: held(), xeni:island-free,
//      the same watched classes); the light is red meanwhile
//    - a question shows its text and options as plain text; with answerable true (and up to 3
//      options) the options are buttons calling agents:answer, else "Answer in the terminal"
//      (with a small close to put the card away; the light stays red)
//    - attention without a request (an error, or a permission seen only by notification): the light
//      is red, the slot says "Needs permission", "Question" or "Error", and the long island glows
//      red once when the session enters attention (no trip, no card)
// Everything from an agent is text: textContent only.
//
// Loaded after agents-store.js, system.js, zip.js, app.js and the reminders files (stage, niMediaPart,
// mascot, longIsland, setLongIslandSessions, setLongIslandPrompt, isExpanded, isCircle,
// startSettling, whenNotchShown, zipModeOn, zipBusy, islandPromptHeld, settingsActive,
// snippetPromptActive, keyboardHolders). Observers, listeners and timers exist only while a session
// exists.

(function () {
  const A = window.XeniAgents;
  const { el } = A;
  const MAX_SLOTS = 4;
  const TICK_MS = 1000;
  const SHAKE_MIN_GAP_MS = 5000; // at most one shake this often
  const ISLAND_FREE_WAIT_MS = 450; // past the zip prompt's slide back and its visual check
  const LEAVE_WAIT_MS = 350; // the card's slide away, before the mascot goes back
  const RETRY_MS = 2000; // a trip that could not start is tried again after this
  const MAX_CARD_OPTIONS = 3;
  const INITIALS = { claude: 'C', codex: 'X' };

  // --- State ------------------------------------------------------------------------------------------

  const watch = { on: false, observers: [], tickTimer: null, gapTimer: null, leaveTimer: null, retryTimer: null };
  const alarm = {
    cardShown: false,
    cardSig: '',
    visit: { going: false, here: false },
    resolving: A.requestState.resolving, // requests whose button was pressed and whose answer is on its way (shared with the panel's cards)
    unanswerable: A.requestState.unanswerable, // questions main refused to answer ("answering is not proven"): the terminal (shared)
    ignored: new Set(), // requests answered here or put away (until they leave the snapshot)
    seen: new Set(), // requests the shake has already announced
    lastShakeAt: -Infinity,
  };

  // --- Text helpers -----------------------------------------------------------------------------------

  function detailOf(session) {
    if (session.state === 'attention') {
      return session.attentionKind === 'permission' ? 'Needs permission' : session.attentionKind === 'question' ? 'Question' : 'Error';
    }
    const detail = [session.tool, session.summary].filter(Boolean).join(' · ');
    return detail || (session.state === 'done' ? 'Done' : 'Working');
  }

  const profileName = (request) => (A.profileOf(request.profileId) || { name: A.AGENT_STYLE[request.agent].label }).name;
  const sessionOf = (id) => A.store.snapshot.sessions.find((s) => s.sessionId === id) || null;
  const projectOf = (request) => (sessionOf(request.sessionId) || { project: '' }).project;

  // The requests the alarm shows, oldest first: not answered here, not put away.
  function queue() {
    const all = A.core.alarmQueue(A.store.snapshot.pending);
    const ids = new Set(all.map((r) => r.requestId));
    for (const id of [...alarm.ignored]) if (!ids.has(id)) alarm.ignored.delete(id);
    for (const id of [...alarm.resolving]) if (!ids.has(id)) alarm.resolving.delete(id);
    for (const id of [...alarm.seen]) if (!ids.has(id)) alarm.seen.delete(id);
    for (const id of [...alarm.unanswerable]) if (!ids.has(id)) alarm.unanswerable.delete(id);
    // (answered in the panel's cards: not shown again here)
    return all.filter((r) => !alarm.ignored.has(r.requestId) && !A.requestState.handled.has(r.requestId));
  }

  // --- Buttons (shared by the card and the in-place slot) ------------------------------------------------

  const { glassButton, giveFocusBack } = A; // agents-store.js (also used by the panel's cards)

  // Options as buttons: the agent allows answering, the options fit, and main has not refused.
  const answerableHere = (request) =>
    request.kind === 'question' && request.answerable && !alarm.unanswerable.has(request.requestId) && Boolean(request.options) && request.options.length > 0 && request.options.length <= MAX_CARD_OPTIONS;

  function answerWith(request, run, buttons) {
    if (alarm.resolving.has(request.requestId)) return;
    alarm.resolving.add(request.requestId);
    for (const button of buttons) button.disabled = true;
    giveFocusBack();
    let promise;
    try {
      promise = Promise.resolve(run());
    } catch {
      promise = Promise.resolve(null);
    }
    promise
      .catch(() => null)
      .then((result) => {
        if (result && result.ok === true) {
          alarm.ignored.add(request.requestId); // the next one shows without waiting for the snapshot
        } else {
          alarm.resolving.delete(request.requestId);
          // Answering refused: this question is for the terminal (no silent buttons that do nothing).
          if (request.kind === 'question') alarm.unanswerable.add(request.requestId);
        }
        onChange();
      });
  }

  // The request's buttons: Allow and Deny, or the options of an answerable question.
  function requestActions(request) {
    const box = el('span', 'agents-actions-box');
    const busy = alarm.resolving.has(request.requestId);
    const buttons = [];
    const add = (button) => {
      button.disabled = busy;
      buttons.push(button);
      box.append(button);
    };
    if (request.kind === 'permission') {
      const allow = glassButton('Allow', 'allow');
      const deny = glassButton('Deny', 'deny');
      // The text shown was cut: what is being allowed can't be seen in full, so it is not allowed
      // from here (Deny stays).
      if (request.truncated) box.append(el('span', 'agents-terminal', 'Answer in the terminal'));
      allow.addEventListener('click', (event) => {
        event.stopPropagation();
        answerWith(request, () => window.xeni.agents.resolve({ requestId: request.requestId, decision: 'allow' }), buttons);
      });
      deny.addEventListener('click', (event) => {
        event.stopPropagation();
        answerWith(request, () => window.xeni.agents.resolve({ requestId: request.requestId, decision: 'deny' }), buttons);
      });
      add(allow);
      add(deny);
      if (request.truncated) allow.disabled = true;
    } else if (answerableHere(request)) {
      for (const option of request.options) {
        const choice = glassButton(option, 'option');
        choice.addEventListener('click', (event) => {
          event.stopPropagation();
          answerWith(request, () => window.xeni.agents.answer({ requestId: request.requestId, option }), buttons);
        });
        add(choice);
      }
    } else {
      box.append(el('span', 'agents-terminal', 'Answer in the terminal'));
    }
    return box;
  }

  // A permission's line: the tool and what it would do. The detail (the full path or command, up to
  // 600 characters; one line here, cut by the island's width) wins over the one-line summary.
  const requestLine = (request) => [request.tool, request.detail || request.summary].filter(Boolean).join(': ');

  // --- The sessions page ------------------------------------------------------------------------------------

  const slide = el('div', 'agents-slide');
  let slideSig = '';
  const slots = new Map(); // sessionId -> { sig, element }: a slot is rebuilt only when its own content changes
  const moreElement = el('span', 'agents-slot-more');

  const STATE_ORDER = { attention: 0, working: 1, done: 2 };

  function slotOf(session, request) {
    const slot = el('div', request ? 'agents-slot has-card' : 'agents-slot');
    const dot = el('span', 'agents-slot-dot');
    dot.style.background = A.STATE_COLORS[session.state];
    const line1 = el('div', 'agents-slot-line1');
    const initial = el('span', 'agents-slot-initial', INITIALS[session.agent] || '?');
    initial.style.setProperty('--tag-color', A.AGENT_STYLE[session.agent].color);
    line1.append(initial, el('span', 'agents-slot-project', session.project || 'Session'));
    const line2 = el('div', 'agents-slot-line2');
    const detail = el('span', 'agents-slot-detail', request ? requestLine(request) : detailOf(session));
    if (session.state === 'attention') detail.classList.add('attention');
    line2.append(detail);
    if (!request) {
      const time = el('span', 'agents-slot-time');
      time.dataset.since = String(session.stateSince);
      time.textContent = A.core.formatElapsed(Date.now() - session.stateSince);
      line2.append(time);
    }
    const text = el('div', 'agents-slot-text');
    text.append(line1, line2);
    slot.append(dot, text);
    if (request) slot.append(requestActions(request));
    return slot;
  }

  function renderSlide() {
    const sessions = [...A.store.snapshot.sessions].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.startedAt - b.startedAt);
    const head = queue()[0] || null;
    const shown = sessions.slice(0, MAX_SLOTS);
    // The in-place card: the slot of the oldest request's session, if that session is on the page.
    const cardSessionId = head && head.kind === 'permission' && shown.some((s) => s.sessionId === head.sessionId) ? head.sessionId : null;
    const slotSig = (s) =>
      JSON.stringify([
        s.sessionId, s.state, s.agent, s.project, s.tool, s.summary, s.attentionKind, s.stateSince,
        s.sessionId === cardSessionId && [head.requestId, head.tool, head.summary, head.detail, head.truncated, alarm.resolving.has(head.requestId)],
      ]);
    const sig = JSON.stringify([shown.map(slotSig), sessions.length]);
    if (sig === slideSig) return;
    slideSig = sig;
    // Slots whose content is unchanged keep their element (and so a press on Allow or Deny in
    // progress): only changed ones are rebuilt, and the slide's children are touched only when
    // their order or number changed.
    const keep = new Set();
    const parts = shown.map((session) => {
      const next = slotSig(session);
      keep.add(session.sessionId);
      const cached = slots.get(session.sessionId);
      if (cached && cached.sig === next) return cached.element;
      const element = slotOf(session, session.sessionId === cardSessionId ? head : null);
      slots.set(session.sessionId, { sig: next, element });
      return element;
    });
    for (const id of [...slots.keys()]) if (!keep.has(id)) slots.delete(id);
    if (sessions.length > MAX_SLOTS) {
      moreElement.textContent = `+${sessions.length - MAX_SLOTS}`;
      parts.push(moreElement);
    }
    parts.forEach((part, index) => {
      if (slide.children[index] !== part) slide.insertBefore(part, slide.children[index] || null);
    });
    while (slide.children.length > parts.length) slide.lastElementChild.remove();
    syncTick();
  }

  // The page is the one shown in the collapsed notch.
  function slideVisible() {
    return (
      longIsland.sessions === slide &&
      longIsland.current === 'sessions' &&
      !longIsland.prompt &&
      stage.classList.contains('mode-notch') &&
      !stage.classList.contains('expanded')
    );
  }

  // Once a second, only while the page is shown.
  function syncTick() {
    const wanted = watch.on && slideVisible() && slide.querySelector('.agents-slot-time') !== null;
    if (wanted && watch.tickTimer === null) {
      watch.tickTimer = setInterval(() => {
        if (!slideVisible()) {
          syncTick();
          return;
        }
        for (const time of slide.querySelectorAll('.agents-slot-time')) {
          const text = A.core.formatElapsed(Date.now() - Number(time.dataset.since));
          if (time.textContent !== text) time.textContent = text;
        }
      }, TICK_MS);
    } else if (!wanted && watch.tickTimer !== null) {
      clearInterval(watch.tickTimer);
      watch.tickTimer = null;
    }
  }

  // --- The alarm's card ----------------------------------------------------------------------------------------

  const card = el('div', 'agents-card');

  function renderCard(list) {
    const request = list[0];
    const sig = JSON.stringify([request.requestId, request.kind, request.tool, request.summary, request.detail, request.truncated, request.options, request.answerable, list.length, alarm.resolving.has(request.requestId), alarm.unanswerable.has(request.requestId), profileName(request), projectOf(request)]);
    if (sig === alarm.cardSig) return;
    alarm.cardSig = sig;
    const glyph = el('span', 'agents-card-glyph');
    glyph.style.setProperty('--glyph-color', A.AGENT_STYLE[request.agent].color);
    glyph.append(svgIcon(A.GLYPHS[request.agent]));
    const line1 = el('div', 'agents-card-line1');
    const who = [profileName(request), projectOf(request)].filter(Boolean).join(' · ');
    line1.append(el('span', 'agents-card-who', who));
    if (request.kind === 'question') line1.append(el('span', 'agents-card-kind', 'Question'));
    if (list.length > 1) line1.append(el('span', 'agents-card-count', `1 of ${list.length}`));
    const line2 = el('div', 'agents-card-line2');
    if (request.kind === 'question') {
      const options = request.options && request.options.length ? ` — ${request.options.join(' / ')}` : '';
      line2.textContent = `${request.summary}${options}`;
    } else {
      line2.textContent = requestLine(request);
    }
    const text = el('div', 'agents-card-text');
    text.append(line1, line2);
    const parts = [glyph, text, requestActions(request)];
    if (request.kind === 'question' && !answerableHere(request)) {
      // Unanswerable here: a small close puts the card away (the light stays red).
      const close = glassButton('×', 'close');
      close.setAttribute('aria-label', 'Put away');
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        alarm.ignored.add(request.requestId);
        onChange();
      });
      parts.push(close);
    }
    card.replaceChildren(...parts);
  }

  function showCard(list) {
    renderCard(list);
    if (!alarm.cardShown) {
      alarm.cardShown = true;
      setLongIslandPrompt(card);
      niMediaPart.classList.remove('rem-liquid');
      void niMediaPart.offsetWidth; // restart the island's swell
      niMediaPart.classList.add('rem-liquid');
    } else if (longIsland.prompt !== card) {
      setLongIslandPrompt(card);
    }
  }

  function hideCard() {
    if (!alarm.cardShown) return;
    alarm.cardShown = false;
    alarm.cardSig = '';
    if (longIsland.prompt === card) {
      niMediaPart.classList.remove('rem-liquid'); // (not while something else has taken the island)
      setLongIslandPrompt(null);
    }
  }

  // --- When the alarm can show ---------------------------------------------------------------------------------------

  // Something else has the island, or it can't be seen: the card waits (the light is red meanwhile).
  function held() {
    return (
      (typeof zipBusy === 'function' && zipBusy()) ||
      islandPromptHeld ||
      (typeof snippetPromptActive === 'function' && snippetPromptActive()) ||
      (typeof settingsActive === 'function' && settingsActive()) ||
      Boolean(window.XeniReminders && typeof window.XeniReminders.alertShowing === 'function' && window.XeniReminders.alertShowing()) ||
      isExpanded() ||
      stage.classList.contains('dragging') ||
      stage.classList.contains('notch-intro') ||
      document.documentElement.classList.contains('swapping') ||
      (longIsland.prompt !== null && longIsland.prompt !== card)
    );
  }

  // The card is shown, or about to be.
  function pump() {
    const list = queue();
    if (!list.length) {
      hideCard();
      scheduleLeave();
      return;
    }
    if (zipModeOn()) {
      hideCard(); // pink: no trip; the shake announced it
      return;
    }
    if (alarm.visit.going) return;
    if (held()) {
      hideCard();
      return;
    }
    if (isCircle()) {
      goToNotch();
      return;
    }
    clearTimeout(watch.leaveTimer);
    watch.leaveTimer = null;
    showCard(list);
  }

  // A docked mascot travels to the notch as it does for the zip name prompt, and goes back once
  // nothing is left to show (only if this file made the trip).
  async function goToNotch() {
    alarm.visit.going = true;
    startSettling();
    const arrived = await window.xeni.zipVisitNotch('agents').catch(() => false);
    alarm.visit.going = false;
    alarm.visit.here = arrived === true;
    if (!alarm.visit.here) {
      // Could not go (a move under way): try again a little later, while a request waits.
      clearTimeout(watch.retryTimer);
      watch.retryTimer = watch.on ? setTimeout(() => ((watch.retryTimer = null), pump()), RETRY_MS) : null;
      return;
    }
    await whenNotchShown();
    pump();
  }

  function scheduleLeave() {
    if (!alarm.visit.here || watch.leaveTimer !== null) return;
    watch.leaveTimer = setTimeout(() => {
      watch.leaveTimer = null;
      if (!alarm.visit.here || alarm.visit.going || queue().length) return;
      if (isExpanded() || stage.classList.contains('dragging')) return;
      if (window.XeniReminders && typeof window.XeniReminders.alertShowing === 'function' && window.XeniReminders.alertShowing()) return;
      alarm.visit.here = false;
      startSettling();
      window.xeni.zipLeaveNotch('agents');
    }, LEAVE_WAIT_MS);
  }

  // --- The shake and the glow -----------------------------------------------------------------------------------------

  function playIslandMotion(className) {
    niMediaPart.classList.remove('agents-shake', 'agents-glow');
    void niMediaPart.offsetWidth; // restart
    niMediaPart.classList.add(className);
  }

  niMediaPart.addEventListener('animationend', (event) => {
    if (event.target !== niMediaPart) return;
    if (event.animationName === 'agents-glow') niMediaPart.classList.remove('agents-shake', 'agents-glow');
  });

  // Pink zip mode and a new request: one shake with a red glow, at most once every 5 seconds.
  function announceInZipMode(list) {
    let fresh = false;
    for (const request of list) {
      if (!alarm.seen.has(request.requestId)) {
        alarm.seen.add(request.requestId);
        fresh = true;
      }
    }
    if (!fresh || !zipModeOn()) return;
    const now = performance.now();
    if (now - alarm.lastShakeAt < SHAKE_MIN_GAP_MS) return;
    alarm.lastShakeAt = now;
    playIslandMotion('agents-shake');
  }

  // A session entering attention without a request: one short red glow, nothing else.
  function glowForQuietAttention(snapshot, previous) {
    const before = new Map(previous.sessions.map((s) => [s.sessionId, s.state]));
    const withRequest = new Set(snapshot.pending.map((r) => r.sessionId));
    const entered = snapshot.sessions.some((s) => s.state === 'attention' && before.get(s.sessionId) !== 'attention' && !withRequest.has(s.sessionId));
    if (entered) playIslandMotion('agents-glow');
  }

  // --- Watching -----------------------------------------------------------------------------------------------------------

  // The classes that decide whether the card can be seen (the reminder alert's own list), and zip
  // mode (the mascot's class). Idempotent: the card's own changes lead back here and change nothing.
  function onChange() {
    if (!watch.on) return;
    if (stage.classList.contains('dragging')) alarm.visit.here = false; // a drag ends a trip (main)
    renderSlide();
    syncTick();
    if (alarm.cardShown && (held() || isCircle() || zipModeOn() || longIsland.prompt !== card)) hideCard();
    pump();
  }

  function onIslandFree() {
    clearTimeout(watch.gapTimer);
    watch.gapTimer = setTimeout(() => {
      watch.gapTimer = null;
      onChange();
    }, ISLAND_FREE_WAIT_MS);
  }

  function startWatching() {
    if (watch.on) return;
    watch.on = true;
    const observe = (target) => {
      const observer = new MutationObserver(onChange);
      observer.observe(target, { attributes: true, attributeFilter: ['class'] });
      watch.observers.push(observer);
    };
    observe(stage);
    observe(niMediaPart);
    observe(document.documentElement);
    // Zip mode is the mascot's class, which also changes with every blink: only a change of zip
    // mode matters.
    let wasZip = zipModeOn();
    const zipObserver = new MutationObserver(() => {
      if (zipModeOn() === wasZip) return;
      wasZip = zipModeOn();
      onChange();
    });
    zipObserver.observe(mascot, { attributes: true, attributeFilter: ['class'] });
    watch.observers.push(zipObserver);
    document.addEventListener('xeni:island-free', onIslandFree);
  }

  function stopWatching() {
    if (!watch.on) return;
    for (const observer of watch.observers) observer.disconnect();
    watch.observers = [];
    document.removeEventListener('xeni:island-free', onIslandFree);
    clearInterval(watch.tickTimer);
    for (const name of ['gapTimer', 'retryTimer']) { // (a pending leave still happens)
      clearTimeout(watch[name]);
      watch[name] = null;
    }
    watch.tickTimer = null;
    watch.on = false;
  }

  // --- Snapshots ----------------------------------------------------------------------------------------------------------

  A.subscribe((snapshot, previous) => {
    if (!snapshot.sessions.length) {
      // Nothing left: the page goes (the island shows the system line again), the card too.
      hideCard();
      setLongIslandSessions(null);
      slideSig = '';
      slots.clear();
      slide.replaceChildren();
      alarm.ignored.clear();
      alarm.seen.clear(); // (the shared request sets are pruned by the store)
      scheduleLeave(); // a trip made for a request goes back once the card has slid away
      stopWatching();
      return;
    }
    startWatching();
    setLongIslandSessions(slide);
    const list = queue();
    announceInZipMode(list);
    glowForQuietAttention(snapshot, previous);
    onChange(); // a request that went leaves the card at once; the next one shows
  });

  // A snapshot may already be there (the store asks main when it loads).
  if (A.store.snapshot.sessions.length) {
    startWatching();
    setLongIslandSessions(slide);
    onChange();
  }
})();
