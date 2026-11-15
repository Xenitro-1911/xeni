// Reminders: what the notch circle's slide shows, from the list. Pure; loaded by the page
// (<script>, as window.XENI_REM_CIRCLE) and by plain node for its test (require).
//   circleState(list) -> { count, ring, label }
//     count  how many reminders exist (a finished reminder is deleted, so every one in the list
//            counts: there is no "done" state to leave out)
//     ring   whether the slide (and its solid light-blue ring) shows at all: only while count > 0
//     label  the number in the ring: "7", or "99+" over 99
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_REM_CIRCLE = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const MAX_SHOWN = 99;

  function circleState(list) {
    const count = Array.isArray(list) ? list.length : 0;
    return { count, ring: count > 0, label: count > MAX_SHOWN ? `${MAX_SHOWN}+` : String(count) };
  }

  return Object.freeze({ circleState, MAX_SHOWN });
});
