// Zip mode (F9): a drop becomes one zip. The renderer starts it as soon as something is dropped
// (start), and while the name prompt is shown the zip is written in the background into a temp
// file in Xeni's data folder (<userData>/zip-temp); then the shelf takes it under the chosen name
// (finish), or it is deleted (cancel). One zip at a time.
//
//   - dropped folders are included recursively with their structure ("Project" becomes
//     Project/, Project/a.txt, Project/docs/b.txt, ...). Links inside a dropped folder are only
//     followed when they point inside it (and each folder once, so no loops)
//   - a file that can't be read (locked, no permission) is skipped and the rest continue
//   - the originals are only ever read
//   - already-compressed types are stored, everything else deflated (zlib); CRC32, UTF-8 names
//     (general purpose flag bit 11), DOS times plus the extended timestamp (UTC)
//   - no Zip64: more than 65535 entries, or input, an entry or the archive over 4 GB, is refused
//     before anything is written; a write that would still cross it fails
// Files are streamed (never read whole) and written with positional writes: each local header
// is written first and its CRC and sizes filled in after the data, so no data descriptors.
// Everything is async; nothing blocks the main process: the scan stats a folder's children in
// small parallel batches (only links get a realpath), and progress messages (also a heartbeat
// while scanning) go to the renderer at most every PROGRESS_MS. The temp folder is emptied on startup
// and on quit, and only it is ever written to or deleted from.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { app } = require('electron');
const { describeError } = require('./errors');

const ZIP_LIMIT = 0xffffffff; // the most any size or offset can be without Zip64
const MAX_ENTRIES = 0xffff;
const MAX_NAME_BYTES = 0xffff;
const READ_CHUNK = 256 * 1024;
const DEFLATE_LEVEL = 6;
const PROGRESS_MS = 250;
const MAX_NAME_CHARS = 100;
const SCAN_BATCH = 32; // a folder's children stat-ed at once
const FLUSH_BYTES = 1024 * 1024; // output is written in pieces of about this size
const DEFLATE_CHUNK = 64 * 1024;

// Stored as is (deflating them again gains nothing).
const STORED_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'heic', 'heif', 'jxl',
  'mp4', 'm4v', 'mkv', 'mov', 'avi', 'webm', 'wmv', 'flv',
  'mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'wma',
  'zip', '7z', 'rar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lz', 'lzma', 'cab', 'jar', 'apk', 'xpi',
  'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub', 'pdf',
]);

// Reserved Windows device names (as a whole name, or before the first dot).
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

// The zip in progress: { id, aborted, tempPath, state, started (the scan's outcome), promise (the
// write), writeError }.
let job = null;
let sendStatus = () => {};

class ZipRefused extends Error {}

function tempDir() {
  return path.join(app.getPath('userData'), 'zip-temp');
}

// Empty the temp folder (only it; a link in its place is removed, never followed).
function clearTempDir() {
  const dir = tempDir();
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) {
      try {
        fs.unlinkSync(dir);
      } catch {
        fs.rmdirSync(dir);
      }
    } else if (stat.isDirectory()) {
      fs.rmSync(dir, { recursive: true, force: true });
    } else {
      fs.unlinkSync(dir);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[xeni] zip: could not clear temp folder:', describeError(err));
  }
}

async function ensureTempDir() {
  const dir = tempDir();
  await fs.promises.mkdir(dir, { recursive: true });
  const stat = await fs.promises.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('zip temp folder is not a real folder');
  return dir;
}

// --- Scanning what was dropped -------------------------------------------------------------------

const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

// "a.txt" twice at the top: the second becomes "a (2).txt".
function uniqueTopName(name, used) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem} (${n})${ext}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

