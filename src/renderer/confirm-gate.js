// A two-step confirmation for a destructive button ("Clear" -> "Clear all?"): the first press arms
// it for a time window, a second press inside the window confirms, and it reverts by itself when
// the window passes. Pure apart from the injected timers, so it is tested in plain node. Loaded by
// the page (<script>, as window.XENI_CONFIRM_GATE) and by node (require).
//   gate = createConfirmGate({ ms, setTimeout, clearTimeout, onChange(armed) })
//   gate.press()    -> 'armed' (first press, or one after the window passed) | 'confirmed'
//   gate.cancel()   back to unarmed at once (Esc, leaving the view, the thing becoming empty)
//   gate.armed()    whether the window is open
// onChange(true / false) is called on every change of the armed state, so the caller can show the
// confirm text and listen for Esc only while armed. The timer exists only while armed.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_CONFIRM_GATE = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  function createConfirmGate({ ms, setTimeout: later, clearTimeout: cancelLater, onChange }) {
    let armed = false;
    let timer = null;

    function set(value) {
      if (armed === value) return;
      armed = value;
      if (typeof onChange === 'function') onChange(value);
    }

    function stopTimer() {
      if (timer !== null) cancelLater(timer);
      timer = null;
    }

    return {
      press() {
        if (armed) {
          stopTimer();
          set(false);
          return 'confirmed';
        }
        timer = later(() => {
          timer = null;
          set(false);
        }, ms);
        set(true);
        return 'armed';
      },
      cancel() {
        stopTimer();
        set(false);
      },
      armed: () => armed,
    };
  }

  return Object.freeze({ createConfirmGate });
});
