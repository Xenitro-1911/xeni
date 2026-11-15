// Tests for the reminder alert's bookkeeping (src/renderer/notch/reminder-alert-core.js): grouping
// reminders that fire together into one alert and one sound, and every way the shown alert (and
// so its sound) ends. Plain node, no dependencies:  node tests/reminder-alert.test.js
// Not packaged (the build takes src/** and package.json only).

const assert = require('assert');
const path = require('path');
const { createAlertCore, REASONS } = require(path.join(__dirname, '../src/renderer/notch/reminder-alert-core.js'));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

const r = (id) => ({ id, title: `Reminder ${id}` });

// A core with one due alert shown at time 1000.
function shownAlert(...ids) {
  const core = createAlertCore({ groupMs: 1500 });
  for (const id of ids) core.addDue(r(id), 1000);
  const item = core.take();
  const { startSound } = core.show(item, 1000);
  return { core, item, startSound };
}

test('one reminder: its own alert; the first time it is shown its sound starts', () => {
  const { core, item, startSound } = shownAlert('a');
  assert.strictEqual(item.reminders.length, 1);
  assert.strictEqual(startSound, true);
  assert.strictEqual(core.shown().item, item);
});

test('reminders firing together are ONE combined alert and one sound', () => {
  const core = createAlertCore({ groupMs: 1500 });
  assert.strictEqual(core.addDue(r('a'), 1000), 'queued');
  assert.strictEqual(core.addDue(r('b'), 1000), 'merged-queued');
  assert.strictEqual(core.addDue(r('c'), 1400), 'merged-queued');
  assert.strictEqual(core.pending(), 1);
  const item = core.take();
  assert.deepStrictEqual(item.reminders.map((x) => x.id), ['a', 'b', 'c']);
  assert.strictEqual(core.show(item, 1500).startSound, true);
});

test('one that fires just after the alert showed joins it: no second sound, no new alert', () => {
  const { core } = shownAlert('a');
  assert.strictEqual(core.addDue(r('b'), 1800), 'merged-shown');
  assert.strictEqual(core.pending(), 0);
  assert.deepStrictEqual(core.shown().item.reminders.map((x) => x.id), ['a', 'b']);
});

test('one that fires later is its own alert, waiting; it has its own sound when its turn comes', () => {
  const { core } = shownAlert('a');
  assert.strictEqual(core.addDue(r('b'), 5000), 'queued');
  assert.strictEqual(core.pending(), 1);
  core.stop('timeout');
  const next = core.take();
  assert.strictEqual(core.show(next, 21000).startSound, true);
});

test('the same reminder twice is not added twice', () => {
  const { core } = shownAlert('a');
  assert.strictEqual(core.addDue(r('a'), 1100), 'duplicate');
  core.addDue(r('b'), 9000);
  assert.strictEqual(core.addDue(r('b'), 9100), 'duplicate');
  assert.strictEqual(core.pending(), 1);
});

test('every way the shown alert ends also stops its sound', () => {
  for (const reason of ['timeout', 'click', 'done', 'snooze', 'esc']) {
    const { core } = shownAlert('a');
    const result = core.stop(reason);
    assert.strictEqual(result.stopSound, true, reason);
    assert.strictEqual(result.requeue, false, reason);
    assert.strictEqual(core.shown(), null, reason);
  }
  assert.ok(REASONS.includes('esc') && REASONS.includes('click') && REASONS.includes('done'));
});

test('stopping with nothing shown does nothing (a second Esc, a late timeout)', () => {
  const { core } = shownAlert('a');
  assert.strictEqual(core.stop('esc').reason, 'esc');
  assert.strictEqual(core.stop('esc'), null);
  assert.strictEqual(core.stop('timeout'), null);
});

test('marked done elsewhere: its alert and sound end', () => {
  const { core } = shownAlert('a');
  const result = core.reminderDone('a');
  assert.strictEqual(result.ended.reason, 'reminder-done');
  assert.strictEqual(result.ended.stopSound, true);
  assert.strictEqual(core.shown(), null);
});

