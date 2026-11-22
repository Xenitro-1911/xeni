const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Sandboxed preload: only 'electron' can be required here. Every call is a narrow wrapper;
// ipcRenderer itself is never exposed.

// Reminders: only title, dueAt and repeat are passed on, each only if it has a usable type
// (a string, or null for dueAt); anything else is left out for main to reject or default.
function reminderFields(input) {
  const out = {};
  if (input === null || typeof input !== 'object') return out;
  if (typeof input.title === 'string') out.title = input.title.slice(0, 1000);
  if (input.dueAt === null || typeof input.dueAt === 'string') out.dueAt = input.dueAt === null ? null : input.dueAt.slice(0, 40);
  if (typeof input.repeat === 'string') out.repeat = input.repeat.slice(0, 10);
  return out;
}
// Skins per mode (src/main/skin-modes.js validates again): shared by window.xeni.skins and skinModes.
const skinModesSet = (config) => {
  const c = config && typeof config === 'object' ? config : {};
  const text = (value) => (typeof value === 'string' ? value.slice(0, 24) : undefined);
  return ipcRenderer.invoke('xeni:skin-modes-set', { mode: text(c.mode), single: text(c.single), default: text(c.default), zip: text(c.zip), holding: text(c.holding) });
};
const skinModesOnChanged = (callback) => {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, value) => callback(value);
  ipcRenderer.on('xeni:skin-modes-changed', listener);
  return () => ipcRenderer.removeListener('xeni:skin-modes-changed', listener);
};

