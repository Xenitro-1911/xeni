const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('xeni', {
  setInteractive: (interactive) => ipcRenderer.send('xeni:set-interactive', interactive === true),
  // x, y: the cursor in screen coords; the circle stays centred under it while dragging.
  dragStart: (x, y) => ipcRenderer.send('xeni:drag-start', { x: Number(x), y: Number(y) }),
  dragMove: (x, y) => ipcRenderer.send('xeni:drag-move', { x: Number(x), y: Number(y) }),
  dragEnd: () => ipcRenderer.send('xeni:drag-end'),
  goHome: () => ipcRenderer.send('xeni:go-home'),
  getLayout: () => ipcRenderer.invoke('xeni:get-layout'),
  ready: () => ipcRenderer.send('xeni:ready'),
  focus: () => ipcRenderer.send('xeni:focus'),
  quit: () => ipcRenderer.send('xeni:quit'),
  onLayout: (callback) => {
    ipcRenderer.on('xeni:layout', (_event, layout) => callback(layout));
  },
  // Resize handshake: the renderer is laid out for the new bounds and hidden.
  layoutReady: (id) => ipcRenderer.send('xeni:layout-ready', Number(id)),
  onBoundsApplied: (callback) => {
    ipcRenderer.on('xeni:bounds-applied', (_event, id) => callback(id));
  },
});
