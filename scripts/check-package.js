// Checks a packaged Xeni: a build folder (dist/win-unpacked) or the per-machine install in Program
// Files. Developer tool only: not packaged (the build's files list is src/** and package.json).
//
//   node scripts/check-package.js                    dist/win-unpacked
//   node scripts/check-package.js <folder>           any unpacked or installed copy
//   node scripts/check-package.js --installed        %ProgramFiles%\Xeni (run it NOT elevated)
//   add --tamper                                     also the tamper tests (see below)
//
// Config checks (the repo's package.json and build folder, not the built copy):
//   icon       build.win.icon and the installer/uninstaller icons point at build/icon.ico, which
//              holds 16 to 256 px PNG images (scripts/make-icon.js); build/icon.png is 1024 RGBA
//   shortcuts  no desktop shortcut, a Start menu shortcut named Xeni
//   uninstall  build/installer.nsh is included and removes the "Xeni" Run / StartupApproved values
//
// Static checks (no Xeni process is started):
//   layout     Xeni.exe, resources\app.asar, resources\media\XeniMedia.exe, koffi.node unpacked
//              next to the asar: everything Xeni trusts is inside this folder
//   fuses      RunAsNode off, cookie encryption on, NODE_OPTIONS off, --inspect off, embedded asar
//              integrity on, only load the app from app.asar
//   integrity  the asar integrity record embedded in Xeni.exe matches the archive's header
//   manifest   Xeni.exe asks to run as invoker (never elevated)
//   helper     XeniMedia.exe has the size and SHA-256 recorded in app.asar
//              (src/main/generated/media-helper.json)
//   contents   app.asar holds only Xeni's sources, the mascot skins (assets/skins: .json and
//              .svg files), package.json and koffi's runtime files: no
//              source maps, tests, .env, docs, tools, headers or the build-time icon
//   install    (Program Files only) a standard user can't write the install folder, the
//              uninstaller is registered for the machine (HKLM), not the user, there is a
//              Start menu shortcut but no desktop shortcut, and this user's "Xeni" startup entry
//              (if any) starts this install's Xeni.exe
//
// Tamper tests (--tamper): each works on its own copy of the folder in %TEMP% (so nothing in
// Program Files is touched and no admin rights are needed), starts the copy's Xeni.exe, and
// kills it after at most TAMPER_WAIT_MS:
//   asar    one byte of app.asar's header changed: Xeni must refuse to start (exits by itself)
//   helper  one byte appended to XeniMedia.exe: Xeni must refuse to start the helper ("media
//           helper unavailable: size mismatch" on its output)
// Close Xeni first (a running Xeni makes the copy quit at once: one instance only). The helper
// copy runs Xeni for a few seconds with your normal %APPDATA%\Xeni (its notch appears briefly).

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const asar = require('@electron/asar');
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');

const TAMPER_WAIT_MS = 15000;
const EXPECTED_FUSES = {
  RunAsNode: false,
  EnableCookieEncryption: true,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
};
// What app.asar may contain (forward slashes, no leading slash).
const ALLOWED = [
  /^package\.json$/,
  /^src(\/|$)/,
  // Mascot skins (docs/skins-contract.md): assets/skins/<id>/ with its .json and .svg files only.
  /^assets(\/skins(\/[a-z0-9-]{1,24}(\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.(json|svg))?)?)?$/,
  /^node_modules(\/@koromix)?$/,
  /^node_modules\/koffi(\/(LICENSE\.txt|package\.json|cnoke\.cjs|index\.c?js|indirect\.c?js))?$/,
  /^node_modules\/koffi\/src(\/koffi(\/(index|indirect)\.c?js|\/src(\/(static\.c?js|trampolines\.cjs|abi))?)?)?$/,
  /^node_modules\/@koromix\/koffi-win32-x64(\/(index\.js|package\.json|win32_x64(\/koffi\.node)?))?$/,
];
const FORBIDDEN = /\.(map|md|env|pdb|lib|h|hh|cs|ico)$|(^|\/)(tests?|__tests__|docs?|tools|build|\.env)(\/|$)|(^|\/)icon\.png$/i;