contextBridge.exposeInMainWorld('xeni', {
  // State for main's click-through check: { expanded: boolean, menu: { x, y, width, height }
  // (window px) | null, pressed: boolean (a button held on Xeni, so the window must stay
  // clickable until it is released), dragOut: boolean (a shelf item is being dragged out) }.
  uiState: (state) => ipcRenderer.send('xeni:ui-state', state),
  // The cursor moved over the window (forwarded move): main re-checks click-through.
  pointerIn: () => ipcRenderer.send('xeni:pointer-in'),
  cursorOverPanel: () => ipcRenderer.invoke('xeni:cursor-over-panel'),
  // Drag signals; main reads the real cursor position itself.
  dragStart: () => ipcRenderer.send('xeni:drag-start'),
  dragMove: () => ipcRenderer.send('xeni:drag-move'),
  dragEnd: () => ipcRenderer.send('xeni:drag-end'),
  goHome: () => ipcRenderer.send('xeni:go-home'),
  // Keyboard focus on demand (the window is otherwise non-focusable).
  keyboard: (wanted) => ipcRenderer.send('xeni:keyboard', wanted === true),
  // Context menu at the bottom dock: grow the window to fit it, and shrink back.
  menuSpace: (width, height) => ipcRenderer.send('xeni:menu-space', { width: Number(width), height: Number(height) }),
  menuClosed: () => ipcRenderer.send('xeni:menu-closed'),
  getLayout: () => ipcRenderer.invoke('xeni:get-layout'),
  ready: () => ipcRenderer.send('xeni:ready'),
  quit: () => ipcRenderer.send('xeni:quit'),
  // Start with Windows: { available, on }, and setting it (resolves the new state).
  startupState: () => ipcRenderer.invoke('xeni:startup-state'),
  startupSet: (on) => ipcRenderer.invoke('xeni:startup-set', on === true),
  onLayout: (callback) => {
    ipcRenderer.on('xeni:layout', (_event, layout) => callback(layout));
  },
  // Resize handshake: the renderer is laid out for the new bounds and hidden.
  layoutReady: (id) => ipcRenderer.send('xeni:layout-ready', Number(id)),
  onBoundsApplied: (callback) => {
    ipcRenderer.on('xeni:bounds-applied', (_event, id) => callback(id));
  },
  onPointerAway: (callback) => {
    ipcRenderer.on('xeni:pointer-away', () => callback());
  },
  // Launched again while running.
  onWake: (callback) => {
    ipcRenderer.on('xeni:wake', () => callback());
  },
  // Shelf (F1). A dropped File's real path ('' if it has none, e.g. an image from a browser).
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file) || '';
    } catch {
      return '';
    }
  },
  shelfAdd: (items) => ipcRenderer.send('xeni:shelf-add', items),
  shelfClear: () => ipcRenderer.send('xeni:shelf-clear'),
  // Screen OCR: the dot starts it (main runs it all); what it read comes back as shelf descriptors.
  ocrStart: () => ipcRenderer.send('xeni:ocr-start'),
  onOcrReset: (callback) => {
    ipcRenderer.on('xeni:ocr-reset', () => callback());
  },
  onOcrEnded: (callback) => {
    ipcRenderer.on('xeni:ocr-ended', () => callback());
  },
  // Something was taken into Xeni (a drop onto the mascot, a zip drop, or what a screen OCR read), after the
  // shelf has it: { count, source: 'drop' | 'zip' | 'ocr' }, once per batch.
  onItemTaken: (callback) => {
    ipcRenderer.on('xeni:item-taken', (_event, info) => callback(info));
  },
  // Eyedropper: the saved colours, picking (main hides Xeni and runs it all), removing and copying. The page
  // names a colour by id (and, in a palette, its index); main looks the hex up itself.
  colorsList: () => ipcRenderer.invoke('xeni:colors-list'),
  colorsPickSingle: () => ipcRenderer.invoke('xeni:colors-pick-single'),
  colorsPickPalette: () => ipcRenderer.invoke('xeni:colors-pick-palette'),
  colorsRemove: (id) => ipcRenderer.invoke('xeni:colors-remove', String(id)),
  colorsCopy: (id, index) => ipcRenderer.invoke('xeni:colors-copy', String(id), Number.isInteger(index) ? index : undefined),
  onColorsChanged: (callback) => {
    ipcRenderer.on('xeni:colors-changed', (_event, items) => callback(items));
  },
  onColorPickEnded: (callback) => {
    ipcRenderer.on('xeni:color-pick-ended', () => callback());
  },
  // UI scale (Settings > Appearance > Large size): 1 or 1.15. main validates; set answers the value now.
  getUiScale: () => ipcRenderer.invoke('xeni:ui-scale-get'),
  setUiScale: (value) => ipcRenderer.invoke('xeni:ui-scale-set', Number(value)),
  onUiScaleChanged: (callback) => {
    ipcRenderer.on('xeni:ui-scale-changed', (_event, value) => callback(value));
  },
  shelfCopy: (id) => ipcRenderer.invoke('xeni:shelf-copy', String(id)),
  shelfCheck: (id) => ipcRenderer.send('xeni:shelf-check', id === undefined || id === null ? null : String(id)),
  shelfStartDrag: (id) => ipcRenderer.send('xeni:shelf-start-drag', String(id)),
  shelfDragEnd: (id) => ipcRenderer.send('xeni:shelf-drag-end', String(id)),
  onShelf: (callback) => {
    ipcRenderer.on('xeni:shelf', (_event, items) => callback(items));
  },
  // The physical left mouse button went down or up (anywhere on screen; sent on change).
  onLeftButton: (callback) => {
    ipcRenderer.on('xeni:left-button', (_event, down) => callback(down === true));
  },
  // Media (F3): the current media state from main, and the few commands it accepts (play, pause,
  // toggle, next, previous, restart, seek with seconds). Main validates both again.
  onMediaState: (callback) => {
    ipcRenderer.on('xeni:media-state', (_event, state) => callback(state));
  },
  // The screen locked or the system suspended (true), or back (false).
  onPower: (callback) => {
    ipcRenderer.on('xeni:power', (_event, paused) => callback(paused === true));
  },
  // Projects (F6): the list (folders checked when asked), the folder and IDE dialogs, save,
  // remove and open. Projects are named by id and new folders by a one-time token; main
  // validates everything again.
  projectsList: () => ipcRenderer.invoke('xeni:projects-list'),
  projectsPickFolder: () => ipcRenderer.invoke('xeni:projects-pick-folder'),
  projectsPickIde: (type) => ipcRenderer.invoke('xeni:projects-pick-ide', String(type)),
  projectsSave: (input) =>
    ipcRenderer.invoke('xeni:projects-save', {
      id: input && typeof input.id === 'string' ? input.id : null,
      token: input && typeof input.token === 'string' ? input.token : null,
      name: input && typeof input.name === 'string' ? input.name : '',
      ide: input && typeof input.ide === 'string' ? input.ide : '',
    }),
  projectsRemove: (id) => ipcRenderer.invoke('xeni:projects-remove', String(id)),
  projectsOpen: (id) => ipcRenderer.invoke('xeni:projects-open', String(id)),
  onProjects: (callback) => {
    ipcRenderer.on('xeni:projects', (_event, list) => callback(list));
  },
  // Timers (F7): the timer and pomodoro state (pushed every second while one runs), their
  // endings, and commands (target 'timer' | 'pomodoro'; seconds only to start the timer).
  onTimers: (callback) => {
    ipcRenderer.on('xeni:timers', (_event, state) => callback(state));
  },
  onTimerEnded: (callback) => {
    ipcRenderer.on('xeni:timer-ended', (_event, event) => callback(event));
  },
  timerCommand: (target, action, seconds) =>
    ipcRenderer.send('xeni:timer-command', String(target), String(action), Number.isInteger(seconds) ? seconds : null),
  // Settings (docs/settings-contract.md): the allowlisted settings in main (get, all of them,
  // change one; the answer is { ok, value }), and every change ({ key, value }). Keys are short
  // strings, values a boolean, finite number or short string; main validates both again.
  settings: {
    get: (key) => ipcRenderer.invoke('xeni:settings-get', String(key).slice(0, 64)),
    getAll: () => ipcRenderer.invoke('xeni:settings-get-all'),
    set: (key, value) =>
      ipcRenderer.invoke(
        'xeni:settings-set',
        String(key).slice(0, 64),
        typeof value === 'boolean' || typeof value === 'number' ? value : typeof value === 'string' ? value.slice(0, 1000) : null,
      ),
    onChanged: (callback) => {
      ipcRenderer.on('xeni:settings-changed', (_event, change) => callback(change));
    },
  },
  // Text snippets (F12): the list (pushed on every change), save and remove, and the ways out:
  // copy (a click), a drag's start and end (main reads where it ended), the input prompt's
  // answer, and main's events (ask for the input, stop asking, done). Snippets are named by id;
  // main validates everything again.
  snippets: {
    // BEGIN SNIPPETS PASTE SETTINGS — arguments are validated again in main.
    getPasteSettings: () => ipcRenderer.invoke('xeni:snippets:getPasteSettings'),
    setPasteAnywhere: (anywhere) => ipcRenderer.invoke('xeni:snippets:setPasteAnywhere', typeof anywhere === 'boolean' ? anywhere : null),
    pickAndAddBlockedApp: () => ipcRenderer.invoke('xeni:snippets:pickAndAddBlockedApp'),
    addBlockedApp: (path) => ipcRenderer.invoke('xeni:snippets:addBlockedApp', typeof path === 'string' && path.length <= 1024 ? path : null),
    removeBlockedApp: (path) => ipcRenderer.invoke('xeni:snippets:removeBlockedApp', typeof path === 'string' && path.length <= 1024 ? path : null),
    getSuggestedBlockedApps: () => ipcRenderer.invoke('xeni:snippets:getSuggestedBlockedApps'),
    // END SNIPPETS PASTE SETTINGS
    list: () => ipcRenderer.invoke('xeni:snippets-list'),
    save: (input) =>
      ipcRenderer.invoke('xeni:snippets-save', {
        id: input && typeof input.id === 'string' ? input.id : null,
        name: input && typeof input.name === 'string' ? input.name.slice(0, 200) : '',
        text: input && typeof input.text === 'string' ? input.text.slice(0, 10001) : '',
        input:
          input && input.input && typeof input.input === 'object'
            ? { start: Number(input.input.start), end: Number(input.input.end) }
            : null,
      }),
    remove: (id) => ipcRenderer.invoke('xeni:snippets-remove', String(id)),
    copy: (id) => ipcRenderer.invoke('xeni:snippet-copy', String(id)),
    dragStart: (id) => ipcRenderer.send('xeni:snippet-drag-start', String(id)),
    dragEnd: (id) => ipcRenderer.send('xeni:snippet-drag-end', String(id)),
    promptKeyboard: (token, rect) => ipcRenderer.invoke('xeni:snippet-prompt-keyboard', token, rect),
    answer: (token, typed) => ipcRenderer.send('xeni:snippet-answer', String(token), typeof typed === 'string' ? typed.slice(0, 10001) : null),
    onList: (callback) => {
      ipcRenderer.on('xeni:snippets', (_event, list) => callback(list));
    },
    onAsk: (callback) => {
      ipcRenderer.on('xeni:snippet-ask', (_event, request) => callback(request));
    },
    onAskEnd: (callback) => {
      ipcRenderer.on('xeni:snippet-ask-end', (_event, request) => callback(request));
    },
    onDone: (callback) => {
      ipcRenderer.on('xeni:snippet-done', (_event, result) => callback(result));
    },
  },
  // Mascot skins (docs/skins-contract.md): the loaded skins ([{ id, name, preview (data: URL),
  // glow, accent, tintHolding, tintZip }]), the chosen one ({ id, name, svg, colours }), choosing
  // one by id ({ ok, id }), and every change of skin (the new one, as get() returns it).
  skins: {
    list: () => ipcRenderer.invoke('xeni:skins-list'),
    get: (id) => ipcRenderer.invoke('xeni:skins-get', typeof id === 'string' ? id.slice(0, 24) : undefined),
    set: (id) => ipcRenderer.invoke('xeni:skins-set', String(id).slice(0, 24)),
    onChanged: (callback) => {
      ipcRenderer.on('xeni:skin-changed', (_event, skin) => callback(skin));
    },
    // Skins per mode: the config { mode, single, default, zip, holding }; setModes(value) answers
    // { ok, value, errors }; onModesChanged(cb) returns an unsubscribe function.
    getModes: () => ipcRenderer.invoke('xeni:skin-modes-get'),
    setModes: (value) => skinModesSet(value),
    onModesChanged: (callback) => skinModesOnChanged(callback),
  },
  // Skins per mode (src/shared/skin-modes.js, src/main/skin-modes.js): the config
  // { mode: 'single' | 'perMode', single, default, zip, holding }; set(config) is validated in main and
  // answers { ok, value, errors } (a rejected one changes nothing; value is then the config in force);
  // onChanged(callback) on every change.
  skinModes: {
    get: () => ipcRenderer.invoke('xeni:skin-modes-get'),
    set: (config) => skinModesSet(config),
    onChanged: (callback) => skinModesOnChanged(callback),
  },
  // The Settings panel's window (settings/panel.js only): the big layout and back (true once the
  // window has its bounds).
  settingsOpen: () => ipcRenderer.invoke('xeni:settings-open'),
  settingsClose: () => ipcRenderer.invoke('xeni:settings-close'),
  // Reminders: the list, changes by id, and main's events (docs/reminders-contract.md). Arguments
  // are copied into plain values of the expected types here; main validates everything again.
  reminders: {
    list: () => ipcRenderer.invoke('xeni:reminders-list'),
    create: (data) => ipcRenderer.invoke('xeni:reminders-create', reminderFields(data)),
    update: (id, patch) => ipcRenderer.invoke('xeni:reminders-update', String(id), reminderFields(patch)),
    remove: (id) => ipcRenderer.invoke('xeni:reminders-remove', String(id)),
    setDone: (id) => ipcRenderer.invoke('xeni:reminders-set-done', String(id)),
    snooze: (id, minutes) => ipcRenderer.invoke('xeni:reminders-snooze', String(id), Number.isInteger(minutes) ? minutes : null),
    alertEnded: (id) => ipcRenderer.send('xeni:reminders-alert-ended', String(id)),
    openFromNotch: (id) => ipcRenderer.send('xeni:reminders-open', id === null || id === undefined ? null : String(id)),
    onChanged: (callback) => {
      ipcRenderer.on('xeni:reminders-changed', () => callback());
    },
    onDue: (callback) => {
      ipcRenderer.on('xeni:reminders-due', (_event, reminder) => callback(reminder));
    },
    onMissed: (callback) => {
      ipcRenderer.on('xeni:reminders-missed', (_event, missed) => callback(missed));
    },
    // For the reminders feature (feature.js) only: main relays openFromNotch here ({ id }).
    onOpenRequest: (callback) => {
      ipcRenderer.on('xeni:reminders-open-request', (_event, request) => callback(request));
    },
  },
  // System glance (F8): a sample every second while sampling ({ net, down, up (bytes/s), cpu (%),
  // ramUsed, ramTotal (bytes) }), and whether the renderer shows the values (sampling runs only
  // then).
  onSystem: (callback) => {
    ipcRenderer.on('xeni:system', (_event, sample) => callback(sample));
  },
  systemWatch: (wanted) => ipcRenderer.send('xeni:system-watch', wanted === true),
  // Zip mode (F9): start a zip of dropped paths ({ ok, reason }), finish it under a name (it
  // joins the shelf; { ok }), or cancel it; its progress and failure; and the docked Xeni's visit
  // to the notch for the name prompt (resolves true once there) and its way back.
  zipStart: (paths) => ipcRenderer.invoke('xeni:zip-start', Array.isArray(paths) ? paths.slice(0, 100).map(String) : []),
  zipFinish: (name) => ipcRenderer.invoke('xeni:zip-finish', String(name).slice(0, 1000)),
  zipCancel: () => ipcRenderer.send('xeni:zip-cancel'),
  // Whether main has a zip job, and its stage ({ job, state }), for the renderer's safety check.
  zipState: () => ipcRenderer.invoke('xeni:zip-state'),
  onZipStatus: (callback) => {
    ipcRenderer.on('xeni:zip-status', (_event, status) => callback(status));
  },
  zipVisitNotch: (owner) => ipcRenderer.invoke('xeni:zip-visit-notch', String(owner || '').slice(0, 24)),
  zipLeaveNotch: (owner) => ipcRenderer.send('xeni:zip-leave-notch', String(owner || '').slice(0, 24)),
  // Wallpapers (F10): the list, each one's thumbnail and preview, the picker, adding dropped
  // pictures, applying and removing. Wallpapers are named by id ("original" for the Original);
  // main checks everything again.
  wallpapersList: () => ipcRenderer.invoke('xeni:wallpapers-list'),
  wallpapersThumb: (id) => ipcRenderer.invoke('xeni:wallpapers-thumb', String(id)),
  wallpapersPreview: (id) => ipcRenderer.invoke('xeni:wallpapers-preview', String(id)),
  wallpapersPick: () => ipcRenderer.invoke('xeni:wallpapers-pick'),
  wallpapersAdd: (paths) => ipcRenderer.invoke('xeni:wallpapers-add', Array.isArray(paths) ? paths.slice(0, 50).map(String) : []),
  wallpapersApply: (id) => ipcRenderer.invoke('xeni:wallpapers-apply', String(id)),
  wallpapersRemove: (id) => ipcRenderer.invoke('xeni:wallpapers-remove', String(id)),
  onWallpapers: (callback) => {
    ipcRenderer.on('xeni:wallpapers', (_event, list) => callback(list));
  },
  // Converting a webp or bmp to png: main sends { id, bytes, type, width, height }; the page
  // answers with the png's bytes (or null).
  onWallpaperConvert: (callback) => {
    ipcRenderer.on('xeni:wallpapers-convert', (_event, job) => callback(job));
  },
  wallpaperConverted: (id, bytes) =>
    ipcRenderer.send('xeni:wallpapers-converted', String(id), bytes instanceof Uint8Array ? bytes : null),
  // Mic and camera indicators (F11): the apps using them ({ mic, camera }: names, sent on a
  // change), and whether the renderer shows the mascot (polling runs only then).
  onPrivacy: (callback) => {
    ipcRenderer.on('xeni:privacy', (_event, state) => callback(state));
  },
  privacyWatch: (wanted) => ipcRenderer.send('xeni:privacy-watch', wanted === true),
  mediaCommand: (name, seconds) =>
    ipcRenderer.send('xeni:media-command', String(name), typeof seconds === 'number' ? seconds : null),
  // Lost-mouseleave watchdog: main has seen the cursor away from Xeni for a while.
  onCursorOutside: (callback) => {
    ipcRenderer.on('xeni:cursor-outside', () => callback());
  },
  // Agents (Claude Code and Codex status and permissions): the snapshot, every change of it, and
  // the commands. Channel names are the contract's. Arguments are copied into plain values of the
  // expected types here; main validates everything again. onUpdate returns an unsubscribe function.
  agents: {
    snapshot: () => ipcRenderer.invoke('agents:snapshot'),
    onUpdate: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, snapshot) => callback(snapshot);
      ipcRenderer.on('agents:update', listener);
      return () => ipcRenderer.removeListener('agents:update', listener);
    },
    scan: () => ipcRenderer.invoke('agents:scan'),
    connect: (input) =>
      ipcRenderer.invoke('agents:connect', {
        agent: input && (input.agent === 'claude' || input.agent === 'codex') ? input.agent : null,
        folder: input && typeof input.folder === 'string' ? input.folder.slice(0, 1024) : '',
        name: input && typeof input.name === 'string' ? input.name.slice(0, 40) : '',
      }),
    rename: (input) =>
      ipcRenderer.invoke('agents:rename', {
        profileId: input && typeof input.profileId === 'string' ? input.profileId.slice(0, 100) : '',
        name: input && typeof input.name === 'string' ? input.name.slice(0, 40) : '',
      }),
    remove: (input) =>
      ipcRenderer.invoke('agents:remove', {
        profileId: input && typeof input.profileId === 'string' ? input.profileId.slice(0, 100) : '',
        forgetOnly: Boolean(input && input.forgetOnly === true), // forget the profile without touching its config files
      }),
    resolve: (input) =>
      ipcRenderer.invoke('agents:resolve', {
        requestId: input && typeof input.requestId === 'string' ? input.requestId.slice(0, 100) : '',
        decision: input && input.decision === 'allow' ? 'allow' : 'deny',
      }),
    answer: (input) =>
      ipcRenderer.invoke('agents:answer', {
        requestId: input && typeof input.requestId === 'string' ? input.requestId.slice(0, 100) : '',
        option: input && typeof input.option === 'string' ? input.option.slice(0, 200) : '',
      }),
    // The folder dialog for "Add folder manually" ({ folder, displayName } | { cancelled } | { error }).
    pickFolder: () => ipcRenderer.invoke('xeni:agents-pick-folder'),
  },
  // An expand/collapse animation still running 500 ms after it started (main forces a repaint).
  animStall: () => ipcRenderer.send('xeni:anim-stall'),
});
