// A data file that cannot be used (too big, not valid JSON, not the expected shape) is never
// overwritten unseen: it is renamed to <name>.bad-<YYYYMMDD-HHMMSS> in the same folder, then the
// caller carries on with its defaults. At most MAX_KEPT such files are kept per data file (the
// newest). copy: true keeps the file in place and saves a copy instead (used when a readable file
// had some entries that had to be dropped).

const fs = require('fs');
const path = require('path');

const MAX_KEPT = 5;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// The new name, or null if the file could not be moved (the caller then must not write over it).
function quarantine(file, { copy = false } = {}) {
  try {
    let target = `${file}.bad-${stamp()}`;
    for (let n = 2; fs.existsSync(target); n++) target = `${file}.bad-${stamp()}-${n}`;
    if (copy) fs.copyFileSync(file, target);
    else fs.renameSync(file, target);
    const dir = path.dirname(file);
    const prefix = `${path.basename(file)}.bad-`;
    const old = fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
    for (const name of old.slice(0, Math.max(0, old.length - MAX_KEPT))) fs.rmSync(path.join(dir, name), { force: true });
    return target;
  } catch (err) {
    console.error('[xeni] could not set aside a data file:', err && err.code ? err.code : 'error');
    return null;
  }
}

module.exports = { quarantine };
