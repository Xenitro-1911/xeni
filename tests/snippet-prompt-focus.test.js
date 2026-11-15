// Plain node: real handler/renderer functions with Electron/native boundaries replaced.
const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const read = p => fs.readFileSync(path.join(__dirname, '../src', p), 'utf8');

function handlerFixture() {
  const calls = [];
  const state = { own: false, available: true, fail: false, permitted: true };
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
  const source = read('main/index.js');
  vm.runInNewContext(source.slice(source.indexOf('const isSnippetToken ='), source.indexOf("ipcMain.handle('xeni:snippets-list'")), {
    Number, win, console: { info() {} },
    ipcMain: { handle: (_, fn) => { handler = fn; } },
    fromXeni: e => e.valid,
    focusRestore: () => focus,
    reapplyClickThrough: () => calls.push('hit-test'),
    raiseIfCovered: () => calls.push('raise'),
    snippetFlow: { takeDropKeyboard: (_, fn) => state.permitted ? fn() : false },
    require: () => ({ clickSnippetPrompt: async p => {
      calls.push(['click', p.x, p.y]);
      if (state.fail) throw Error('native');
      return true;
    } }),
  });
  const run = (rect = { x: 20, y: 30, width: 100, height: 20 }, event = { valid: true }) =>
    handler(event, '11111111-1111-4111-8111-111111111111', rect);
  return { calls, state, run };
}

async function main() {
  const f = handlerFixture();
  assert.equal(await f.run(), true);
  assert.deepEqual(f.calls, ['remember', 'focusable:true', 'focus', 'hit-test', 'raise', 'ignore:false', ['click', 187.5, 250], 'hit-test']);
  for (const mode of ['already-focused', 'unknown-native', 'cancelled', 'bad-rect', 'wrong-sender', 'click-error']) {
    const f = handlerFixture();
    if (mode === 'already-focused') f.state.own = true;
    if (mode === 'unknown-native') f.state.available = false;
    if (mode === 'cancelled') f.state.permitted = false;
    if (mode === 'click-error') f.state.fail = true;
    const result = await f.run(mode === 'bad-rect' ? { x: 700, y: 0, width: 200, height: 10 } : undefined,
      mode === 'wrong-sender' ? { valid: false } : undefined);
    assert.equal(result, mode === 'already-focused', mode);
    if (mode !== 'click-error') assert(!f.calls.some(c => Array.isArray(c)), mode + ' must not click');
    else assert.equal(f.calls.at(-1), 'hit-test', 'Native error must restore hit testing');
  }

  const renderer = read('renderer/snippet-prompt.js');
  const opening = renderer.slice(renderer.indexOf('async function openSnippetPrompt'), renderer.indexOf('// Answers main'));
  for (const mode of ['drop', 'copy', 'cancel']) {
    const calls = [], waits = [], timers = [];
    const context = {
      snippetAsk: null,
      SNIPPET_PROMPT_SLIDE_MS: 250, SNIPPET_PROMPT_HINT_MS: 300,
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
