// Text snippets (F12): the one state machine for taking a snippet out of Xeni, by click (copy)
// or by dragging it out (drop). Everything else (the grid, the editor, the prompt) only reports
// to it and shows what it says.
//
//   idle ──dragStart(id)──► dragging ──dragEnd(id)──┐   (the drag carries no text, only the private
//     ▲                                              │    type: whatever the target does with it,
//     │                                              │    Xeni places the text itself)
//     │                                              │ released inside Xeni's window: idle
//     │                                              │ no input area: deliver at the point
//     │                                              ▼ an input area:
//     │◄──────────────────────── asking { token } ◄──┘ the renderer's notch prompt
//     │                answer(token, typed | null)  (null: Esc / cancelled: idle)
//     │                                   ▼
//     └──────────────────────────── delivering ── done { id, purpose, ok, method, cancelled }
//   copy(id): no input area: the clipboard at once; an input area: asking (purpose 'copy'),
//             then the clipboard
//
// The release point is the real cursor, read here when the drag ends (deps.cursor()). Only one
// flow at a time: a new drag or copy while one runs is refused. ASK_MAX_MS ends an unanswered
// prompt (the renderer is told to close it), so the machine can never stay stuck.
// deps: { get(id) -> snippet | null, cursor() -> { inside, point }, send(channel, payload),
//         copyText(text), deliver(text, point) -> Promise<{ ok, method }>, rules }

const crypto = require('crypto');

const ASK_MAX_MS = 10 * 60 * 1000;

function createSnippetFlow(deps) {
  // input.js's Esc/button check for a drag (a dep of the same name overrides it, for tests); false if
  // it cannot be asked.
  function dragGuard(name) {
    try {
      if (typeof deps[name] === 'function') return deps[name]();
      const input = require('./input');
      return typeof input[name] === 'function' ? input[name]() : false;
    } catch {
      return false;
    }
  }

  let state = { name: 'idle' };
  let askTimer = null;

  const idle = () => {
    clearTimeout(askTimer);
    askTimer = null;
    state = { name: 'idle' };
  };

  // cancelled: the prompt was closed (Esc, a drag, the panel): not a failure to show.
  function report(id, purpose, ok, method, cancelled = false) {
    deps.send('xeni:snippet-done', { id, purpose, ok: ok === true, method: method === 'paste' ? 'paste' : 'clipboard', cancelled });
  }

  async function finish(id, purpose, text, point) {
    state = { name: 'delivering' };
    let result = { ok: false, method: 'clipboard' };
    try {
      if (purpose === 'copy') {
        // The copy's own result: a promise that resolves (false: refused) or rejects when the clipboard
        // could not be written. A copyText that returns nothing counts as done.
        const copied = await deps.copyText(text);
        result = { ok: copied !== false, method: 'clipboard' };
      } else {
        result = await deps.deliver(text, point);
      }
    } catch {
      result = { ok: false, method: 'clipboard' };
    }
    idle();
    report(id, purpose, result && result.ok, result && result.method);
  }

  function ask(snippet, purpose, point) {
    const token = crypto.randomUUID();
    state = { name: 'asking', token, id: snippet.id, purpose, point, keyboardRequested: false };
    deps.send('xeni:snippet-ask', { token, id: snippet.id, drop: purpose === 'deliver', hint: deps.rules.inputHint(snippet.text, snippet.input) });
    clearTimeout(askTimer);
    askTimer = setTimeout(() => {
      if (state.name !== 'asking' || state.token !== token) return;
      idle();
      deps.send('xeni:snippet-ask-end', { token });
    }, ASK_MAX_MS);
  }

  return {
    state: () => state.name,

    // One keyboard acquisition per live external-drop prompt. Copy/editor/zip cannot use it.
    takeDropKeyboard(token, take) {
      if (state.name !== 'asking' || state.token !== token || state.purpose !== 'deliver' || state.keyboardRequested) return false;
      state.keyboardRequested = true;
      return take();
    },

    dragStart(id) {
      if (state.name === 'dragging') idle(); // a drag whose end never came: the new one wins
      if (state.name !== 'idle' || !deps.get(id)) return false;
      state = { name: 'dragging', id };
      dragGuard('dragReset');
      return true;
    },

    dragEnd(id) {
      if (state.name !== 'dragging' || state.id !== id) return;
      // Esc cancels the drag: no click, no paste, nothing at all.
      if (dragGuard('dragCancelled') === true) return idle();
      const { inside, point } = deps.cursor();
      if (inside) return idle(); // released over Xeni itself: nothing
      const snippet = deps.get(id);
      if (!snippet) return idle();
      // Keep the capability with the main-owned point across a potentially long prompt.
      const drop = Object.defineProperty({ ...point }, 'target', { value: require('./input').capturePasteTarget(point) });
      if (snippet.input) ask(snippet, 'deliver', drop);
      else finish(id, 'deliver', snippet.text, drop);
    },

    // { ok, asking }: ok false when it can't start (another flow runs, or no such snippet).
    copy(id) {
      if (state.name !== 'idle') return { ok: false, asking: false };
      const snippet = deps.get(id);
      if (!snippet) return { ok: false, asking: false };
      if (snippet.input) {
        ask(snippet, 'copy', null);
        return { ok: true, asking: true };
      }
      finish(id, 'copy', snippet.text, null);
      return { ok: true, asking: false };
    },

    // The prompt's answer: the typed text, or null (cancelled).
    answer(token, typed) {
      if (state.name !== 'asking' || state.token !== token) return;
      const { id, purpose, point } = state;
      if (typed === null) {
        idle();
        report(id, purpose, false, 'clipboard', true);
        return;
      }
      const snippet = deps.get(id);
      if (!snippet) {
        idle();
        report(id, purpose, false, 'clipboard');
        return;
      }
      const text = deps.rules.fillInput(snippet.text, snippet.input, typed);
      if (text.length > deps.rules.LIMITS.textChars) {
        idle();
        report(id, purpose, false, 'clipboard');
        return;
      }
      finish(id, purpose, text, point);
    },

    stop: idle,
  };
}

module.exports = { createSnippetFlow, ASK_MAX_MS };
