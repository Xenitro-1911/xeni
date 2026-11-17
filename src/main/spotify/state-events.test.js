const test = require('node:test');
const assert = require('node:assert/strict');
const { createStateCoalescer } = require('./state-events');

test('state gate drops duplicate bursts and expected progress, limits seek-only updates, and forwards every meaningful field', () => {
  let time = 0, sequence = 0;
  const events = [], timers = new Map();
  const gate = createStateCoalescer({ now: () => time, emit: value => events.push({ ...value, at: time }),
    setTimeout: (fn, delay) => { timers.set(++sequence, { fn, due: time + delay }); return sequence; }, clearTimeout: id => timers.delete(id) });
  const base = { paused: false, stopped: false, uri: 'spotify:track:1234567890123456789012', position: 0,
    duration: 60000, shuffle: false, repeat: 'off', volume: 0.5, context: null };
  for (let i = 0; i < 7; i++) gate.push(base);
  assert.equal(events.length, 1);
  time = 500; gate.push({ ...base, position: 500 });
  time = 2000; gate.push({ ...base, position: 2000 });
  assert.equal(events.length, 1, 'Expected progression needs no IPC event');
  time = 2100; gate.push({ ...base, position: 7000 });
  assert.equal(events.length, 2);
  time = 2200;
  for (let i = 0; i < 7; i++) gate.push({ ...base, position: 10000 });
  assert.equal(events.length, 2); assert.equal(timers.size, 1);
  time = 3100; [...timers.values()][0].fn();
  assert.equal(events.length, 3); assert.equal(events[2].position, 10900); assert.equal(timers.size, 0);
  let value = { ...base, position: 10900 };
  for (const patch of [{ paused: true }, { uri: 'spotify:track:abcdefghijklmnopqrstuv' }, { duration: 90000 },
    { shuffle: true }, { repeat: 'track' }, { volume: 0.7 }, { context: { uri: 'spotify:album:1234567890123456789012', type: 'album' } }, { stopped: true }]) {
    time++; value = { ...value, ...patch }; const count = events.length;
    for (let i = 0; i < 7; i++) gate.push(value);
    assert.equal(events.length, count + 1);
  }
  time += 10000; gate.push(value); assert.equal(events.length, 11);
  gate.reset(); gate.push(value); assert.equal(events.length, 12);
  gate.stop(); assert.equal(timers.size, 0);
});
