// Screen OCR in the page: the OCR dot of the launcher (first layer, no layer of its own) and the
// result's landing. Pressing the dot folds the panel away and asks main to run the flow (main
// hides Xeni, captures, shows the selection overlay, reads the box: src/main/ocr/); nothing here
// takes part in the capture. What was read comes back as ordinary shelf descriptors (text and
// link items, exactly like dragged-in text and links): the mascot eats them with the existing
// eating reaction and they are added to the shelf through the same call a drop uses, so the
// count, the dots and the preview follow as for any drop. The panel is never opened.
// Loaded after app.js, launcher.js and shelf.js, whose globals it uses (collapse, registerFeature,
// FEATURE_COLORS, setMascotEating, mascotEat, mascot, SHELF_COLORS).

(function () {
  // A scan frame with a T in it.
  const OCR_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M9 9.5h6M12 9.5V16"/></svg>';

  // The window may be growing for the eating (main's eating room): the crumb starts once it has.
  const EAT_START_DELAY_MS = 220;

  // True from the dot's press until main says the session is over (xeni:ocr-ended, sent on every
  // way out: confirm, Esc, right-click, blur, too small, watchdog, crash). Nothing else is held.
  let ocrPending = false;
  let ocrPendingTimer = null;
  const OCR_PENDING_MAX_MS = 15000; // main's own watchdog is 5 s; this only covers a lost message

  function endOcr() {
    ocrPending = false;
    clearTimeout(ocrPendingTimer);
    ocrPendingTimer = null;
  }
  window.xeni.onOcrEnded(endOcr);

  // The pointer: the buttons as last seen, and what a session start must not leave behind.
  let buttonsDown = 0;
  for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
    window.addEventListener(type, (event) => {
      buttonsDown = event.buttons;
    }, true);
  }

  function releaseCaptures() {
    const targets = [document.body, document.documentElement, ...document.querySelectorAll('.dot-grid')];
    for (const node of targets) {
      for (const id of [1, ...(typeof dragState !== 'undefined' && dragState ? [dragState.pointerId] : [])]) {
        try {
          if (node.hasPointerCapture(id)) node.releasePointerCapture(id);
        } catch {
          /* no such pointer */
        }
      }
    }
  }

  // Xeni was hidden and is shown again: no press, drag, pan or capture survives it.
  function resetInput() {
    releaseCaptures();
    if (typeof dragState !== 'undefined' && (dragState || settling)) abortPending(); // app.js: drops the press and its drag
    if (typeof dotGrids !== 'undefined') for (const grid of dotGrids) grid.pan = null; // dotgrid.js: a pan in progress
    if (typeof shelfDraggingOutId !== 'undefined') shelfDraggingOutId = null;
    buttonsDown = 0;
    reportUiState();
  }
  window.xeni.onOcrReset(resetInput);

  // The session starts only once the button is fully up and a frame has passed, so the press that
  // pressed the dot is over (no capture can be left behind when the window hides).
  function whenButtonsUp(then) {
    if (buttonsDown === 0) {
      requestAnimationFrame(() => requestAnimationFrame(then));
      return;
    }
    const wait = (event) => {
      if (event.buttons !== 0) return;
      window.removeEventListener('pointerup', wait, true);
      window.removeEventListener('pointercancel', wait, true);
      requestAnimationFrame(() => requestAnimationFrame(then));
    };
    window.addEventListener('pointerup', wait, true);
    window.addEventListener('pointercancel', wait, true);
  }

  registerFeature({
    id: 'ocr',
    label: 'Screen OCR',
    icon: OCR_ICON,
    color: FEATURE_COLORS.ocr,
    detail: () => 'Select text on screen',
    onOpen: () => {
      if (ocrPending) return;
      ocrPending = true;
      ocrPendingTimer = setTimeout(endOcr, OCR_PENDING_MAX_MS);
      releaseCaptures();
      whenButtonsUp(() => {
        collapse(); // app.js: the panel folds away; main waits for that, then hides Xeni
        window.xeni.ocrStart();
      });
    },
  });

  window.xeni.onOcrItems((descriptors) => {
    if (!Array.isArray(descriptors) || descriptors.length === 0) return;
    setMascotEating(true);
    setTimeout(() => {
      const r = mascot.getBoundingClientRect();
      const color = descriptors[0].kind === 'link' ? SHELF_COLORS.link : SHELF_COLORS.text;
      mascotEat(r.right + 28, r.bottom + 16, color); // the item flies into the mouth, then the chew
      window.xeni.shelfAdd(descriptors);
    }, EAT_START_DELAY_MS);
  });
})();
