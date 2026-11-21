// Builds the OCR helper (tools/ocr-helper/XeniOcr.exe) from XeniOcr.cs with the C# compiler of
// .NET Framework 4.x (part of Windows 10/11), then records the exe's SHA-256 and size:
//   tools/ocr-helper/XeniOcr.exe.sha256   (for people)
//   src/main/generated/ocr-helper.json    (packaged in app.asar; main checks the exe against it
//                                          before every start)
// Build-time only; Xeni itself never runs this. Separate from build-helper.js (the media helper) so
// rebuilding one never changes the other's hash.
//
// This compiler (C# 5) has no /deterministic option, so every build gives a different exe and
// a new hash; the json always matches the exe built with it.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'tools', 'ocr-helper');
const source = path.join(dir, 'XeniOcr.cs');
const exe = path.join(dir, 'XeniOcr.exe');
const generated = path.join(root, 'src', 'main', 'generated');

const windir = process.env.WINDIR || process.env.windir || 'C:\\Windows';
const framework = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const winmd = path.join(windir, 'System32', 'WinMetadata');
const gac = path.join(windir, 'Microsoft.NET', 'assembly', 'GAC_MSIL');
const facade = (name) => path.join(gac, name, 'v4.0_4.0.0.0__b03f5f7f11d50a3a', `${name}.dll`);

const references = [
  path.join(winmd, 'Windows.Foundation.winmd'),
  path.join(winmd, 'Windows.Globalization.winmd'),
  path.join(winmd, 'Windows.Graphics.winmd'),
  path.join(winmd, 'Windows.Media.winmd'),
  path.join(winmd, 'Windows.Storage.winmd'),
  facade('System.Runtime'),
  facade('System.Threading.Tasks'),
  facade('System.Runtime.InteropServices.WindowsRuntime'),
];

const csc = path.join(framework, 'csc.exe');
for (const file of [csc, source, ...references]) {
  if (!fs.existsSync(file)) {
    console.error(`build:ocr: missing ${file}`);
    process.exit(1);
  }
}

// Windows can retain the executable briefly after its process exits.
for (let attempt = 0; ; attempt++) {
  try {
    fs.rmSync(exe, { force: true });
    break;
  } catch (err) {
    if (!['EPERM', 'EBUSY'].includes(err.code)) throw err;
    if (attempt === 4) {
      console.error('build:ocr: cannot replace XeniOcr.exe: a running Xeni or XeniOcr.exe may be holding the file. Quit Xeni and retry.');
      process.exit(1);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}
execFileSync(
  csc,
  ['/nologo', '/optimize+', '/target:exe', '/platform:anycpu', `/out:${exe}`, ...references.map((reference) => `/r:${reference}`), source],
  { stdio: 'inherit', windowsHide: true },
);

const bytes = fs.readFileSync(exe);
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
const size = bytes.length;

fs.writeFileSync(`${exe}.sha256`, `${sha256}  XeniOcr.exe\n`);
fs.mkdirSync(generated, { recursive: true });
fs.writeFileSync(path.join(generated, 'ocr-helper.json'), `${JSON.stringify({ sha256, size }, null, 2)}\n`);
console.log(`build:ocr: XeniOcr.exe ${size} bytes, sha256 ${sha256}`);
