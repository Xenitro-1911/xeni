const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('xeni', {});
