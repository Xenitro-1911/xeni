const { app, BrowserWindow, screen } = require('electron');
const path = require('path');

const PILL_WIDTH = 360;
const PILL_HEIGHT = 40;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}

function createWindow() {
  const { x, width } = screen.getPrimaryDisplay().bounds;

  const win = new BrowserWindow({
    width: PILL_WIDTH,
    height: PILL_HEIGHT,
    x: Math.round(x + (width - PILL_WIDTH) / 2),
    y: 0,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true);
  win.once('ready-to-show', () => win.showInactive());
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}
