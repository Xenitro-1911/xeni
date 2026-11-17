// Music (Spotify): the three pages shown in island 2 once Spotify is ready.
//   1 Now Playing   art (and a blurred copy as the background), title, artist, a progress ring
//                   around play/pause, previous/next, shuffle, repeat, like, the device picker
//                   and the volume. Every control lives only here
//   2 Queue         the current track, then the upcoming ones; click one to play from there
//   3 Playlists     "Liked Songs" first; play and shuffle-play on each cover; click one to open
//                   its tracks (back arrow), each with play and add-to-queue
// A scroll wheel or two-finger swipe moves between the pages (app.js createSwipe: one swipe, one
// page) and nothing scrolls: a list shows a few rows at a time and its small arrows step it. In
// an open playlist's track list the wheel steps the list instead (its back arrow leaves it).
//
// Cost: nothing runs while closed. The progress ring is interpolated locally from the last push
// (one requestAnimationFrame loop, only while page 1 shows a playing track); the queue is fetched when its
// page is reached or the track changes while it shows; playlists load a page at a time and only
// the rows on screen exist, their covers load immediately.
// Uses window.XeniMusic.spotify (spotify-api.js, which guards every call and mocks a missing
// backend) and createSwipe (app.js). Exposes window.XeniMusic.createSpotifyPages().

