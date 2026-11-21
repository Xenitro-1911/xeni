const { contextBridge, ipcRenderer } = require('electron');

// The screen OCR overlay's preload: the smallest surface there is. The page receives the frozen
// screenshot once and can report one of two things: a confirmed selection (a rect) or a cancel.
// ipcRenderer itself is never exposed; main checks the sender and the numbers again.
contextBridge.exposeInMainWorld('xeniOcr', {
  onImage: (callback) => {
    if (typeof callback !== 'function') return;
    ipcRenderer.once('xeni:ocr-image', (_event, payload) => callback(payload));
  },
  ready: () => ipcRenderer.send('xeni:ocr-overlay-ready'),
  select: (rect) => {
    const r = rect !== null && typeof rect === 'object' ? rect : {};
    ipcRenderer.send('xeni:ocr-overlay-select', { x: Number(r.x), y: Number(r.y), width: Number(r.width), height: Number(r.height) });
  },
  cancel: () => ipcRenderer.send('xeni:ocr-overlay-cancel'),
});
