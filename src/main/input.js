// Watches the left mouse button, for drag-and-drop only: while it is held near Xeni (an item
// being dragged in or out), main keeps the window able to receive the drag (drop hover, the
// mascot's eating, the hover guard), and when it is released main finishes a drag-out. Other
// code listens for 'hold' (every poll while the button is down) and 'release' (once, when it
// comes back up). Hover, clicks, moving Xeni and the menu don't depend on it.
//
// Uses koffi to call exactly one user32.dll function, and nothing else:
//   GetAsyncKeyState(VK_LBUTTON)  whether the left mouse button is down right now
// It only reads that one button's state. It never reads other keys, never hooks or changes
// input, and never touches any window. It reads nothing about the cursor: main reads the
// cursor position itself (screen.getCursorScreenPoint), in its cursor watch and hit poll.
// While an elevated window is active, Windows reports the button as up to Xeni.
// If koffi or user32 is unavailable, nothing is polled and the button reads as up.

const { EventEmitter } = require('events');
const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

const POLL_MS = 100;
const VK_LBUTTON = 0x01;
const KEY_DOWN = 0x8000; // high bit of GetAsyncKeyState's result: the key is down now

let getAsyncKeyState = null;

try {
  if (process.platform === 'win32') {
    const koffi = require('koffi');
    const lib = koffi.load(systemDll('user32.dll'));
    getAsyncKeyState = lib.func('__stdcall', 'GetAsyncKeyState', 'short', ['int']);
  }
} catch (err) {
  console.warn('[xeni] left-button watch unavailable:', describeError(err));
  getAsyncKeyState = null;
}

const events = new EventEmitter();
let timer = null;
let down = false;

function isLeftButtonDown() {
  if (!getAsyncKeyState) return false;
  try {
    return (getAsyncKeyState(VK_LBUTTON) & KEY_DOWN) !== 0;
  } catch {
    return false;
  }
}

function poll() {
  const now = isLeftButtonDown();
  if (now) {
    events.emit('hold');
  } else if (down) {
    events.emit('release');
  }
  down = now;
}

// One cheap call every POLL_MS; nothing else runs while the button is up.
function start() {
  if (timer || !getAsyncKeyState) return;
  timer = setInterval(poll, POLL_MS);
}

function stop() {
  clearInterval(timer);
  timer = null;
  down = false;
}

module.exports = {
  start,
  stop,
  isLeftButtonDown,
  on: (name, listener) => events.on(name, listener),
};
