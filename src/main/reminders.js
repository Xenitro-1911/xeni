// Reminders: the store and the scheduler, in the main process. The renderer only sees sanitized
// copies (list) and asks for changes by id; every argument is validated here.
//
//   storage   reminders.json in userData: { version: 1, reminders: [...] }, read with a 2 MB
//             limit and validated entry by entry (a bad entry is dropped, never the file).
//             Saves are debounced (SAVE_DEBOUNCE_MS) and atomic: the previous good save goes to
//             reminders.json.bak (itself written to a temp file and renamed), then the new data
//             to reminders.json.tmp, renamed over reminders.json. On quit a pending save is
//             written at once (sync). An unreadable or invalid file falls back to the .bak, then
//             to an empty list; the corrupt file is never copied into the .bak
//   done      there is no "done" state: setDone is the one place a reminder is completed (the
//             list's menu, the editor, the alert's Done button all come here). A repeating
//             reminder moves to its next occurrence after now and stays; any other (a one-time
//             one, or a repeating one with no next occurrence) is DELETED, from the list and the
//             saved file. Entries a version before saved as done ("done": true) are dropped when
//             the file is loaded, and the file is written again without them (the migration)
//   schedule  no polling: one timeout, at the soonest due moment (snoozedUntil if set, else
//             dueAt) of a reminder not yet announced. Recomputed after every change, on system
//             resume and unlock, and when Windows reports a clock change (WM_TIMECHANGE, hooked
//             in index.js). A due moment is announced once ("due" event; notifiedFor remembers
//             it, saved with the reminder, never sent to the renderer). Setting a due moment in
//             the past announces nothing
//   launch    reminders whose moment passed while Xeni wasn't running: the non-repeating ones are
//             counted into ONE "missed" event ({ count, ids }, sent once the renderer is ready);
//             the repeating ones move to their next future occurrence, silently
//   repeat    repeat needs a dueAt (an undated reminder is stored 'none')
//
// Nothing about reminders (titles) is logged; only real failures, through describeError.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { describeError } = require('./errors');
const dates = require('../shared/reminders-dates');

const SCHEMA_VERSION = 1;
const MAX_REMINDERS = 500;
const MAX_TITLE_CHARS = 200;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const SAVE_DEBOUNCE_MS = 400;
const SAVE_RETRY_MS = 5000; // after a failed save (the file may be held by a scanner for a moment)
const MAX_SNOOZE_MINUTES = 7 * 24 * 60;
const MAX_TIMEOUT_MS = 0x7fffffff; // setTimeout's limit (~24.8 days): a later moment re-arms then
const TIMER_SLACK_MS = 20; // fire just after the moment, never just before it
const MIN_YEAR = 1970;
const MAX_YEAR = 9999;
const REPEATS = dates.REPEATS;
const PATCH_KEYS = new Set(['title', 'dueAt', 'repeat']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value) => typeof value === 'string' && value.length === 36 && UUID.test(value);

// Internal records: the public fields plus notifiedFor (the moment already announced, or null).
let reminders = [];
let callbacks = { changed: () => {}, due: () => {}, missed: () => {} };
let scheduleTimer = null;
let saveTimer = null;
let saving = false;
let dirty = false;
let stopped = false;
let migratedDone = false; // the file just loaded held entries saved as done (dropped; it is rewritten)
let lastGoodJson = null; // the last valid file content (loaded or saved): what the .bak gets
let pendingMissed = null; // { count, ids } until the renderer is ready

// --- Validation ---------------------------------------------------------------------------------

// Control characters stripped, trimmed, 1 to MAX_TITLE_CHARS characters; null otherwise.
function cleanTitle(value) {
  if (typeof value !== 'string' || value.length > 4 * MAX_TITLE_CHARS) return null;
  // eslint-disable-next-line no-control-regex
  const title = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(title);
  return chars.length >= 1 && chars.length <= MAX_TITLE_CHARS ? title : null;
}

// An ISO moment normalized to toISOString(), null for null, undefined when invalid.
function cleanMoment(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > 40) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  const year = new Date(time).getUTCFullYear();
  if (year < MIN_YEAR || year > MAX_YEAR) return undefined;
  return new Date(time).toISOString();
}

const toTime = (iso) => (iso ? Date.parse(iso) : NaN);
const nowIso = () => new Date().toISOString();

