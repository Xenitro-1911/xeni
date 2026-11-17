// Text snippets (F12): taking the keyboard for the drop prompt (the notch's text field).
//
// Called by main's xeni:snippet-prompt-keyboard handler, once per drop prompt, after the renderer
// has put the field on screen. Xeni's window is never focusable and normally click-through, and
// Windows refuses to hand the foreground to a window the user didn't just click, so the order is:
//
//   1. remember the window that has the foreground now (the app the snippet was dropped on), so
//      closing the prompt gives the keyboard back to exactly it (focus.js)
//   2. make Xeni focusable and turn click-through off
//   3. bring Xeni's own window to the foreground with the native helper in input.js
//      (bringOwnWindowToForeground: Alt-key trick + SetForegroundWindow, AttachThreadInput as a
//      fallback; it answers { ok } or { ok: false, reason }); then check that it really is there
//   4. the renderer focuses the field (and retries a few times, snippet-prompt.js)
//   Enter / Esc: the renderer releases the keyboard first (focusable off, the dropped-on app gets
//   the foreground back), and only then answers; the flow pastes after that, never before.
//
// If the helper fails, or the foreground still isn't Xeni's, the reason is shown in a toast and the
// prompt stays open: a click on the field is a real click on Xeni, which Windows lets take the
// keyboard. If input.js has no helper yet, the older route is used unchanged: win.focus(), and,
// when that isn't enough, one guarded click inside the field.
//
//   createPromptFocus(deps).acquire(handle, point) -> Promise<{ ok, reason? }>   never rejects
// deps: { focus() -> focus.js, isFocused(), setFocusable(on), clickThroughOff(), reapplyClickThrough(),
//         raise(), helper() -> async (handle) => { ok, reason? } | null, focusWindow(),
//         clickPrompt(point) -> Promise<boolean>, notify(message) }

const HELPER_MAX_MS = 2500;

function describe(result) {
  const value = result && typeof result === 'object' ? [result.message, result.reason, result.error, result.code].find((v) => typeof v === 'string' && v) : null;
  return value ? value.slice(0, 160) : 'Windows did not allow it';
}

function createPromptFocus(deps) {
  let running = false;

  async function runHelper(helper, handle) {
    let timer = null;
    try {
      const answer = await Promise.race([
        Promise.resolve().then(() => helper(handle)),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: 'the foreground helper timed out' }), HELPER_MAX_MS); }),
      ]);
      return answer === true || (answer && answer.ok === true) ? { ok: true } : { ok: false, reason: describe(answer) };
    } catch (err) {
      return { ok: false, reason: describe({ message: err && err.message }) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function acquire(handle, point) {
    if (running) return { ok: false, reason: 'busy' };
    running = true;
    let result;
    try {
      const focus = deps.focus();
      if (!deps.isFocused()) focus.rememberForeground(handle);
      deps.setFocusable(true);
      deps.clickThroughOff();
      deps.raise();
      const helper = deps.helper();
      if (helper) {
        result = await runHelper(helper, handle);
        if (result.ok) {
          const after = focus.foregroundSnapshot(handle);
          if (after.available && !after.isOwn) result = { ok: false, reason: 'Xeni still is not the foreground window' };
        }
      } else {
        try { deps.focusWindow(); } catch { /* the foreground check below decides */ }
        deps.reapplyClickThrough();
        deps.raise();
        const after = focus.foregroundSnapshot(handle);
        if (after.isOwn) result = { ok: true };
        else if (!after.available) result = { ok: false, reason: 'the foreground window is unknown' };
        else {
          deps.clickThroughOff(); // the input is queued with the click: don't wait for the hit-test poll
          result = (await deps.clickPrompt(point)) === true ? { ok: true } : { ok: false, reason: 'Windows did not allow the click' };
        }
      }
    } catch (err) {
      result = { ok: false, reason: describe({ message: err && err.message }) };
    } finally {
      running = false;
      try { deps.reapplyClickThrough(); } catch { /* window gone */ }
    }
    if (!result.ok) {
      try { deps.notify(`Xeni couldn't take the keyboard for the snippet: ${result.reason}. Click the text field in the notch to type.`); } catch { /* no toast */ }
    }
    return result;
  }

  return { acquire };
}

module.exports = { createPromptFocus, HELPER_MAX_MS };
