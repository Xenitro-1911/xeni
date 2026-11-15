// Tests for the snippet keyboard handoff (src/renderer/keyboard-handoff.js), the zip prompt's
// mechanism with its parts injected. Plain node, no dependencies:
//   node tests/keyboard-handoff.test.js
// Not packaged (the build takes src/** and package.json only).

const assert = require('assert');
const path = require('path');
const { createKeyboardHandoff } = require(path.join(__dirname, '../src/renderer/keyboard-handoff.js'));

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

// A fake page: records every call in order; timers and frames run only when told to.
function setup(overrides = {}) {
  const calls = [];
  const state = { active: true, hasFocus: false, fieldFocused: false };
  const timers = [];
  const frames = [];
  const deps = {
    holder: 'snippet',
    hintMs: 300,
    isActive: () => state.active,
    request: (holder) => calls.push(`request:${holder}`),
    release: (holder) => calls.push(`release:${holder}`),
    ask: () => calls.push('ask'),
    focusField: () => {
      calls.push('focus');
      state.fieldFocused = true;
    },
    fieldFocused: () => state.fieldFocused,
    blurField: () => {
      calls.push('blur');
      state.fieldFocused = false;
    },
    hasFocus: () => state.hasFocus,
    setHint: (on) => calls.push(`hint:${on}`),
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms, live: true });
      return timers.length - 1;
    },
    clearTimeout: (id) => {
      if (timers[id]) timers[id].live = false;
    },
    requestFrame: (fn) => frames.push(fn),
    ...overrides,
  };
  const handoff = createKeyboardHandoff(deps);
  const fire = () => timers.filter((t) => t.live).forEach((t) => ((t.live = false), t.fn()));
  const frame = () => frames.splice(0).forEach((fn) => fn());
  return { handoff, calls, state, timers, fire, frame };
}

test('take: requests the keyboard first, then focuses the field, then arms the hint', () => {
  const { handoff, calls, timers } = setup();
  handoff.take();
  assert.deepStrictEqual(calls, ['request:snippet', 'focus']);
  assert.strictEqual(timers.length, 1);
  assert.strictEqual(timers[0].ms, 300);
});

test('no system focus by the hint time: "Click to type"', () => {
  const { handoff, calls, fire } = setup();
  handoff.take();
  calls.length = 0;
  fire();
  assert.deepStrictEqual(calls, ['hint:true']);
});

test('the window has focus but the field does not: the field is focused again, no hint', () => {
  const { handoff, calls, state, fire } = setup();
  handoff.take();
  state.hasFocus = true;
  state.fieldFocused = false; // focus() before the window was focused did not stick
  calls.length = 0;
  fire();
  assert.deepStrictEqual(calls, ['focus']);
});

test('the window has focus and the field too: nothing more', () => {
  const { handoff, calls, state, fire } = setup();
  handoff.take();
  state.hasFocus = true;
  calls.length = 0;
  fire();
  assert.deepStrictEqual(calls, []);
});

test('the focus granted late: the hint goes and the field takes it', () => {
  const { handoff, calls, state } = setup();
  handoff.take();
  state.fieldFocused = false;
  calls.length = 0;
  handoff.windowFocus();
  assert.deepStrictEqual(calls, ['hint:false', 'focus']);
  calls.length = 0;
  handoff.windowFocus(); // the field already has it: only the hint is cleared
  assert.deepStrictEqual(calls, ['hint:false']);
});

test('a click asks main again, unconditionally, then the field takes the focus next frame', () => {
  const { handoff, calls, state, frame } = setup();
  handoff.take();
  state.fieldFocused = false;
  calls.length = 0;
  handoff.pointerAsk();
  assert.deepStrictEqual(calls, ['ask']);
  frame();
  assert.deepStrictEqual(calls, ['ask', 'focus']);
  calls.length = 0;
  handoff.pointerAsk(); // focus is where it should be: the frame leaves it alone
  frame();
  assert.deepStrictEqual(calls, ['ask']);
});

test('release: the hint goes, the field is blurred, the keyboard goes back, the timer is cancelled', () => {
  const { handoff, calls, timers } = setup();
  handoff.take();
  calls.length = 0;
  handoff.release();
  assert.deepStrictEqual(calls, ['hint:false', 'blur', 'release:snippet']);
  assert.strictEqual(timers[0].live, false);
  assert.strictEqual(handoff.pending(), false);
});

test('taking twice replaces the hint timer; only one fires', () => {
  const { handoff, calls, timers, fire } = setup();
  handoff.take();
  handoff.take();
  assert.strictEqual(timers.filter((t) => t.live).length, 1);
  calls.length = 0;
  fire();
  assert.deepStrictEqual(calls, ['hint:true']);
});

test('inactive (closed): nothing happens, nothing is requested', () => {
  const { handoff, calls, state, fire, frame } = setup();
  state.active = false;
  handoff.take();
  handoff.windowFocus();
  handoff.pointerAsk();
  frame();
  fire();
  assert.deepStrictEqual(calls, []);
});

test('closed while the hint was pending: the hint timer does nothing', () => {
  const { handoff, calls, state, timers } = setup();
  handoff.take();
  state.active = false;
  calls.length = 0;
  timers[0].fn(); // a timer that was not cancelled in time still checks isActive
  assert.deepStrictEqual(calls, []);
});

test('the window blurring never releases the keyboard (there is no blur handler at all)', () => {
  const { handoff, calls } = setup();
  handoff.take();
  calls.length = 0;
  assert.strictEqual(typeof handoff.blur, 'undefined');
  assert.deepStrictEqual(calls, []);
});

console.log(`keyboard handoff: ${passed} tests passed`);