// Every entry to write, in order: { name (zip path), abs?, dir, size, mtimeMs }. Throws
// ZipRefused if it can't be a zip without Zip64.
async function scan(paths, current) {
  const entries = [];
  const totals = { bytes: 0, estimate: 22 };
  const used = new Set();

  let lastBeatAt = 0;
  const add = (entry) => {
    const now = Date.now();
    if (now - lastBeatAt >= PROGRESS_MS) {
      lastBeatAt = now;
      send({ state: 'progress', progress: 0 }); // still scanning
    }
    const nameBytes = Buffer.byteLength(entry.name, 'utf8');
    if (nameBytes > MAX_NAME_BYTES) return; // too long a path for a zip: skipped
    entries.push(entry);
    totals.bytes += entry.size;
    // Headers (local + central, each with the timestamp extra), and the worst case for the data.
    totals.estimate += 30 + 46 + 2 * (nameBytes + 9) + entry.size + (entry.dir ? 0 : Math.ceil(entry.size / 16000) * 5 + 16);
    if (entries.length > MAX_ENTRIES || totals.bytes > ZIP_LIMIT || totals.estimate > ZIP_LIMIT) throw new ZipRefused('too big');
  };

  // One folder: its own entry, then its children (stat-ed SCAN_BATCH at a time, in order).
  // Links are followed only when they point inside the dropped item; each real folder once.
  const walk = async (dir, prefix, root, visited) => {
    if (current.aborted) throw new Error('aborted');
    let stat;
    try {
      stat = await fs.promises.stat(dir);
    } catch {
      return;
    }
    add({ name: `${prefix}/`, dir: true, size: 0, mtimeMs: stat.mtimeMs });
    let children;
    try {
      children = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable folder: kept empty
    }
    const look = async (child) => {
      const abs = path.join(dir, child.name);
      try {
        if (!child.isSymbolicLink()) return { child, target: abs, info: await fs.promises.stat(abs), real: abs };
        const target = await fs.promises.realpath(abs);
        if (!inside(root, target)) return null;
        return { child, target, info: await fs.promises.stat(target), real: target };
      } catch {
        return null;
      }
    };
    for (let start = 0; start < children.length; start += SCAN_BATCH) {
      if (current.aborted) throw new Error('aborted');
      const found = await Promise.all(children.slice(start, start + SCAN_BATCH).map(look));
      for (const entry of found) {
        if (!entry) continue;
        const name = `${prefix}/${entry.child.name}`;
        if (entry.info.isDirectory()) {
          const key = entry.real.toLowerCase();
          if (visited.has(key)) continue;
          visited.add(key);
          await walk(entry.target, name, root, visited);
        } else if (entry.info.isFile()) {
          add({ name, abs: entry.target, dir: false, size: entry.info.size, mtimeMs: entry.info.mtimeMs });
        }
      }
    }
  };

  for (const dropped of paths) {
    if (current.aborted) throw new Error('aborted');
    let real;
    let stat;
    try {
      real = await fs.promises.realpath(dropped);
      stat = await fs.promises.stat(real);
    } catch {
      continue; // gone or unreadable: skipped
    }
    const base = path.basename(dropped) || path.parse(real).root.replace(/[\\/:]/g, '') || 'Drive';
    const name = uniqueTopName(base, used);
    if (stat.isDirectory()) {
      await walk(real, name, real, new Set([real.toLowerCase()]));
    } else if (stat.isFile()) {
      add({ name, abs: real, dir: false, size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return { entries, bytes: totals.bytes };
}

// --- Writing ------------------------------------------------------------------------------------

// DOS date and time (local), clamped to what they can hold (1980 to 2107).
function dosDateTime(mtimeMs) {
  let date = new Date(Number.isFinite(mtimeMs) ? mtimeMs : Date.now());
  if (date.getFullYear() < 1980) date = new Date(1980, 0, 1);
  if (date.getFullYear() > 2107) date = new Date(2107, 11, 31, 23, 59, 58);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

// Extended timestamp extra field (0x5455): the modification time, UTC seconds.
function timestampExtra(mtimeMs) {
  const extra = Buffer.alloc(9);
  extra.writeUInt16LE(0x5455, 0);
  extra.writeUInt16LE(5, 2);
  extra.writeUInt8(1, 4); // modification time present
  extra.writeUInt32LE(Math.min(0x7fffffff, Math.max(0, Math.floor((mtimeMs || 0) / 1000))), 5);
  return extra;
}

const FLAG_UTF8 = 0x0800;

function localHeader(entry, nameBytes, method, extra) {
  const { time, date } = dosDateTime(entry.mtimeMs);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4); // version needed: 2.0
  header.writeUInt16LE(FLAG_UTF8, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(time, 10);
  header.writeUInt16LE(date, 12);
  // CRC and sizes (14..25) are filled in after the data.
  header.writeUInt16LE(nameBytes.length, 26);
  header.writeUInt16LE(extra.length, 28);
  return Buffer.concat([header, nameBytes, extra]);
}

function centralHeader(record) {
  const { time, date } = dosDateTime(record.mtimeMs);
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4); // made by: MS-DOS / Windows attributes, 2.0
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(FLAG_UTF8, 8);
  header.writeUInt16LE(record.method, 10);
  header.writeUInt16LE(time, 12);
  header.writeUInt16LE(date, 14);
  header.writeUInt32LE(record.crc, 16);
  header.writeUInt32LE(record.compressed, 20);
  header.writeUInt32LE(record.size, 24);
  header.writeUInt16LE(record.nameBytes.length, 28);
  header.writeUInt16LE(record.extra.length, 30);
  header.writeUInt32LE(record.dir ? 0x10 : 0x20, 38); // directory / archive attribute
  header.writeUInt32LE(record.offset, 42);
  return Buffer.concat([header, record.nameBytes, record.extra]);
}

function endOfCentralDirectory(count, size, offset) {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return end;
}

const storedType = (name) => STORED_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase());

// Output goes through one FLUSH_BYTES buffer (a disk write per megabyte, not per chunk or
// header); a header's CRC and sizes are patched in that buffer while it is still there, or
// written into the file where it already is.
async function writeZip(current, scanned) {
  const out = await fs.promises.open(current.tempPath, 'wx');
  const stash = Buffer.allocUnsafe(FLUSH_BYTES);
  let stashLength = 0;
  let stashAt = 0; // the file offset of stash[0]
  let position = 0; // the end of everything written so far (file + stash)
  let readBytes = 0;
  let lastProgressAt = 0;
  const records = [];

  const fileWrite = async (buffer, at) => {
    if (current.aborted) throw new Error('aborted');
    try {
      await out.write(buffer, 0, buffer.length, at);
    } catch (err) {
      current.writeError = err;
      throw err;
    }
  };

  const flush = async () => {
    if (!stashLength) return;
    await fileWrite(stash.subarray(0, stashLength), stashAt);
    stashAt += stashLength;
    stashLength = 0;
  };

  const put = async (buffer) => {
    if (current.aborted) throw new Error('aborted');
    if (position + buffer.length > ZIP_LIMIT) throw new ZipRefused('too big');
    if (stashLength + buffer.length > FLUSH_BYTES) await flush();
    if (buffer.length >= FLUSH_BYTES) {
      await fileWrite(buffer, position);
      stashAt = position + buffer.length;
    } else {
      buffer.copy(stash, stashLength);
      stashLength += buffer.length;
    }
    position += buffer.length;
  };

  const patch = async (buffer, at) => {
    if (at >= stashAt && at + buffer.length <= stashAt + stashLength) {
      buffer.copy(stash, at - stashAt);
      return;
    }
    await flush();
    await fileWrite(buffer, at);
  };

  // A dropped entry: everything from offset on is discarded (anything already in the file is
  // overwritten by what follows, and cut off by the final truncate).
  const rollBack = (offset) => {
    if (offset >= stashAt) {
      stashLength = offset - stashAt;
    } else {
      stashLength = 0;
      stashAt = offset;
    }
    position = offset;
  };

  const progress = () => {
    const now = Date.now();
    if (now - lastProgressAt < PROGRESS_MS) return;
    lastProgressAt = now;
    send({ state: 'progress', progress: scanned.bytes ? Math.min(1, readBytes / scanned.bytes) : 1 });
  };

  try {
    for (const entry of scanned.entries) {
      const nameBytes = Buffer.from(entry.name, 'utf8');
      const extra = timestampExtra(entry.mtimeMs);
      const offset = position;
      if (entry.dir) {
        await put(localHeader(entry, nameBytes, 0, extra));
        records.push({ nameBytes, extra, method: 0, crc: 0, compressed: 0, size: 0, offset, dir: true, mtimeMs: entry.mtimeMs });
        continue;
      }
      let input;
      try {
        input = await fs.promises.open(entry.abs, 'r');
      } catch {
        continue; // can't be read (locked, no permission): skipped
      }
      const method = entry.size === 0 || storedType(entry.name) ? 0 : 8;
      let crc = 0;
      let size = 0;
      let compressed = 0;
      try {
        await put(localHeader(entry, nameBytes, method, extra));
        const counter = new Transform({
          transform(chunk, _encoding, callback) {
            crc = zlib.crc32(chunk, crc);
            size += chunk.length;
            readBytes += chunk.length;
            callback(null, chunk);
          },
        });
        const stages = [input.createReadStream({ highWaterMark: READ_CHUNK, autoClose: false }), counter];
        if (method === 8) stages.push(zlib.createDeflateRaw({ level: DEFLATE_LEVEL, chunkSize: DEFLATE_CHUNK }));
        await pipeline(...stages, async (source) => {
          for await (const chunk of source) {
            await put(chunk);
            compressed += chunk.length;
            progress();
          }
        });
        if (size > ZIP_LIMIT) throw new ZipRefused('too big');
        const sizes = Buffer.alloc(12);
        sizes.writeUInt32LE(crc >>> 0, 0);
        sizes.writeUInt32LE(compressed, 4);
        sizes.writeUInt32LE(size, 8);
        await patch(sizes, offset + 14);
        records.push({ nameBytes, extra, method, crc: crc >>> 0, compressed, size, offset, dir: false, mtimeMs: entry.mtimeMs });
      } catch (err) {
        if (current.aborted || current.writeError || err instanceof ZipRefused) throw err;
        // A read failed part-way: this entry is dropped.
        rollBack(offset);
      } finally {
        await input.close().catch(() => {});
      }
    }
    if (!records.length) throw new Error('nothing could be read');
    const centralStart = position;
    for (const record of records) await put(centralHeader(record));
    await put(endOfCentralDirectory(records.length, position - centralStart, centralStart));
    await flush();
    await out.truncate(position); // drops anything left past the end by a dropped entry
  } finally {
    await out.close().catch(() => {});
  }
}

function send(status) {
  try {
    sendStatus(status);
  } catch {
    // The window may be gone.
  }
}

async function removeTemp(current) {
  if (!current.tempPath) return;
  await fs.promises.rm(current.tempPath, { force: true }).catch(() => {});
}

// --- The zip's name ------------------------------------------------------------------------------

function defaultName() {
  const now = new Date();
  const two = (n) => String(n).padStart(2, '0');
  return `Xeni ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}-${two(now.getMinutes())}`;
}

const trimEnds = (text) => text.replace(/^[\s.]+|[\s.]+$/g, '');

// The file name for what was typed: no \ / : * ? " < > | (or control characters), no spaces or
// dots at the ends, at most MAX_NAME_CHARS, ".zip" once, never a reserved device name, and the
// date-and-time default when empty.
function zipFileName(typed) {
  let base = trimEnds(String(typed || '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ''));
  if (/\.zip$/i.test(base)) base = trimEnds(base.slice(0, -4));
  base = trimEnds(Array.from(base).slice(0, MAX_NAME_CHARS).join(''));
  if (!base) base = defaultName();
  const dot = base.indexOf('.');
  const stem = dot < 0 ? base : base.slice(0, dot);
  if (RESERVED_NAME.test(stem.trim())) base = `${stem.trimEnd()}_${base.slice(stem.length)}`;
  return `${base}.zip`;
}

// --- The job -------------------------------------------------------------------------------------

// sendZipStatus({ state: 'progress', progress } | { state: 'failed' }): to the renderer.
function init(sendZipStatus) {
  sendStatus = sendZipStatus;
  clearTempDir(); // left over from a crash
}

// Start a zip of these (validated, absolute) paths. The job is registered at once (finish and
// cancel can find it while it scans); the scan comes first, and if what was dropped can't make a
// zip (too big, nothing readable) nothing is created. Then it writes in the background.
// Resolves when the scan is done: { ok: true } or { ok: false, reason: 'busy' | 'too-big' |
// 'empty' | 'failed' }.
function start(paths) {
  if (job) return Promise.resolve({ ok: false, reason: 'busy' });
  const current = { id: crypto.randomUUID(), aborted: false, tempPath: null, state: 'scanning', started: null, promise: null, writeError: null };
  job = current;
  console.log(`[TEMP-DIAG] zip: start, ${paths.length} dropped`); // TEMP-DIAG
  current.started = scanAndWrite(current, paths).then(
    (result) => {
      console.log(`[TEMP-DIAG] zip: scan ${result.ok ? 'ok' : `refused (${result.reason})`}`); // TEMP-DIAG
      if (!result.ok && job === current) job = null;
      return result;
    },
    (err) => {
      console.warn('[xeni] zip: could not start:', describeError(err));
      if (job === current) job = null;
      return { ok: false, reason: 'failed' };
    },
  );
  return current.started;
}

async function scanAndWrite(current, paths) {
  const began = Date.now();
  let scanned;
  try {
    scanned = await scan(paths, current);
  } catch (err) {
    return { ok: false, reason: err instanceof ZipRefused ? 'too-big' : 'failed' };
  }
  console.log(`[TEMP-DIAG] zip: scanned ${scanned.entries.length} entries, ${scanned.bytes} bytes in ${Date.now() - began} ms`); // TEMP-DIAG
  if (current.aborted) return { ok: false, reason: 'failed' };
  if (!scanned.entries.length) return { ok: false, reason: 'empty' };
  try {
    current.tempPath = path.join(await ensureTempDir(), `${current.id}.zip`);
  } catch (err) {
    console.warn('[xeni] zip: no temp folder:', describeError(err));
    return { ok: false, reason: 'failed' };
  }
  if (current.aborted) return { ok: false, reason: 'failed' };
  current.state = 'writing';
  const writing = Date.now();
  current.promise = writeZip(current, scanned).then(
    () => {
      current.state = 'done';
      console.log(`[TEMP-DIAG] zip: written in ${Date.now() - writing} ms`); // TEMP-DIAG
    },
    async (err) => {
      current.state = 'failed';
      await removeTemp(current);
      if (current.aborted) {
        console.log('[TEMP-DIAG] zip: writing stopped (cancelled)'); // TEMP-DIAG
        return;
      }
      console.warn('[xeni] zip: could not write the zip:', describeError(err));
      if (job === current) job = null;
      send({ state: 'failed' });
    },
  );
  return { ok: true };
}

// Enter: once scanned and written, the zip goes to the shelf as typedName (cleaned, made unique
// there). addToShelf(tempPath, fileName) moves it in. { ok }.
async function finish(typedName, addToShelf) {
  const current = job;
  if (!current) return { ok: false };
  const started = await current.started;
  if (!started || !started.ok || !current.promise) {
    if (job === current) job = null;
    return { ok: false };
  }
  await current.promise;
  if (current.state !== 'done' || current.aborted) {
    if (job === current) job = null;
    return { ok: false };
  }
  try {
    await addToShelf(current.tempPath, zipFileName(typedName));
    console.log('[TEMP-DIAG] zip: added to the shelf'); // TEMP-DIAG
    return { ok: true };
  } catch (err) {
    console.warn('[xeni] zip: could not add the zip to the shelf:', describeError(err));
    await removeTemp(current);
    return { ok: false };
  } finally {
    if (job === current) job = null;
  }
}

// Esc: stop writing and delete the temp file.
async function cancel() {
  const current = job;
  if (!current) return;
  console.log(`[TEMP-DIAG] zip: cancel (was ${current.state})`); // TEMP-DIAG
  current.aborted = true;
  job = null;
  await current.started.catch(() => {});
  if (current.promise) await current.promise.catch(() => {});
  await removeTemp(current);
}

// Quitting: stop writing; the temp folder is emptied (a file still open is removed on the next
// start).
function stop() {
  if (job) job.aborted = true;
  job = null;
  clearTempDir();
}

module.exports = { init, start, finish, cancel, stop, zipFileName };
