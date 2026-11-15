// Text snippets (F12): the keyboard handoff of the snippet editor and the snippet input prompt,
// the zip name prompt's own mechanism (zip.js takeZipKeyboard and its focus / pointerdown
// listeners) written once, with its parts injected so it can be tested in plain node. Loaded by
// the page (<script>, as window.XENI_KEYBOARD_HANDOFF) and by node (require). zip.js does not use
// this file and is unchanged.
//
// What it does, in the zip prompt's order:
//   take()         requestKeyboard(holder), then the field is focused (preventScroll is the
//                  caller's focusField). The OS focus follows asynchronously; nothing waits for
//                  it. After hintMs, if the window still has no focus: setHint(true) ("Click to
//                  type"). If the window HAS focus but the field doesn't: the field is focused
//                  again (focus() before the window was focused may not have stuck)
//   windowFocus()  the window got the focus (granted late, or after a click): the hint goes, and
//                  the field takes the focus if it hasn't it
//   pointerAsk()   a click on the surface: main is asked again (ask(): window.xeni.keyboard(true),
//                  unconditionally, since a real click on Xeni is the input Windows allows focus
//                  after), and on the next frame the field takes the focus if it hasn't it
//   release()      the hint goes, the field gives up the focus, the keyboard goes back (main
//                  restores the window that had it)
// Every call does nothing while isActive() is false. Exactly one holder, and no reaction to the
// window's blur: like the zip prompt, it keeps the keyboard until it is released.
//
// deps: { holder, hintMs, isActive(), request(holder), release(holder), ask(), focusField(),
//         fieldFocused() (the focus is already where it should be), blurField(), hasFocus(),
//         setHint(on), setTimeout, clearTimeout, requestFrame }

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_KEYBOARD_HANDOFF = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  function createKeyboardHandoff(deps) {
    let timer = null;

    function clear() {
      if (timer !== null) deps.clearTimeout(timer);
      timer = null;
    }

    return {
      take() {
        if (!deps.isActive()) return;
        deps.request(deps.holder);
        deps.focusField();
        clear();
        timer = deps.setTimeout(() => {
          timer = null;
          if (!deps.isActive()) return;
          if (deps.hasFocus()) {
            if (!deps.fieldFocused()) deps.focusField();
            return;
          }
          deps.setHint(true);
        }, deps.hintMs);
      },

      windowFocus() {
        if (!deps.isActive()) return;
        deps.setHint(false);
        if (!deps.fieldFocused()) deps.focusField();
      },

      pointerAsk() {
        if (!deps.isActive()) return;
        deps.ask();
        deps.requestFrame(() => {
          if (deps.isActive() && !deps.fieldFocused()) deps.focusField();
        });
      },

      release() {
        clear();
        deps.setHint(false);
        deps.blurField();
        deps.release(deps.holder);
      },

      pending: () => timer !== null,
    };
  }

  return Object.freeze({ createKeyboardHandoff });
});