// A stored entry, sanitized; null to drop it.
function sanitizeStored(entry, seen) {
  if (entry === null || typeof entry !== 'object') return null;
  if (entry.done === true) {
    migratedDone = true; // a finished reminder from before: deleted, not kept
    return null;
  }
  if (!isId(entry.id) || seen.has(entry.id.toLowerCase())) return null;
  const title = cleanTitle(entry.title);
  if (!title) return null;
  const moment = (value) => {
    const clean = cleanMoment(value === undefined ? null : value);
    return clean === undefined ? null : clean;
  };
  const dueAt = moment(entry.dueAt);
  const repeat = dueAt && REPEATS.includes(entry.repeat) ? entry.repeat : 'none';
  const createdAt = moment(entry.createdAt) || nowIso();
  const updatedAt = moment(entry.updatedAt) || createdAt;
  seen.add(entry.id.toLowerCase());
  return {
    id: entry.id.toLowerCase(),
    title,
    dueAt,
    repeat,
    snoozedUntil: moment(entry.snoozedUntil),
    createdAt,
    updatedAt,
    notifiedFor: moment(entry.notifiedFor),
    anchorDay: repeat === 'monthly' && Number.isInteger(entry.anchorDay) && entry.anchorDay >= 1 && entry.anchorDay <= 31 ? entry.anchorDay : anchorOf({ repeat, dueAt }),
  };
}

// The day of the month a monthly series is on (a stored dueAt may carry a clamped day: Feb 28 of
// a series on the 31st, which is why it is kept); null for any other reminder.
function anchorOf(r) {
  return r.repeat === 'monthly' && r.dueAt ? new Date(r.dueAt).getDate() : null;
}

// What the renderer gets: the public fields only, as a fresh object.
function publicCopy(r) {
  return {
    id: r.id,
    title: r.title,
    dueAt: r.dueAt,
    repeat: r.repeat,
    snoozedUntil: r.snoozedUntil,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// --- Storage ------------------------------------------------------------------------------------

function dataFile() {
  return path.join(app.getPath('userData'), 'reminders.json');
}

// The reminders in a file, or null if it is missing, too big, not JSON or not a reminders file.
function readFile(file) {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
    const text = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(text);
    if (saved === null || typeof saved !== 'object' || !Number.isInteger(saved.version) || saved.version < 1) return null;
    if (!Array.isArray(saved.reminders)) return null;
    // A newer version is read as far as it matches this one (unknown fields are dropped).
    const seen = new Set();
    const list = [];
    for (const entry of saved.reminders) {
      if (list.length >= MAX_REMINDERS) break;
      const clean = sanitizeStored(entry, seen);
      if (clean) list.push(clean);
    }
    return { list, text };
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[xeni] reminders: could not read', path.basename(file) + ':', describeError(err));
    return null;
  }
}

function load() {
  migratedDone = false;
  const result = loadFiles();
  if (migratedDone) dirty = true; // writes the file again without the finished entries
  return result;
}

function loadFiles() {
  const file = dataFile();
  const main = readFile(file);
  if (main) {
    lastGoodJson = main.text;
    return main.list;
  }
  const backup = readFile(`${file}.bak`);
  if (backup) {
    if (fs.existsSync(file)) console.warn('[xeni] reminders: reminders.json is unreadable, using the backup');
    lastGoodJson = backup.text;
    dirty = true; // writes a good reminders.json again
    return backup.list;
  }
  return [];
}

function serialize() {
  return JSON.stringify({ version: SCHEMA_VERSION, reminders });
}

function scheduleSave() {
  dirty = true;
  if (stopped) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushSaves().catch((err) => console.error('[xeni] reminders: could not save:', describeError(err)));
  }, SAVE_DEBOUNCE_MS);
}

async function writeAtomic(file, text) {
  const temp = `${file}.tmp`;
  await fs.promises.writeFile(temp, text, 'utf8');
  if (stopped) return false; // the quit's sync write has the latest data
  await fs.promises.rename(temp, file);
  return true;
}

// One write at a time; changes made meanwhile are written right after.
async function flushSaves() {
  if (saving) return;
  saving = true;
  const file = dataFile();
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    while (dirty && !stopped) {
      dirty = false;
      const text = serialize();
      try {
        if (lastGoodJson !== null && lastGoodJson !== text) await writeAtomic(`${file}.bak`, lastGoodJson);
        if (await writeAtomic(file, text)) lastGoodJson = text;
      } catch (err) {
        console.error('[xeni] reminders: could not save:', describeError(err));
        dirty = true; // not written: the quit's flush still has it, and it is tried again soon
        if (!stopped) {
          clearTimeout(saveTimer);
          saveTimer = setTimeout(() => {
            saveTimer = null;
            flushSaves().catch(() => {});
          }, SAVE_RETRY_MS);
        }
        break;
      }
    }
  } finally {
    saving = false;
  }
}

// Quitting: a pending save is written now.
function flushSync() {
  if (!dirty && !saving) return; // (an async write still under way may not finish before quit)
  dirty = false;
  const file = dataFile();
  const text = serialize();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (lastGoodJson !== null && lastGoodJson !== text) {
      fs.writeFileSync(`${file}.bak.quit.tmp`, lastGoodJson, 'utf8');
      fs.renameSync(`${file}.bak.quit.tmp`, `${file}.bak`);
    }
    fs.writeFileSync(`${file}.quit.tmp`, text, 'utf8');
    fs.renameSync(`${file}.quit.tmp`, file);
    lastGoodJson = text;
  } catch (err) {
    console.error('[xeni] reminders: could not save on quit:', describeError(err));
  }
}

