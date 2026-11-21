// Xeni Agents in the page, part 1: the snapshot store. Main (src/main/agents/) owns the profiles,
// the sessions and the pending requests; this file keeps the last snapshot, checked again with
// the shared core (src/shared/agents-core.js), and tells the other agents files when it changes
// (window.XeniAgents.subscribe). Everything from an agent is untrusted text: the core strips
// control characters and cuts lengths, and every file here sets it with textContent only.
// Loaded after the shared core and before agents-launcher.js, agents-light.js and
// agents-notch.js, which use window.XeniAgents.
//
// One listener (main's agents:update) and no timers. If main has no agent hub yet (the invoke
// has no handler), the snapshot stays empty.

(function () {
  const core = window.XENI_AGENTS_CORE;

  // The state colours, everywhere (the light, the dots' rings, the sessions page, the alarm).
  const STATE_COLORS = Object.freeze({ working: '#4d9bff', done: '#2fd06c', attention: '#ff4d4f' });
  // Each agent's hue: warm clay for Claude, cool mint for Codex (and the text on it).
  const AGENT_STYLE = Object.freeze({
    claude: { label: 'Claude', color: '#c8714a', text: '#ffffff' },
    codex: { label: 'Codex', color: '#62c9ae', text: '#0c2a23' },
  });

  const store = {
    snapshot: { profiles: [], sessions: [], pending: [], overall: 'none' },
    previous: { profiles: [], sessions: [], pending: [], overall: 'none' },
    listeners: new Set(),
    signature: '',
  };

  // What the panel's cards (agents-launcher.js) and the notch alarm (agents-notch.js) share about
  // the requests: pressed and on their way, refused as unanswerable here, and answered here (the
  // alarm must not show those afterwards). Each id leaves when its request leaves the snapshot.
  const requestState = { resolving: new Set(), unanswerable: new Set(), handled: new Set() };

  function pruneRequestState(pending) {
    const ids = new Set(pending.map((request) => request.requestId));
    for (const set of Object.values(requestState)) for (const id of [...set]) if (!ids.has(id)) set.delete(id);
  }

  function apply(raw) {
    const next = core.cleanSnapshot(raw);
    const signature = JSON.stringify(next);
    if (signature === store.signature) return;
    store.signature = signature;
    store.previous = store.snapshot;
    store.snapshot = next;
    pruneRequestState(next.pending);
    for (const listener of [...store.listeners]) {
      try {
        listener(next, store.previous);
      } catch (err) {
        console.warn('[xeni] agents: a listener failed', err);
      }
    }
  }

  function subscribe(listener) {
    store.listeners.add(listener);
    return () => store.listeners.delete(listener);
  }

  // Asks main for the snapshot (an invoke without a handler, or a failure: nothing changes).
  function refresh() {
    return window.xeni.agents
      .snapshot()
      .then(apply)
      .catch(() => {});
  }

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // The first character (a whole Unicode character), upper case.
  const initialOf = (name) => (Array.from(name || '')[0] || '?').toUpperCase();

  // Long text keeps its start and end.
  function cutMiddle(text, max) {
    const chars = Array.from(text);
    if (chars.length <= max) return text;
    const head = Math.ceil((max - 1) / 2);
    return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - (max - 1 - head)).join('')}`;
  }

  const sessionsOf = (profileId) => store.snapshot.sessions.filter((session) => session.profileId === profileId);
  const profileOf = (profileId) => store.snapshot.profiles.find((profile) => profile.profileId === profileId) || null;

  // A profile's pending requests, oldest first.
  const pendingOf = (profileId) => core.alarmQueue(store.snapshot.pending.filter((request) => request.profileId === profileId));

  // Never takes the keyboard: no tab stop, and a press does not move the focus.
  function glassButton(text, className) {
    const node = el('button', `agents-glass ${className}`, text);
    node.type = 'button';
    node.tabIndex = -1;
    node.addEventListener('mousedown', (event) => event.preventDefault());
    return node;
  }

  // The window never takes the focus on a click, so normally there is nothing to give back. If it
  // has it anyway and no field of ours holds the keyboard, the existing helper hands it back to the
  // window that had it (main's focus.js, through window.xeni.keyboard(false)).
  function giveFocusBack() {
    if (typeof keyboardHolders !== 'undefined' && keyboardHolders.size === 0 && document.hasFocus()) window.xeni.keyboard(false);
  }

  // A profile's state: attention wins, then working, then done; null without sessions.
  function profileState(profileId) {
    const sessions = sessionsOf(profileId);
    if (!sessions.length) return null;
    if (sessions.some((s) => s.state === 'attention')) return 'attention';
    if (sessions.some((s) => s.state === 'working')) return 'working';
    return 'done';
  }

  // Glyphs (constants, drawn in currentColor; parsed as SVG only, by launcher.js svgIcon).
  const GLYPHS = Object.freeze({
    claude:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4"/></svg>',
    codex:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 7 5 5-5 5M13 18h5"/></svg>',
  });

  window.XeniAgents = Object.freeze({
    core,
    store,
    STATE_COLORS,
    AGENT_STYLE,
    GLYPHS,
    subscribe,
    refresh,
    el,
    initialOf,
    cutMiddle,
    sessionsOf,
    profileOf,
    profileState,
    pendingOf,
    requestState,
    glassButton,
    giveFocusBack,
  });

  window.xeni.agents.onUpdate(apply);
  refresh();
})();
