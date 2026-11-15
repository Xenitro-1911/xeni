// Text snippets (F12): delivering a snippet's final text where it was dropped.
//
// Called by src/main/snippet-flow.js after a user's drop; never exposed as a renderer IPC.
//
//   async deliverSnippetText(text, point) -> { ok: boolean, method: 'clipboard' | 'paste' }
//     text   the final text: a string of at most MAX_TEXT_CHARS characters (the input area
//            already filled in)
//     point  { x, y }: the drop's release point in screen coordinates (DIP), read by the main
//            process at the end of the drag; both finite numbers
//     ok     whether the text was delivered; method: how ('clipboard': put on the clipboard for
//            the user to paste; 'paste': all click, Ctrl+V and restore events were inserted;
//            this cannot confirm that the target accepted the text)
//   Bad input gives { ok: false, method: 'clipboard' } and changes nothing.
//
// Clipboard text is intentionally retained on success and on native-input failure.

const { clipboard } = require('electron');
const { performance } = require('perf_hooks');

const MAX_TEXT_CHARS = 10000;
let delivering = false;
let lastDelivery = -Infinity;

async function deliverSnippetText(text, point) {
  if (typeof text !== 'string' || text.length > MAX_TEXT_CHARS) return { ok: false, method: 'clipboard' };
  if (!point || typeof point !== 'object' || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return { ok: false, method: 'clipboard' };
  if (delivering || performance.now() - lastDelivery < 500) return { ok: false, method: 'clipboard' };
  delivering = true;
  let copied = false;
  try {
    const input = require('./input');
    if (input.isPointInsideXeni(point)) return { ok: false, method: 'clipboard' };
    lastDelivery = performance.now();
    clipboard.writeText(text);
    copied = true;
    const pasted = await input.pasteAtPoint({ x: point.x, y: point.y });
    return { ok: true, method: pasted ? 'paste' : 'clipboard' };
  } catch {
    return { ok: copied, method: 'clipboard' };
  } finally {
    delivering = false;
  }
}

module.exports = { deliverSnippetText, MAX_TEXT_CHARS };
