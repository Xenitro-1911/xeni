'use strict';

(() => {
  const bridge = window.xeniColorPick;
  const shot = document.getElementById('shot');
  const loupe = document.getElementById('loupe');
  const zoom = document.getElementById('zoom');
  const hex = document.getElementById('hex');
  const strip = document.getElementById('strip');
  const swatches = document.getElementById('swatches');
  const hint = document.getElementById('hint');
  const pixels = shot.getContext('2d', { colorSpace: 'srgb', willReadFrequently: true });
  const glass = zoom.getContext('2d', { colorSpace: 'srgb' });
  let loaded = false, finished = false, received = false, frame = 0, mode = 'single', scale = 1;
  let point = { x: 0, y: 0 };
  let shake = null;

  function stop(cancel = false) {
    if (finished) return;
    finished = true;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (cancel) bridge.cancel(); else bridge.finish();
  }
  function draw() {
    frame = 0;
    if (!loaded || finished) return;
    const x = Math.min(shot.width - 1, Math.max(0, Math.floor(point.x * scale)));
    const y = Math.min(shot.height - 1, Math.max(0, Math.floor(point.y * scale)));
    // The screenshot canvas has its natural physical dimensions. CSS scaling is display-only;
    // neither colour sampling nor the magnified source reads that scaled rendering.
    const data = pixels.getImageData(x, y, 1, 1, { colorSpace: 'srgb' }).data;
    hex.textContent = '#' + Array.from(data.subarray(0, 3), v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
    glass.imageSmoothingEnabled = false;
    glass.fillStyle = '#777';
    glass.fillRect(0, 0, 132, 132);
    glass.drawImage(shot, x - 5, y - 5, 11, 11, 0, 0, 132, 132);
    glass.strokeStyle = '#0005';
    glass.lineWidth = 1;
    glass.beginPath();
    for (let line = 1; line < 11; line++) {
      const at = line * 12 + .5;
      glass.moveTo(at, 0); glass.lineTo(at, 132);
      glass.moveTo(0, at); glass.lineTo(132, at);
    }
    glass.stroke();
    glass.strokeStyle = '#000'; glass.lineWidth = 3; glass.strokeRect(60, 60, 12, 12);
    glass.strokeStyle = '#fff'; glass.lineWidth = 1; glass.strokeRect(60, 60, 12, 12);
    const width = loupe.offsetWidth, height = loupe.offsetHeight;
    let left = point.x + 24, top = point.y + 24;
    if (left + width > innerWidth - 8) left = point.x - width - 24;
    if (top + height > innerHeight - 8) top = point.y - height - 24;
    left = Math.max(8, Math.min(innerWidth - width - 8, left));
    top = Math.max(8, Math.min(innerHeight - height - 8, top));
    loupe.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  }
  window.addEventListener('message', async event => {
    if (event.source !== window || finished) return;
    const message = event.data;
    if (message?.type === 'xeni:colorpick-image' && !received) {
      received = true;
      let bitmap;
      try {
        const payload = message.payload;
        mode = payload.mode;
        scale = payload.scaleFactor;
        bitmap = await createImageBitmap(new Blob([payload.png], { type: 'image/png' }),
          { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
        if (finished) return;
        if (!pixels || !glass || bitmap.width !== payload.width || bitmap.height !== payload.height || !(scale > 0)) throw Error('Invalid capture');
        shot.width = bitmap.width; shot.height = bitmap.height;
        pixels.drawImage(bitmap, 0, 0); // 1:1, no resized intermediate or JPEG
        point = { x: Math.max(0, Math.min(innerWidth - 1, payload.cursor.x)), y: Math.max(0, Math.min(innerHeight - 1, payload.cursor.y)) };
        loaded = true;
        loupe.hidden = false;
        strip.hidden = mode !== 'palette';
        hint.textContent = 'Click to collect · Esc or right-click to finish · 0/24';
        draw();
        bridge.ready(); // main shows the window only after decoding and the first draw
      } catch { stop(true); }
      finally { bitmap?.close(); }
    } else if (message?.type === 'xeni:colorpick-picked' && mode === 'palette') {
      const colors = message.hexes;
      if (!Array.isArray(colors) || colors.length > 24 || !colors.every(color => /^#[0-9A-F]{6}$/.test(color))) return;
      swatches.replaceChildren(...colors.map(color => {
        const swatch = document.createElement('span');
        swatch.className = 'swatch'; swatch.style.backgroundColor = color; swatch.title = color;
        return swatch;
      }));
      hint.textContent = `Click to collect · Esc or right-click to finish · ${colors.length}/24`;
    } else if (message?.type === 'xeni:colorpick-limit') {
      shake?.cancel();
      shake = strip.animate([{ marginLeft: '0px' }, { marginLeft: '-4px' }, { marginLeft: '4px' }, { marginLeft: '0px' }], { duration: 160 });
    }
  });
  window.addEventListener('pointermove', event => {
    if (!loaded || finished) return;
    point = { x: event.clientX, y: event.clientY };
    if (!frame) frame = requestAnimationFrame(draw);
  });
  window.addEventListener('pointerdown', event => { if (event.button === 2) event.preventDefault(); });
  window.addEventListener('pointerup', event => {
    if (event.button === 2) { event.preventDefault(); stop(); return; }
    if (event.button !== 0 || !loaded || finished) return;
    bridge.pick({ x: event.clientX, y: event.clientY });
    if (mode === 'single') finished = true;
  });
  window.addEventListener('contextmenu', event => { event.preventDefault(); stop(); });
  window.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); stop(); } });
  window.addEventListener('wheel', event => {
    if (event.ctrlKey || event.metaKey) event.preventDefault(); // keep local CSS pixels equal to display DIPs
  }, { passive: false });
  window.addEventListener('pointercancel', () => stop());
  window.addEventListener('unload', () => {
    finished = true;
    if (frame) cancelAnimationFrame(frame);
    shake?.cancel();
    shot.width = shot.height = 0;
  });
})();
