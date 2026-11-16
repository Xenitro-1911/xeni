// Text snippets (F12): delivering a snippet's final text where it was dropped.
//
// Called by src/main/snippet-flow.js after a user's drop; never exposed as a renderer IPC.
//
//   async deliverSnippetText(text, point) -> { ok: boolean, method: 'clipboard' | 'paste' }
//     text   the final text: a string of at most MAX_TEXT_CHARS characters (the input area
//            already filled in)
//     point  { x, y }: the drop's release point in screen coordinates (DIP), read by the main
//            process at the end of the drag; both finite numbers
//            plus a non-enumerable target identity captured by snippet-flow.js at drop time
//     ok     whether the text was delivered; method: how ('clipboard': put on the clipboard for
//            the user to paste; 'paste': all click, Ctrl+V and restore events were inserted;
//            this cannot confirm that the target accepted the text)
//   Bad input gives { ok: false, method: 'clipboard' } and changes nothing.
//
// Automatic paste restores a materialized multi-format snapshot after a short consumption delay.
// Clipboard-only delivery leaves the snippet available for manual paste.

const { clipboard, ClipboardItem, Notification, dialog } = require('electron');
const { performance } = require('perf_hooks');

const MAX_TEXT_CHARS = 10000;
let delivering = false;
let lastDelivery = -Infinity;

async function snapshotClipboard() {
  const result = [];
  let bytes = 0;
  for (const item of await clipboard.read()) {
    const formats = {};
    for (const type of item.types) {
      const value = await item.getType(type); // Materialize before replacing the clipboard.
      bytes += typeof value.size === 'number' ? value.size : JSON.stringify(value).length * 2;
      if (bytes > 32 * 1024 * 1024) throw new Error('clipboard snapshot too large');
      formats[type] = value;
    }
    result.push(new ClipboardItem(formats));
  }
  return result;
}

function clipboardFeedback() {
  const message = 'Snippet copied. Paste it manually with Ctrl+V.';
  const detail = 'Automatic paste was skipped because the target changed, could not be verified as editable, a modifier is held, or Windows blocked input (for example, an administrator app).';
  const showDialog = () => {
    dialog.showMessageBox({ type: 'info', title: 'Xeni: snippet copied', message, detail }).catch(() => {});
  };
  try {
    if (Notification.isSupported()) {
      const notification = new Notification({ title: 'Xeni: snippet copied', body: `${message}\n${detail}` });
      notification.once('failed', showDialog); // portable Windows copies may lack toast registration
      notification.show();
    } else showDialog();
  } catch {
    try { showDialog(); } catch { console.warn('[xeni] snippet copied; use Ctrl+V to paste manually'); }
  }
}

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
    let previous = null;
    const sequence = input.clipboardSequence();
    if (sequence && input.validatePasteTarget(point.target, point)) {
      try {
        previous = await snapshotClipboard();
        if (input.clipboardSequence() !== sequence) previous = null;
      } catch {
        previous = null; // Cannot promise restoration: use manual paste instead.
      }
    }
    await clipboard.writeText(text);
    copied = true;
    const ownSequence = input.clipboardSequence();
    const pasted = previous !== null && ownSequence &&
      await input.pasteAtPoint({ x: point.x, y: point.y }, point.target, ownSequence);
    if (pasted) {
      // SendInput queues the shortcut; allow the recipient to consume the clipboard first.
      await new Promise((resolve) => setTimeout(resolve, 350));
      if (input.clipboardSequence() === ownSequence) {
        try {
          if (previous.length) await clipboard.write(previous);
          else clipboard.clear();
        } catch {
          console.warn('[xeni] pasted snippet, but the previous clipboard could not be restored');
        }
      }
    } else {
      // Do not claim the snippet is still copied after a concurrent user copy.
      if (ownSequence && input.clipboardSequence() !== ownSequence) return { ok: false, method: 'clipboard' };
      clipboardFeedback();
    }
    return { ok: true, method: pasted ? 'paste' : 'clipboard' };
  } catch {
    if (copied) clipboardFeedback();
    return { ok: copied, method: 'clipboard' };
  } finally {
    delivering = false;
  }
}

module.exports = { deliverSnippetText, MAX_TEXT_CHARS };
