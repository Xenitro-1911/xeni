// Tests for the two-step confirm gate (src/renderer/confirm-gate.js): the shelf's Clear button
// ("Clear" -> "Clear all?" for 3 s). Plain node, no dependencies:  node tests/confirm-gate.test.js
// Not packaged (the build takes src/** and package.json only).

const assert = require('assert');
const path = require('path');
const { createConfirmGate } = require(path.join(__dirname, '../src/renderer/confirm-gate.js'));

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

// A fake clock: timers run only when advance() passes their time.
function setup(ms = 3000) {
  let now = 0;
  const timers = new Map();
  let next = 1;
  const changes = [];
  const gate = createConfirmGate({
    ms,
    setTimeout: (fn, delay) => {
      timers.set(next, { at: now + delay, fn });
      return next++;
    },
    clearTimeout: (id) => timers.delete(id),
    onChange: (armed) => changes.push(armed),
  });
  const advance = (delta) => {
    now += delta;
    for (const [id, timer] of [...timers]) {
      if (timer.at <= now) {
        timers.delete(id);
        timer.fn();
      }
    }
  };
  return { gate, changes, advance, timers };
}

test('the first press arms; a second inside the window confirms', () => {
  const { gate, changes, advance } = setup();
  assert.strictEqual(gate.press(), 'armed');
  assert.strictEqual(gate.armed(), true);
  advance(2999);
  assert.strictEqual(gate.armed(), true);
  assert.strictEqual(gate.press(), 'confirmed');
  assert.strictEqual(gate.armed(), false);
  assert.deepStrictEqual(changes, [true, false]);
});

test('it reverts by itself after the window; the next press arms again, not clears', () => {
  const { gate, changes, advance, timers } = setup();
  gate.press();
  advance(3000);
  assert.strictEqual(gate.armed(), false);
  assert.deepStrictEqual(changes, [true, false]);
  assert.strictEqual(timers.size, 0, 'no timer left once it reverted');
  assert.strictEqual(gate.press(), 'armed');
});

test('a confirm outside the window is not a confirm', () => {
  const { gate, advance } = setup();
  gate.press();
  advance(3500);
  assert.strictEqual(gate.press(), 'armed');
});

test('cancel (Esc, leaving the view, an empty shelf) disarms and drops the timer', () => {
  const { gate, changes, advance, timers } = setup();
  gate.press();
  gate.cancel();
  assert.strictEqual(gate.armed(), false);
  assert.strictEqual(timers.size, 0);
  advance(5000);
  assert.deepStrictEqual(changes, [true, false]); // no second "false" from a stale timer
  gate.cancel(); // unarmed: nothing
  assert.deepStrictEqual(changes, [true, false]);
});

test('after a confirm the timer is gone too (nothing runs at rest)', () => {
  const { gate, timers } = setup();
  gate.press();
  gate.press();
  assert.strictEqual(timers.size, 0);
});

test('a re-arm after a cancel gets a fresh full window', () => {
  const { gate, advance } = setup();
  gate.press();
  advance(2000);
  gate.cancel();
  gate.press();
  advance(2500);
  assert.strictEqual(gate.armed(), true, '2.5 s into the new window');
  advance(500);
  assert.strictEqual(gate.armed(), false);
});

console.log(`confirm gate: ${passed} tests passed`);
