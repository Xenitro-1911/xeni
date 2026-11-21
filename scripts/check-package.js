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
const FORBIDDEN = /\.(map|md|env|pdb|lib|h|hh|cs|ico)$|(^|\/)(tests?|__tests__|docs?|tools|scripts|build|archive(?:[-_][^/]*)?|debug|\.env)(\/|$)|(^|\/)[^/]*(?:self[-_]?test|mock|temp-diag|diagnostic)[^/]*$|(^|\/)icon\.png$/i;
const KOFFI = 'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node';
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
let failures = 0;

function report(ok, label, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` (${detail})` : ''}`);
}
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function tree(root, prefix = '') {
  const entries = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const name = prefix + entry.name;
    if (entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory())) throw new Error(`unexpected non-regular entry: ${name}`);
    entries.push(name);
    if (entry.isDirectory()) entries.push(...tree(path.join(root, entry.name), `${name}/`));
  }
  return entries;
}

function checkTree(root) {
  const runtime = /^(?:Xeni\.exe|LICENSE\.electron\.txt|LICENSES\.chromium\.html|chrome_(?:100|200)_percent\.pak|d3dcompiler_47\.dll|dxcompiler\.dll|dxil\.dll|ffmpeg\.dll|icudtl\.dat|resources\.pak|snapshot_blob\.bin|v8_context_snapshot\.bin|vk_swiftshader\.dll|vk_swiftshader_icd\.json|vulkan-1\.dll|locales(?:\/[^/]+\.pak)?|resources(?:\/(?:app\.asar|ZIP-README\.txt|media(?:\/XeniMedia\.exe)?|agent(?:\/XeniRelay\.exe)?|ocr(?:\/XeniOcr\.exe)?|app\.asar\.unpacked))?)$/;
  const unpackedPrefix = 'resources/app.asar.unpacked/';
  const unexpected = tree(root).filter((name) => {
    if (name.startsWith(unpackedPrefix)) {
      const relative = name.slice(unpackedPrefix.length);
      return FORBIDDEN.test(relative) || !ALLOWED.some((pattern) => pattern.test(relative)) || !relative.startsWith('node_modules');
    }
    return !runtime.test(name);
  });
  report(unexpected.length === 0, 'distribution tree contains only runtime files and release resources', unexpected.slice(0, 8).join(', '));
}

function checkSources(archive, actual) {
  const sources = tree(path.join(repo, 'src'), 'src/')
    .filter((name) => path.basename(name) !== '.gitkeep' && fs.statSync(path.join(repo, name)).isFile());
  const archived = actual.filter((name) => name.startsWith('src/') && !asar.statFile(archive, path.join(...name.split('/'))).files);
  const missing = sources.filter((name) => !archived.includes(name));
  const removed = archived.filter((name) => !sources.includes(name));
  const stale = archived.filter((name) => sources.includes(name))
    .filter((name) => !asar.extractFile(archive, path.join(...name.split('/'))).equals(fs.readFileSync(path.join(repo, name))));
  report(missing.length === 0, 'all source files are packaged', missing.slice(0, 8).join(', '));
  report(removed.length === 0, 'bundled source files still exist in the working tree', removed.slice(0, 8).join(', '));
  report(stale.length === 0, 'ASAR sources and generated metadata match the working tree', stale.slice(0, 8).join(', '));
}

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
  report(scripts.dist === 'npm run build:helper && npm run build:relay && npm run build:ocr && electron-builder --win --x64 && npm run check:package', 'config: helpers precede Windows x64 packaging and package checks gate success');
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
  const relay = path.join(root, 'resources', 'agent', 'XeniRelay.exe');
  const ocr = path.join(root, 'resources', 'ocr', 'XeniOcr.exe');
  const koffiNode = path.join(root, 'resources', 'app.asar.unpacked', KOFFI);
  for (const file of [exe, archive, helper, relay, ocr, koffiNode, path.join(root, 'resources', 'ZIP-README.txt')]) {
    const exists = fs.existsSync(file) && fs.statSync(file).isFile();
    report(exists, `layout: ${path.relative(root, file)}`);
  }
  if (fs.existsSync(root)) checkTree(root);
  if (fs.existsSync(archive)) {
    const actual = asar.listPackage(archive).map((entry) => entry.replace(/\\/g, '/').replace(/^\//, ''));
    const unexpected = actual.filter((entry) => FORBIDDEN.test(entry) || !ALLOWED.some((pattern) => pattern.test(entry)));
    report(unexpected.length === 0, 'ASAR contains only application sources, skins, and runtime dependencies', unexpected.slice(0, 8).join(', '));
    checkSources(archive, actual);
  }
  if (!fs.existsSync(exe) || !fs.existsSync(archive) || !fs.existsSync(helper) || !fs.existsSync(relay) || !fs.existsSync(ocr) || !fs.existsSync(koffiNode)) return;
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
  const integrity = entries.filter((entry) => entry.type === 'INTEGRITY').map((entry) => Buffer.from(entry.bin).toString('utf8')).join('\n');
  const headerHash = hash(asar.getRawHeader(archive).headerString);
  report(integrity.includes(headerHash), 'embedded ASAR integrity matches app.asar');
  const manifest = entries.filter((entry) => entry.type === 24).map((entry) => Buffer.from(entry.bin).toString('utf8')).join('\n');
  report(/requestedExecutionLevel\s+level=["']asInvoker["']/.test(manifest), 'manifest: runs as invoker');
  const expected = JSON.parse(asar.extractFile(archive, path.join('src', 'main', 'generated', 'media-helper.json')));
  const helperBytes = fs.readFileSync(helper);
  report(helperBytes.length === expected.size && hash(helperBytes) === expected.sha256, 'helper size and SHA-256 match app.asar');
  const expectedRelay = JSON.parse(asar.extractFile(archive, path.join('src', 'main', 'generated', 'agent-relay.json')));
  const relayBytes = fs.readFileSync(relay);
  report(relayBytes.length === expectedRelay.size && hash(relayBytes) === expectedRelay.sha256, 'agent relay size and SHA-256 match app.asar');
  const expectedOcr = JSON.parse(asar.extractFile(archive, path.join('src', 'main', 'generated', 'ocr-helper.json')));
  const ocrBytes = fs.readFileSync(ocr);
  report(ocrBytes.length === expectedOcr.size && hash(ocrBytes) === expectedOcr.sha256, 'OCR helper size and SHA-256 match app.asar');
  const bundledKoffi = asar.statFile(archive, path.join(...KOFFI.split('/')));
  report(bundledKoffi.unpacked === true, 'Koffi native module is marked unpacked in ASAR');
  const koffiBytes = fs.readFileSync(koffiNode);
  report(koffiBytes.readUInt16LE(koffiBytes.readUInt32LE(0x3c) + 4) === 0x8664, 'Koffi native module is Windows x64');
  if (bundledKoffi.integrity) report(hash(koffiBytes) === bundledKoffi.integrity.hash, 'unpacked Koffi matches its ASAR integrity hash');
  const readme = path.join(root, 'resources', 'ZIP-README.txt');
  if (fs.existsSync(readme)) report(fs.readFileSync(readme).equals(fs.readFileSync(path.join(repo, 'docs', 'ZIP-README.txt'))), 'packaged ZIP instructions match the source');
  report(hash(helperBytes) === hash(fs.readFileSync(path.join(repo, 'tools', 'media-spike', 'XeniMedia.exe'))), 'helper matches current helper build');
  report(hash(relayBytes) === hash(fs.readFileSync(path.join(repo, 'tools', 'agent-relay', 'XeniRelay.exe'))), 'agent relay matches current relay build');
  report(hash(ocrBytes) === hash(fs.readFileSync(path.join(repo, 'tools', 'ocr-helper', 'XeniOcr.exe'))), 'OCR helper matches current OCR helper build');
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
