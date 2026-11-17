// Static ZIP release checks. Never launches Xeni or reads/writes startup registration.
// node scripts/check-package.js                  checks win-unpacked and ZIPs in dist
// node scripts/check-package.js <folder|zip> ...  checks extracted folders and/or ZIP archives
// ZIP inputs are extracted into a fresh temporary directory, checked, then removed.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const asar = require('@electron/asar');
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');
const { NtExecutable, NtExecutableResource, Resource } = require('resedit');

const repo = path.resolve(__dirname, '..');
const dist = path.join(repo, 'dist');
const packageJson = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
const EXPECTED_FUSES = {
  RunAsNode: false,
  EnableCookieEncryption: true,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  GrantFileProtocolExtraPrivileges: true,
};
// castLabs EVS signs only binaries whose fuses are this exact set (docs/electron-castlabs.md); any
// other fuse must stay at its default, and LoadBrowserProcessSpecificV8Snapshot must be off.
const CASTLABS_REQUIRED_OFF = { LoadBrowserProcessSpecificV8Snapshot: false };
const CASTLABS_TAG = /\+wvcus$/;
const FILE_PROTOCOL_REASON = 'must stay on while the page loads via file:// from app.asar';
const ALLOWED = [
  /^package\.json$/,
  /^src(\/|$)/,
  /^assets(\/skins(\/[a-z0-9-]{1,24}(\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.(json|svg))?)?)?$/,
  /^node_modules(\/@koromix)?$/,
  /^node_modules\/koffi(\/(LICENSE\.txt|package\.json|cnoke\.cjs|index\.c?js|indirect\.c?js))?$/,
  /^node_modules\/koffi\/src(\/koffi(\/(index|indirect)\.c?js|\/src(\/(static\.c?js|trampolines\.cjs|abi))?)?)?$/,
  /^node_modules\/@koromix\/koffi-win32-x64(\/(index\.js|package\.json|win32_x64(\/koffi\.node)?))?$/,
];
const FORBIDDEN = /\.(map|md|env|pdb|lib|h|hh|cs|ico)$|(^|\/)(tests?|__tests__|docs?|tools|build|\.env)(\/|$)|(^|\/)icon\.png$/i;
const KOFFI = 'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node';
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
let failures = 0;

