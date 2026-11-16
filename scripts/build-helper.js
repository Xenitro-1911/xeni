// Builds the media helper (tools/media-spike/XeniMedia.exe) from XeniMedia.cs with the C#
// compiler of .NET Framework 4.x (part of Windows 10/11), then records the exe's SHA-256 and size:
//   tools/media-spike/XeniMedia.exe.sha256   (for people)
//   src/main/generated/media-helper.json     (packaged in app.asar; main checks the exe against it
//                                             before every start)
// Build-time only; Xeni itself never runs this.
//
// This compiler (C# 5) has no /deterministic option, so every build gives a different exe and
// a new hash; the json always matches the exe built with it.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const spike = path.join(root, 'tools', 'media-spike');
const source = path.join(spike, 'XeniMedia.cs');
const exe = path.join(spike, 'XeniMedia.exe');
const generated = path.join(root, 'src', 'main', 'generated');

const windir = process.env.WINDIR || process.env.windir || 'C:\\Windows';
const framework = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const winmd = path.join(windir, 'System32', 'WinMetadata');
const gac = path.join(windir, 'Microsoft.NET', 'assembly', 'GAC_MSIL');
const facade = (name) => path.join(gac, name, 'v4.0_4.0.0.0__b03f5f7f11d50a3a', `${name}.dll`);

const references = [
  path.join(winmd, 'Windows.Foundation.winmd'),
  path.join(winmd, 'Windows.Media.winmd'),
  path.join(winmd, 'Windows.Storage.winmd'),
  path.join(winmd, 'Windows.Graphics.winmd'),
  facade('System.Runtime'),
  facade('System.Threading.Tasks'),
  facade('System.Runtime.InteropServices.WindowsRuntime'),
  path.join(framework, 'System.Web.Extensions.dll'),
];

const csc = path.join(framework, 'csc.exe');
for (const file of [csc, source, ...references]) {
  if (!fs.existsSync(file)) {
    console.error(`build:helper: missing ${file}`);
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
      console.error('build:helper: cannot replace XeniMedia.exe: a running Xeni or XeniMedia.exe may be holding the file. Quit Xeni and its media helper, then retry.');
      process.exit(1);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
}
execFileSync(
  csc,
  [
    '/nologo',
    '/optimize+',
    '/target:exe',
    '/platform:anycpu',
    `/out:${exe}`,
    ...references.map((reference) => `/r:${reference}`),
    source,
  ],
  { stdio: 'inherit', windowsHide: true },
);

const bytes = fs.readFileSync(exe);
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
const size = bytes.length;

fs.writeFileSync(`${exe}.sha256`, `${sha256}  XeniMedia.exe\n`);
fs.mkdirSync(generated, { recursive: true });
fs.writeFileSync(path.join(generated, 'media-helper.json'), `${JSON.stringify({ sha256, size }, null, 2)}\n`);
console.log(`build:helper: XeniMedia.exe ${size} bytes, sha256 ${sha256}`);
