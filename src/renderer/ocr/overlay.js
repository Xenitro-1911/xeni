// The screen OCR overlay page: the frozen screenshot, dimmed, and one drag to select a box.
// Releasing the left button confirms (main ignores boxes that are too small), Esc or a
// right-click cancels. Rects are in CSS px of this window, which main maps to the picture's pixels.
(function () {
  const shot = document.getElementById('shot');
  const box = document.getElementById('box');
  let url = null;
  let start = null; // { x, y } where the drag began
  let current = null; // the latest pointer position
  let frame = 0;
  let finished = false;

  const bridge = window.xeniOcr;

  function cancel() {
    if (finished) return;
    finished = true;
    bridge.cancel();
  }

  function rectOf(a, b) {
    const x = Math.max(0, Math.min(a.x, b.x));
    const y = Math.max(0, Math.min(a.y, b.y));
    const right = Math.min(window.innerWidth, Math.max(a.x, b.x));
    const bottom = Math.min(window.innerHeight, Math.max(a.y, b.y));
    return { x, y, width: right - x, height: bottom - y };
  }

  // One paint per frame, however fast the pointer reports.
  function draw() {
    frame = 0;
    if (!start || !current) return;
    const r = rectOf(start, current);
    box.style.left = `${r.x}px`;
    box.style.top = `${r.y}px`;
    box.style.width = `${r.width}px`;
    box.style.height = `${r.height}px`;
  }

  window.addEventListener('pointerdown', (event) => {
    if (event.button === 2) {
      event.preventDefault(); // the cancel comes on the release (contextmenu / pointerup), never while it is held
      return;
    }
    if (event.button !== 0 || start || finished) return;
    start = { x: event.clientX, y: event.clientY };
    current = start;
    box.classList.remove('idle');
    document.documentElement.setPointerCapture?.(event.pointerId);
    draw();
  });

  window.addEventListener('pointermove', (event) => {
    if (!start || finished) return;
    current = { x: event.clientX, y: event.clientY };
    if (!frame) frame = requestAnimationFrame(draw);
  });

  window.addEventListener('pointerup', (event) => {
    if (event.button === 2) {
      event.preventDefault();
      cancel();
      return;
    }
    if (event.button !== 0 || !start || finished) return;
    finished = true;
    const r = rectOf(start, { x: event.clientX, y: event.clientY });
    bridge.select(r);
  });

  window.addEventListener('pointercancel', cancel);
  window.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    cancel();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancel();
    }
  });

  // The picture arrives once as JPEG bytes (never a file); the window is shown only after it has
  // been decoded, so it never flashes black.
  bridge.onImage((payload) => {
    try {
      url = URL.createObjectURL(new Blob([payload.jpeg], { type: 'image/jpeg' }));
      shot.src = url;
      shot.decode().then(() => bridge.ready(), () => cancel());
    } catch {
      cancel();
    }
  });

  window.addEventListener('unload', () => {
    if (url) URL.revokeObjectURL(url);
  });
})();