function report(ok, label, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` (${detail})` : ''}`);
}
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function iconImages() {
  const data = fs.readFileSync(path.resolve(repo, packageJson.build.win.icon));
  if (data.length < 6 || data.readUInt16LE(0) !== 0 || data.readUInt16LE(2) !== 1) throw new Error('invalid ICO header');
  const images = [];
  for (let i = 0; i < data.readUInt16LE(4); i++) {
    const at = 6 + i * 16;
    const size = data[at] || 256;
    const length = data.readUInt32LE(at + 8);
    const offset = data.readUInt32LE(at + 12);
    if (offset + length > data.length) throw new Error('invalid ICO image range');
    const png = data.subarray(offset, offset + length);
    if ((data[at + 1] || 256) !== size || png.length < 33 ||
        png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
        png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size || png[25] !== 6) throw new Error('invalid ICO PNG');
    images.push({ size, bytes: png });
  }
  return images;
}

function configChecks() {
  const { build, scripts } = packageJson;
  report(JSON.stringify(build.win.target) === JSON.stringify([{ target: 'zip', arch: ['x64'] }]), 'config: Windows x64 ZIP target');
  report(scripts.dist === 'npm run build:helper && electron-builder --win --x64', 'config: helper precedes Windows x64 packaging');
  report(CASTLABS_TAG.test(String(build.electronVersion)), 'config: build uses the castLabs Electron release (+wvcus)', String(build.electronVersion));
  report(String(packageJson.devDependencies?.electron).endsWith('castlabs/electron-releases' + (String(packageJson.devDependencies?.electron).includes('.git#') ? '.git' : '') + '#v' + String(build.electronVersion).replace(/^v/, '')), 'config: electron devDependency is the same castLabs release');
  report(build.electronDownload?.mirror === 'https://github.com/castlabs/electron-releases/releases/download/v', 'config: castLabs download mirror');
  report(typeof build.afterSign === 'string' && fs.existsSync(path.resolve(repo, build.afterSign)), 'config: VMP signing hook (afterSign)');
  report(scripts.postinstall === 'node scripts/ensure-electron.js' && /castlabs_evs\.vmp/.test(scripts['sign:dev'] || ''), 'config: postinstall download and sign:dev scripts');
  report(build.asar === true, 'config: ASAR enabled');
  report(build.asarUnpack?.includes('node_modules/@koromix/koffi-win32-x64/**/*'), 'config: Koffi x64 explicitly unpacked');
  report(build.win.requestedExecutionLevel === 'asInvoker', 'config: asInvoker');
  for (const [name, wanted] of Object.entries(EXPECTED_FUSES)) {
    const key = name[0].toLowerCase() + name.slice(1);
    report(build.electronFuses?.[key] === wanted, `config: fuse ${name} ${wanted ? 'on' : 'off'}`,
      name === 'GrantFileProtocolExtraPrivileges' ? FILE_PROTOCOL_REASON : '');
  }
  report(iconImages().map((image) => image.size).join() === ICO_SIZES.join(), 'config: ICO contains 16,24,32,48,64,128,256 px RGBA PNGs');
}

async function checkFolder(root) {
  console.log(`Checking ${root}`);
  const exe = path.join(root, 'Xeni.exe');
  const archive = path.join(root, 'resources', 'app.asar');
  const helper = path.join(root, 'resources', 'media', 'XeniMedia.exe');
  const koffiNode = path.join(root, 'resources', 'app.asar.unpacked', KOFFI);
  for (const file of [exe, archive, helper, koffiNode, path.join(root, 'resources', 'ZIP-README.txt')]) {
    const exists = fs.existsSync(file) && fs.statSync(file).isFile();
    report(exists, `layout: ${path.relative(root, file)}`);
  }
  if (!fs.existsSync(exe) || !fs.existsSync(archive) || !fs.existsSync(helper) || !fs.existsSync(koffiNode)) return;
  const exeBytes = fs.readFileSync(exe);
  const pe = NtExecutable.from(exeBytes, { ignoreCert: true });
  const entries = NtExecutableResource.from(pe).entries;
  const groups = Resource.IconGroupEntry.fromEntries(entries);
  const images = iconImages();
  report(groups.some((group) => images.every((image) => group.icons.some((icon) => {
    const entry = entries.find((entry) => entry.type === 3 && entry.id === icon.iconID && entry.lang === group.lang);
    return entry && Buffer.from(entry.bin).equals(image.bytes);
  }))), 'Xeni.exe embeds the configured application icon');
  const machine = exeBytes.readUInt16LE(exeBytes.readUInt32LE(0x3c) + 4);
  report(machine === 0x8664, 'Xeni.exe is Windows x64');
  const wire = await getCurrentFuseWire(exe);
  for (const [name, wanted] of Object.entries(EXPECTED_FUSES)) {
    report(wire[FuseV1Options[name]] === (wanted ? 49 : 48), `fuse ${name} ${wanted ? 'on' : 'off'}`,
      name === 'GrantFileProtocolExtraPrivileges' ? FILE_PROTOCOL_REASON : '');
  }
  // castLabs Electron, VMP-signed (afterSign hook: scripts/vmp-sign.js). `version` is Electron's own
  // version file; the .sig is what Widevine's Verified Media Path checks.
  const versionFile = path.join(root, 'version');
  report(fs.existsSync(versionFile) && CASTLABS_TAG.test(fs.readFileSync(versionFile, 'utf8').trim()), 'runtime is the castLabs Electron build (+wvcus)');
  const sig = path.join(root, 'Xeni.exe.sig');
  report(fs.existsSync(sig) && fs.statSync(sig).size > 0, 'Xeni.exe.sig (VMP signature) is present');
  for (const [name, wanted] of Object.entries(CASTLABS_REQUIRED_OFF)) {
    report(wire[FuseV1Options[name]] === (wanted ? 49 : 48), `fuse ${name} ${wanted ? 'on' : 'off'}`, 'castLabs EVS only signs this value');
  }
  const integrity = entries.filter((entry) => entry.type === 'INTEGRITY').map((entry) => Buffer.from(entry.bin).toString('utf8')).join('\n');
  const headerHash = hash(asar.getRawHeader(archive).headerString);
  report(integrity.includes(headerHash), 'embedded ASAR integrity matches app.asar');
  const manifest = entries.filter((entry) => entry.type === 24).map((entry) => Buffer.from(entry.bin).toString('utf8')).join('\n');
  report(/requestedExecutionLevel\s+level=["']asInvoker["']/.test(manifest), 'manifest: runs as invoker');
  const expected = JSON.parse(asar.extractFile(archive, path.join('src', 'main', 'generated', 'media-helper.json')));
  const helperBytes = fs.readFileSync(helper);
  report(helperBytes.length === expected.size && hash(helperBytes) === expected.sha256, 'helper size and SHA-256 match app.asar');
  const bundledKoffi = asar.statFile(archive, path.join(...KOFFI.split('/')));
  report(bundledKoffi.unpacked === true, 'Koffi native module is marked unpacked in ASAR');
  const koffiBytes = fs.readFileSync(koffiNode);
  report(koffiBytes.readUInt16LE(koffiBytes.readUInt32LE(0x3c) + 4) === 0x8664, 'Koffi native module is Windows x64');
  if (bundledKoffi.integrity) report(hash(koffiBytes) === bundledKoffi.integrity.hash, 'unpacked Koffi matches its ASAR integrity hash');
  const readme = path.join(root, 'resources', 'ZIP-README.txt');
  if (fs.existsSync(readme)) report(fs.readFileSync(readme).equals(fs.readFileSync(path.join(repo, 'docs', 'ZIP-README.txt'))), 'packaged ZIP instructions match the source');
  const actual = asar.listPackage(archive).map((entry) => entry.replace(/\\/g, '/').replace(/^\//, ''));
  const unexpected = actual.filter((entry) => FORBIDDEN.test(entry) || !ALLOWED.some((pattern) => pattern.test(entry)));
  report(unexpected.length === 0, 'ASAR contains only application sources, skins, and runtime dependencies', unexpected.slice(0, 8).join(', '));
  // A stale build can pass internal hashes; compare its source and helper metadata too.
  const stale = actual.filter((entry) => entry.startsWith('src/') && fs.existsSync(path.join(repo, entry)) && fs.statSync(path.join(repo, entry)).isFile())
    .filter((name) => !asar.extractFile(archive, path.join(...name.split('/'))).equals(fs.readFileSync(path.join(repo, name))));
  report(stale.length === 0, 'ASAR sources and generated metadata match the working tree', stale.slice(0, 8).join(', '));
  report(hash(helperBytes) === hash(fs.readFileSync(path.join(repo, 'tools', 'media-spike', 'XeniMedia.exe'))), 'helper matches current helper build');
}

async function checkInput(input) {
  const absolute = path.resolve(input);
  if (!/\.zip$/i.test(absolute)) return checkFolder(absolute);
  const tempBase = path.resolve(os.tmpdir());
  const temporary = fs.mkdtempSync(path.join(tempBase, 'xeni-zip-check-'));
  try {
    const { default: extract } = await import('@electron-internal/extract-zip');
    await extract(absolute, { dir: temporary });
    await checkFolder(temporary);
  } finally {
    if (!path.resolve(temporary).startsWith(tempBase + path.sep)) throw new Error('temporary cleanup escaped its root');
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

(async () => {
  try {
    configChecks();
    const inputs = process.argv.slice(2);
    if (inputs.some((arg) => arg.startsWith('--'))) throw new Error('pass extracted folders or ZIP paths; this checker only performs static checks');
    if (!inputs.length) {
      inputs.push(path.join(dist, 'win-unpacked'));
      const zips = fs.existsSync(dist) ? fs.readdirSync(dist).filter((name) => /^Xeni.*\.zip$/i.test(name)) : [];
      report(zips.length > 0, 'distribution ZIP exists in dist');
      inputs.push(...zips.map((name) => path.join(dist, name)));
    }
    for (const input of inputs) {
      try { await checkInput(input); } catch (err) { report(false, `${input}: ${err.message}`); }
    }
  } catch (err) {
    report(false, `check failed: ${err.message}`);
  }
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exitCode = failures ? 1 : 0;
})();