const args = process.argv.slice(2);
const tamper = args.includes('--tamper');
const installed = args.includes('--installed');
const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files';
const folderArg = args.find((arg) => !arg.startsWith('--'));
const root = path.resolve(installed ? path.join(programFiles, 'Xeni') : folderArg || path.join(__dirname, '..', 'dist', 'win-unpacked'));

let failures = 0;
function report(ok, label, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
}
function note(label) {
  console.log(`info  ${label}`);
}

const exe = path.join(root, 'Xeni.exe');
const archive = path.join(root, 'resources', 'app.asar');
const helper = path.join(root, 'resources', 'media', 'XeniMedia.exe');
const koffiNode = path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', '@koromix', 'koffi-win32-x64', 'win32_x64', 'koffi.node');

function isElevated() {
  try {
    childProcess.execFileSync('net', ['session'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

// --- Config checks ---------------------------------------------------------------------------------

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// A PNG's size and colour type from its IHDR chunk, or null.
function pngInfo(fileOrData) {
  try {
    const data = Buffer.isBuffer(fileOrData) ? fileOrData : fs.readFileSync(fileOrData);
    if (data.length < 33 || !data.subarray(0, 8).equals(PNG_SIGNATURE) || data.toString('latin1', 12, 16) !== 'IHDR') return null;
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), colorType: data[25] };
  } catch {
    return null;
  }
}

// The sizes in an ICO whose every entry is a square PNG matching its directory entry ([] if not).
function icoSizes(file) {
  try {
    const data = fs.readFileSync(file);
    if (data.readUInt16LE(0) !== 0 || data.readUInt16LE(2) !== 1) return [];
    const sizes = [];
    for (let i = 0; i < data.readUInt16LE(4); i++) {
      const at = 6 + 16 * i;
      const size = data[at] || 256;
      const length = data.readUInt32LE(at + 8);
      const offset = data.readUInt32LE(at + 12);
      const png = offset + length <= data.length ? pngInfo(data.subarray(offset, offset + length)) : null;
      if (!png || png.width !== size || png.height !== size || (data[at + 1] || 256) !== size) return [];
      sizes.push(size);
    }
    return sizes;
  } catch {
    return [];
  }
}

function configChecks() {
  const repo = path.join(__dirname, '..');
  const build = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).build || {};
  const win = build.win || {};
  const nsis = build.nsis || {};
  const iconOk = (file) => typeof file === 'string' && /\.ico$/i.test(file) && fs.existsSync(path.join(repo, file));
  report(iconOk(win.icon), 'config: build.win.icon is an .ico that exists', String(win.icon));
  for (const key of ['installerIcon', 'uninstallerIcon', 'installerHeaderIcon']) {
    report(iconOk(nsis[key]), `config: build.nsis.${key} is an .ico that exists`, String(nsis[key]));
  }
  const ico = icoSizes(path.join(repo, 'build', 'icon.ico'));
  report(ico.join() === ICO_SIZES.join(), `config: build/icon.ico holds ${ICO_SIZES.join(', ')} px PNG images`, ico.length ? ico.join(', ') : 'missing or not a valid ICO');
  const png = pngInfo(path.join(repo, 'build', 'icon.png'));
  report(Boolean(png) && png.width === 1024 && png.height === 1024 && png.colorType === 6, 'config: build/icon.png is 1024x1024 RGBA', png ? `${png.width}x${png.height}, colour type ${png.colorType}` : 'missing or not a PNG');
  report(nsis.createDesktopShortcut === false, 'config: no desktop shortcut (nsis.createDesktopShortcut false)');
  report(nsis.createStartMenuShortcut === true && nsis.shortcutName === 'Xeni', 'config: Start menu shortcut "Xeni"');
  const include = typeof nsis.include === 'string' ? path.join(repo, nsis.include) : null;
  const script = include && fs.existsSync(include) ? fs.readFileSync(include, 'utf8') : '';
  report(
    /^!macro customUnInstall\s*$/m.test(script) &&
      script.includes('DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "Xeni"') &&
      script.includes('DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run" "Xeni"'),
    'config: nsis.include removes the "Xeni" Run and StartupApproved values on uninstall',
    String(nsis.include),
  );
}

// --- Static checks ---------------------------------------------------------------------------------

async function staticChecks() {
  console.log(`Checking ${root}`);
  for (const [file, label] of [[exe, 'Xeni.exe'], [archive, 'resources\\app.asar'], [helper, 'resources\\media\\XeniMedia.exe'], [koffiNode, 'koffi.node (app.asar.unpacked)']]) {
    report(fs.existsSync(file), `layout: ${label}`);
  }
  if (!fs.existsSync(exe) || !fs.existsSync(archive)) return;

  const wire = await getCurrentFuseWire(exe);
  for (const [name, wanted] of Object.entries(EXPECTED_FUSES)) {
    const value = wire[FuseV1Options[name]];
    const on = value === 49; // '1'
    report(on === wanted, `fuse ${name} ${wanted ? 'on' : 'off'}`, on ? 'on' : 'off');
  }
  note(`fuse GrantFileProtocolExtraPrivileges is ${wire[FuseV1Options.GrantFileProtocolExtraPrivileges] === 49 ? 'on' : 'off'} (see the audit: needs a decision)`);

  const exeText = fs.readFileSync(exe).toString('latin1');
  const record = /"alg":"SHA256","value":"([0-9a-f]{64})"/.exec(exeText);
  const headerHash = crypto.createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex');
  report(Boolean(record) && record[1] === headerHash, 'asar integrity record in Xeni.exe matches app.asar', record ? `${record[1].slice(0, 12)}… vs ${headerHash.slice(0, 12)}…` : 'no record');
  const level = /requestedExecutionLevel level="(\w+)"/.exec(exeText);
  report(level && level[1] === 'asInvoker', 'manifest: runs as invoker', level ? level[1] : 'not found');

  if (fs.existsSync(helper)) {
    const expected = JSON.parse(asar.extractFile(archive, path.join('src', 'main', 'generated', 'media-helper.json')).toString('utf8'));
    const bytes = fs.readFileSync(helper);
    report(bytes.length === expected.size && crypto.createHash('sha256').update(bytes).digest('hex') === expected.sha256, 'XeniMedia.exe matches the size and SHA-256 recorded in app.asar');
  }

  const entries = asar.listPackage(archive).map((entry) => entry.split(path.sep).join('/').replace(/^\//, ''));
  const unexpected = entries.filter((entry) => FORBIDDEN.test(entry) || !ALLOWED.some((pattern) => pattern.test(entry)));
  report(unexpected.length === 0, `app.asar holds only Xeni's sources and koffi's runtime files (${entries.length} entries)`, unexpected.slice(0, 8).join(', '));

  const underProgramFiles = root.toLowerCase().startsWith(path.resolve(programFiles).toLowerCase() + path.sep);
  if (underProgramFiles) installChecks();
  else note('not under Program Files: the install checks are skipped (build folder)');
}

function installChecks() {
  if (isElevated()) {
    note('this terminal is elevated: run the install checks from a normal (not elevated) terminal');
    failures += 1;
    return;
  }
  for (const dir of [root, path.join(root, 'resources'), path.join(root, 'resources', 'media')]) {
    const probe = path.join(dir, `.xeni-write-test-${process.pid}`);
    let writable = false;
    try {
      fs.writeFileSync(probe, 'x', { flag: 'wx' });
      writable = true;
      fs.rmSync(probe, { force: true });
    } catch {
      // Refused: as it should be.
    }
    report(!writable, `a standard user can't write ${path.relative(path.dirname(root), dir)}`);
  }
  let machine = '';
  let user = '';
  const query = (hive) => {
    try {
      return childProcess.execFileSync('reg', ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, '/s', '/f', 'Xeni', '/d'], { encoding: 'utf8', windowsHide: true });
    } catch {
      return '';
    }
  };
  machine = query('HKLM');
  user = query('HKCU');
  report(/DisplayName\s+REG_SZ\s+Xeni/i.test(machine), 'uninstaller registered for the machine (HKLM)');
  report(!/DisplayName\s+REG_SZ\s+Xeni/i.test(user), 'no per-user install registered (HKCU)');
  const desktops = [path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'), path.join(os.homedir(), 'Desktop')];
  report(!desktops.some((dir) => fs.existsSync(path.join(dir, 'Xeni.lnk'))), 'no desktop shortcut');
  const startMenu = path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Xeni.lnk');
  report(fs.existsSync(startMenu), 'Start menu shortcut for all users');
  // Start with Windows (read only): if this user has the "Xeni" Run value, it starts this
  // install's Xeni.exe, quoted, with no arguments (what src/main/startup.js writes and reads).
  let run = '';
  try {
    run = childProcess.execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'Xeni'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    // No such value: Start with Windows is off for this user.
  }
  const value = /^\s*Xeni\s+REG_SZ\s+(.*?)\s*$/m.exec(run);
  if (value) report(value[1] === `"${exe}"`, 'Start with Windows entry "Xeni" starts this install, no arguments', value[1]);
  else note('Start with Windows is off for this user (no "Xeni" Run value)');
}

// --- Tamper tests ----------------------------------------------------------------------------------

function xeniRunning() {
  try {
    return /^"?Xeni\.exe"?/im.test(childProcess.execFileSync('tasklist', ['/FI', 'IMAGENAME eq Xeni.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }));
  } catch {
    return false;
  }
}

function copyOf(label) {
  const target = path.join(os.tmpdir(), `xeni-tamper-${label}-${process.pid}`);
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(root, target, { recursive: true });
  return target;
}

// Starts the copy's Xeni.exe; resolves with { exited, code, output } once it exits or after
// TAMPER_WAIT_MS (then it is killed), or as soon as output matches `until`.
function runCopy(dir, until) {
  return new Promise((resolve) => {
    const child = childProcess.spawn(path.join(dir, 'Xeni.exe'), [], { cwd: dir, windowsHide: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let done = false;
    const finish = (exited, code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!exited) {
        try {
          childProcess.execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch {
          // Already gone.
        }
      }
      resolve({ exited, code, output });
    };
    const onData = (chunk) => {
      output += chunk.toString('utf8');
      if (until && until.test(output)) finish(false, null);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => finish(true, code));
    child.on('error', () => finish(true, -1));
    const timer = setTimeout(() => finish(false, null), TAMPER_WAIT_MS);
  });
}

async function tamperChecks() {
  if (xeniRunning()) {
    report(false, 'tamper tests: close Xeni first (only one instance can run)');
    return;
  }
  // 1. app.asar: one byte of the header changed (a file name), so its hash no longer matches.
  const asarCopy = copyOf('asar');
  const copiedArchive = path.join(asarCopy, 'resources', 'app.asar');
  const bytes = fs.readFileSync(copiedArchive);
  const at = bytes.indexOf(Buffer.from('"package.json"'));
  if (at < 0 || at > 1024 * 1024) {
    report(false, 'tamper asar: package.json not found in the header');
  } else {
    bytes[at + 1] = 'q'.charCodeAt(0); // "package.json" -> "qackage.json"
    fs.writeFileSync(copiedArchive, bytes);
    const run = await runCopy(asarCopy, null);
    report(run.exited, 'tamper asar: Xeni refuses to start with a modified app.asar', run.exited ? `exit code ${run.code}` : `still running after ${TAMPER_WAIT_MS} ms (killed)`);
  }
  fs.rmSync(asarCopy, { recursive: true, force: true });

  // 2. XeniMedia.exe: one byte appended, so its size and hash no longer match.
  const helperCopy = copyOf('helper');
  fs.appendFileSync(path.join(helperCopy, 'resources', 'media', 'XeniMedia.exe'), Buffer.from([0]));
  const run = await runCopy(helperCopy, /media helper unavailable: (size mismatch|hash mismatch)/);
  report(/media helper unavailable: (size mismatch|hash mismatch)/.test(run.output), 'tamper helper: Xeni refuses a modified XeniMedia.exe', run.output.trim().split(/\r?\n/).filter((line) => line.includes('[xeni]')).slice(-1)[0] || 'no helper message');
  await new Promise((resolve) => setTimeout(resolve, 500)); // let the killed copy release its files
  fs.rmSync(helperCopy, { recursive: true, force: true });
}

(async () => {
  try {
    configChecks();
    await staticChecks();
    if (tamper) await tamperChecks();
    else note('tamper tests skipped (add --tamper)');
  } catch (err) {
    report(false, `check crashed: ${err && err.message}`);
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exitCode = failures ? 1 : 0;
})();
