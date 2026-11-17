// Plain node: real handler/renderer functions with Electron/native boundaries replaced.
const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const read = p => fs.readFileSync(path.join(__dirname, '../src', p), 'utf8');

function handlerFixture({ helper = 'ok' } = {}) {
  const calls = [];
  const state = { own: false, available: true, fail: false, permitted: true, toasts: [] };
  let handler;
  const focus = {
    foregroundSnapshot: () => ({ available: state.available, isOwn: state.own }),
    rememberForeground: () => calls.push('remember'),
  };
  const win = {
    isDestroyed: () => false, isFocused: () => state.own,
    getContentBounds: () => ({ x: 100, y: 200, width: 800, height: 200 }),
    webContents: { getZoomFactor: () => 1.25 },
    getNativeWindowHandle: () => Buffer.alloc(8),
    setFocusable: v => calls.push('focusable:' + v),
    focus: () => calls.push('focus'),
    setIgnoreMouseEvents: v => calls.push('ignore:' + v),
  };
  // The real ordering code (snippet-focus.js) with the Electron/native edges recorded.
  const { createPromptFocus } = require('../src/main/snippet-focus');
  const bring = async () => {
    calls.push('helper');
    if (helper === 'throws') throw Error('native');
    if (helper === 'fails') return { ok: false, reason: 'AttachThreadInput denied' };
    state.own = helper === 'ok';
    return { ok: true };
  };
  const promptFocus = createPromptFocus({
    focus: () => focus,
    isFocused: () => win.isFocused(),
    setFocusable: on => win.setFocusable(on),
    clickThroughOff: () => win.setIgnoreMouseEvents(false),
    reapplyClickThrough: () => calls.push('hit-test'),
    raise: () => calls.push('raise'),
    helper: () => (helper === 'missing' ? null : bring),
    focusWindow: () => win.focus(),
    clickPrompt: async p => {
      calls.push(['click', p.x, p.y]);
      if (state.fail) throw Error('native');
      return true;
    },
    notify: message => state.toasts.push(message),
  });
  const source = read('main/index.js');
  vm.runInNewContext(source.slice(source.indexOf('const isSnippetToken ='), source.indexOf("ipcMain.handle('xeni:snippets-list'")), {
    Number, win, console: { info() {} },
    ipcMain: { handle: (_, fn) => { handler = fn; } },
    fromXeni: e => e.valid,
    promptFocus,
    snippetFlow: { takeDropKeyboard: (_, fn) => state.permitted ? fn() : false },
  });
  const run = (rect = { x: 20, y: 30, width: 100, height: 20 }, event = { valid: true }) =>
    handler(event, '11111111-1111-4111-8111-111111111111', rect);
  return { calls, state, run };
}