(function () {
  const ns = window.XeniMusic;
  const sp = ns.spotify;

  const PAGE_COUNT = 3;
  const COMMAND_GRACE_MS = 1200; // after a user command, events that contradict it are ignored
  const NOTE_MS = 2600;
  const VOLUME_SEND_MS = 120;
  const QUEUE_ROWS = 5;
  const GRID_CELLS = 6;
  const TRACK_ROWS = 4;

  const NOTES = {
    NO_DEVICE: 'No Spotify device is online. Open Spotify on your phone or TV.',
    NO_DEVICE_PLAYER_OFF: 'Turn on the built-in player in Settings > Music or open Spotify on a device.',
    PLAYER_UNAVAILABLE: "The built-in player isn't available in this build.",
    PLAYER_DISABLED: 'The built-in player is turned off in Settings > Music.',
    PLAYER_INIT: "Xeni's player couldn't start. Try again.",
    PLAYER_AUTH: "Xeni's player couldn't sign in. Try again.",
    PLAYER_PLAYBACK: "Xeni's player couldn't play. Try again.",
    PLAYER_ACCOUNT: 'Spotify Premium is required.',
    PREMIUM: 'Spotify Premium is required',
    RATE: 'Spotify is busy, try again in a moment',
    ERROR: "Spotify couldn't do that, try again",
    NO_ACTIVE_DEVICE: 'No device is playing',
    PREMIUM_REQUIRED: 'Spotify Premium is required',
    INSUFFICIENT_SCOPE: 'Spotify needs a new permission',
    SWITCH_TIMEOUT: "Couldn't switch devices",
    RATE_LIMITED: 'Spotify is busy, try again in a moment',
    NETWORK: 'No connection',
    BUILTIN_PLAYER_UNAVAILABLE: "The built-in player isn't available",
  };
  const SWITCH_CONFIRM_MS = 8000; // a picked device must show in playback.device within this
  const NOTE_ACTION_MS = 6000; // a note with a button stays a little longer

  const ICONS = {
    play: '<path d="M8.5 5.5v13l10.5-6.5z" fill="currentColor" stroke="none"/>',
    pause: '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" stroke="none"/>',
    prev: '<path d="M6 5v14"/><path d="M19 6v12l-9.5-6z" fill="currentColor"/>',
    next: '<path d="M18 5v14"/><path d="M5 6v12l9.5-6z" fill="currentColor"/>',
    shuffle: '<path d="M3 7h3.5c5 0 5 10 10 10H20M3 17h3.5c1.6 0 2.8-.8 3.8-1.9M20 7h-3.5c-1.6 0-2.8.8-3.8 1.9"/><path d="M17.5 4.5 20 7l-2.5 2.5M17.5 14.5 20 17l-2.5 2.5"/>',
    repeat: '<path d="M17 3l3 3-3 3M4 11V9.5A3.5 3.5 0 0 1 7.5 6H20M7 21l-3-3 3-3M20 13v1.5a3.5 3.5 0 0 1-3.5 3.5H4"/>',
    heart: '<path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.4 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/>',
    speaker: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4 4 0 0 1 0 6M17.8 6.5a7.5 7.5 0 0 1 0 11"/>',
    up: '<path d="M7 14l5-5 5 5"/>',
    down: '<path d="M7 10l5 5 5-5"/>',
    back: '<path d="M14.5 6 8.5 12l6 6"/>',
    laptop: '<rect x="5" y="5.5" width="14" height="9.5" rx="1.6"/><path d="M3 18.5h18"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    note: '<path d="M9 17.5V6l9-2v11.5"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="15.5" cy="15.5" r="2.5"/>',
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.innerHTML = ICONS[name] || ''; // constants above, never user data
    return svg;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function iconButton(name, label, className, onClick) {
    const button = el('button', `mp-btn ${className || ''}`);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.append(icon(name));
    if (onClick) button.addEventListener('click', onClick);
    return button;
  }

  function image(className) {
    const img = document.createElement('img');
    img.className = className;
    img.alt = '';
    img.decoding = 'async';
    img.draggable = false;
    img.hidden = true;
    return img;
  }

  // Sets an <img> only when its url changed (so an unchanged cover is never reloaded).
  function setImage(img, url, lazy) {
    if ((img.dataset.url || '') === (url || '')) return;
    img.dataset.url = url || '';
    if (lazy) img.loading = 'lazy';
    if (url) {
      img.src = url;
      img.hidden = false;
    } else {
      img.removeAttribute('src');
      img.hidden = true;
    }
  }

  const setText = (node, text) => {
    if (node.textContent !== text) node.textContent = text;
  };

  const artistsText = (artists) => (artists && artists.length ? artists.join(', ') : '');

  // A pair of small arrows that step a list a chunk at a time.
  function makePager(onUp, onDown) {
    const root = el('div', 'mp-pager');
    const up = iconButton('up', 'Up', 'mp-pager-btn', onUp);
    const down = iconButton('down', 'Down', 'mp-pager-btn', onDown);
    root.append(up, down);
    return {
      el: root,
      set(canUp, canDown) {
        up.style.visibility = canUp ? 'visible' : 'hidden';
        down.style.visibility = canDown ? 'visible' : 'hidden';
      },
    };
  }

  function createSpotifyPages() {
    let isOpen = false;
    let page = 0;
    let pb = null; // the last playback (normalised), and when it arrived
    let pbAt = 0;
    let rafId = 0;
    let pending = {}; // field -> { value, until }: what the user just set, kept over contradicting events
    let chain = Promise.resolve(); // commands go out in click order
    let playerDeviceId = ''; // the built-in player's device id from onPlayerState
    // This PC's device id: status.localDeviceId (spotify-api.js keeps it fresh), then the player state's.
    const localId = () => sp.localDeviceId() || playerDeviceId;
    let noteTimer = null;
    let volumeTimer = null;
    let volumeDragging = false;
    let starting = false; // a smartPlay is pending
    let switchTarget = null; // { kind: 'local' | 'device', id }: picked, not yet confirmed by playback
    let switchTimer = null;
    let localStarting = false; // a transfer to this PC (the built-in player) is pending
    let deviceList = []; // the last getDevices answer, drawn by renderDevices
    let player = { state: 'idle', code: '' }; // the built-in player (onPlayerState)
    let playerEnabled = null; // getPlayerEnabled: true | false | null (unknown); read when opened
    let queueSeq = 0; // each queue read gets a number; only the newest one may change the page
    let lastUri = '';

    const root = el('div', 'mp-spotify');
    root.hidden = true;
    const pages = [el('div', 'mp-page mp-now'), el('div', 'mp-page mp-queue'), el('div', 'mp-page mp-playlists')];
    const dots = el('div', 'mp-dots');
    const dotEls = pages.map(() => dots.appendChild(el('div', 'mp-dot')));
    const noteEl = el('div', 'mp-note');
    noteEl.setAttribute('role', 'status');
    root.append(...pages, dots, noteEl);

    // A short line that clears itself; `action` ({ label, run }) adds one button.
    function note(text, action) {
      const children = [el('span', 'mp-note-text', text)];
      if (action) {
        const button = el('button', 'mp-note-btn', action.label);
        button.type = 'button';
        button.addEventListener('click', () => {
          clearNote();
          action.run();
        });
        children.push(button);
      }
      noteEl.replaceChildren(...children);
      noteEl.classList.toggle('has-action', Boolean(action));
      noteEl.classList.add('show');
      clearTimeout(noteTimer);
      noteTimer = setTimeout(clearNote, action ? NOTE_ACTION_MS : NOTE_MS);
    }

    function clearNote() {
      clearTimeout(noteTimer);
      noteEl.classList.remove('show', 'has-action');
    }

    // A failed command (spotify-api.js: { code, status, reason }) as a note. Never the raw code.
    function noteFailure(result) {
      const code = result && result.code;
      const reason = result && result.reason ? result.reason : '';
      switch (code) {
        case 'NO_ACTIVE_DEVICE':
          return note(NOTES.NO_ACTIVE_DEVICE, { label: 'Play on this PC', run: () => transferToThisPc() });
        case 'INSUFFICIENT_SCOPE':
          return note(NOTES.INSUFFICIENT_SCOPE, { label: 'Reconnect Spotify', run: () => sp.login() });
        case 'BUILTIN_PLAYER_UNAVAILABLE':
          return note(reason ? `${NOTES.BUILTIN_PLAYER_UNAVAILABLE}. ${reason}` : NOTES.BUILTIN_PLAYER_UNAVAILABLE);
        case 'UNKNOWN':
          return note(reason || NOTES.ERROR);
        default:
          return note(NOTES[code] || reason || NOTES.ERROR);
      }
    }

    // ===== Page 1: Now Playing ================================================================

    const now = pages[0];
    const bg = el('div', 'mp-bg');
    const bgImg = image('mp-bg-img');
    bg.append(bgImg);

    const top = el('div', 'mp-top');
    const artBox = el('div', 'mp-art');
    const artImg = image('mp-art-img');
    artBox.append(artImg);
    const text = el('div', 'mp-text');
    const titleEl = el('div', 'mp-title');
    const artistEl = el('div', 'mp-artist');
    text.append(titleEl, artistEl);
    top.append(artBox, text);

    const controls = el('div', 'mp-controls');
    const shuffleBtn = iconButton('shuffle', 'Shuffle', 'mp-small', () => pb && send('shuffle', !pb.shuffle, { shuffle: !pb.shuffle }));
    const prevBtn = iconButton('prev', 'Previous', 'mp-skip', () => send('previous'));
    const playWrap = el('div', 'mp-play-wrap');
    const ring = document.createElementNS(SVG_NS, 'svg');
    ring.setAttribute('class', 'mp-ring');
    ring.setAttribute('viewBox', '0 0 44 44');
    const RING_R = 20;
    const RING_LEN = 2 * Math.PI * RING_R;
    const ringTrack = document.createElementNS(SVG_NS, 'circle');
    const ringArc = document.createElementNS(SVG_NS, 'circle');
    for (const circle of [ringTrack, ringArc]) {
      circle.setAttribute('cx', '22');
      circle.setAttribute('cy', '22');
      circle.setAttribute('r', String(RING_R));
      circle.setAttribute('fill', 'none');
      circle.setAttribute('stroke-width', '2.4');
    }
    ringTrack.setAttribute('class', 'mp-ring-track');
    ringArc.setAttribute('class', 'mp-ring-arc');
    ringArc.setAttribute('stroke-linecap', 'round');
    ringArc.setAttribute('transform', 'rotate(-90 22 22)');
    ringArc.setAttribute('stroke-dasharray', RING_LEN.toFixed(2));
    ringArc.setAttribute('stroke-dashoffset', RING_LEN.toFixed(2));
    ring.append(ringTrack, ringArc);
    const playBtn = iconButton('play', 'Play', 'mp-play', () => {
      if (!pb) return;
      if (pb.isPlaying) send('pause', undefined, { isPlaying: false });
      else smartPlay({ isPlaying: true });
    });
    playWrap.append(ring, playBtn);
    const nextBtn = iconButton('next', 'Next', 'mp-skip', () => send('next'));
    const repeatBtn = iconButton('repeat', 'Repeat', 'mp-small mp-repeat', () => {
      if (!pb) return;
      const mode = pb.repeat === 'off' ? 'context' : pb.repeat === 'context' ? 'track' : 'off';
      send('repeat', mode, { repeat: mode });
    });
    const likeBtn = iconButton('heart', 'Like', 'mp-small mp-like', () => pb && send('like', !pb.liked, { liked: !pb.liked }));
    controls.append(shuffleBtn, prevBtn, playWrap, nextBtn, repeatBtn, likeBtn);

    const bottom = el('div', 'mp-bottom');
    const deviceBtn = el('button', 'mp-device');
    deviceBtn.type = 'button';
    deviceBtn.setAttribute('aria-label', 'Choose a device');
    const deviceName = el('span', 'mp-device-name');
    deviceBtn.append(icon('speaker'), deviceName);
    deviceBtn.addEventListener('click', () => (devices.hidden ? openDevices() : closeDevices()));
    const volume = el('div', 'mp-volume');
    const volumeInput = document.createElement('input');
    volumeInput.type = 'range';
    volumeInput.min = '0';
    volumeInput.max = '100';
    volumeInput.step = '1';
    volumeInput.value = '0';
    volumeInput.className = 'mp-volume-input';
    volumeInput.setAttribute('aria-label', 'Volume');
    volume.append(icon('speaker'), volumeInput);
    bottom.append(deviceBtn, volume);

    const devices = el('div', 'mp-devices');
    devices.hidden = true;
    const devicesList = el('div', 'mp-devices-list');
    devices.append(devicesList);

    // Nothing playing and no device: a large Play button starts smart play.
    const startBox = el('div', 'mp-start');
    const startBtn = iconButton('play', 'Play', 'mp-start-btn', () => smartPlay());
    const startText = el('div', 'mp-start-text', 'Nothing playing');
    startBox.append(startBtn, startText);

    now.append(bg, top, controls, bottom, devices, startBox);

    // Controls disabled while there is no device to control.
    const needDevice = [shuffleBtn, prevBtn, playBtn, nextBtn, repeatBtn, likeBtn];
    let playIcon = '';

    function renderNow() {
      const p = pb;
      const hasDevice = Boolean(p && p.device);
      const hasTrack = Boolean(p && p.title);
      now.classList.toggle('empty', !(p && (p.device || p.title)));
      const playerStarting = player.state === 'starting';
      const busyStarting = starting || playerStarting || localStarting;
      const noDeviceNote = playerEnabled === false ? NOTES.NO_DEVICE_PLAYER_OFF : NOTES.NO_DEVICE;
      startBtn.disabled = busyStarting;
      setText(
        startText,
        playerStarting || localStarting
          ? 'Starting Xeni player...'
          : starting
            ? 'Starting playback...'
            : player.state === 'error'
              ? NOTES[player.code] || NOTES.ERROR
              : 'Nothing playing',
      );
      setText(titleEl, hasTrack ? p.title : 'Nothing playing');
      setText(artistEl, hasTrack ? artistsText(p.artists) : hasDevice ? '' : noDeviceNote);
      artBox.classList.toggle('empty', !(p && p.artUrl));
      setImage(artImg, p && p.artUrl);
      setImage(bgImg, p && p.artUrl);
      for (const button of needDevice) button.disabled = !hasDevice;
      if (busyStarting && !hasTrack) playBtn.disabled = true; // resuming a track is never locked: a second click pauses
      const wantIcon = p && p.isPlaying ? 'pause' : 'play';
      if (wantIcon !== playIcon) {
        playIcon = wantIcon;
        playBtn.replaceChildren(icon(wantIcon));
        playBtn.setAttribute('aria-label', wantIcon === 'pause' ? 'Pause' : 'Play');
      }
      shuffleBtn.classList.toggle('on', Boolean(p && p.shuffle));
      repeatBtn.classList.toggle('on', Boolean(p && p.repeat !== 'off'));
      repeatBtn.dataset.mode = p ? p.repeat : 'off';
      likeBtn.classList.toggle('on', Boolean(p && p.liked));
      setText(deviceName, hasDevice ? p.device.name : 'No device');
      const canVolume = hasDevice && p.device.canVolume;
      volumeInput.disabled = !canVolume;
      if (!volumeDragging) volumeInput.value = String(canVolume ? p.device.volumePercent : 0);
      updateRing();
      syncProgress();
    }

    function liveProgress() {
      if (!pb) return 0;
      const elapsed = pb.isPlaying ? performance.now() - pbAt : 0;
      const value = pb.progressMs + elapsed;
      return pb.durationMs ? Math.min(pb.durationMs, value) : value;
    }

    let lastOffset = '';
    function updateRing() {
      const fraction = pb && pb.durationMs ? Math.min(1, Math.max(0, liveProgress() / pb.durationMs)) : 0;
      const offset = (RING_LEN * (1 - fraction)).toFixed(2);
      if (offset === lastOffset) return; // the arc only moves when it really moved
      lastOffset = offset;
      ringArc.setAttribute('stroke-dashoffset', offset);
    }

    // The one loop: only while the island is open on page 1 with a playing track.
    function frame() {
      updateRing();
      rafId = requestAnimationFrame(frame);
    }

    function syncProgress() {
      const want = isOpen && page === 0 && pb && pb.isPlaying && pb.durationMs > 0;
      if (want && !rafId) rafId = requestAnimationFrame(frame);
      else if (!want && rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    // Smart play (the backend picks what and where). One at a time: the buttons are disabled
    // while it is pending.
    async function smartPlay(optimistic) {
      if (starting) return;
      starting = true;
      renderNow();
      await send('smartPlay', undefined, optimistic);
      starting = false;
      if (isOpen) renderNow();
    }

    // --- Instant controls ---------------------------------------------------------------------
    // A click changes the screen at once (`optimistic`: isPlaying, shuffle, repeat, liked), the
    // command follows in click order, a refusal puts the field back (unless the user changed it
    // again) and shows the note. For COMMAND_GRACE_MS the fields the user set also win over incoming
    // playback events, so a push that was already on its way cannot flip the control back.
    const readField = (key) => (key === 'volumePercent' ? pb && pb.device && pb.device.volumePercent : pb && pb[key]);

    function writeField(key, value) {
      if (!pb) return;
      pb = key === 'volumePercent' ? (pb.device ? { ...pb, device: { ...pb.device, volumePercent: value } } : pb) : { ...pb, [key]: value };
    }

    function holdFields(fields) {
      const until = performance.now() + COMMAND_GRACE_MS;
      for (const key of Object.keys(fields)) pending[key] = { value: fields[key], until };
    }

    // An incoming playback with the user's recent changes laid over it.
    function reconcile(next) {
      if (!next) return next;
      const t = performance.now();
      let out = next;
      for (const key of Object.keys(pending)) {
        const held = pending[key];
        if (held.until < t) {
          delete pending[key];
          continue;
        }
        if (key === 'volumePercent') {
          if (out.device) out = { ...out, device: { ...out.device, volumePercent: held.value } };
        } else if (out[key] !== held.value) {
          out = { ...out, [key]: held.value };
        }
      }
      return out;
    }

    async function send(cmd, arg, optimistic) {
      const before = {};
      if (optimistic && pb) {
        if ('isPlaying' in optimistic) {
          pb = { ...pb, progressMs: liveProgress() }; // the ring keeps its place across the switch
          pbAt = performance.now();
        }
        for (const key of Object.keys(optimistic)) {
          before[key] = readField(key);
          writeField(key, optimistic[key]);
        }
        holdFields(optimistic);
        renderNow();
      }
      const run = () => (cmd === 'smartPlay' ? sp.smartPlay() : sp.control(cmd, arg));
      const task = chain.then(run, run);
      chain = task.then(() => {}, () => {});
      const result = await task;
      if (!result.ok) {
        for (const key of Object.keys(before)) {
          delete pending[key];
          if (readField(key) === optimistic[key]) writeField(key, before[key]);
        }
        if (isOpen) {
          renderNow();
          noteFailure(result);
        }
      }
      return result;
    }

    volumeInput.addEventListener('pointerdown', () => {
      volumeDragging = true;
    });
    const endVolumeDrag = () => {
      volumeDragging = false;
    };
    volumeInput.addEventListener('pointerup', endVolumeDrag);
    volumeInput.addEventListener('pointercancel', endVolumeDrag);
    volumeInput.addEventListener('input', () => {
      const value = Number(volumeInput.value);
      writeField('volumePercent', value);
      holdFields({ volumePercent: value });
      clearTimeout(volumeTimer);
      volumeTimer = setTimeout(async () => {
        const result = await send('volume', value);
        if (!result.ok) delete pending.volumePercent; // the next push shows the real volume
      }, VOLUME_SEND_MS);
    });

    // Always "This PC (Xeni)" first (the built-in player, even before it has started), then the
    // other devices. Only a click on that row (or "Play on this PC") may start the built-in player.
    // The row for this PC: by the backend's local device id (or the device's own local flag);
    // only without either, by the name 'Xeni'.
    const isBuiltIn = (device) => (localId() ? device.id === localId() : device.name === 'Xeni');
    // Exactly one dot: the device playback is on (playback.device.id), never the list's active flags.
    const playingOn = (id) => Boolean(id && pb && pb.device && pb.device.id === id);
    const playingHere = () =>
      Boolean(pb && pb.device && (localId() ? pb.device.id === localId() : pb.device.id === (deviceList.find(isBuiltIn) || {}).id || pb.device.name === 'Xeni'));

    // The picked device is shown as pending (a dimmed dot) until playback.device is that device,
    // or SWITCH_CONFIRM_MS pass (one timer, only while a switch is pending). While pending the
    // old device's dot is hidden, so there is never more than one.
    function beginSwitch(target) {
      clearTimeout(switchTimer);
      switchTarget = target;
      switchTimer = setTimeout(() => {
        switchTimer = null;
        if (!switchTarget) return;
        switchTarget = null;
        if (!isOpen) return;
        renderDevices();
        note(NOTES.SWITCH_TIMEOUT);
      }, SWITCH_CONFIRM_MS);
      renderDevices();
    }

    function endSwitch() {
      clearTimeout(switchTimer);
      switchTimer = null;
      switchTarget = null;
    }

    const switchDone = () => Boolean(switchTarget && (switchTarget.kind === 'local' ? playingHere() : playingOn(switchTarget.id)));

    // Playback (an event or a read) arrived: confirm the pending device.
    function checkSwitch() {
      if (!switchTarget || !switchDone()) return;
      endSwitch();
      if (isOpen && !devices.hidden) closeDevices();
    }

    function renderDevices() {
      if (devices.hidden) return;
      const others = deviceList.filter((device) => !isBuiltIn(device)).slice(0, 4);
      const rows = [];

      const localRow = el('button', 'mp-device-row mp-device-local');
      localRow.type = 'button';
      const targetLocal = Boolean(switchTarget && switchTarget.kind === 'local');
      localRow.classList.toggle('on', !switchTarget && playingHere());
      localRow.classList.toggle('busy', localStarting);
      localRow.disabled = localStarting;
      localRow.append(icon('laptop'), el('span', 'mp-device-row-name', localStarting ? 'Starting...' : 'This PC (Xeni)'));
      if (localRow.classList.contains('on')) localRow.append(el('span', 'mp-device-dot'));
      else if (targetLocal) localRow.append(el('span', 'mp-device-dot pending'));
      localRow.addEventListener('click', () => {
        if (!localRow.classList.contains('on')) transferToThisPc();
        else closeDevices();
      });
      rows.push(localRow);

      for (const device of others) {
        const row = el('button', 'mp-device-row');
        row.type = 'button';
        const on = !switchTarget && !playingHere() && playingOn(device.id);
        const isTarget = Boolean(switchTarget && switchTarget.kind === 'device' && switchTarget.id === device.id);
        row.classList.toggle('on', on);
        row.disabled = localStarting;
        if (/computer/i.test(device.type)) row.append(icon('laptop'));
        row.append(el('span', 'mp-device-row-name', device.name));
        if (on) row.append(el('span', 'mp-device-dot'));
        else if (isTarget) row.append(el('span', 'mp-device-dot pending'));
        row.addEventListener('click', () => {
          if (on || isTarget) return closeDevices();
          pickDevice(device.id);
        });
        rows.push(row);
      }
      devicesList.replaceChildren(...rows);
    }

    // Another device: its pending dot shows at once; controlling it moves no audio to this PC.
    async function pickDevice(id) {
      beginSwitch({ kind: 'device', id });
      const result = await send('transfer', id);
      if (!result.ok) {
        endSwitch();
        if (isOpen) renderDevices();
        return;
      }
      const next = await sp.getPlayback();
      if (!isOpen || !next) return;
      pb = reconcile(next);
      pbAt = performance.now();
      renderNow();
      checkSwitch();
    }

    async function openDevices() {
      devices.hidden = false;
      renderDevices(); // This PC shows at once; the others follow
      const [list] = await Promise.all([sp.getDevices(), sp.getLocalDeviceId()]); // the id is read fresh
      if (devices.hidden) return;
      deviceList = list;
      renderDevices();
    }

    // The explicit "use this PC": transfer to the built-in player, a "Starting..." state until it
    // resolves, then devices and playback are read again. One at a time; never leaves it stuck.
    async function transferToThisPc() {
      if (localStarting) return;
      localStarting = true;
      beginSwitch({ kind: 'local' });
      renderNow();
      let result;
      try {
        result = await sp.control('transfer', 'xeni-local');
      } finally {
        localStarting = false;
      }
      if (!isOpen) return;
      if (!result.ok) {
        endSwitch();
        noteFailure(result);
      }
      renderNow();
      renderDevices();
      const [list, next] = await Promise.all([sp.getDevices(), sp.getPlayback(), sp.getLocalDeviceId()]);
      if (!isOpen) return;
      deviceList = list;
      if (next) {
        pb = reconcile(next);
        pbAt = performance.now();
        lastUri = next.uri;
      }
      renderNow();
      if (result.ok) checkSwitch(); // closes the picker once playback is on this PC
      renderDevices();
    }

    function closeDevices() {
      devices.hidden = true;
      devicesList.replaceChildren();
      deviceList = [];
    }

    // ===== Page 2: Queue ======================================================================

    const queuePage = pages[1];
    const queueRows = el('div', 'mp-rows');
    const queuePager = makePager(
      () => stepQueue(-1),
      () => stepQueue(1),
    );
    const queueWrap = el('div', 'mp-list-wrap');
    queueWrap.append(queueRows, queuePager.el);
    queuePage.append(queueWrap);
    // rows: { track, current }; loaded: a good result was received; error: the failure of a read
    // that left nothing to show (a failed refresh keeps the last good list)
    let queue = { rows: [], offset: 0, loaded: false, loading: false, error: null };

    // Every call starts a new read and supersedes the ones before it: a late answer to an older
    // read (out of order, or from before a track change) is ignored.
    async function loadQueue() {
      const seq = ++queueSeq;
      queue.loading = true;
      if (!queue.loaded) queue.error = null; // a retry shows "Loading…" again
      if (!queue.rows.length) renderQueue();
      const result = await sp.getQueue();
      if (seq !== queueSeq || !isOpen) return;
      queue.loading = false;
      if (!result.ok) {
        if (queue.loaded) note("Couldn't refresh the queue"); // the last good list stays
        else queue.error = result;
        renderQueue();
        return;
      }
      const rows = [];
      if (result.current) rows.push({ track: result.current, current: true });
      for (const track of result.items) rows.push({ track, current: false });
      queue = { rows, offset: Math.min(queue.offset, Math.max(0, rows.length - 1)), loaded: true, loading: false, error: null };
      renderQueue();
    }

    function stepQueue(direction) {
      const offset = queue.offset + direction * QUEUE_ROWS;
      if (offset < 0 || offset >= queue.rows.length) return;
      queue.offset = offset;
      renderQueue();
    }

    function renderQueue() {
      if (!queue.rows.length) {
        queuePager.set(false, false);
        if (queue.error) {
          // Failed, with nothing good to keep: say so, with a way to try again.
          const failed = el('div', 'mp-empty failed');
          failed.append(el('div', 'mp-empty-title', "Couldn't load the queue"));
          const why = queue.error.reason || (queue.error.code !== 'UNKNOWN' && NOTES[queue.error.code]) || '';
          if (why) failed.append(el('div', 'mp-empty-sub', why));
          const retry = el('button', 'mp-retry-btn', 'Retry');
          retry.type = 'button';
          retry.addEventListener('click', () => loadQueue());
          failed.append(retry);
          queueRows.replaceChildren(failed);
          return;
        }
        const label = !queue.loaded ? 'Loading…' : pb && pb.title ? 'The queue is empty' : 'Nothing playing';
        queueRows.replaceChildren(el('div', 'mp-empty', label));
        return;
      }
      const slice = queue.rows.slice(queue.offset, queue.offset + QUEUE_ROWS);
      queueRows.replaceChildren(
        ...slice.map(({ track, current }) => {
          const row = el('div', 'mp-row');
          row.classList.toggle('current', current);
          const img = image('mp-row-art');
          img.addEventListener('error', () => {
            img.hidden = true; // the row's grey square stays
          }, { once: true });
          setImage(img, track.artUrl);
          const label = el('div', 'mp-row-text');
          label.append(el('div', 'mp-row-title', track.title || 'Unknown track'), el('div', 'mp-row-sub', artistsText(track.artists)));
          row.append(img, label);
          // Play from here: only where the current context can start at that track.
          if (!current && track.uri && pb && pb.context) {
            row.classList.add('clickable');
            row.addEventListener('click', async () => {
              const result = await sp.playContext(pb.context, { offsetUri: track.uri });
              if (!result.ok) noteFailure(result);
            });
          }
          return row;
        }),
      );
      queuePager.set(queue.offset > 0, queue.offset + QUEUE_ROWS < queue.rows.length);
    }

    // The track changed while the queue shows: refresh it once things settle.


    // ===== Page 3: Playlists ==================================================================

    const plPage = pages[2];
    const gridView = el('div', 'mp-list-wrap');
    const grid = el('div', 'mp-grid');
    const gridPager = makePager(
      () => stepGrid(-1),
      () => stepGrid(1),
    );
    gridView.append(grid, gridPager.el);
    const tracksView = el('div', 'mp-tracks');
    tracksView.hidden = true;
    const tracksHead = el('div', 'mp-tracks-head');
    const tracksBack = iconButton('back', 'Back to playlists', 'mp-back', () => closeTracks());
    const tracksTitle = el('div', 'mp-tracks-title');
    tracksHead.append(tracksBack, tracksTitle);
    const tracksBody = el('div', 'mp-list-wrap');
    const trackRows = el('div', 'mp-rows');
    const tracksPager = makePager(
      () => stepTracks(-1),
      () => stepTracks(1),
    );
    tracksBody.append(trackRows, tracksPager.el);
    tracksView.append(tracksHead, tracksBody);
    plPage.append(gridView, tracksView);

    let lists = { items: [], hasMore: false, loading: false, loaded: false, offset: 0 };
    let tracks = null; // the open playlist: { playlist, items, hasMore, loading, offset }

    async function loadPlaylists() {
      if (lists.loading) return;
      lists.loading = true;
      if (!lists.loaded) renderGrid();
      const result = await sp.getPlaylists(lists.items.length);
      lists.loading = false;
      if (!isOpen) return;
      lists.loaded = true;
      lists.hasMore = result.hasMore && result.items.length > 0;
      lists.items = lists.items.concat(result.items);
      // "Liked Songs" always first (the sort is stable).
      lists.items.sort((a, b) => Number(b.isLikedSongs) - Number(a.isLikedSongs));
      renderGrid();
    }

    async function stepGrid(direction) {
      if (direction < 0) {
        lists.offset = Math.max(0, lists.offset - GRID_CELLS);
      } else if (lists.offset + GRID_CELLS < lists.items.length) {
        lists.offset += GRID_CELLS;
      } else if (lists.hasMore) {
        const had = lists.items.length;
        await loadPlaylists();
        if (lists.items.length > had) lists.offset += GRID_CELLS;
      }
      renderGrid();
    }

    function playPlaylist(item, shuffle) {
      sp.playContext(item.uri, shuffle ? { shuffle: true } : {}).then((result) => {
        if (!result.ok && isOpen) noteFailure(result);
      });
    }

    function renderGrid() {
      if (!lists.items.length) {
        grid.replaceChildren(el('div', 'mp-empty', lists.loaded ? 'No playlists' : 'Loading…'));
        gridPager.set(false, false);
        return;
      }
      const slice = lists.items.slice(lists.offset, lists.offset + GRID_CELLS);
      grid.replaceChildren(
        ...slice.map((item) => {
          const cell = el('div', 'mp-cell');
          cell.setAttribute('role', 'button');
          cell.title = item.name;
          const cover = el('div', 'mp-cover');
          cover.classList.toggle('liked', item.isLikedSongs);
          const img = image('mp-cover-img');
          cover.append(img);
          // The tiles on screen load at once (a chunk is only GRID_CELLS covers: no lazy loading, which
          // inside the clipped, faded pages may never fire). No art, or art that fails to load: a
          // placeholder tile (Liked Songs keeps its heart).
          const placeholder = () => {
            img.hidden = true;
            cover.classList.add('placeholder');
            if (!cover.querySelector(':scope > svg')) cover.prepend(icon(item.isLikedSongs ? 'heart' : 'note'));
          };
          if (item.artUrl) {
            img.addEventListener('error', placeholder, { once: true });
            setImage(img, item.artUrl);
          } else {
            placeholder();
          }
          const play = iconButton('play', `Play ${item.name}`, 'mp-cover-btn mp-cover-play', (event) => {
            event.stopPropagation();
            playPlaylist(item, false);
          });
          const shuffle = iconButton('shuffle', `Shuffle ${item.name}`, 'mp-cover-btn mp-cover-shuffle', (event) => {
            event.stopPropagation();
            playPlaylist(item, true);
          });
          cover.append(play, shuffle);
          cell.append(cover, el('div', 'mp-cell-name', item.name));
          cell.addEventListener('click', () => openTracks(item));
          return cell;
        }),
      );
      gridPager.set(lists.offset > 0, lists.offset + GRID_CELLS < lists.items.length || lists.hasMore);
    }

    async function openTracks(playlist) {
      tracks = { playlist, items: [], hasMore: false, loading: false, offset: 0, loaded: false };
      gridView.hidden = true;
      tracksView.hidden = false;
      tracksTitle.textContent = playlist.name;
      renderTracks();
      await loadTracks();
    }

    function closeTracks() {
      tracks = null;
      tracksView.hidden = true;
      gridView.hidden = false;
      trackRows.replaceChildren();
    }

    async function loadTracks() {
      const current = tracks;
      if (!current || current.loading) return;
      current.loading = true;
      const result = await sp.getPlaylistTracks(current.playlist.id, current.items.length);
      current.loading = false;
      if (tracks !== current) return; // left or switched meanwhile
      current.loaded = true;
      current.hasMore = result.hasMore && result.items.length > 0;
      current.items = current.items.concat(result.items);
      renderTracks();
    }

    async function stepTracks(direction) {
      const current = tracks;
      if (!current) return;
      if (direction < 0) {
        current.offset = Math.max(0, current.offset - TRACK_ROWS);
      } else if (current.offset + TRACK_ROWS < current.items.length) {
        current.offset += TRACK_ROWS;
      } else if (current.hasMore) {
        const had = current.items.length;
        await loadTracks();
        if (tracks === current && current.items.length > had) current.offset += TRACK_ROWS;
      }
      renderTracks();
    }

    function renderTracks() {
      const current = tracks;
      if (!current) return;
      if (!current.items.length) {
        trackRows.replaceChildren(el('div', 'mp-empty', current.loaded ? 'No tracks' : 'Loading…'));
        tracksPager.set(false, false);
        return;
      }
      const slice = current.items.slice(current.offset, current.offset + TRACK_ROWS);
      trackRows.replaceChildren(
        ...slice.map((track) => {
          const row = el('div', 'mp-row');
          const label = el('div', 'mp-row-text');
          label.append(el('div', 'mp-row-title', track.title || 'Unknown track'), el('div', 'mp-row-sub', artistsText(track.artists)));
          const play = iconButton('play', 'Play', 'mp-row-btn', async () => {
            const result = await sp.playContext(current.playlist.uri, { offsetUri: track.uri });
            if (!result.ok) noteFailure(result);
          });
          const add = iconButton('plus', 'Add to queue', 'mp-row-btn', async () => {
            const result = await send('addToQueue', track.uri);
            if (result.ok && isOpen) note('Added to queue');
          });
          row.append(label, play, add);
          return row;
        }),
      );
      tracksPager.set(current.offset > 0, current.offset + TRACK_ROWS < current.items.length || current.hasMore);
    }

    // ===== Paging between the pages ===========================================================

    function showPage(index) {
      pages.forEach((node, i) => {
        node.dataset.pos = i === index ? 'active' : i < index ? 'before' : 'after';
        dotEls[i].classList.toggle('current', i === index);
      });
    }

    function goPage(index) {
      const next = Math.min(PAGE_COUNT - 1, Math.max(0, index));
      if (next === page) return;
      closeDevices();
      page = next;
      showPage(page);
      if (page === 1) loadQueue();
      if (page === 2 && !lists.loaded) loadPlaylists();
      syncProgress();
      if (page === 0) renderNow();
    }

    const swipe = createSwipe((direction) => {
      if (!devices.hidden) return;
      if (page === 2 && tracks) stepTracks(direction);
      else goPage(page + direction);
    });

    root.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault(); // nothing scrolls
        event.stopPropagation();
        swipe(event);
      },
      { passive: false },
    );

    // Clicking away from the device picker closes it.
    now.addEventListener('click', (event) => {
      if (!devices.hidden && !event.target.closest('.mp-devices, .mp-device')) closeDevices();
    });

    // The built-in player's state: 'starting' disables Play, 'error' shows a friendly line.
    sp.onPlayerState((next) => {
      player = next;
      if (next.deviceId) playerDeviceId = next.deviceId;
      if (next.state === 'error' && next.code === 'PLAYER_DISABLED') playerEnabled = false;
      if (isOpen) renderNow();
    });

    // ===== Playback pushes ====================================================================

    sp.onPlayback((next) => {
      const trackChanged = (next && next.uri) !== lastUri;
      lastUri = next ? next.uri : '';
      pb = reconcile(next);
      pbAt = performance.now();
      if (!isOpen) return;
      renderNow();
      if (trackChanged && page === 1) loadQueue(); // the event itself, only while the queue page shows
      checkSwitch();
    });

    // ===== Open and close =====================================================================

    function open() {
      if (isOpen) return;
      isOpen = true;
      page = 0;
      root.hidden = false;
      showPage(0);
      renderNow();
      sp.setActive(true);
      sp.getPlayerEnabled().then((value) => {
        playerEnabled = value;
        if (isOpen) renderNow();
      });
      sp.getPlayback().then((next) => {
        if (!isOpen || !next) return;
        pb = reconcile(next);
        pbAt = performance.now();
        lastUri = next.uri;
        renderNow();
      });
    }

    function close() {
      if (!isOpen) return;
      isOpen = false;
      starting = false;
      localStarting = false;
      sp.setActive(false);
      root.hidden = true;
      cancelAnimationFrame(rafId);
      rafId = 0;
      pending = {};
      clearTimeout(noteTimer);
      clearTimeout(volumeTimer);
      queueSeq++; // an answer still on its way is ignored
      endSwitch();
      clearNote();
      closeDevices();
      closeTracks();
      // Drop what was loaded (art included): the next opening starts fresh and light.
      queue = { rows: [], offset: 0, loaded: false, loading: false, error: null };
      lists = { items: [], hasMore: false, loading: false, loaded: false, offset: 0 };
      queueRows.replaceChildren();
      grid.replaceChildren();
    }

    return { el: root, open, close, isOpen: () => isOpen };
  }

  ns.createSpotifyPages = createSpotifyPages;
})();
