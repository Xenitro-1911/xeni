// Tests for the snippet drop state machine (src/main/snippet-flow.js). Plain node, no
// dependencies and no Electron (the flow gets everything injected):  node tests/snippet-flow.test.js
// Not packaged (the build takes src/** and package.json only).

const assert = require('assert');
const path = require('path');
const rules = require(path.join(__dirname, '../src/shared/snippet-text.js'));
const { createSnippetFlow } = require(path.join(__dirname, '../src/main/snippet-flow.js'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;

const PLAIN = { id: '11111111-1111-4111-8111-111111111111', name: 'Hello', text: 'hello\tworld\nline 2', input: null };
const GIT = { id: '22222222-2222-4222-8222-222222222222', name: 'Git', text: 'git commit -m "CUSTOM"', input: { start: 15, end: 21 } };

function setup(extra = {}) {
  const sent = [];
  const delivered = [];
  const copied = [];
  const env = { cursor: { inside: false, point: { x: 800, y: 500 } } };
  const flow = createSnippetFlow({
    get: (id) => [PLAIN, GIT].find((s) => s.id === id) || null,
    cursor: () => env.cursor,
    send: (channel, payload) => sent.push({ channel, payload }),
    copyText: (text) => copied.push(text),
    deliver: async (text, point) => {
      delivered.push({ text, point });
      return { ok: true, method: 'clipboard' };
    },
    rules,
    ...extra,
  });
  return { flow, sent, delivered, copied, env, last: () => sent[sent.length - 1] };
}

async function test(name, fn) {
  try {
    await fn();
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

(async () => {
  await test('a plain snippet dragged out always ends in deliver, at the release point', async () => {
    const { flow, delivered, last } = setup();
    assert.ok(flow.dragStart(PLAIN.id));
    flow.dragEnd(PLAIN.id); // no "accepted" any more: what the target did doesn't matter
    await sleep(5);
    assert.deepStrictEqual(delivered, [{ text: PLAIN.text, point: { x: 800, y: 500 } }]);
    assert.deepStrictEqual(last().payload, { id: PLAIN.id, purpose: 'deliver', ok: true, method: 'clipboard', cancelled: false });
    assert.strictEqual(flow.state(), 'idle');
  });

  await test('released over Xeni itself: cancelled silently', async () => {
    const { flow, delivered, sent, env } = setup();
    env.cursor = { inside: true, point: { x: 10, y: 10 } };
    flow.dragStart(PLAIN.id);
    flow.dragEnd(PLAIN.id);
    await sleep(5);
    assert.strictEqual(delivered.length, 0);
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(flow.state(), 'idle');
  });

  await test('an input snippet asks first, then delivers the filled-in text', async () => {
    const { flow, delivered, sent, last } = setup();
    flow.dragStart(GIT.id);
    flow.dragEnd(GIT.id);
    assert.strictEqual(flow.state(), 'asking');
    assert.strictEqual(last().channel, 'xeni:snippet-ask');
    assert.strictEqual(last().payload.hint, 'CUSTOM');
    const { token } = last().payload;
    flow.answer('not-the-token', 'x');
    assert.strictEqual(flow.state(), 'asking');
    flow.answer(token, 'fix the build');
    await sleep(5);
    assert.deepStrictEqual(delivered, [{ text: 'git commit -m "fix the build"', point: { x: 800, y: 500 } }]);
    assert.strictEqual(last().payload.purpose, 'deliver');
    assert.ok(sent.length >= 2);
  });

  await test('a cancelled prompt delivers nothing and reports a cancel', async () => {
    const { flow, delivered, last } = setup();
    flow.dragStart(GIT.id);
    flow.dragEnd(GIT.id);
    flow.answer(last().payload.token, null);
    assert.strictEqual(flow.state(), 'idle');
    assert.strictEqual(delivered.length, 0);
    assert.strictEqual(last().payload.cancelled, true);
  });

  await test('drop keyboard capability is token-bound, one-shot, and revoked on cancel', async () => {
    const { flow, last, env } = setup();
    let takes = 0;
    const take = () => { takes++; return true; };
    assert.equal(flow.takeDropKeyboard('stale', take), false);
    flow.copy(GIT.id);
    assert.equal(last().payload.drop, false);
    assert.equal(flow.takeDropKeyboard(last().payload.token, take), false);
    flow.answer(last().payload.token, null);
    flow.dragStart(GIT.id);
    flow.dragEnd(GIT.id);
    assert.equal(last().payload.drop, true);
    const token = last().payload.token;
    assert.equal(flow.takeDropKeyboard('wrong', take), false);
    assert.equal(flow.takeDropKeyboard(token, take), true);
    assert.equal(flow.takeDropKeyboard(token, take), false);
    flow.answer(token, null);
    assert.equal(flow.takeDropKeyboard(token, take), false);
    assert.equal(takes, 1);
    env.cursor.inside = true;
    flow.dragStart(GIT.id); flow.dragEnd(GIT.id);
    assert.equal(flow.state(), 'idle');
    assert.equal(flow.takeDropKeyboard(token, take), false);
  });

  await test('one flow at a time; a drag whose end never came is replaced', async () => {
    const { flow } = setup();
    flow.dragStart(GIT.id);
    flow.dragEnd(GIT.id); // asking
    assert.strictEqual(flow.dragStart(PLAIN.id), false);
    assert.deepStrictEqual(flow.copy(PLAIN.id), { ok: false, asking: false });
    flow.stop();
    flow.dragStart(PLAIN.id);
    assert.ok(flow.dragStart(GIT.id), 'the new drag wins');
    flow.dragEnd(PLAIN.id); // the old id's end is ignored
    assert.strictEqual(flow.state(), 'dragging');
  });

  await test('a drag end without a start, or for another snippet, does nothing', async () => {
    const { flow, delivered } = setup();
    flow.dragEnd(PLAIN.id);
    flow.dragStart(PLAIN.id);
    flow.dragEnd(GIT.id);
    await sleep(5);
    assert.strictEqual(delivered.length, 0);
    assert.strictEqual(flow.state(), 'dragging');
  });

  await test('click-to-copy is unchanged: the clipboard, not deliver', async () => {
    const { flow, delivered, copied, last } = setup();
    assert.deepStrictEqual(flow.copy(PLAIN.id), { ok: true, asking: false });
    await sleep(5);
    assert.deepStrictEqual(copied, [PLAIN.text]);
    assert.strictEqual(delivered.length, 0);
    assert.strictEqual(last().payload.purpose, 'copy');
    assert.deepStrictEqual(flow.copy(GIT.id), { ok: true, asking: true });
    flow.answer(last().payload.token, 'v2');
    await sleep(5);
    assert.deepStrictEqual(copied, [PLAIN.text, 'git commit -m "v2"']);
    assert.strictEqual(delivered.length, 0);
  });

  await test('a drag cancelled with Esc delivers nothing and says nothing', async () => {
    let cancelled = true;
    const { flow, delivered, sent } = setup({ dragCancelled: () => cancelled });
    flow.dragStart(PLAIN.id);
    flow.dragEnd(PLAIN.id);
    await sleep(5);
    assert.strictEqual(delivered.length, 0);
    assert.strictEqual(sent.length, 0);
    assert.strictEqual(flow.state(), 'idle');
    cancelled = false; // a real drop afterwards works
    flow.dragStart(PLAIN.id);
    flow.dragEnd(PLAIN.id);
    await sleep(5);
    assert.strictEqual(delivered.length, 1);
  });

  await test('a copy reports the clipboard write that really happened', async () => {
    for (const [copyText, ok] of [[async () => true, true], [async () => { throw new Error('busy'); }, false], [async () => false, false]]) {
      const { flow, last } = setup({ copyText });
      flow.copy(PLAIN.id);
      await sleep(5);
      assert.strictEqual(last().payload.ok, ok);
      assert.strictEqual(flow.state(), 'idle');
    }
  });

  console.log(`snippet flow: ${passed} tests passed`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
