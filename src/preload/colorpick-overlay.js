const { contextBridge, ipcRenderer } = require('electron');

// Only four outgoing operations. Image/state delivery stays private to this preload.
const prefix = 'xeni:colorpick-';
ipcRenderer.once(prefix + 'image', (_event, payload) => {
  window.postMessage({ type: prefix + 'image', payload }, '*');
});
ipcRenderer.on(prefix + 'picked', (_event, hexes) => window.postMessage({ type: prefix + 'picked', hexes }, '*'));
ipcRenderer.on(prefix + 'limit', () => window.postMessage({ type: prefix + 'limit' }, '*'));
contextBridge.exposeInMainWorld('xeniColorPick', {
  ready: () => ipcRenderer.send(prefix + 'ready'),
  pick: point => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    ipcRenderer.send(prefix + 'pick', { x: point.x, y: point.y });
  },
  finish: () => ipcRenderer.send(prefix + 'finish'),
  cancel: () => ipcRenderer.send(prefix + 'cancel'),
});