async function main() {
  // The required order with the foreground helper: remember the app that has it, focusable, click-through
  // off, raise, helper, then the click-through state is recomputed. The renderer focuses the field after.
  let f = handlerFixture();
  assert.deepEqual(await f.run(), { ok: true });
  assert.deepEqual(f.calls, ['remember', 'focusable:true', 'ignore:false', 'raise', 'helper', 'hit-test']);
  assert.equal(f.state.toasts.length, 0);

  // The helper failing (or throwing, or reporting success without the foreground): a toast with the real
  // reason, no synthetic click, and the prompt stays usable (the answer is ok:false, never a rejection).
  for (const mode of ['fails', 'throws', 'no-foreground']) {
    f = handlerFixture({ helper: mode });
    const result = await f.run();
    assert.equal(result.ok, false, mode);
    assert(!f.calls.some(c => Array.isArray(c)), mode + ' must not click');
    assert.equal(f.state.toasts.length, 1, mode);
    if (mode === 'fails') assert(f.state.toasts[0].includes('AttachThreadInput denied') && result.reason === 'AttachThreadInput denied');
    assert.equal(f.calls.at(-1), 'hit-test', mode + ' restores hit testing');
  }

  // No helper in input.js yet: the older route (win.focus(), then one guarded click) is unchanged.
  f = handlerFixture({ helper: 'missing' });
  assert.deepEqual(await f.run(), { ok: true });
  assert.deepEqual(f.calls, ['remember', 'focusable:true', 'ignore:false', 'raise', 'focus', 'hit-test', 'raise', 'ignore:false', ['click', 187.5, 250], 'hit-test']);
  for (const mode of ['already-focused', 'unknown-native', 'cancelled', 'bad-rect', 'wrong-sender', 'click-error']) {
    const f = handlerFixture({ helper: 'missing' });
    if (mode === 'already-focused') f.state.own = true;
    if (mode === 'unknown-native') f.state.available = false;
    if (mode === 'cancelled') f.state.permitted = false;
    if (mode === 'click-error') f.state.fail = true;
    const result = await f.run(mode === 'bad-rect' ? { x: 700, y: 0, width: 200, height: 10 } : undefined,
      mode === 'wrong-sender' ? { valid: false } : undefined);
    assert.equal(result.ok, mode === 'already-focused', mode);
    if (mode !== 'click-error') assert(!f.calls.some(c => Array.isArray(c)), mode + ' must not click');
    else assert.equal(f.calls.at(-1), 'hit-test', 'Native error must restore hit testing');
    if (['cancelled', 'bad-rect', 'wrong-sender'].includes(mode)) assert(!f.calls.includes('focusable:true'), mode + ' must not take focus');
  }

  const renderer = read('renderer/snippet-prompt.js');
  const opening = renderer.slice(renderer.indexOf('async function openSnippetPrompt'), renderer.indexOf('// Answers main'));
  for (const mode of ['drop', 'copy', 'cancel']) {
    const calls = [], waits = [], timers = [];
    const context = {
      snippetAsk: null,
      SNIPPET_PROMPT_SLIDE_MS: 250, SNIPPET_PROMPT_HINT_MS: 300,
      SNIPPET_PROMPT_FOCUS_RETRIES: 6, SNIPPET_PROMPT_FOCUS_RETRY_MS: 60, performance: { now: () => 0 },
      isExpanded: () => false, isCircle: () => false, whenNotchShown: async () => {},
      snippetPrompt: {},
      snippetPromptInput: { value: '', focus: () => calls.push('field-focus'),
        getBoundingClientRect: () => ({ x: 2, y: 3, width: 100, height: 20 }) },
      setSnippetPromptHint: on => calls.push('hint:' + on),
      setLongIslandPrompt: () => calls.push('show'),
      snippetPromptHandoff: { take: () => calls.push('ordinary-keyboard') },
      snippetPromptWait: () => new Promise(resolve => waits.push(resolve)),
      setTimeout: fn => timers.push(fn),
      document: { hasFocus: () => false, activeElement: null },
      console: { info() {} },
      window: { xeni: { snippets: { promptKeyboard: async () => { calls.push('drop-keyboard'); return false; } } } },
    };
    vm.createContext(context);
    vm.runInContext(opening, context);
    const pending = context.openSnippetPrompt({ token: 'token', drop: mode !== 'copy' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(waits.length, mode === 'copy' ? 0 : 1, 'Prompt reached the slide wait');
    if (mode === 'cancel') context.snippetAsk.stage = 'closing';
    waits.forEach(resolve => resolve());
    await pending;
    await new Promise(resolve => setImmediate(resolve));
    timers.forEach(fn => fn());
    assert.equal(calls.includes('drop-keyboard'), mode === 'drop', mode);
    if (mode === 'drop') assert(calls.includes('hint:true'), 'Focus refusal retains click-to-type');
    if (mode === 'cancel') assert(!calls.includes('field-focus'));
  }

  // Execute the real answer function: both Enter and Esc close/release before delivery.
  const answer = renderer.slice(renderer.indexOf('function answerSnippetPrompt'), renderer.indexOf('async function closeSnippetPrompt'));
  for (const typed of ['replacement', null]) {
    const calls = [];
    const context = { snippetAsk: { token: 'token', stage: 'open' },
      closeSnippetPrompt: () => calls.push('release'),
      window: { xeni: { snippets: { answer: (_, value) => calls.push(['answer', value]) } } } };
    vm.runInNewContext(answer, context);
    context.answerSnippetPrompt(typed);
    assert.deepEqual(calls, ['release', ['answer', typed]]);
    context.snippetAsk.stage = 'closing';
    context.answerSnippetPrompt(typed);
    assert.equal(calls.length, 2, 'Closing cannot answer twice');
  }
  console.log('snippet prompt focus: handler ordering/guards, zoom coordinates, click-through cleanup, delayed cancellation, fallback and Enter/Esc ordering passed');
}
main().catch(e => { console.error(e); process.exitCode = 1; });
