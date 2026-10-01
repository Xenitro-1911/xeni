const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');

// Window is sized for the expanded pill; the transparent area is click-through.
const WIN_WIDTH = 560;
const WIN_HEIGHT = 200;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(() => {
    // Diagnostic: confirm hardware acceleration is active (expect "enabled" for gpu_compositing).
    console.log('[xeni] GPU feature status:', app.getGPUFeatureStatus());
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
}

function setInteractive(win, interactive) {
  if (interactive) {
    win.setIgnoreMouseEvents(false);
  } else {
    win.setIgnoreMouseEvents(true, { forward: true });
  }
}

ipcMain.on('xeni:set-interactive', (event, interactive) => {
  if (typeof interactive !== 'boolean') return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) setInteractive(win, interactive);
});

function createWindow() {
  const { x, width } = screen.getPrimaryDisplay().bounds;

  const win = new BrowserWindow({
    width: WIN_WIDTH,
    height: WIN_HEIGHT,
    x: Math.round(x + (width - WIN_WIDTH) / 2),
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
  setInteractive(win, false);
  win.once('ready-to-show', () => win.showInactive());
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}