// --- The scheduler ------------------------------------------------------------------------------

// The moment a reminder is due (its snooze if set), or null.
function momentOf(r) {
  return r.snoozedUntil || r.dueAt;
}

const announced = (r, moment) => r.notifiedFor === moment;

function emit(name, payload) {
  try {
    callbacks[name](payload);
  } catch (err) {
    console.error(`[xeni] reminders: ${name} handler failed:`, describeError(err));
  }
}

// Announces what is due, saves, and arms the one timeout for what comes next.
function runSchedule() {
  clearTimeout(scheduleTimer);
  scheduleTimer = null;
  if (stopped) return;
  const now = Date.now();
  let save = false;
  const due = [];
  for (const r of reminders) {
    const moment = momentOf(r);
    if (!moment || toTime(moment) > now || announced(r, moment)) continue;
    r.notifiedFor = moment;
    save = true;
    due.push(publicCopy(r));
  }
  if (save) scheduleSave();
  for (const reminder of due) emit('due', reminder);
  arm(now);
}

function arm(now) {
  let next = Infinity;
  for (const r of reminders) {
    const moment = momentOf(r);
    if (moment && !announced(r, moment)) next = Math.min(next, toTime(moment));
  }
  if (!Number.isFinite(next)) return;
  const delay = Math.min(MAX_TIMEOUT_MS, Math.max(0, next - now) + TIMER_SLACK_MS);
  scheduleTimer = setTimeout(runSchedule, delay);
}

// After a change made through the API: saved, the renderer told, the timeout re-armed.
function commit() {
  scheduleSave();
  emit('changed');
  runSchedule();
}

// A due moment set in the past is taken as already announced.
function settleNotified(r, now) {
  const moment = momentOf(r);
  r.notifiedFor = moment && toTime(moment) <= now ? moment : null;
}

// --- Launch ------------------------------------------------------------------------------------

// A repeating reminder moves to its next occurrence after `now` (snooze and announcement cleared).
// False when it has none.
function advance(r, now) {
  const next = toTime(r.dueAt) > now ? r.dueAt : dates.nextOccurrence(r.dueAt, r.repeat, now, r.anchorDay);
  if (!next) return false;
  r.dueAt = next;
  r.snoozedUntil = null;
  r.notifiedFor = null;
  r.updatedAt = nowIso();
  return true;
}

function catchUp() {
  const now = Date.now();
  const missed = [];
  let changed = false;
  for (const r of reminders) {
    const moment = momentOf(r);
    if (!moment || toTime(moment) > now) continue;
    // A repeating one that was announced has had its alert window (it cannot outlive a restart):
    // it moves on like one that was never announced.
    if (r.repeat !== 'none' && r.dueAt && advance(r, now)) {
      changed = true;
      continue;
    }
    if (announced(r, moment)) continue;
    r.notifiedFor = moment;
    missed.push(r.id);
    changed = true;
  }
  if (changed) scheduleSave();
  pendingMissed = missed.length ? { count: missed.length, ids: missed } : null;
}

// --- API (called by index.js after its sender checks) --------------------------------------------

function find(id) {
  if (!isId(id)) return null;
  const key = id.toLowerCase();
  return reminders.find((r) => r.id === key) || null;
}

// Every reminder, sorted: dated ones by dueAt (soonest first), then undated ones; ties by
// createdAt.
function list() {
  const order = (r) => (r.dueAt ? toTime(r.dueAt) : Infinity);
  return reminders
    .slice()
    .sort((a, b) => order(a) - order(b) || toTime(a.createdAt) - toTime(b.createdAt))
    .map(publicCopy);
}

// data { title, dueAt?, repeat? } (only these keys). The new reminder, or null.
function create(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  if (Object.keys(data).some((key) => !PATCH_KEYS.has(key))) return null;
  if (reminders.length >= MAX_REMINDERS) return null;
  const title = cleanTitle(data.title);
  const dueAt = cleanMoment(data.dueAt === undefined ? null : data.dueAt);
  const repeat = data.repeat === undefined ? 'none' : data.repeat;
  if (!title || dueAt === undefined || !REPEATS.includes(repeat)) return null;
  const now = Date.now();
  const stamp = new Date(now).toISOString();
  const r = {
    id: crypto.randomUUID(),
    title,
    dueAt,
    repeat: dueAt ? repeat : 'none',
    snoozedUntil: null,
    createdAt: stamp,
    updatedAt: stamp,
    notifiedFor: null,
  };
  r.anchorDay = anchorOf(r);
  settleNotified(r, now);
  reminders.push(r);
  commit();
  return publicCopy(r);
}

