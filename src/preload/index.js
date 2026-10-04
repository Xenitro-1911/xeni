const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Sandboxed preload: only 'electron' can be required here. Every call is a narrow wrapper;
// ipcRenderer itself is never exposed.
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
  zipVisitNotch: () => ipcRenderer.invoke('xeni:zip-visit-notch'),
  zipLeaveNotch: () => ipcRenderer.send('xeni:zip-leave-notch'),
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
  // The mascot started or finished eating (main restores a window enlarged for it). rect: the
  // grown mascot in window px, when it grows (main extends the drop zone to it).
  eating: (busy, rect) =>
    ipcRenderer.send(
      'xeni:eating',
      busy === true,
      rect && typeof rect === 'object'
        ? { x: Number(rect.x), y: Number(rect.y), width: Number(rect.width), height: Number(rect.height) }
        : null,
    ),
  // Lost-mouseleave watchdog: main has seen the cursor away from Xeni for a while.
  onCursorOutside: (callback) => {
    ipcRenderer.on('xeni:cursor-outside', () => callback());
  },
  // An expand/collapse animation still running 500 ms after it started (main forces a repaint).
  animStall: () => ipcRenderer.send('xeni:anim-stall'),
});
