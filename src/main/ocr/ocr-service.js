// Screen OCR, the engine side: recognizeText(png) reads the text in a picture with XeniOcr.exe, a small
// helper that uses the OCR engine built into Windows (tools/ocr-helper).
//
//   recognizeText(pngBuffer) -> Promise<{ text }>
//     text   the recognized lines joined with "\n", trimmed; '' if nothing was found
//     It rejects only on a real failure: the helper is missing or fails its hash check, no OCR language
//     is installed, the helper crashed, produced bad output, or took longer than 10 seconds.
//
// The helper is started for each call and exits after it: nothing runs while Xeni is idle. The picture
// goes to it on stdin (base64, one line) and the answer comes back on stdout (one JSON line); the
// picture lives in memory only. Same safeguards as media.js:
//   - an absolute path, no shell, the exe's SHA-256 and size checked against the json built with it
//     (src/main/generated/ocr-helper.json, `npm run build:ocr`) right before every start
//   - stdin and stdout only; stderr is read only to log a short note, never used
//   - the answer is size-limited (1 MB) and validated; 10 seconds, then the process is killed
//   - one job at a time: a second call waits for the first to finish
// Nothing about the picture or the text is logged.

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_PNG_BYTES = 40 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_LINES = 5000;
const TIMEOUT_MS = 10 * 1000;
const MAX_STDERR_LOG = 300;

let electronApp = null;
try {
  const electron = require('electron');
  electronApp = electron && typeof electron === 'object' ? electron.app || null : null; // (under plain node, require('electron') is a path)
} catch {
  electronApp = null;
}

let tail = Promise.resolve(); // the end of the queue of jobs
let current = null; // the running job's child process
let stopped = false;

// --- Where things are ---------------------------------------------------------------------------

function helperPath() {
  if (electronApp && electronApp.isPackaged) return path.resolve(process.resourcesPath, 'ocr', 'XeniOcr.exe');
  return path.resolve(__dirname, '..', '..', '..', 'tools', 'ocr-helper', 'XeniOcr.exe');
}

// The expected hash, from the json built with the exe (inside app.asar when packaged).
function expectedHelper() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'generated', 'ocr-helper.json'), 'utf8'));
    if (typeof data.sha256 === 'string' && /^[0-9a-f]{64}$/.test(data.sha256) && Number.isInteger(data.size) && data.size > 0) return data;
  } catch {
    // Missing or unreadable: handled by the caller.
  }
  return null;
}

// Synchronous, so nothing can happen between the check and the start: null if the exe is the one that
// was built (a regular file, the expected size and hash), else the reason it may not be started.
function verifyHelper(exe, expected) {
  if (!expected) return 'no expected hash';
  let before;
  try {
    before = fs.lstatSync(exe);
  } catch {
    return 'not found';
  }
  if (before.isSymbolicLink() || !before.isFile()) return 'not a regular file';
  if (before.size !== expected.size) return 'size mismatch';
  let bytes;
  try {
    bytes = fs.readFileSync(exe);
  } catch {
    return 'unreadable';
  }
  if (bytes.length !== expected.size) return 'size mismatch';
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected.sha256) return 'hash mismatch';
  let after;
  try {
    after = fs.lstatSync(exe);
  } catch {
    return 'not found';
  }
  if (after.isSymbolicLink() || !after.isFile() || after.size !== before.size || after.mtimeMs !== before.mtimeMs) return 'changed while being checked';
  return null;
}

// --- One job ------------------------------------------------------------------------------------

// The helper's answer: { text } or an Error. The output is one JSON line.
function parseAnswer(output) {
  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length !== 1) throw new Error('OCR helper gave an unexpected answer');
  let answer;
  try {
    answer = JSON.parse(lines[0]);
  } catch {
    throw new Error('OCR helper gave an unreadable answer');
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('OCR helper gave an unexpected answer');
  if (answer.ok === false) {
    // eslint-disable-next-line no-control-regex
    const reason = typeof answer.error === 'string' ? answer.error.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 100) : 'unknown';
    throw new Error(`OCR failed: ${reason}`);
  }
  if (answer.ok !== true || !Array.isArray(answer.lines) || answer.lines.length > MAX_LINES || !answer.lines.every((line) => typeof line === 'string')) {
    throw new Error('OCR helper gave an unexpected answer');
  }
  // eslint-disable-next-line no-control-regex
  const text = answer.lines.map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim()).filter(Boolean).join('\n').trim();
  return { text };
}

function runJob(png) {
  return new Promise((resolve, reject) => {
    if (stopped) return reject(new Error('OCR is stopped'));
    if (!Buffer.isBuffer(png) || png.length === 0) return reject(new Error('OCR needs a picture'));
    if (png.length > MAX_PNG_BYTES) return reject(new Error('OCR picture too large'));
    const exe = helperPath();
    const reason = verifyHelper(exe, expectedHelper());
    if (reason) return reject(new Error(`OCR helper unavailable: ${reason}`));

    let child;
    try {
      // Nothing between the check above and this start (all synchronous).
      child = childProcess.spawn(exe, [], {
        shell: false,
        windowsHide: true,
        cwd: os.tmpdir(),
        env: {
          SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || '',
          windir: process.env.windir || process.env.WINDIR || '',
          USERNAME: process.env.USERNAME || '',
          TEMP: os.tmpdir(),
          TMP: os.tmpdir(),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      return reject(new Error('OCR helper could not start'));
    }
    current = child;

    let settled = false;
    let output = '';
    let outputBytes = 0;
    let stderrNote = '';
    const chunks = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (current === child) current = null;
      try { child.kill(); } catch { /* already gone */ }
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('OCR timed out')), TIMEOUT_MS);

    child.stdin.on('error', () => {}); // EPIPE once it has gone
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        finish(new Error('OCR output too large'));
        return;
      }
      chunks.push(chunk);
    });
    // Only to log a short note; never used.
    child.stderr.on('data', (chunk) => {
      if (stderrNote.length < MAX_STDERR_LOG) stderrNote += chunk.toString('utf8', 0, MAX_STDERR_LOG);
    });
    child.on('error', () => finish(new Error('OCR helper could not start')));
    // 'close': all of its output has been read by then.
    child.on('close', (code) => {
      if (settled) return;
      if (stderrNote) console.warn('[xeni] ocr helper stderr:', stderrNote.replace(/\s+/g, ' ').slice(0, MAX_STDERR_LOG));
      output = Buffer.concat(chunks).toString('utf8');
      try {
        finish(null, parseAnswer(output));
      } catch (err) {
        finish(code === 0 || output.trim() ? err : new Error('OCR helper crashed'));
      }
    });

    try {
      child.stdin.end(`${png.toString('base64')}\n`);
    } catch {
      finish(new Error('OCR helper could not be fed'));
    }
  });
}

// --- API ----------------------------------------------------------------------------------------

function recognizeText(pngBuffer) {
  const job = tail.then(() => runJob(pngBuffer));
  tail = job.catch(() => {}); // a failed job does not stop the queue
  return job;
}

// Quit: a job in progress is ended and later calls are refused.
function stop() {
  stopped = true;
  if (current) {
    try { current.kill(); } catch { /* already gone */ }
  }
}

module.exports = { recognizeText, stop };
