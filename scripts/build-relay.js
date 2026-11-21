// Builds the agent relay (tools/agent-relay/XeniRelay.exe) from XeniRelay.cs with the C# compiler
// of .NET Framework 4.x (part of Windows 10/11), then records its SHA-256 and size:
//   tools/agent-relay/XeniRelay.exe.sha256   (for people)
//   src/main/generated/agent-relay.json      (packaged in app.asar; main checks the exe against it)
// Separate from build-helper.js so rebuilding one never changes the other's hash.
// Built as a Windows (GUI subsystem) program: no console window can flash when an agent runs it.
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'tools', 'agent-relay');
const source = path.join(dir, 'XeniRelay.cs');
const exe = path.join(dir, 'XeniRelay.exe');
const generated = path.join(root, 'src', 'main', 'generated');
const windir = process.env.WINDIR || process.env.windir || 'C:\\Windows';
const framework = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const csc = path.join(framework, 'csc.exe');
const extensions = path.join(framework, 'System.Web.Extensions.dll');

for (const file of [csc, source, extensions]) {
  if (!fs.existsSync(file)) {
    console.error(`build:relay: missing ${file}`);
    process.exit(1);
  }
}
try {
  fs.rmSync(exe, { force: true });
} catch (err) {
  console.error('build:relay: cannot replace XeniRelay.exe (in use?):', err.message);
  process.exit(1);
}
execFileSync(csc, ['/nologo', '/optimize+', '/target:winexe', '/platform:anycpu', `/out:${exe}`, `/r:${extensions}`, source],
  { stdio: 'inherit', windowsHide: true });

const bytes = fs.readFileSync(exe);
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
fs.writeFileSync(`${exe}.sha256`, `${sha256}  XeniRelay.exe\n`);
fs.mkdirSync(generated, { recursive: true });
fs.writeFileSync(path.join(generated, 'agent-relay.json'), `${JSON.stringify({ sha256, size: bytes.length }, null, 2)}\n`);
console.log(`build:relay: XeniRelay.exe ${bytes.length} bytes, sha256 ${sha256}`);