// patch: any of { title, dueAt, repeat } (only these keys). The updated reminder, or null.
// A new dueAt clears the snooze.
function update(id, patch) {
  const r = find(id);
  if (!r || patch === null || typeof patch !== 'object' || Array.isArray(patch)) return null;
  const keys = Object.keys(patch);
  if (!keys.length || keys.some((key) => !PATCH_KEYS.has(key))) return null;
  const next = { title: r.title, dueAt: r.dueAt, repeat: r.repeat };
  if ('title' in patch) {
    next.title = cleanTitle(patch.title);
    if (!next.title) return null;
  }
  if ('dueAt' in patch) {
    next.dueAt = cleanMoment(patch.dueAt);
    if (next.dueAt === undefined) return null;
  }
  if ('repeat' in patch) {
    if (!REPEATS.includes(patch.repeat)) return null;
    next.repeat = patch.repeat;
  }
  const dueChanged = next.dueAt !== r.dueAt;
  const repeatBefore = r.repeat;
  r.title = next.title;
  r.dueAt = next.dueAt;
  r.repeat = next.dueAt ? next.repeat : 'none';
  if (dueChanged || r.repeat !== repeatBefore) r.anchorDay = anchorOf(r); // a new date or repeat: a new anchor
  if (dueChanged) {
    r.snoozedUntil = null;
    settleNotified(r, Date.now());
  }
  r.updatedAt = nowIso();
  commit();
  return publicCopy(r);
}

function remove(id) {
  const r = find(id);
  if (!r) return false;
  reminders = reminders.filter((item) => item !== r);
  commit();
  return true;
}

// Done: THE place a reminder is completed (every entry point: the list's menu, the editor, the
// alert's Done button). A repeating reminder moves to its next occurrence after now, its snooze
// cleared, and stays. Anything else is deleted: a one-time reminder, or a repeating one with no
// next occurrence left. Returns the reminder's public copy (for a deleted one, with
// deleted: true), or null when there is no such reminder. The change is saved and sent like any
// other (commit), so the lists, the calendar's dots and the notch's count all follow.
function setDone(id) {
  const r = find(id);
  if (!r) return null;
  const now = Date.now();
  const next = r.repeat !== 'none' && r.dueAt ? dates.nextOccurrence(r.dueAt, r.repeat, Math.max(now, toTime(r.dueAt)), r.anchorDay) : null;
  if (next) {
    r.dueAt = next;
    r.snoozedUntil = null;
    r.notifiedFor = null;
    r.updatedAt = nowIso();
    commit();
    return publicCopy(r);
  }
  const copy = publicCopy(r);
  reminders = reminders.filter((item) => item !== r);
  commit();
  return { ...copy, deleted: true };
}

// The alert of a repeating reminder ended without Done or Snooze (it timed out, Esc, a click): the
// series moves on to its next occurrence now, so it keeps repeating. Anything else (not
// repeating, not announced, moved on already, due later): nothing. True when it moved.
function alertEnded(id) {
  const r = find(id);
  if (!r || r.repeat === 'none' || !r.dueAt) return false;
  const now = Date.now();
  const moment = momentOf(r);
  if (!moment || toTime(moment) > now || !announced(r, moment)) return false;
  if (!advance(r, now)) return false;
  commit();
  return true;
}

// minutes: a whole number, 1 to MAX_SNOOZE_MINUTES. The reminder, or null.
function snooze(id, minutes) {
  const r = find(id);
  if (!r || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_SNOOZE_MINUTES) return null;
  r.snoozedUntil = new Date(Date.now() + minutes * 60000).toISOString();
  r.notifiedFor = null;
  r.updatedAt = nowIso();
  commit();
  return publicCopy(r);
}

// --- Lifecycle ----------------------------------------------------------------------------------

// handlers { changed (), due (reminder), missed ({ count, ids }) }.
function init(handlers) {
  callbacks = { ...callbacks, ...handlers };
  reminders = load();
  catchUp();
  if (dirty) scheduleSave();
  runSchedule();
}

// The renderer has loaded: the launch's missed event, once.
function rendererReady() {
  if (!pendingMissed) return;
  const missed = pendingMissed;
  pendingMissed = null;
  emit('missed', missed);
}

// Resume, unlock, or a clock change: due moments are checked against the new now.
function checkNow() {
  runSchedule();
}

function stop() {
  clearTimeout(scheduleTimer);
  scheduleTimer = null;
  clearTimeout(saveTimer);
  saveTimer = null;
  stopped = true;
  flushSync();
}

module.exports = { MAX_REMINDERS, MAX_TITLE_CHARS, MAX_SNOOZE_MINUTES, isId, init, list, create, update, remove, setDone, snooze, alertEnded, rendererReady, checkNow, stop };