test('one of several marked done: the alert carries on (sound and timer too), with the rest', () => {
  const { core } = shownAlert('a', 'b', 'c');
  const result = core.reminderDone('b');
  assert.deepStrictEqual(result, { changed: true });
  assert.deepStrictEqual(core.shown().item.reminders.map((x) => x.id), ['a', 'c']);
  core.reminderDone('a');
  const last = core.reminderDone('c');
  assert.ok(last.ended, 'the last one ends it');
});

test('a waiting alert loses a reminder marked done; an emptied one is dropped', () => {
  const { core } = shownAlert('a');
  core.addDue(r('b'), 9000);
  core.addDue(r('c'), 9100);
  assert.deepStrictEqual(core.reminderDone('b'), {});
  assert.deepStrictEqual(core.queue[0].reminders.map((x) => x.id), ['c']);
  core.reminderDone('c');
  assert.strictEqual(core.pending(), 0);
  assert.ok(core.shown(), 'the shown alert is untouched');
});

test('paused (the island was taken): it goes back to the front and returns without a new sound', () => {
  const { core, item } = shownAlert('a');
  core.addDue(r('b'), 9000);
  const result = core.stop('paused');
  assert.strictEqual(result.requeue, true);
  assert.strictEqual(result.stopSound, true);
  assert.strictEqual(core.queue[0], item);
  const again = core.take();
  assert.strictEqual(again, item);
  assert.strictEqual(core.show(again, 30000).startSound, false, 'it comes back quietly');
});

test('sync: a reminder gone from the list (completed and deleted) ends its alert and alarm', () => {
  const { core } = shownAlert('a');
  assert.deepStrictEqual(core.sync([{ id: 'a', dueAt: null }]), { ended: null, changed: false }, 'still there: nothing');
  const result = core.sync([]);
  assert.strictEqual(result.ended.reason, 'reminder-done');
  assert.strictEqual(result.ended.stopSound, true);
  assert.strictEqual(core.shown(), null);
});

test('sync: a repeating reminder completed elsewhere has moved to its next date: its alert and alarm end', () => {
  const core = createAlertCore();
  core.addDue({ id: 'a', title: 'Daily', dueAt: '2026-11-14T09:00:00.000Z' }, 1000);
  core.show(core.take(), 1000);
  assert.deepStrictEqual(core.sync([{ id: 'a', dueAt: '2026-11-14T09:00:00.000Z' }]), { ended: null, changed: false });
  const result = core.sync([{ id: 'a', dueAt: '2026-11-15T09:00:00.000Z' }]);
  assert.ok(result.ended && result.ended.stopSound);
});

test('sync: one of a combined alert completed elsewhere leaves the rest; waiting ones are trimmed', () => {
  const { core } = shownAlert('a', 'b', 'c');
  core.addDue(r('d'), 9000);
  core.addDue(r('e'), 9100);
  const result = core.sync([{ id: 'a', dueAt: null }, { id: 'c', dueAt: null }, { id: 'e', dueAt: null }]);
  assert.deepStrictEqual(result, { ended: null, changed: true });
  assert.deepStrictEqual(core.shown().item.reminders.map((x) => x.id), ['a', 'c']);
  assert.deepStrictEqual(core.queue[0].reminders.map((x) => x.id), ['e']);
  const last = core.sync([]);
  assert.ok(last.ended, 'everything gone: the alert ends');
  assert.strictEqual(core.pending(), 0);
});

test('missed-reminders messages are alerts of their own, with one sound', () => {
  const core = createAlertCore();
  core.addMissed(3);
  const item = core.take();
  assert.strictEqual(item.kind, 'missed');
  assert.strictEqual(core.show(item, 0).startSound, true);
  assert.strictEqual(core.addDue(r('a'), 100), 'queued', 'a missed message is never merged with');
  assert.strictEqual(core.stop('click').stopSound, true);
});

test('only one alert is ever shown, so only one sound can run', () => {
  const core = createAlertCore();
  core.addDue(r('a'), 0);
  core.addDue(r('b'), 99999);
  const first = core.take();
  core.show(first, 0);
  assert.strictEqual(core.shown().item, first);
  assert.strictEqual(core.pending(), 1, 'the second waits until the first has stopped');
});

console.log(`reminder alert: ${passed} tests passed`);
