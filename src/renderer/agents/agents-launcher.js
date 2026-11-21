// Xeni Agents in the page, part 2: the Agents dot of the launcher (island 1) and its views in
// island 2. Claude Code and Codex sessions are started by the user in an IDE or terminal; Xeni only
// shows their status and installs hooks into a "profile" (an agent config folder). Nothing here
// starts, drives or reads an agent.
//   - the Agents dot opens island 1's "agents" layer: a round dot per profile (the same honeycomb
//     and zoom as Projects), the first letter of its name on the agent's hue (warm clay for Claude,
//     cool mint for Codex), a thin ring in the state colour while the profile has sessions (blue
//     working, green done, red attention), and a "+" dot. With no profiles only the "+" shows
//   - "+" shows the add view in island 2: the folders found by agents:scan (agent, the name in an
//     editable field, a shortened path, Connect; folders already added say so), Rescan, and "Add
//     folder manually" (the Windows folder picker, then the agent and the name)
//   - a profile dot shows the profile in island 2: agent and name, Connected or Hooks missing (with
//     Reconnect), notes (for example Codex's trust note), its sessions (state dot, project, tool or
//     summary, time in that state, updated once a second only while visible), under each session
//     row a card for every pending request of that session (agent, tool, the one-line summary, the
//     longer detail as plain text; Allow and Deny, or a question's options as text and, only if
//     answerable, as buttons, else "Answer in the terminal") and Remove with an inline two-step
//     confirm. A right-click on a profile dot renames it
//   - a profile with pending requests: its dot's ring is red with a small count badge, and the
//     Agents dot on the home layer has a red badge with the total. Nothing switches page
//   - while the panel is open the requests show here only (agents-notch.js holds its alarm while the
//     panel is expanded). One answered here is marked handled (A.requestState), so the alarm never
//     shows it afterwards. A request that leaves the snapshot leaves its card at once
// Text fields use the same keyboard pattern as the Projects and reminders editors: data-needs-
// keyboard, a press asks for the keyboard and focuses the field once the window has it. The panel
// is held open while a form is up. Esc cancels a form.
// Loaded after launcher.js, dotgrid.js, app.js and agents-store.js, whose globals it uses
// (registerFeature, FEATURE_COLORS, createDotGrid, svgIcon, claimIsland2, refreshFeatureBadges,
// isExpanded, holdPanelOpen, releasePanelHold, requestKeyboard, releaseFieldFocus,
// clearPendingFieldFocus, focusFieldWhenWindowFocused).
//
// Timers: one interval, only while a profile with sessions is shown in an open panel.

