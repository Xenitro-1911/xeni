// electron-builder "afterSign" hook: VMP-signs the packed app with castLabs EVS (Widevine needs a
// VMP-signed Xeni.exe). Runs python -m castlabs_evs.vmp sign-pkg on the app directory, then
// verify-pkg.
//
// Why afterSign and not afterPack: electron-builder flips the fuses and edits the exe's resources
// (icon, version, ASAR integrity) AFTER afterPack, and either one invalidates a VMP signature.
// afterSign runs once the exe is final, after code signing (we have none yet; if it is ever added
// it runs before this hook, which is the order castLabs requires for Windows), and before any
// target (ZIP now, NSIS if added) packs the directory. With no certificate configured it still runs.
//
// Fails the build with a clear message when Python, castlabs-evs or the EVS login is missing.
// Credentials are never passed or printed: the EVS login is read by castlabs-evs from its own
// config; output lines that look like they hold secrets are dropped before printing.

const { spawnSync } = require('child_process');

const PYTHON = process.env.PYTHON || 'python';
const SECRET_LINE = /pass(word|wd)?|token|secret|authori[sz]ation|bearer|credential|api[_-]?key/i;

function run(args) {
  const result = spawnSync(PYTHON, args, { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const text = `${result.stdout || ''}${result.stderr || ''}`
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => (SECRET_LINE.test(line) ? '[line hidden]' : line))
    .join('\n');
  return { ok: result.status === 0 && !result.error, missing: result.error && result.error.code === 'ENOENT', text };
}

exports.default = async function vmpSign(context) {
  if (context.electronPlatformName !== 'win32') return;
  const appDir = context.appOutDir;
  const hint = context.packager.appInfo.productFilename;

  if (run(['--version']).missing) {
    throw new Error(`VMP signing: Python was not found (tried "${PYTHON}"). Install Python 3 and run: pip install castlabs-evs (set PYTHON to use another command).`);
  }
  if (!run(['-c', 'import castlabs_evs']).ok) {
    throw new Error('VMP signing: the castlabs-evs package is missing. Run: pip install castlabs-evs, then log in once: python -m castlabs_evs.account reauth');
  }

  console.log(`  • VMP signing ${appDir} (castLabs EVS)`);
  const signed = run(['-m', 'castlabs_evs.vmp', '-n', 'sign-pkg', '-H', hint, appDir]);
  if (signed.text) console.log(signed.text);
  if (!signed.ok) {
    throw new Error('VMP signing failed. Most likely the EVS login is missing or expired: run "python -m castlabs_evs.account reauth" and build again. (Details above; secrets are hidden.)');
  }
  const verified = run(['-m', 'castlabs_evs.vmp', '-n', 'verify-pkg', '-H', hint, appDir]);
  if (!verified.ok) {
    if (verified.text) console.log(verified.text);
    throw new Error('VMP verification failed after signing: the packed executable was changed after it was signed.');
  }
  console.log('  • VMP signature verified');
};
