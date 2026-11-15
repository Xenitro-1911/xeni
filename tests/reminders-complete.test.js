// Tests for completing a reminder (src/main/reminders.js setDone): a finished reminder is DELETED,
// from the list and from the saved file; a repeating one moves to its next occurrence; entries a
// version before saved as done are dropped on load; and what the notch shows (the circle's count
// and ring, an alert for the reminder) follows. Plain node; electron is stubbed (the store only
// needs app.getPath):  node tests/reminders-complete.test.js
// Everything happens in a throw-away folder. Not packaged (the build takes src/** and
// package.json only).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xeni-reminders-test-'));
const file = path.join(root, 'reminders.json');
const electron = { app: { getPath: () => root } };
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === 'electron' ? 'electron-stub' : resolve.call(this, request, ...rest);
};
require.cache['electron-stub'] = { id: 'electron-stub', filename: 'electron-stub', loaded: true, exports: electron };
console.warn = () => {};
console.error = () => {};

const storePath = path.join(__dirname, '../src/main/reminders.js');
const datesPath = path.join(__dirname, '../src/shared/reminders-dates.js');
const circle = require(path.join(__dirname, '../src/shared/reminders-circle.js'));
const { createAlertCore } = require(path.join(__dirname, '../src/renderer/notch/reminder-alert-core.js'));

const stores = []; // every store a test started: each has its one scheduler timeout, stopped at the end
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
let passed = 0;

// A fresh copy of the store module (it keeps its list in module state), started on a given file.
function freshStore({ dates } = {}) {
  delete require.cache[storePath];
  if (dates) require.cache[require.resolve(datesPath)].exports = dates;
  const store = require(storePath);
  stores.push(store);
  const events = { changed: 0, due: [], missed: [] };
  store.init({ changed: () => events.changed++, due: (r) => events.due.push(r), missed: (m) => events.missed.push(m) });
  return { store, events };
}

const realDates = require(datesPath);
const inHours = (hours) => new Date(Date.now() + hours * 3600000).toISOString();
const saved = () => JSON.parse(fs.readFileSync(file, 'utf8'));

