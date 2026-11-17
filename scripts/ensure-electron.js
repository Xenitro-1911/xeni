// postinstall: makes sure the castLabs Electron binary (node_modules/electron/dist) is downloaded.
//
// Why this exists: stock Electron's package.json has "postinstall": "node install.js", which
// downloads the binary. The castLabs release (installed from GitHub, not the npm registry) has no
// scripts at all, so a plain `npm install` leaves node_modules/electron without dist/. Running its
// install.js here fixes that. install.js does nothing when the right version is already there.
// Set ELECTRON_SKIP_BINARY_DOWNLOAD=1 to skip (e.g. in a job that never launches Electron).
//
// After a fresh download run `npm run sign:dev` (docs/electron-castlabs.md).

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) {
  console.log('ensure-electron: ELECTRON_SKIP_BINARY_DOWNLOAD is set, skipping.');
  process.exit(0);
}

let dir;
try {
  dir = path.dirname(require.resolve('electron/package.json', { paths: [path.resolve(__dirname, '..')] }));
} catch {
  console.error('ensure-electron: the electron package is not installed.');
  process.exit(1);
}

const platformPath = process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron';
const wanted = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;

function installed() {
  try {
    const have = fs.readFileSync(path.join(dir, 'dist', 'version'), 'utf8').trim().replace(/^v/, '');
    return have === wanted && fs.readFileSync(path.join(dir, 'path.txt'), 'utf8') === platformPath && fs.existsSync(path.join(dir, 'dist', platformPath));
  } catch {
    return false;
  }
}

if (installed()) {
  console.log(`ensure-electron: Electron ${wanted} is already downloaded.`);
} else {
  console.log(`ensure-electron: downloading Electron ${wanted} ...`);
  const result = spawnSync(process.execPath, [path.join(dir, 'install.js')], { stdio: 'inherit', cwd: dir });
  if (result.status !== 0 || !installed()) {
    console.error('ensure-electron: the Electron download failed. Check the network and run: node node_modules/electron/install.js');
    process.exit(1);
  }
}
console.log('ensure-electron: now run "npm run sign:dev" (EVS signing; see docs/electron-castlabs.md).');
