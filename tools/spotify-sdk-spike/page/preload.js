'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('spikeBridge', {
  report: (event, data) => ipcRenderer.send('spike:report', event, data),
  getToken: () => ipcRenderer.invoke('spike:token'),
});
