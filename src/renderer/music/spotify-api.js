// Music (Spotify): the guarded door to window.xeni.spotify. Every call goes through here, so a
// missing backend, a thrown error or a half-filled answer never crashes the UI. When
// window.xeni.spotify is undefined (the backend isn't built yet) a small in-memory mock answers
// instead, so the pages can be tried: it starts logged out, "logs in" after a moment, then plays
// nothing for real. Everything is normalised here: callers only see clean, fully-filled values.
// Namespace: window.XeniMusic.spotify. No timers except the mock's fake login delay and its fake
// player start (about 2 s).

(function () {
  const ns = (window.XeniMusic = window.XeniMusic || {});

  const num = (value, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
  const str = (value) => (typeof value === 'string' ? value : '');
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  // Cover art only from https (Spotify's CDN) or an inline image; anything else is dropped.
  function safeUrl(value) {
    const url = str(value);
    return /^https:\/\//i.test(url) || /^data:image\//i.test(url) ? url : '';
  }

  // --- Normalisers -------------------------------------------------------------------------

  const STATES = { loggedout: 'loggedOut', loggingin: 'loggingIn', notpremium: 'notPremium', needsreauth: 'needsReauth', error: 'error', ready: 'ready' };

  // The built-in player's own device id, from the status (getStatus and every onStatus push pass
  // through normalizeStatus, which keeps it fresh); '' when there is none.
  let localDeviceId = '';

  // A status may be a string or an object ({ state | status, message | error, localDeviceId }).
  function normalizeStatus(raw) {
    let state = raw;
    let message = '';
    localDeviceId = '';
    if (raw && typeof raw === 'object') {
      state = raw.state ?? raw.status ?? raw.kind;
      message = str(raw.message) || str(raw.error);
      localDeviceId = str(raw.localDeviceId);
    }
    const key = typeof state === 'string' ? state.toLowerCase().replace(/[^a-z]/g, '') : '';
    return { state: STATES[key] || 'loggedOut', message };
  }

  // The built-in player's state: a string or { state | status, code }. Unknown values read as idle.
  const PLAYER_STATES = { starting: 'starting', ready: 'ready', idle: 'idle', error: 'error' };
  function normalizePlayerState(raw) {
    let state = raw;
    let code = '';
    let deviceId = '';
    if (raw && typeof raw === 'object') {
      state = raw.state ?? raw.status;
      code = str(raw.code) || str(raw.error);
      deviceId = str(raw.deviceId);
    }
    const key = typeof state === 'string' ? state.toLowerCase().trim() : '';
    return { state: PLAYER_STATES[key] || 'idle', code, deviceId };
  }

  // A failed command: { ok:false, code, status: number|null, reason }. The backend's codes are kept
  // as they are; anything else (an old 'ERROR', nothing at all) reads as UNKNOWN.
  const ERROR_CODES = ['NO_ACTIVE_DEVICE', 'PREMIUM_REQUIRED', 'INSUFFICIENT_SCOPE', 'RATE_LIMITED', 'NETWORK', 'UNKNOWN', 'BUILTIN_PLAYER_UNAVAILABLE'];
  function normalizeFailure(raw) {
    const given = raw && typeof raw === 'object' ? raw : {};
    return {
      ok: false,
      code: ERROR_CODES.includes(given.code) ? given.code : 'UNKNOWN',
      status: typeof given.status === 'number' && Number.isFinite(given.status) ? given.status : null,
      reason: str(given.reason).slice(0, 160),
      detail: str(given.detail).slice(0, 160),
    };
  }

  function normalizeTrack(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return {
      uri: str(raw.uri),
      title: str(raw.title) || str(raw.name),
      artists: Array.isArray(raw.artists) ? raw.artists.map((a) => (typeof a === 'string' ? a : str(a && a.name))).filter(Boolean) : [],
      artUrl: safeUrl(raw.artUrl),
      durationMs: Math.max(0, num(raw.durationMs)),
    };
  }

  function normalizePlayback(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const device = raw.device && typeof raw.device === 'object'
      ? {
          id: str(raw.device.id),
          name: str(raw.device.name) || 'Device',
          type: str(raw.device.type),
          volumePercent: clamp(num(raw.device.volumePercent), 0, 100),
          canVolume: raw.device.canVolume !== false,
        }
      : null;
    const context = raw.context && typeof raw.context === 'object' ? str(raw.context.uri) : str(raw.context);
    return {
      isPlaying: raw.isPlaying === true,
      progressMs: Math.max(0, num(raw.progressMs)),
      durationMs: Math.max(0, num(raw.durationMs)),
      title: str(raw.title),
      artists: Array.isArray(raw.artists) ? raw.artists.filter((a) => typeof a === 'string') : [],
      albumName: str(raw.albumName),
      artUrl: safeUrl(raw.artUrl),
      uri: str(raw.uri),
      shuffle: raw.shuffle === true,
      repeat: raw.repeat === 'context' || raw.repeat === 'track' ? raw.repeat : 'off',
      liked: raw.liked === true,
      device,
      context,
    };
  }

  function normalizeDevices(raw) {
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.devices) ? raw.devices : raw && Array.isArray(raw.items) ? raw.items : [];
    return list
      .filter((d) => d && typeof d === 'object' && str(d.id))
      .map((d) => ({ id: str(d.id), name: str(d.name) || 'Device', type: str(d.type), active: d.active === true || d.isActive === true }));
  }

  function normalizeQueue(raw) {
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.items) ? raw.items : raw && Array.isArray(raw.queue) ? raw.queue : [];
    const current = raw && !Array.isArray(raw) ? raw.current ?? raw.currentlyPlaying ?? raw.currently_playing : null;
    return { current: normalizeTrack(current), items: list.map(normalizeTrack).filter(Boolean) };
  }

  function normalizePage(raw, mapItem) {
    const items = raw && Array.isArray(raw.items) ? raw.items.map(mapItem).filter(Boolean) : [];
    return { items, hasMore: Boolean(raw && raw.next) };
  }

  function normalizePlaylist(raw) {
    if (!raw || typeof raw !== 'object' || !str(raw.id)) return null;
    return {
      id: str(raw.id),
      uri: str(raw.uri),
      name: str(raw.name) || 'Playlist',
      artUrl: safeUrl(raw.artUrl),
      trackCount: Math.max(0, num(raw.trackCount)),
      isLikedSongs: raw.isLikedSongs === true,
    };
  }

  // --- The backend (real, or the mock) --------------------------------------------------------

  function backend() {
    const real = window.xeni && window.xeni.spotify;
    return real && typeof real === 'object' ? real : getMock();
  }

  // The built-in player functions: a real backend without them is answered by the mock.
  const PLAYER_FNS = ['getPlayerEnabled', 'setPlayerEnabled', 'onPlayerState'];
  function pick(name) {
    const target = backend();
    return typeof target[name] === 'function' || !PLAYER_FNS.includes(name) ? target : getMock();
  }

  async function call(name, ...args) {
    try {
      const target = pick(name);
      if (typeof target[name] !== 'function') return undefined;
      return await target[name](...args);
    } catch (err) {
      console.warn(`[xeni] music: spotify.${name} failed:`, err && err.message);
      return undefined;
    }
  }

  function subscribe(name, callback, normalize) {
    try {
      const target = pick(name);
      if (typeof target[name] !== 'function') return;
      target[name]((value) => {
        try {
          callback(normalize(value));
        } catch (err) {
          console.warn(`[xeni] music: a ${name} listener failed:`, err && err.message);
        }
      });
    } catch (err) {
      console.warn(`[xeni] music: spotify.${name} failed:`, err && err.message);
    }
  }

  const spotify = {
    // Mock only (to try the error messages from the console): the next command fails with `code`;
    // mockFail(code, reason, 'getQueue') makes the next queue read fail instead.
    mockFail: (code, reason, what) => {
      const target = backend();
      if (spotify.isMock() && typeof target.mockFail === 'function') target.mockFail(code, reason, what);
    },
    isMock: () => !(window.xeni && window.xeni.spotify && typeof window.xeni.spotify === 'object'),
    getStatus: async () => normalizeStatus(await call('getStatus')),
    onStatus: (callback) => subscribe('onStatus', callback, normalizeStatus),
    login: () => call('login'),
    logout: () => call('logout'),
    getPlayback: async () => normalizePlayback(await call('getPlayback')),
    onPlayback: (callback) => subscribe('onPlayback', callback, normalizePlayback),
    // { ok:true } or { ok:false, code, status, reason }: never throws. A missing answer counts as
    // a failure (UNKNOWN).
    control: async (cmd, arg, options) => {
      const result = await call('control', cmd, arg, options);
      if (result && result.ok === true) return { ok: true };
      return normalizeFailure(result);
    },
    // Smart play: the backend picks what to play and where. A backend without it (the answer is
    // missing altogether) falls back to a plain play.
    smartPlay: async () => {
      const raw = await call('control', 'smartPlay');
      if (raw === undefined) return spotify.control('play');
      return raw && raw.ok === true ? { ok: true } : normalizeFailure(raw);
    },
    // The preload's shape: control(cmd, arg, options), arg the context uri.
    playContext: (contextUri, options) => spotify.control('playContext', contextUri, options),
    getDevices: async () => normalizeDevices(await call('getDevices')),
    // The built-in player's device id (status.localDeviceId), or '' (not started, or no backend).
    // localDeviceId() is the last one seen; getLocalDeviceId() reads the status again first.
    localDeviceId: () => localDeviceId,
    getLocalDeviceId: async () => {
      await spotify.getStatus();
      return localDeviceId;
    },
    // { ok:true, current, items } or { ok:false, code, status, reason, detail }: a failed read is
    // never turned into an empty queue. The backend's success is { current, queue }.
    getQueue: async () => {
      const raw = await call('getQueue');
      if (raw === undefined || raw === null || (typeof raw === 'object' && raw.ok === false)) return normalizeFailure(raw);
      return { ok: true, ...normalizeQueue(raw) };
    },
    getPlaylists: async (offset) => normalizePage(await call('getPlaylists', offset), normalizePlaylist),
    getPlaylistTracks: async (id, offset) => normalizePage(await call('getPlaylistTracks', id, offset), normalizeTrack),
    setActive: (active) => call('setActive', active === true),
    // The built-in player. getPlayerEnabled: true | false, or null when unknown.
    // setPlayerEnabled: { ok, enabled? } and never throws.
    onPlayerState: (callback) => subscribe('onPlayerState', callback, normalizePlayerState),
    getPlayerEnabled: async () => {
      const value = await call('getPlayerEnabled');
      if (typeof value === 'boolean') return value;
      return value && typeof value.enabled === 'boolean' ? value.enabled : null;
    },
    setPlayerEnabled: async (enabled) => {
      const result = await call('setPlayerEnabled', enabled === true);
      if (typeof result === 'boolean') return { ok: result === (enabled === true), enabled: result };
      if (result && result.ok === true) return { ok: true, enabled: typeof result.enabled === 'boolean' ? result.enabled : enabled === true };
      return { ok: false };
    },
  };

  // --- The mock ---------------------------------------------------------------------------------

  function art(hue) {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="hsl(${hue} 70% 55%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360} 70% 30%)"/></linearGradient></defs>` +
      `<rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="32" r="12" fill="rgba(255,255,255,.25)"/></svg>`;
    return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  }

  let mock = null;

  function getMock() {
    if (mock) return mock;
    const tracks = Array.from({ length: 24 }, (_, i) => ({
      uri: `spotify:track:mock${i}`,
      title: ['Midnight Drive', 'Paper Planes', 'Slow Burn', 'Golden Hour', 'Neon Rain', 'Static Bloom'][i % 6] + (i >= 6 ? ` ${Math.floor(i / 6) + 1}` : ''),
      artists: [['Lumen', 'Arlo Vance'], ['Kite Season'], ['Mira Hale']][i % 3],
      artUrl: art((i * 37) % 360),
      durationMs: 150000 + i * 7000,
    }));
    const playlists = [
      { id: 'liked', uri: 'spotify:user:mock:collection', name: 'Liked Songs', artUrl: art(330), trackCount: 24, isLikedSongs: true },
      ...Array.from({ length: 11 }, (_, i) => ({ id: `pl${i}`, uri: `spotify:playlist:mock${i}`, name: `Mock Mix ${i + 1}`, artUrl: art(i * 31), trackCount: 8 + i })),
    ];
    const statusListeners = [];
    const playbackListeners = [];
    const playerListeners = [];
    let playerEnabled = true;
    let playerStart = null;
    const setPlayerState = (state) => playerListeners.forEach((cb) => cb(state));
    let status = 'loggedOut';
    const statusValue = () => ({ state: status, localDeviceId: localStarted ? 'd3' : '' });
    let failNext = null; // mockFail(): the next control() fails with this
    let failQueue = null; // mockFail(..., 'getQueue'): the next getQueue() fails with this
    let localStarted = false; // the built-in player's device only exists once it was started
    let index = 0;
    let started = false; // nothing plays (and getPlayback answers null) until something starts it
    const playback = { isPlaying: false, progressMs: 42000, shuffle: false, repeat: 'off', liked: false, context: 'spotify:playlist:mock0', device: { id: 'd1', name: 'Mock Laptop', type: 'Computer', volumePercent: 60, canVolume: true } };
    const queued = [];
    const snapshot = () => (!started ? null : { ...playback, ...tracks[index], durationMs: tracks[index].durationMs, albumName: 'Mock Album', ts: Date.now(), device: { ...playback.device } });
    const emit = () => started && playbackListeners.forEach((cb) => cb(snapshot()));
    const setStatus = (next) => {
      status = next;
      statusListeners.forEach((cb) => cb(statusValue()));
    };
    mock = {
      getStatus: async () => statusValue(),
      onStatus: (cb) => statusListeners.push(cb),
      login: async () => {
        setStatus('loggingIn');
        setTimeout(() => setStatus('ready'), 1500);
      },
      logout: async () => setStatus('loggedOut'),
      getPlayback: async () => snapshot(),
      onPlayback: (cb) => playbackListeners.push(cb),
      mockFail: (code, reason, what) => {
        const failure = { ok: false, code, status: null, reason: reason || '' };
        if (what === 'getQueue') failQueue = failure;
        else failNext = failure;
      },
      control: async (cmd, arg, options) => {
        if (failNext) {
          const failure = failNext;
          failNext = null;
          return failure;
        }
        if (cmd === 'transfer' && arg === 'xeni-local') {
          await new Promise((resolve) => setTimeout(resolve, 1200)); // the player starting
          localStarted = true;
          statusListeners.forEach((cb) => cb(statusValue())); // the status now carries the local device id
        }
        if (cmd === 'smartPlay') {
          if (playerEnabled) {
            setPlayerState('starting');
            clearTimeout(playerStart);
            playerStart = setTimeout(() => setPlayerState('ready'), 2000);
          }
          await new Promise((resolve) => setTimeout(resolve, playerEnabled ? 2000 : 700));
          started = true;
          playback.isPlaying = true;
        } else if (cmd === 'play') playback.isPlaying = true;
        else if (cmd === 'pause') playback.isPlaying = false;
        else if (cmd === 'next' || cmd === 'previous') {
          index = (index + (cmd === 'next' ? 1 : tracks.length - 1)) % tracks.length;
          playback.progressMs = 0;
        } else if (cmd === 'seek') playback.progressMs = num(arg);
        else if (cmd === 'volume') playback.device.volumePercent = clamp(num(arg), 0, 100);
        else if (cmd === 'shuffle') playback.shuffle = arg === true;
        else if (cmd === 'repeat') playback.repeat = arg;
        else if (cmd === 'like') playback.liked = arg === true;
        else if (cmd === 'addToQueue') queued.push(tracks.find((t) => t.uri === arg) || tracks[0]);
        else if (cmd === 'playContext') {
          const found = tracks.findIndex((t) => t.uri === (options && options.offsetUri));
          index = found >= 0 ? found : 0;
          playback.progressMs = 0;
          playback.isPlaying = true;
          playback.context = typeof arg === 'string' ? arg : playback.context;
          if (options && typeof options.shuffle === 'boolean') playback.shuffle = options.shuffle;
        } else if (cmd === 'transfer') playback.device = { ...playback.device, id: arg === 'xeni-local' ? 'd3' : String(arg), name: { d2: 'Mock Phone', d3: 'Xeni', 'xeni-local': 'Xeni' }[String(arg)] || 'Mock Laptop' };
        if (cmd === 'play' || cmd === 'playContext' || cmd === 'transfer') started = true;
        emit();
        return { ok: true };
      },
      getDevices: async () => [
        { id: 'd1', name: 'Mock Laptop', type: 'Computer', active: playback.device.id === 'd1' },
        { id: 'd2', name: 'Mock Phone', type: 'Smartphone', active: playback.device.id === 'd2' },
        ...(localStarted ? [{ id: 'd3', name: 'Xeni', type: 'Computer', active: playback.device.id === 'd3' }] : []),
      ],
      getPlayerEnabled: async () => playerEnabled,
      setPlayerEnabled: async (value) => {
        playerEnabled = value === true;
        return { ok: true, enabled: playerEnabled };
      },
      onPlayerState: (cb) => playerListeners.push(cb),
      getQueue: async () => {
        if (failQueue) {
          const failure = failQueue;
          failQueue = null;
          return failure;
        }
        return { current: tracks[index], queue: [...queued, ...tracks.slice(index + 1, index + 12)] };
      },
      getPlaylists: async (offset = 0) => ({ items: playlists.slice(offset, offset + 8), next: offset + 8 < playlists.length ? 'more' : null }),
      getPlaylistTracks: async (_id, offset = 0) => ({ items: tracks.slice(offset, offset + 10), next: offset + 10 < tracks.length ? 'more' : null }),
      setActive: async () => {},
    };
    return mock;
  }

  ns.spotify = spotify;
  ns.safeUrl = safeUrl;
})();