(function () {
  const A = window.XeniAgents;
  const { el, initialOf, cutMiddle } = A;
  const NAME_MAX = 40;
  const PATH_CHARS = 30;
  const TICK_MS = 1000;
  const HOLD = 'agents-form';

  const AGENTS_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3.2"/><path d="M12 3.5v2.6M12 17.9v2.6M3.5 12h2.6M17.9 12h2.6M6 6l1.8 1.8M16.2 16.2 18 18M18 6l-1.8 1.8M7.8 16.2 6 18"/></svg>';
  const PLUS_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 6v12M6 12h12"/></svg>';

  // --- State -------------------------------------------------------------------------------------------

  // mode: 'hint' | 'add' | 'manual' | 'profile'
  const ui = {
    layerOpen: false,
    dirty: true, // the dots must be rebuilt when the layer opens
    mode: 'hint',
    profileId: null,
    found: [], // [{ agent, folder, name, alreadyAdded, busy, error }]
    scanning: false,
    scanError: '',
    manualError: '', // the folder dialog's failure, in words
    hintEmpty: true, // what the hint was drawn for
    scanRound: 0,
    manual: null, // { folder, agent, name, busy, error }
    renaming: null, // { name, busy, error } while a profile is renamed
    removeAsk: false,
    removeBusy: false,
    forgetOffer: false, // a remove failed (a broken config file, say): "Forget profile only" is offered
    forgetAsk: false, // its inline confirm
    profileMessage: '', // the result of Reconnect or Remove, in words
    profileSignature: '',
    pickerOpen: false,
    tickTimer: null,
  };

  // --- Island 1: the profile dots --------------------------------------------------------------------

  const content = el('div', 'agents-content');
  const gridView = el('div', 'agents-grid-view');
  const grid = createDotGrid('agents-grid');
  gridView.append(grid.el);
  content.append(gridView);

  const profileDots = new Map(); // profileId -> dot element

  const addDot = el('div', 'grid-dot agent-add');
  addDot.setAttribute('role', 'button');
  addDot.setAttribute('aria-label', 'Add a profile');
  addDot.append(svgIcon(PLUS_ICON));
  addDot.addEventListener('click', () => openAdd());

  function makeProfileDot(profileId) {
    const dot = el('div', 'grid-dot agent-dot');
    dot.setAttribute('role', 'button');
    dot.dataset.id = profileId;
    dot.append(el('span', 'agent-initial'));
    const badge = el('span', 'feature-badge agent-badge'); // the pending requests' count (the dot lifts above its neighbours while it shows)
    badge.hidden = true;
    dot.append(badge);
    dot.addEventListener('click', () => openProfile(profileId));
    // A right-click renames. It must not start a drag of Xeni (app.js starts one on a press of
    // the right button over the panel), so the press stops here.
    dot.addEventListener('pointerdown', (event) => {
      if (event.button === 2) event.stopPropagation();
    });
    dot.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openProfile(profileId, true);
    });
    return dot;
  }

  function fillProfileDot(dot, profile) {
    const style = A.AGENT_STYLE[profile.agent];
    dot.style.setProperty('--dot-color', style.color);
    dot.style.setProperty('--dot-text', style.text);
    dot.setAttribute('aria-label', `${profile.name} (${style.label})`);
    dot.firstChild.textContent = initialOf(profile.name);
    dot.classList.toggle('broken', !profile.connected);
    const waiting = openRequests(profile.profileId).length;
    const state = waiting ? 'attention' : A.profileState(profile.profileId);
    if (state) dot.style.setProperty('--ring', A.STATE_COLORS[state]);
    else dot.style.removeProperty('--ring');
    dot.classList.toggle('has-ring', state !== null);
    const badge = dot.querySelector('.agent-badge');
    badge.hidden = !waiting;
    badge.textContent = waiting ? (waiting > 99 ? '99+' : String(waiting)) : '';
  }

  // A profile's pending requests, oldest first, without those answered here (the snapshot drops
  // them a moment later).
  const openRequests = (profileId) => A.pendingOf(profileId).filter((request) => !A.requestState.handled.has(request.requestId));

  function rebuildDots() {
    ui.dirty = false;
    const seen = new Set();
    const elements = [];
    for (const profile of A.store.snapshot.profiles) {
      let dot = profileDots.get(profile.profileId);
      if (!dot) {
        dot = makeProfileDot(profile.profileId);
        profileDots.set(profile.profileId, dot);
      }
      fillProfileDot(dot, profile);
      elements.push(dot);
      seen.add(profile.profileId);
    }
    for (const id of [...profileDots.keys()]) if (!seen.has(id)) profileDots.delete(id);
    grid.setDots([...elements, addDot]);
  }

  // --- Island 2: the view --------------------------------------------------------------------------------

  const view = el('div', 'agents-view');
  view.hidden = true;
  document.querySelector('.island-2 .island-content').append(view);

  const button = (text, className = '') => {
    const node = el('button', `agents-button ${className}`.trim(), text);
    node.type = 'button';
    node.tabIndex = -1; // the keyboard stays where it is
    node.addEventListener('mousedown', (event) => event.preventDefault());
    return node;
  };

  const nameField = (value, onInput, onEnter) => {
    const input = document.createElement('input');
    input.className = 'agents-input';
    input.type = 'text';
    input.maxLength = NAME_MAX;
    input.placeholder = 'Name';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.value = value;
    input.setAttribute('aria-label', 'Profile name');
    input.dataset.needsKeyboard = '';
    input.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      requestKeyboard('field');
      focusFieldWhenWindowFocused(input); // app.js: one pending field, one handler
    });
    input.addEventListener('input', () => onInput(input.value));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        onEnter();
      }
    });
    return input;
  };

  const validName = (name) => {
    const chars = Array.from(name.trim()).length;
    return chars >= 1 && chars <= NAME_MAX;
  };

  // A message from main in words: a code or empty text becomes a general sentence.
  function plainError(result, fallback) {
    const text = result && typeof result.error === 'string' ? A.core.cleanText(result.error, 160) : '';
    if (!text || (!/\s/.test(text) && /[-_]/.test(text))) return fallback;
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  const PICK_ERRORS = { busy: 'Another dialog is open', 'invalid-folder': 'Choose a folder on a local drive' };

  const agentTag = (agent) => {
    const style = A.AGENT_STYLE[agent];
    const tag = el('span', 'agents-tag', style.label);
    tag.style.setProperty('--tag-color', style.color);
    return tag;
  };

  function syncHold() {
    const wanted = ui.mode === 'add' || ui.mode === 'manual' || ui.renaming !== null;
    if (wanted && ui.layerOpen) holdPanelOpen(HOLD);
    else releasePanelHold(HOLD);
  }

  // Rebuilds the view from `ui`. A rebuild gives the keyboard back first (the focused field is
  // replaced), so it is only done when the mode or the data changes, never while typing.
  function renderView() {
    stopTick();
    // Only a field of this view is let go: another feature's field or pending focus is not ours.
    if (view.contains(document.activeElement)) releaseFieldFocus();
    if (typeof pendingFocusField !== 'undefined' && pendingFocusField && view.contains(pendingFocusField)) clearPendingFieldFocus();
    view.hidden = !ui.layerOpen;
    if (!ui.layerOpen) {
      view.replaceChildren();
      syncHold();
      return;
    }
    if (ui.mode === 'add') renderAdd();
    else if (ui.mode === 'manual') renderManual();
    else if (ui.mode === 'profile' && A.profileOf(ui.profileId)) renderProfile(A.profileOf(ui.profileId));
    else {
      ui.mode = 'hint';
      renderHint();
    }
    syncHold();
  }

  function renderHint() {
    const empty = A.store.snapshot.profiles.length === 0;
    ui.hintEmpty = empty;
    view.replaceChildren(
      el('div', 'agents-title', 'Agents'),
      el(
        'div',
        'agents-dim',
        empty
          ? 'Connect Claude Code or Codex: press + to add a profile. Xeni then shows the status of the sessions you start yourself, and asks you about permissions.'
          : 'Press a profile to see its sessions, or + to add one.',
      ),
    );
  }

  // --- The add view -------------------------------------------------------------------------------------

  function openAdd() {
    closeEditing();
    ui.mode = 'add';
    ui.profileId = null;
    renderView();
    scan();
  }

  async function scan() {
    const round = ++ui.scanRound;
    ui.scanning = true;
    ui.scanError = '';
    if (ui.mode === 'add') renderView();
    let found = null;
    try {
      found = await window.xeni.agents.scan();
    } catch {
      found = null;
    }
    if (round !== ui.scanRound) return;
    ui.scanning = false;
    if (Array.isArray(found)) {
      ui.found = found
        .filter((f) => f && (f.agent === 'claude' || f.agent === 'codex') && typeof f.folder === 'string' && f.folder)
        .slice(0, 20)
        .map((f) => ({
          agent: f.agent,
          folder: f.folder.slice(0, 1024), // exactly as main gave it: connect sends it back
          name: Array.from(A.core.cleanText(f.suggestedName, NAME_MAX)).join('') || A.AGENT_STYLE[f.agent].label,
          alreadyAdded: f.alreadyAdded === true,
          busy: false,
          error: '',
        }));
    } else {
      ui.found = [];
      ui.scanError = "Couldn't look for profiles. Try Rescan.";
    }
    if (ui.mode === 'add') renderView();
  }

  function renderAdd() {
    const header = el('div', 'agents-head');
    const rescan = button('Rescan');
    rescan.disabled = ui.scanning;
    rescan.addEventListener('click', () => scan());
    header.append(el('div', 'agents-title', 'Add a profile'), rescan);
    const parts = [header];
    if (ui.scanning) parts.push(el('div', 'agents-dim', 'Looking for agent folders…'));
    else if (ui.scanError) parts.push(el('div', 'agents-error', ui.scanError));
    else if (!ui.found.length) parts.push(el('div', 'agents-dim', 'No Claude Code or Codex folders found.'));
    for (const entry of ui.found) parts.push(foundRow(entry));
    const manual = el('div', 'agents-link', 'Add folder manually');
    manual.setAttribute('role', 'button');
    manual.addEventListener('click', () => pickManual());
    const error = el('div', 'agents-error', ui.scanning ? '' : ui.manualError || '');
    parts.push(manual, error);
    view.replaceChildren(...parts);
  }

  function foundRow(entry) {
    const row = el('div', 'agents-row');
    row.append(el('div', 'agents-row-top'));
    row.firstChild.append(agentTag(entry.agent), el('span', 'agents-path', cutMiddle(A.core.cleanText(entry.folder, 400), PATH_CHARS)));
    const bottom = el('div', 'agents-row-bottom');
    if (entry.alreadyAdded) {
      bottom.append(el('span', 'agents-added', 'Added'));
    } else {
      const connect = button('Connect', 'primary');
      const input = nameField(entry.name, (value) => {
        entry.name = value;
        connect.disabled = entry.busy || !validName(entry.name);
      }, () => connect.click());
      connect.disabled = entry.busy || !validName(entry.name);
      connect.addEventListener('click', () => connectFound(entry));
      bottom.append(input, connect);
    }
    row.append(bottom);
    if (entry.error) row.append(el('div', 'agents-error', entry.error));
    return row;
  }

  async function connectFound(entry) {
    if (entry.busy || !validName(entry.name)) return;
    entry.busy = true;
    entry.error = '';
    renderView();
    let result = null;
    try {
      result = await window.xeni.agents.connect({ agent: entry.agent, folder: entry.folder, name: entry.name.trim() });
    } catch {
      result = null;
    }
    entry.busy = false;
    if (result && result.ok === true) entry.alreadyAdded = true;
    else entry.error = plainError(result, "Couldn't connect. Check the folder and try again.");
    A.refresh();
    if (ui.mode === 'add') renderView();
  }

  // --- Add folder manually: the folder, then the agent and the name -----------------------------------------

  async function pickManual() {
    if (ui.pickerOpen) return;
    ui.pickerOpen = true;
    ui.manualError = '';
    holdPanelOpen('agents-dialog'); // the folder dialog takes the pointer away from Xeni
    let result = null;
    try {
      result = await window.xeni.agents.pickFolder();
    } catch {
      result = { error: 'failed' };
    }
    ui.pickerOpen = false;
    releasePanelHold('agents-dialog');
    if (!ui.layerOpen || ui.mode !== 'add' || !result || result.cancelled) return;
    if (typeof result.folder !== 'string' || !result.folder) {
      ui.manualError = PICK_ERRORS[result.error] || 'Something went wrong';
      renderView();
      return;
    }
    ui.manual = {
      folder: result.folder.slice(0, 1024),
      agent: null,
      name: Array.from(A.core.cleanText(result.displayName, NAME_MAX)).join(''),
      busy: false,
      error: '',
    };
    ui.mode = 'manual';
    renderView();
  }

  function renderManual() {
    const m = ui.manual;
    const header = el('div', 'agents-head');
    header.append(el('div', 'agents-title', 'Add folder'));
    const path = el('div', 'agents-path wide', cutMiddle(A.core.cleanText(m.folder, 400), 44));
    const chips = el('div', 'agents-chips');
    chips.setAttribute('role', 'radiogroup');
    const connect = button('Connect', 'primary');
    const update = () => {
      connect.disabled = m.busy || !m.agent || !validName(m.name);
    };
    for (const agent of ['claude', 'codex']) {
      const chip = el('div', 'agents-chip', A.AGENT_STYLE[agent].label);
      chip.setAttribute('role', 'radio');
      chip.setAttribute('aria-checked', String(m.agent === agent));
      chip.classList.toggle('selected', m.agent === agent);
      chip.addEventListener('click', () => {
        m.agent = agent;
        for (const other of chips.children) {
          const on = other === chip;
          other.classList.toggle('selected', on);
          other.setAttribute('aria-checked', String(on));
        }
        update();
      });
      chips.append(chip);
    }
    const input = nameField(m.name, (value) => {
      m.name = value;
      update();
    }, () => connect.click());
    const cancel = button('Cancel');
    cancel.addEventListener('click', () => backToAdd());
    connect.addEventListener('click', () => connectManual());
    update();
    const actions = el('div', 'agents-actions');
    actions.append(connect, cancel);
    view.replaceChildren(header, path, el('div', 'agents-dim', 'Which agent uses this folder?'), chips, input, actions, el('div', 'agents-error', m.error));
  }

  async function connectManual() {
    const m = ui.manual;
    if (!m || m.busy || !m.agent || !validName(m.name)) return;
    m.busy = true;
    m.error = '';
    renderView();
    let result = null;
    try {
      result = await window.xeni.agents.connect({ agent: m.agent, folder: m.folder, name: m.name.trim() });
    } catch {
      result = null;
    }
    m.busy = false;
    A.refresh();
    if (result && result.ok === true) {
      ui.manual = null;
      ui.mode = 'add';
      scan(); // the list shows the new profile as added
      return;
    }
    m.error = plainError(result, "Couldn't connect. Check the folder and try again.");
    renderView();
  }

  function backToAdd() {
    ui.manual = null;
    ui.mode = 'add';
    renderView();
  }

  // --- A profile ---------------------------------------------------------------------------------------------

  function openProfile(profileId, rename = false) {
    if (!A.profileOf(profileId)) return;
    closeEditing();
    ui.mode = 'profile';
    ui.profileId = profileId;
    ui.profileMessage = '';
    ui.removeAsk = false;
    ui.removeBusy = false;
    if (rename) ui.renaming = { name: A.profileOf(profileId).name, busy: false, error: '' };
    renderView();
    if (rename) focusRename();
  }

  // Forms and confirmations of the profile view end (the mode changes).
  function closeEditing() {
    ui.renaming = null;
    ui.removeAsk = false;
    ui.removeBusy = false;
    ui.forgetOffer = false;
    ui.forgetAsk = false;
  }

  function focusRename() {
    const input = view.querySelector('.agents-input');
    if (!input) return;
    requestKeyboard('field');
    input.focus({ preventScroll: true });
    input.select();
    focusFieldWhenWindowFocused(input);
  }

  function sessionText(session) {
    if (session.state === 'attention') {
      // Needs permission or has a question, but the hub holds no request for it (a status-only
      // signal): say so, so Xeni never looks like it is ignoring the session.
      if (session.attentionKind !== 'error' && !openRequests(session.profileId).some((r) => r.sessionId === session.sessionId)) {
        return 'Waiting in the terminal';
      }
      return session.attentionKind === 'permission' ? 'Needs permission' : session.attentionKind === 'question' ? 'Question' : 'Error';
    }
    const detail = [session.tool, session.summary].filter(Boolean).join(' · ');
    return detail || (session.state === 'done' ? 'Done' : 'Working');
  }

  // What decides the profile view's structure. A session's tool or summary changes often and is
  // patched in place (patchSessionRows), so a button being pressed is never replaced meanwhile.
  function profileSig(profile) {
    const requests = openRequests(profile.profileId).map((r) => [
      r.requestId, r.sessionId, r.kind, r.tool, r.summary, r.detail, r.truncated, r.options, r.answerable,
      A.requestState.resolving.has(r.requestId), A.requestState.unanswerable.has(r.requestId),
    ]);
    return JSON.stringify([profile, A.sessionsOf(profile.profileId).map((s) => [s.sessionId, s.state, s.project, s.attentionKind, s.stateSince]), requests]);
  }

  function patchSessionRows(profile) {
    for (const row of view.querySelectorAll('.agents-session')) {
      const session = A.sessionsOf(profile.profileId).find((s) => s.sessionId === row.dataset.sid);
      const detail = row.querySelector('.agents-session-detail');
      if (session && detail && detail.textContent !== sessionText(session)) detail.textContent = sessionText(session);
    }
  }

  function renderProfile(profile) {
    ui.profileSignature = profileSig(profile);
    const style = A.AGENT_STYLE[profile.agent];
    const head = el('div', 'agents-head');
    const glyph = el('span', 'agents-glyph');
    glyph.style.setProperty('--glyph-color', style.color);
    glyph.append(svgIcon(A.GLYPHS[profile.agent]));
    head.append(glyph);
    if (ui.renaming) {
      const r = ui.renaming;
      const save = button('Save', 'primary');
      const update = () => {
        save.disabled = r.busy || !validName(r.name);
      };
      const input = nameField(r.name, (value) => {
        r.name = value;
        update();
      }, () => save.click());
      save.addEventListener('click', () => saveRename(profile));
      const cancel = button('Cancel');
      cancel.addEventListener('click', () => {
        ui.renaming = null;
        renderView();
      });
      update();
      head.append(input);
      view.replaceChildren(head, el('div', 'agents-actions'), el('div', 'agents-error', r.error));
      view.children[1].append(save, cancel);
      return;
    }
    head.append(el('div', 'agents-title', profile.name));
    const status = el('div', 'agents-status');
    const dot = el('span', profile.connected ? 'agents-status-dot ok' : 'agents-status-dot warn');
    status.append(dot, el('span', 'agents-status-text', profile.connected ? 'Connected' : 'Hooks missing'));
    if (!profile.connected) {
      const reconnect = button('Reconnect');
      reconnect.addEventListener('click', () => reconnectProfile(profile, reconnect));
      status.append(reconnect);
    }
    const parts = [head, status];
    if (ui.profileMessage) parts.push(el('div', 'agents-error', ui.profileMessage));
    for (const note of profile.notes) parts.push(el('div', 'agents-note', note));
    const sessions = A.sessionsOf(profile.profileId);
    parts.push(el('div', 'agents-label', sessions.length ? 'Sessions' : 'No sessions right now'));
    const requests = openRequests(profile.profileId);
    for (const session of sessions) {
      parts.push(sessionRow(session));
      for (const request of requests) if (request.sessionId === session.sessionId) parts.push(requestCard(request));
    }
    for (const request of requests) if (!sessions.some((s) => s.sessionId === request.sessionId)) parts.push(requestCard(request));
    parts.push(removeBlock(profile));
    const sameProfile = view.dataset.profile === profile.profileId;
    const scrolled = view.scrollTop;
    view.dataset.profile = profile.profileId;
    view.replaceChildren(...parts);
    if (sameProfile) view.scrollTop = scrolled; // a card coming or going does not jump the view
    if (sessions.length) startTick();
  }

  function sessionRow(session) {
    const row = el('div', 'agents-session');
    row.dataset.sid = session.sessionId;
    const dot = el('span', 'agents-session-dot');
    dot.style.background = A.STATE_COLORS[session.state];
    const text = el('div', 'agents-session-text');
    text.append(el('div', 'agents-session-project', session.project || 'Session'), el('div', 'agents-session-detail', sessionText(session)));
    const time = el('span', 'agents-session-time');
    time.dataset.since = String(session.stateSince);
    time.textContent = A.core.formatElapsed(Date.now() - session.stateSince);
    row.append(dot, text, time);
    return row;
  }

  // --- A pending request's card (under its session's row) ----------------------------------------------------

  const MAX_OPTION_BUTTONS = 8;
  const DETAIL_CHARS = 600;

  // Text from an agent, plain, cut with an ellipsis (the core has cut it already; this is the guard).
  const plainCut = (text, max) => {
    const chars = Array.from(typeof text === 'string' ? text : '');
    return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
  };

  const answerableHere = (request) =>
    request.kind === 'question' && request.answerable && !A.requestState.unanswerable.has(request.requestId) && Boolean(request.options) && request.options.length > 0 && request.options.length <= MAX_OPTION_BUTTONS;

  // The requests changed locally (answered here): badges, dots and the view follow at once.
  function requestsChangedHere() {
    refreshFeatureBadges();
    if (!ui.layerOpen || !isExpanded()) {
      ui.dirty = true;
      return;
    }
    rebuildDots();
    if (ui.mode === 'profile' && A.profileOf(ui.profileId) && !ui.renaming && !ui.removeBusy) renderView();
  }

  // A press: the buttons go dead, the answer goes to main, and the focus (never taken) is handed back
  // by the helper the notch card uses. Answered: marked handled, so the alarm never shows it.
  // Refused: a question is for the terminal from now on; a permission can be pressed again.
  function answerRequest(request, run, buttons) {
    const state = A.requestState;
    if (state.resolving.has(request.requestId)) return;
    state.resolving.add(request.requestId);
    for (const node of buttons) node.disabled = true;
    A.giveFocusBack();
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
          state.handled.add(request.requestId);
        } else {
          state.resolving.delete(request.requestId);
          if (request.kind === 'question') state.unanswerable.add(request.requestId);
        }
        requestsChangedHere();
      });
  }

  function requestCard(request) {
    const card = el('div', 'agents-req');
    card.dataset.rid = request.requestId;
    const top = el('div', 'agents-req-top');
    top.append(agentTag(request.agent));
    if (request.tool) top.append(el('span', 'agents-req-tool', request.tool));
    if (request.kind === 'question') top.append(el('span', 'agents-req-kind', 'Question'));
    card.append(top);
    if (request.summary) card.append(el('div', 'agents-req-summary', request.summary));
    if (request.detail) card.append(el('div', 'agents-req-detail', plainCut(request.detail, DETAIL_CHARS)));
    if (request.kind === 'question' && request.options && request.options.length) {
      card.append(el('div', 'agents-req-options', request.options.join(' / ')));
    }
    const actions = el('div', 'agents-req-actions');
    const buttons = [];
    const busy = A.requestState.resolving.has(request.requestId);
    const add = (node, run) => {
      node.disabled = busy;
      node.addEventListener('click', (event) => {
        event.stopPropagation();
        answerRequest(request, run, buttons);
      });
      buttons.push(node);
      actions.append(node);
    };
    if (request.kind === 'permission') {
      add(A.glassButton('Allow', 'allow'), () => window.xeni.agents.resolve({ requestId: request.requestId, decision: 'allow' }));
      add(A.glassButton('Deny', 'deny'), () => window.xeni.agents.resolve({ requestId: request.requestId, decision: 'deny' }));
      // The detail was cut: what is being allowed can't be seen in full, so Allow is off (Deny stays).
      if (request.truncated) {
        buttons[0].disabled = true;
        actions.append(el('span', 'agents-terminal', 'Answer in the terminal'));
      }
    } else if (answerableHere(request)) {
      for (const option of request.options) add(A.glassButton(option, 'option'), () => window.xeni.agents.answer({ requestId: request.requestId, option }));
    } else {
      actions.append(el('span', 'agents-terminal', 'Answer in the terminal'));
    }
    card.append(actions);
    return card;
  }

  function removeBlock(profile) {
    const block = el('div', 'agents-remove');
    if (ui.forgetOffer && !ui.removeAsk) {
      // Removing the hooks failed: the profile can still be forgotten, leaving its files alone.
      if (!ui.forgetAsk) {
        const retry = button('Remove', 'danger');
        retry.addEventListener('click', () => {
          ui.forgetOffer = false;
          ui.removeAsk = true;
          renderView();
        });
        const forget = button('Forget profile only', 'danger');
        forget.addEventListener('click', () => {
          ui.forgetAsk = true;
          renderView();
        });
        block.append(retry, forget);
        return block;
      }
      const confirm = button(ui.removeBusy ? 'Forgetting…' : 'Forget profile', 'danger-solid');
      confirm.disabled = ui.removeBusy;
      const keep = button('Keep');
      keep.disabled = ui.removeBusy;
      keep.addEventListener('click', () => {
        ui.forgetAsk = false;
        renderView();
      });
      confirm.addEventListener('click', () => removeProfile(profile, true));
      block.append(el('div', 'agents-note', 'Forget this profile without touching its files? Xeni’s hooks stay in its config.'), confirm, keep);
      return block;
    }
    if (!ui.removeAsk) {
      const remove = button('Remove', 'danger');
      remove.addEventListener('click', () => {
        ui.removeAsk = true;
        renderView();
      });
      block.append(remove);
      return block;
    }
    const confirm = button(ui.removeBusy ? 'Removing…' : 'Remove hooks', 'danger-solid');
    confirm.disabled = ui.removeBusy;
    const keep = button('Keep');
    keep.disabled = ui.removeBusy;
    keep.addEventListener('click', () => {
      ui.removeAsk = false;
      renderView();
    });
    confirm.addEventListener('click', () => removeProfile(profile));
    block.append(el('div', 'agents-note', 'Remove Xeni’s hooks from this folder and forget the profile?'), confirm, keep);
    return block;
  }

  async function saveRename(profile) {
    const r = ui.renaming;
    if (!r || r.busy || !validName(r.name)) return;
    r.busy = true;
    r.error = '';
    let result = null;
    try {
      result = await window.xeni.agents.rename({ profileId: profile.profileId, name: r.name.trim() });
    } catch {
      result = null;
    }
    if (result && result.ok === true) {
      ui.renaming = null;
      await A.refresh();
    } else {
      r.busy = false;
      r.error = "Couldn't rename it.";
    }
    renderView();
  }

  async function reconnectProfile(profile, trigger) {
    trigger.disabled = true;
    ui.profileMessage = '';
    let result = null;
    try {
      result = await window.xeni.agents.connect({ agent: profile.agent, folder: profile.folder, name: profile.name });
    } catch {
      result = null;
    }
    if (!(result && result.ok === true)) ui.profileMessage = plainError(result, "Couldn't reconnect. Check the folder and try again.");
    await A.refresh();
    if (ui.mode === 'profile' && ui.profileId === profile.profileId) renderView();
  }

  async function removeProfile(profile, forgetOnly = false) {
    ui.removeBusy = true;
    renderView();
    let result = null;
    try {
      result = await window.xeni.agents.remove({ profileId: profile.profileId, forgetOnly });
    } catch {
      result = null;
    }
    ui.removeBusy = false;
    if (result && result.ok === true) {
      ui.removeAsk = false;
      ui.mode = 'hint';
      ui.profileId = null;
    } else {
      ui.removeAsk = false;
      ui.forgetAsk = false;
      ui.forgetOffer = true; // the hooks could not be removed: forgetting the profile is offered
      ui.profileMessage = plainError(result, forgetOnly ? "Couldn't forget the profile." : "Couldn't remove the hooks.");
    }
    await A.refresh();
    renderView();
  }

  // --- Elapsed times: once a second, only while a profile's sessions are shown in an open panel ----

  function startTick() {
    if (ui.tickTimer !== null) return;
    ui.tickTimer = setInterval(() => {
      if (ui.mode !== 'profile' || !ui.layerOpen || view.hidden || !isExpanded()) {
        stopTick();
        return;
      }
      for (const time of view.querySelectorAll('.agents-session-time')) {
        const text = A.core.formatElapsed(Date.now() - Number(time.dataset.since));
        if (time.textContent !== text) time.textContent = text;
      }
    }, TICK_MS);
  }

  function stopTick() {
    clearInterval(ui.tickTimer);
    ui.tickTimer = null;
  }

  // --- Snapshots -------------------------------------------------------------------------------------------

  A.subscribe(() => {
    refreshFeatureBadges(); // the dot's count of sessions needing attention
    // A collapsed panel shows nothing: the next open (always from the home layer) draws it all.
    if (!ui.layerOpen || !isExpanded()) {
      ui.dirty = true;
      return;
    }
    rebuildDots();
    if (ui.mode === 'profile') {
      const profile = A.profileOf(ui.profileId);
      if (!profile) {
        closeEditing();
        renderView();
      } else if (!ui.renaming && !ui.removeBusy) {
        if (profileSig(profile) !== ui.profileSignature) renderView();
        else patchSessionRows(profile);
      }
    } else if (ui.mode === 'hint' && (A.store.snapshot.profiles.length === 0) !== ui.hintEmpty) {
      renderView();
    }
  });

  // --- Esc and the launcher entry -----------------------------------------------------------------------------

  function onKey(event) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (ui.mode === 'manual') {
      event.preventDefault();
      backToAdd();
    } else if (ui.renaming) {
      event.preventDefault();
      ui.renaming = null;
      renderView();
    } else if (ui.mode === 'add') {
      event.preventDefault();
      ui.mode = 'hint';
      renderView();
    } else if (ui.removeAsk) {
      event.preventDefault();
      ui.removeAsk = false;
      renderView();
    }
  }

  function onOpen() {
    ui.layerOpen = true;
    ui.mode = 'hint';
    ui.profileId = null;
    ui.manualError = '';
    closeEditing();
    claimIsland2('agents');
    document.addEventListener('keydown', onKey);
    A.refresh();
    rebuildDots();
    grid.schedule();
    renderView();
  }

  function onClose() {
    ui.layerOpen = false;
    ui.scanRound++; // an answer still on its way is dropped
    ui.scanning = false;
    ui.manual = null;
    closeEditing();
    document.removeEventListener('keydown', onKey);
    renderView();
  }

  registerFeature({
    id: 'agents',
    label: 'Agents',
    icon: AGENTS_ICON,
    color: FEATURE_COLORS.agents,
    // Pending requests (red); without any, the sessions that need attention (the usual white count).
    badge: () => {
      const waiting = A.store.snapshot.pending.filter((r) => !A.requestState.handled.has(r.requestId)).length;
      return waiting || A.store.snapshot.sessions.filter((s) => s.state === 'attention').length || null;
    },
    badgeAlert: () => A.store.snapshot.pending.some((r) => !A.requestState.handled.has(r.requestId)),
    detail: () => {
      const profiles = A.store.snapshot.profiles.length;
      const sessions = A.store.snapshot.sessions.length;
      if (!profiles) return 'Claude Code and Codex';
      return `${profiles} profile${profiles === 1 ? '' : 's'}, ${sessions} session${sessions === 1 ? '' : 's'}`;
    },
    content,
    onOpen: (reason) => {
      if (!ui.layerOpen) onOpen(reason);
    },
    onClose,
    // Another feature's view takes island 2: ours hides (the layer stays; the next dot press shows it).
    closeView: () => {
      view.hidden = true;
      stopTick();
    },
  });
})();
