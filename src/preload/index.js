const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('xeni', {
  setInteractive: (interactive) => ipcRenderer.send('xeni:set-interactive', interactive === true),
});