async function test(name, fn) {
  try {
    fs.rmSync(file, { force: true });
    fs.rmSync(`${file}.bak`, { force: true });
    require.cache[require.resolve(datesPath)].exports = realDates;
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

(async () => {
  await test('one-time reminder done: deleted from the list and from the saved file', async () => {
    const { store, events } = freshStore();
    const a = store.create({ title: 'Call mom', dueAt: inHours(2) });
    const b = store.create({ title: 'Stay', dueAt: inHours(3) });
    events.changed = 0;
    const result = store.setDone(a.id);
    assert.strictEqual(result.deleted, true, 'reported as deleted');
    assert.strictEqual(result.id, a.id);
    assert.deepStrictEqual(store.list().map((r) => r.id), [b.id], 'gone from the list');
    assert.ok(events.changed >= 1, 'the renderer is told, so the I1 list, day rows, dots and count follow');
    assert.strictEqual(store.setDone(a.id), null, 'completing it twice finds nothing');
    store.stop(); // writes the file now
    assert.deepStrictEqual(saved().reminders.map((r) => r.id), [b.id], 'gone from the persisted file');
    for (const stored of saved().reminders) {
      assert.ok(!('done' in stored) && !('doneAt' in stored), 'the file has no done state at all');
    }
  });

  await test('an undated one-time reminder is deleted too', async () => {
    const { store } = freshStore();
    const a = store.create({ title: 'Someday' });
    assert.strictEqual(store.setDone(a.id).deleted, true);
    assert.deepStrictEqual(store.list(), []);
  });

  await test('repeating reminder done: moves to its next occurrence, stays, is not deleted', async () => {
    const { store } = freshStore();
    const due = new Date(Date.now() - 2 * 3600000).toISOString(); // it was due 2 hours ago
    const a = store.create({ title: 'Vitamins', dueAt: due, repeat: 'daily' });
    const result = store.setDone(a.id);
    assert.ok(result && !result.deleted, 'not deleted');
    assert.strictEqual(store.list().length, 1);
    const moved = store.list()[0];
    assert.ok(Date.parse(moved.dueAt) > Date.now(), 'its next date is in the future');
    assert.ok(Date.parse(moved.dueAt) <= Date.now() + 24 * 3600000, 'the next daily one');
    assert.strictEqual(moved.snoozedUntil, null, 'a snooze is cleared');
    assert.strictEqual(moved.repeat, 'daily');
    assert.ok(!('done' in moved));
    // Done again: it moves again, still there.
    assert.ok(!store.setDone(a.id).deleted);
    assert.strictEqual(store.list().length, 1);
  });

  await test('repeating weekly and monthly move on too', async () => {
    const { store } = freshStore();
    const w = store.create({ title: 'Weekly', dueAt: inHours(-30), repeat: 'weekly' });
    const m = store.create({ title: 'Monthly', dueAt: inHours(-30), repeat: 'monthly' });
    store.setDone(w.id);
    store.setDone(m.id);
    const byId = new Map(store.list().map((r) => [r.id, r]));
    assert.ok(Date.parse(byId.get(w.id).dueAt) > Date.now() + 5 * 24 * 3600000);
    assert.ok(Date.parse(byId.get(m.id).dueAt) > Date.now() + 20 * 24 * 3600000);
  });

  await test('a repeating reminder with no next occurrence left is deleted like a one-time one', async () => {
    const { store } = freshStore({ dates: { ...realDates, nextOccurrence: () => null } });
    const a = store.create({ title: 'Last one', dueAt: inHours(-1), repeat: 'daily' });
    const result = store.setDone(a.id);
    assert.strictEqual(result.deleted, true);
    assert.deepStrictEqual(store.list(), []);
  });

  await test('the file is written, and what is done stays gone after a restart', async () => {
    const first = freshStore();
    const a = first.store.create({ title: 'Gone', dueAt: inHours(5) });
    const b = first.store.create({ title: 'Kept', dueAt: inHours(6) });
    first.store.setDone(a.id);
    first.store.stop();
    const second = freshStore();
    assert.deepStrictEqual(second.store.list().map((r) => r.id), [b.id]);
    second.store.stop();
  });

  await test('migration: reminders saved as done by an older version are dropped on load, and the file rewritten', async () => {
    const id = (n) => `0000000${n}-0000-4000-8000-000000000000`;
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        reminders: [
          { id: id(1), title: 'Old done', dueAt: inHours(-5), repeat: 'none', done: true, doneAt: inHours(-4), snoozedUntil: null, createdAt: inHours(-9), updatedAt: inHours(-4) },
          { id: id(2), title: 'Still open', dueAt: inHours(8), repeat: 'none', done: false, doneAt: null, snoozedUntil: null, createdAt: inHours(-9), updatedAt: inHours(-9) },
          { id: id(3), title: 'Old done, repeating', dueAt: inHours(-5), repeat: 'daily', done: true, doneAt: inHours(-4), snoozedUntil: null, createdAt: inHours(-9), updatedAt: inHours(-4) },
        ],
      }),
    );
    const { store } = freshStore();
    assert.deepStrictEqual(store.list().map((r) => r.title), ['Still open'], 'the finished ones are not loaded');
    assert.ok(store.list().every((r) => !('done' in r) && !('doneAt' in r)));
    await sleep(700); // the debounced save writes the migrated file
    assert.deepStrictEqual(saved().reminders.map((r) => r.title), ['Still open'], 'the file no longer holds them');
    assert.ok(fs.existsSync(`${file}.bak`), 'the previous file is kept as the backup');
    store.stop();
    // A second load has nothing left to migrate.
    const again = freshStore();
    assert.deepStrictEqual(again.store.list().map((r) => r.title), ['Still open']);
    again.store.stop();
  });

  await test('migration: a missing file, a corrupt file and a corrupt file with a backup do not crash', async () => {
    assert.deepStrictEqual(freshStore().store.list(), []); // missing
    fs.writeFileSync(file, '{not json');
    assert.deepStrictEqual(freshStore().store.list(), []); // corrupt, no backup
    const id = '00000009-0000-4000-8000-000000000000';
    fs.writeFileSync(`${file}.bak`, JSON.stringify({ version: 1, reminders: [{ id, title: 'From the backup', dueAt: null, repeat: 'none', done: true }, { id: '0000000a-0000-4000-8000-000000000000', title: 'Open one', dueAt: null, repeat: 'none' }] }));
    const { store } = freshStore(); // corrupt main file: the backup, with its finished entry dropped
    assert.deepStrictEqual(store.list().map((r) => r.title), ['Open one']);
    store.stop();
  });

  await test('the circle: the count and the ring only count reminders that exist; the last one going ends the ring', async () => {
    const { store } = freshStore();
    assert.deepStrictEqual(circle.circleState(store.list()), { count: 0, ring: false, label: '0' });
    const a = store.create({ title: 'One', dueAt: inHours(1) });
    const b = store.create({ title: 'Two', dueAt: inHours(2) });
    assert.deepStrictEqual(circle.circleState(store.list()), { count: 2, ring: true, label: '2' });
    store.setDone(a.id);
    assert.deepStrictEqual(circle.circleState(store.list()), { count: 1, ring: true, label: '1' });
    store.setDone(b.id);
    assert.deepStrictEqual(circle.circleState(store.list()), { count: 0, ring: false, label: '0' }, 'the ring disappears');
    // A repeating one still counts: it did not go.
    const r = store.create({ title: 'Daily', dueAt: inHours(-1), repeat: 'daily' });
    store.setDone(r.id);
    assert.strictEqual(circle.circleState(store.list()).count, 1);
  });

  await test('the circle label caps at 99+', async () => {
    assert.strictEqual(circle.circleState(new Array(99).fill({})).label, '99');
    assert.strictEqual(circle.circleState(new Array(100).fill({})).label, '99+');
    assert.strictEqual(circle.circleState(null).count, 0);
  });

  await test('done from the alert: the alert ends first (its alarm stops), then the reminder is deleted', async () => {
    const { store } = freshStore();
    const a = store.create({ title: 'Fires now', dueAt: inHours(-0.001) });
    const core = createAlertCore();
    core.addDue({ id: a.id, title: a.title, dueAt: a.dueAt }, Date.now());
    core.show(core.take(), Date.now());
    // The alert's Done button: the alert goes (stopping its sound), then main completes it.
    const stopped = core.stop('done');
    assert.strictEqual(stopped.stopSound, true);
    assert.strictEqual(store.setDone(a.id).deleted, true);
    assert.deepStrictEqual(store.list(), []);
    // The list change that follows finds nothing left to end.
    assert.deepStrictEqual(core.sync(store.list()), { ended: null, changed: false });
  });

  await test('done elsewhere while the alert shows: a one-time reminder is gone, a repeating one moved: the alert and alarm end', async () => {
    const { store } = freshStore();
    const once = store.create({ title: 'Once', dueAt: inHours(-0.001) });
    const daily = store.create({ title: 'Daily', dueAt: inHours(-0.001), repeat: 'daily' });
    for (const reminder of [once, daily]) {
      const core = createAlertCore();
      core.addDue({ id: reminder.id, title: reminder.title, dueAt: reminder.dueAt }, Date.now());
      core.show(core.take(), Date.now());
      assert.deepStrictEqual(core.sync(store.list()), { ended: null, changed: false }, 'nothing changed yet: it stays');
      store.setDone(reminder.id); // from the list's menu, say
      const result = core.sync(store.list());
      assert.ok(result.ended && result.ended.stopSound === true, `${reminder.title}: the alert and its alarm end`);
      assert.strictEqual(core.shown(), null);
    }
  });

  for (const store of stores) store.stop();
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`reminders complete: ${passed} tests passed`);
})().catch((err) => {
  console.error(err);
  for (const store of stores) store.stop();
  fs.rmSync(root, { recursive: true, force: true });
  process.exit(1);
});
