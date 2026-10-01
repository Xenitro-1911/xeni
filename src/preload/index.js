const { contextBridge, ipcRenderer } = require('electron');

// Sandboxed preload: only 'electron' can be required here. Every call is a narrow wrapper;
// ipcRenderer itself is never exposed.
contextBridge.exposeInMainWorld('xeni', {
  // State for main's click-through check: { expanded: boolean, menu: { x, y, width, height }
  // (window px) | null, pressed: boolean (a button held on Xeni, so the window must stay
  // clickable until it is released) }.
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
});
