// Local media page (island 2): what Windows reports as playing (video, YouTube in a browser,
// Apple Music, ...), with previous / play-pause / next and a seekable progress bar. Fed by
// window.xeni.media (preload); styled by local-media-page.css, which the page that mounts this
// must link (the CSP allows stylesheets from 'self' only).
//
// Use (the music UI mounts it when the red circle is clicked):
//   const page = XeniLocalMediaPage.create();
//   container.append(page.element);
//   page.setOpen(true);    // subscribes and starts the clock
//   page.setOpen(false);   // when island 2 closes or another view takes it: no subscription, no timer
//   page.destroy();        // removes everything
// Also available as require('.../local-media-page').create() where modules are used.
//
// Resources: nothing runs while closed. Open, the only timer is a 250 ms tick that exists only
// while something is playing with a known duration; the position is interpolated from the last
// event (resynced by every event), so there is no polling of main.

(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.XeniLocalMediaPage = api;
})(typeof window !== 'undefined' ? window : null, function (root) {
  const TICK_MS = 250;

  const ICONS = {
    previous:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><rect x="2.5" y="3" width="2.2" height="10" rx="1.1"/><path d="M13.2 3.9v8.2a1 1 0 0 1-1.55.83L6.1 9.13a1.36 1.36 0 0 1 0-2.26l5.55-3.8a1 1 0 0 1 1.55.83z"/></svg>',
    next:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><rect x="11.3" y="3" width="2.2" height="10" rx="1.1"/><path d="M2.8 3.9v8.2a1 1 0 0 0 1.55.83l5.55-3.8a1.36 1.36 0 0 0 0-2.26l-5.55-3.8A1 1 0 0 0 2.8 3.9z"/></svg>',
    play:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M4.6 3.2v9.6a1 1 0 0 0 1.53.85l7.4-4.8a1 1 0 0 0 0-1.7l-7.4-4.8A1 1 0 0 0 4.6 3.2z"/></svg>',
    pause:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><rect x="3.6" y="3" width="3.2" height="10" rx="1.2"/><rect x="9.2" y="3" width="3.2" height="10" rx="1.2"/></svg>',
  };

  function el(tag, className) {
    const node = document.createElement(tag);
    node.className = className;
    return node;
  }

  // Constant markup only; never built from media data.
  function icon(name) {
    const holder = document.createElement('span');
    holder.className = 'lmp-icon';
    holder.innerHTML = ICONS[name];
    return holder;
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  function create() {
    const mediaApi = root && root.xeni && root.xeni.media;

    const element = el('div', 'lmp');
    const empty = el('div', 'lmp-empty');
    empty.textContent = 'Nothing is playing';

    const main = el('div', 'lmp-main');
    const top = el('div', 'lmp-top');
    const thumb = el('div', 'lmp-thumb');
    const image = el('img', 'lmp-thumb-img');
    image.alt = '';
    image.draggable = false;
    thumb.append(image);
    const meta = el('div', 'lmp-meta');
    const title = el('div', 'lmp-title');
    const artist = el('div', 'lmp-artist');
    const appName = el('div', 'lmp-app');
    meta.append(title, artist, appName);
    top.append(thumb, meta);

    const progress = el('div', 'lmp-progress');
    const elapsedText = el('span', 'lmp-time');
    const bar = el('div', 'lmp-bar');
    const fill = el('div', 'lmp-bar-fill');
    bar.append(fill);
    const durationText = el('span', 'lmp-time lmp-time-end');
    progress.append(elapsedText, bar, durationText);

    const controls = el('div', 'lmp-controls');
    const previousButton = el('button', 'lmp-btn');
    previousButton.type = 'button';
    previousButton.setAttribute('aria-label', 'Previous');
    previousButton.append(icon('previous'));
    const playButton = el('button', 'lmp-btn lmp-btn-main');
    playButton.type = 'button';
    const playIcon = icon('play');
    const pauseIcon = icon('pause');
    playButton.append(playIcon, pauseIcon);
    const nextButton = el('button', 'lmp-btn');
    nextButton.type = 'button';
    nextButton.setAttribute('aria-label', 'Next');
    nextButton.append(icon('next'));
    controls.append(previousButton, playButton, nextButton);

    main.append(top, progress, controls);
    element.append(empty, main);

    let open = false;
    let unsubscribe = null;
    let now = null; // the latest now-playing, or null
    let basePositionMs = 0; // its position as of baseAt
    let baseAt = 0;
    let tickTimer = null;
    let shownThumb = null;
    let destroyed = false;

    function positionNow() {
      if (!now || typeof now.durationMs !== 'number') return 0;
      const elapsed = now.isPlaying ? Date.now() - baseAt : 0;
      return Math.min(now.durationMs, Math.max(0, basePositionMs + elapsed));
    }

    function renderProgress() {
      const hasTime = Boolean(now) && typeof now.durationMs === 'number' && now.durationMs > 0;
      progress.hidden = !hasTime;
      if (!hasTime) return;
      const position = positionNow();
      fill.style.setProperty('--lmp-p', String(position / now.durationMs));
      elapsedText.textContent = formatTime(position);
      durationText.textContent = formatTime(now.durationMs);
    }

    function render() {
      const has = Boolean(now);
      empty.hidden = has;
      main.hidden = !has;
      if (!has) {
        stopTick();
        return;
      }
      title.textContent = now.title;
      artist.textContent = now.artist || '';
      artist.hidden = !now.artist;
      appName.textContent = now.appName || '';
      appName.hidden = !now.appName;
      if (now.thumbnail !== shownThumb) {
        shownThumb = now.thumbnail;
        if (shownThumb) image.src = shownThumb;
        else image.removeAttribute('src');
      }
      thumb.classList.toggle('has-image', Boolean(shownThumb));
      playIcon.hidden = now.isPlaying;
      pauseIcon.hidden = !now.isPlaying;
      playButton.setAttribute('aria-label', now.isPlaying ? 'Pause' : 'Play');
      previousButton.disabled = !now.canPrevious;
      nextButton.disabled = !now.canNext;
      bar.classList.toggle('seekable', now.canSeek === true && typeof now.durationMs === 'number');
      renderProgress();
      if (open && now.isPlaying && typeof now.durationMs === 'number') startTick();
      else stopTick();
    }

    function startTick() {
      if (tickTimer !== null) return;
      tickTimer = setInterval(renderProgress, TICK_MS);
    }

    function stopTick() {
      if (tickTimer === null) return;
      clearInterval(tickTimer);
      tickTimer = null;
    }

    function accept(value) {
      if (destroyed) return;
      now = value && typeof value === 'object' && typeof value.title === 'string' ? value : null;
      if (now) {
        basePositionMs = typeof now.positionMs === 'number' ? now.positionMs : 0;
        baseAt = Date.now();
      }
      render();
    }

    // Seek: click on the bar, if the session allows it. The bar moves at once; the next event
    // from Windows resyncs it.
    bar.addEventListener('click', (event) => {
      if (!now || now.canSeek !== true || typeof now.durationMs !== 'number' || !mediaApi) return;
      const rect = bar.getBoundingClientRect();
      if (rect.width <= 0) return;
      const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      const ms = Math.round(fraction * now.durationMs);
      basePositionMs = ms;
      baseAt = Date.now();
      renderProgress();
      mediaApi.control('seek', ms);
    });
    previousButton.addEventListener('click', () => {
      if (now && now.canPrevious && mediaApi) mediaApi.control('previous');
    });
    nextButton.addEventListener('click', () => {
      if (now && now.canNext && mediaApi) mediaApi.control('next');
    });
    playButton.addEventListener('click', () => {
      if (now && mediaApi) mediaApi.control(now.isPlaying ? 'pause' : 'play');
    });

    function setOpen(value) {
      value = value === true;
      if (value === open || destroyed) return;
      open = value;
      if (!open) {
        stopTick();
        if (unsubscribe) unsubscribe();
        unsubscribe = null;
        return;
      }
      if (!mediaApi) {
        accept(null);
        return;
      }
      let live = true;
      const off = mediaApi.onNowPlaying((state) => {
        if (live) accept(state);
      });
      unsubscribe = () => {
        live = false;
        if (typeof off === 'function') off();
      };
      Promise.resolve(mediaApi.getNowPlaying()).then(
        (state) => {
          if (open && live) accept(state);
        },
        () => {},
      );
    }

    function destroy() {
      setOpen(false);
      destroyed = true;
      element.remove();
    }

    accept(null);
    return { element, setOpen, destroy };
  }

  return { create, formatTime };
});
