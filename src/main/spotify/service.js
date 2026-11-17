const { fail, controlFailure, withCommand, isConnectionFailure, safeText } = require('./client');
const { chooseImage } = require('./images');
const { env } = require('node:process');
const idOK = (value) => typeof value === 'string' && /^[A-Za-z0-9]{22}$/.test(value);
const trackOK = (value) => typeof value === 'string' && /^spotify:track:[A-Za-z0-9]{22}$/.test(value);
const contextOK = (value) => typeof value === 'string' && /^spotify:(album|artist|playlist):[A-Za-z0-9]{22}$/.test(value);
const offsetOK = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100000;
const deviceOK = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const repeats = ['off', 'context', 'track'];
const LIKED_URI = 'spotify:collection:tracks';
// Accept the old synthetic entry's empty URI and its ID as well.
const likedContext = (value) => value === LIKED_URI || value === 'liked' || value === '';
const art = chooseImage;
function track(item) {
  if (!item || item.is_local || !trackOK(item.uri)) return null;
  return { uri: item.uri, title: item.name || '', artists: (item.artists || []).map((a) => a.name || ''),
    artUrl: art(item.album?.images), durationMs: item.duration_ms || 0 };
}
function emptyPlayback() {
  return { isPlaying: false, progressMs: 0, durationMs: 0, title: '', artists: [], albumName: '', artUrl: '', uri: '',
    shuffle: false, repeat: 'off', liked: false, device: null, context: null, ts: Date.now() };
}
function createService({ auth, api, emit, visible, clock = () => Date.now(), getLocalPlayer = () => null,
  playerTimers = { setTimeout, clearTimeout },
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  let status = { state: 'loggedOut' };
  let playback = emptyPlayback();
  let playbackStale = false;
  let startupFetches = 0;
  let active = false;
  let timer = null;
  let stopped = false;
  let epoch = 0;
  let polling = null;
  let loginTask = null;
  let commands = Promise.resolve();
  let premiumDenied = false;
  let startupPending = false;
  let profileNeeded = false;
  let startupBackoff = 2000;
  let nextPollAt = 0;
  let startupRead = null;
  let restoringProfile = false;
  let ticking = false;
  let pendingImmediate = false;
  let lastPlayed = null, persistedPlayback = null;
  const cache = new Map();
  const likes = new Map();
  const pending = new Map();
  function rememberLike(uri, value) {
    if (likes.size >= 128) likes.delete(likes.keys().next().value);
    likes.set(uri, { value, until: clock() + 60000 });
  }
  const setStatus = (value) => { status = value; emit('status', { ...value }); };
  function requireReady() { if (status.state !== 'ready') throw fail(status.state === 'needsReauth' ? 'SCOPE' : status.state === 'notPremium' ? 'PREMIUM' : 'AUTH'); }
  function reset() {
    epoch++;
    premiumDenied = false;
    startupPending = false; profileNeeded = false; startupBackoff = 2000; nextPollAt = 0;
    startupRead = null;
    playbackStale = false; startupFetches = 0;
    restoringProfile = false;
    lastPlayed = persistedPlayback = null;
    clearTimeout(timer); timer = null;
    cache.clear(); pending.clear(); likes.clear();
    playback = emptyPlayback(); emit('playback', playback);
  }
  function error(error) {
    if (error.code === 'SCOPE') {
      void getLocalPlayer()?.dispose?.(false, 'scope-reauth-required');
      reset(); setStatus({ state: 'needsReauth', message: 'Spotify needs a new permission. Log in again.' });
      return;
    }
    if (error.code === 'AUTH') {
      void getLocalPlayer()?.dispose?.(false, 'authorization-expired');
      reset(); auth.clear(); setStatus({ state: 'error', message: 'Spotify authorization expired. Log in again.' });
    }
  }
  function controlError(e) {
    e = e.rollbackError || e;
    if (e.code === 'PREMIUM' && !premiumDenied && status.state === 'ready') {
      premiumDenied = true;
      setStatus({ ...status, state: 'notPremium', message: 'Spotify Premium is required for playback controls.' });
      schedule(); // Stop polling, but retain encrypted tokens until explicit logout.
    }
    error(e);
  }
  function schedule(immediate = false) {
    clearTimeout(timer); timer = null;
    if (stopped || (status.state !== 'ready' && !profileNeeded) || !visible()) return;
    if (ticking) { pendingImmediate = pendingImmediate || immediate; return; }
    timer = setTimeout(async () => {
      ticking = true;
      const currentEpoch = epoch;
      try {
        if (profileNeeded) { await loadProfile(false); profileNeeded = false; }
        if (currentEpoch !== epoch || stopped || status.state !== 'ready') return;
        await refreshPlayback();
        if (currentEpoch !== epoch || stopped) return;
        startupPending = false; startupBackoff = 2000; nextPollAt = 0;
      } catch (e) {
        if (currentEpoch !== epoch || stopped) return;
        retryPickup(e);
      } finally {
        ticking = false;
        const immediately = pendingImmediate; pendingImmediate = false;
        schedule(immediately);
      }
    }, nextPollAt > clock() ? nextPollAt - clock() : immediate ? 0 : active ? 3000 : 10000);
  }
  function retryPickup(e) {
    if (startupPending && e.code === 'NET') {
      nextPollAt = clock() + startupBackoff;
      startupBackoff = Math.min(startupBackoff * 2, 30000);
    } else if (e.code === 'RATE') nextPollAt = Math.max(clock() + 1000, e.retryAt || clock() + 30000);
    else error(e);
  }
  function rememberActive(data) {
    const device = data?.device;
    if (device?.is_active === true && deviceOK(device.id)) auth.rememberDevice?.(device.id);
    if (trackOK(data?.item?.uri) && Number.isSafeInteger(data.progress_ms) && data.progress_ms >= 0) {
      lastPlayed = { uri: data.item.uri, positionMs: data.progress_ms, durationMs: data.item.duration_ms || 0,
        contextUri: contextOK(data.context?.uri) ? data.context.uri : null, ts: clock(), isPlaying: data.is_playing === true };
      if (!persistedPlayback || persistedPlayback.uri !== lastPlayed.uri || persistedPlayback.isPlaying !== lastPlayed.isPlaying
          || clock() - persistedPlayback.ts >= 30000
          || Math.abs(lastPlayed.positionMs - Math.min(persistedPlayback.durationMs || Infinity,
            persistedPlayback.positionMs + (persistedPlayback.isPlaying ? Math.max(0, clock() - persistedPlayback.ts) : 0))) > 1500) {
        if (auth.rememberPlayback?.(lastPlayed)) persistedPlayback = { ...lastPlayed };
      }
    }
  }
  function debugPickup(phase, value = {}) {
    if (env.XENI_SPOTIFY_DEBUG === '1') console.log('[xeni] Spotify startup pickup', JSON.stringify({
      phase, firstFetchRan: startupFetches > 0, attempt: startupFetches, ...value }));
  }
  async function fetchPlayback() {
    const startup = startupPending;
    if (startup) { startupFetches++; debugPickup('fetch-start', { visible: Boolean(visible()) }); }
    try {
      const data = await api('/me/player');
      if (startup) debugPickup('fetch-result', { result: data ? 'playback' : 'no-playback', hasTrack: Boolean(data?.item), isPlaying: data?.is_playing === true });
      return data;
    } catch (e) {
      if (startup) debugPickup('fetch-result', { result: 'failed', status: e.status ?? null,
        connectionFailure: isConnectionFailure(e), detail: e.detail || null, playbackEmitted: false, notchSourceSet: null });
      throw e;
    }
  }
  function beginStartupRead() {
    if (restoringProfile && startupPending && !startupRead && !stopped && visible()) {
      startupRead = fetchPlayback().then((data) => ({ data }), (error) => ({ error }));
    }
  }
  async function refreshPlayback(force = false) {
    requireReady();
    if (polling) { await polling; if (!force) return snapshot(); }
    const currentEpoch = epoch;
    const task = (async () => {
      let data;
      try {
        if (startupRead) {
          const reading = startupRead; startupRead = null;
          const result = await reading;
          if (result.error) throw result.error;
          data = result.data;
        } else data = await fetchPlayback();
      }
      catch (e) {
        if (isConnectionFailure(e) && currentEpoch === epoch && !stopped) playbackStale = true;
        if (force || e.code !== 'NO_DEVICE') throw e;
        data = null;
      }
      const item = track(data?.item);
      let liked = false;
      if (item) {
        const known = likes.get(item.uri);
        if (known && known.until > clock()) liked = known.value;
        else {
          try {
            const found = await api('/me/library/contains', 'GET', { uris: item.uri });
            liked = found?.[0] === true;
            if (currentEpoch === epoch) rememberLike(item.uri, liked);
          } catch (e) { if (force || ['AUTH', 'SCOPE'].includes(e.code)) throw e; liked = known?.value === true; }
        }
      }
      if (currentEpoch !== epoch || stopped) return;
      getLocalPlayer()?.observePlayback?.(data);
      rememberActive(data);
      const d = data?.device;
      const previousUri = playback.uri;
      playback = { ...emptyPlayback(), ...(item || {}), isPlaying: data?.is_playing === true,
        progressMs: Math.max(0, data?.progress_ms || 0), albumName: data?.item?.album?.name || '',
        shuffle: data?.shuffle_state === true, repeat: repeats.includes(data?.repeat_state) ? data.repeat_state : 'off', liked,
        device: d ? { id: d.id || null, name: d.name || '', type: d.type || '', volumePercent: d.volume_percent ?? null,
          canVolume: d.supports_volume === true && !d.is_restricted } : null,
        context: data?.context ? { uri: data.context.uri || '', type: data.context.type || '' } : null, ts: clock() };
      if (previousUri !== playback.uri) cache.delete('queue');
      playbackStale = false;
      emit('playback', playback);
      if (startupPending) debugPickup('playback-emitted', { playbackEmitted: true, spotifySourceCandidate: Boolean(playback.uri),
        notchSourceSet: null, note: 'Notch source selection is renderer-owned; no acknowledgement is available in main.' });
    })();
    polling = task;
    try { await task; } finally { if (polling === task) polling = null; }
    return snapshot();
  }
  function snapshot() {
    const now = clock();
    return { ...playback, progressMs: Math.min(playback.durationMs, playback.progressMs + (playback.isPlaying ? Math.max(0, now - playback.ts) : 0)), ts: now };
  }
  async function loadProfile(schedulePoll = true) {
    const currentEpoch = epoch;
    const me = await api('/me');
    if (currentEpoch !== epoch || stopped) throw fail('AUTH');
    if (me?.product === 'free') {
      reset(); auth.clear();
      setStatus({ state: 'notPremium', message: 'Spotify Premium is required.' });
      return;
    }
    setStatus({ state: 'ready', name: me?.display_name || '' });
    if (schedulePoll) schedule(true);
  }
  async function restore() {
    const currentEpoch = epoch;
    try {
      if (!auth.load()) return;
      startupPending = true;
      restoringProfile = true;
      // Start the first visible playback request alongside profile restoration.
      // Capture its outcome so an offline profile request cannot leak a rejection.
      beginStartupRead();
      if (!visible()) debugPickup('deferred-hidden', { playbackEmitted: false, notchSourceSet: null });
      await loadProfile(false);
      if (currentEpoch === epoch && !stopped) { restoringProfile = false; schedule(true); }
    } catch (e) {
      if (currentEpoch !== epoch || stopped) return;
      startupRead = null;
      restoringProfile = false;
      if (e.code === 'SCOPE') { error(e); return; }
      if (['NET', 'RATE'].includes(e.code)) {
        profileNeeded = true;
        setStatus({ state: 'loggingIn', message: 'Reconnecting to Spotify...' });
        retryPickup(e); schedule();
      } else { reset(); auth.clear(); setStatus({ state: 'error', message: 'Could not restore Spotify login. Please log in again.' }); }
    }
  }
  function login() {
    if (loginTask) return loginTask;
    reset();
    const currentEpoch = epoch;
    setStatus({ state: 'loggingIn' });
    loginTask = (async () => {
      try { await auth.login(); if (currentEpoch === epoch && !stopped) await loadProfile(); }
      catch (e) { if (currentEpoch === epoch && !stopped) {
        if (e.code === 'SCOPE') error(e);
        else { reset(); auth.clear(); setStatus({ state: 'error', message: 'Spotify login failed, was cancelled, or timed out. Check the client ID and redirect URI.' }); }
      } }
      finally { loginTask = null; }
      return { ...status };
    })();
    return loginTask;
  }
  function logout() { reset(); auth.clear(); setStatus({ state: 'loggedOut' }); return { ...status }; }
  async function cached(key, ttl, fetcher) {
    requireReady();
    const existing = cache.get(key);
    if (existing && existing.until > clock()) return existing.value;
    if (pending.has(key)) return pending.get(key);
    const currentEpoch = epoch;
    const task = (async () => {
      const value = await fetcher();
      if (currentEpoch !== epoch) throw fail('AUTH');
      if (cache.size >= 64) cache.delete(cache.keys().next().value);
      cache.set(key, { value, until: clock() + ttl });
      return value;
    })();
    pending.set(key, task);
    try { return await task; } finally { if (pending.get(key) === task) pending.delete(key); }
  }
  async function getDevices() {
    requireReady();
    const currentEpoch = epoch;
    const data = await api('/me/player/devices');
    if (currentEpoch !== epoch) throw fail('AUTH');
    const activeDevice = data?.devices?.find((d) => d.is_active === true);
    if (activeDevice) rememberActive({ device: activeDevice });
    return (data?.devices || []).map((d) => ({ id: d.id || null, name: d.name || '', type: d.type || '', isActive: d.is_active === true, volumePercent: d.volume_percent ?? null }));
  }
  const getQueue = () => cached('queue', 10000, async () => {
    const data = await api('/me/player/queue');
    return { current: track(data?.currently_playing), queue: (data?.queue || []).map(track).filter(Boolean) };
  });
  function getPlaylists(offset = 0) {
    if (!offsetOK(offset)) throw fail('NET');
    return cached(`playlists:${offset}`, 60000, async () => {
      const data = await api('/me/playlists', 'GET', { limit: 50, offset });
      const items = (data?.items || []).filter(Boolean).map((p) => {
        const artUrl = art(p.images);
        return { id: p.id, uri: p.uri, name: p.name || '', artUrl, trackCount: p.items?.total ?? p.tracks?.total ?? 0 };
      });
      if (offset === 0) {
        const saved = await api('/me/tracks', 'GET', { limit: 1, offset: 0 });
        items.unshift({ id: 'liked', uri: LIKED_URI, name: 'Liked Songs', artUrl: null, trackCount: saved?.total || 0, isLikedSongs: true });
      }
      return { items, next: Boolean(data?.next) };
    });
  }
  function getPlaylistTracks(id, offset = 0) {
    if ((id !== 'liked' && !idOK(id)) || !offsetOK(offset)) throw fail('NET');
    return cached(`tracks:${id}:${offset}`, 60000, async () => {
      let data;
      try { data = await api(id === 'liked' ? '/me/tracks' : `/playlists/${id}/items`, 'GET', { limit: 50, offset }); }
      catch (e) {
        // Playlist access denial is not evidence of a Free subscription.
        if (id !== 'liked' && e.code === 'PREMIUM') return { items: [], next: false, note: 'RESTRICTED' };
        throw e;
      }
      return { items: (data?.items || []).map((row) => track(row?.item || row?.track)).filter(Boolean), next: Boolean(data?.next) };
    });
  }
  function validateCommand(cmd, arg, options) {
    if (['smartPlay', 'play', 'pause', 'next', 'previous'].includes(cmd)) return arg === undefined && options === undefined;
    if (options !== undefined && cmd !== 'playContext') return false;
    if (cmd === 'seek') return Number.isSafeInteger(arg) && arg >= 0 && arg <= 2147483647;
    if (cmd === 'volume') return Number.isInteger(arg) && arg >= 0 && arg <= 100;
    if (cmd === 'shuffle' || cmd === 'like') return typeof arg === 'boolean';
    if (cmd === 'repeat') return repeats.includes(arg);
    if (cmd === 'addToQueue') return trackOK(arg);
    if (cmd === 'transfer') return deviceOK(arg);
    if (cmd !== 'playContext' || (!contextOK(arg) && !likedContext(arg))) return false;
    if (options === undefined) return true;
    return options !== null && typeof options === 'object' && !Array.isArray(options)
      && Object.keys(options).every((key) => ['shuffle', 'offsetUri'].includes(key))
      && (options.shuffle === undefined || typeof options.shuffle === 'boolean')
      && (options.offsetUri === undefined || (trackOK(options.offsetUri) && !arg.startsWith('spotify:artist:')));
  }
  async function guardLocalTransfer(id, explicit = false) {
    const adapter = getLocalPlayer();
    if (!adapter?.isLocalDevice?.(id)) return;
    const result = await api('/me/player/devices');
    if (!Array.isArray(result?.devices)) throw fail('NO_DEVICE');
    if (!explicit && (result?.devices || []).some((device) => !adapter.isLocalDevice(device.id))) {
      throw fail('NO_DEVICE', { reason: 'Another Spotify device is online. Choose This PC explicitly to move playback here.' });
    }
  }
  async function ensureLocal(explicit, check) {
    const adapter = getLocalPlayer();
    if (!adapter) throw fail('BUILTIN_PLAYER_UNAVAILABLE', { reason: 'The built-in Spotify player is unavailable.' });
    let timer;
    try {
      const id = await Promise.race([
        Promise.resolve().then(() => adapter.ensureDevice(explicit ? { explicit: true } : undefined)),
        new Promise((_, reject) => { timer = playerTimers.setTimeout(() => reject(fail('BUILTIN_PLAYER_UNAVAILABLE',
          { reason: 'The built-in Spotify player did not become ready within 10 seconds.' })), 10000); }),
      ]);
      check();
      if (!deviceOK(id)) throw fail('BUILTIN_PLAYER_UNAVAILABLE');
      return id;
    } catch (e) {
      // Dispose cancels a pending SDK startup as well as an already-created window.
      if (e.code === 'BUILTIN_PLAYER_UNAVAILABLE' && !adapter.hasInstance?.())
        await Promise.resolve().then(() => adapter.dispose?.(false, 'startup-cancelled')).catch(() => {});
      check();
      if (e.code === 'BUILTIN_PLAYER_UNAVAILABLE') throw e;
      if (Number.isInteger(e.status) || ['AUTH', 'SCOPE', 'RATE', 'NET', 'PREMIUM'].includes(e.code)) throw e;
      if (e.code === 'NO_DEVICE') throw fail('NO_DEVICE', { reason: 'Another Spotify device is online. Choose This PC explicitly to move playback here.' });
      throw fail('BUILTIN_PLAYER_UNAVAILABLE', { reason: e.code === 'PLAYER_DISABLED' ? 'The built-in Spotify player is disabled.'
        : 'The built-in Spotify player could not start. Check its player status and Widevine runtime.' });
    } finally { playerTimers.clearTimeout(timer); }
  }
  async function transferTo(id, play, newlyRegistered, explicit, check) {
    for (let attempt = 0; ; attempt++) {
      check();
      await guardLocalTransfer(id, explicit); check();
      try { await api('/me/player', 'PUT', {}, { device_ids: [id], play }); check(); return; }
      catch (e) {
        if (!newlyRegistered || attempt >= 3 || !(e.status === 404 || e.code === 'NO_DEVICE' || e.reason === 'NO_ACTIVE_DEVICE')) throw e;
        await wait(250 * 2 ** attempt); check();
      }
    }
  }
  const debugTransfer = (phase, value) => {
    if (env.XENI_SPOTIFY_DEBUG === '1') console.log('[xeni] Spotify local transfer', JSON.stringify({ phase, ...value }));
  };
  async function verifyLocalTransfer(id, previous, afterSequence, check) {
    const adapter = getLocalPlayer();
    const expectedUri = trackOK(previous?.item?.uri) ? previous.item.uri : null;
    const isPlaying = previous?.is_playing === true;
    let timer;
    try {
      // An explicitly idle transfer has no track to play; preserve that intentional
      // idle state. Otherwise verify fresh SDK state, including a deliberately paused track.
      if (!isPlaying && !expectedUri) return;
      if (typeof adapter?.waitForPlayback !== 'function') throw fail('TRANSFER_FAILED', { detail: 'SDK playback confirmation is unavailable.' });
      debugTransfer('verify', { device_id: id, previous_device_id: previous?.device?.id || null, expectedUri, isPlaying });
      await Promise.race([
        adapter.waitForPlayback({ uri: expectedUri, isPlaying, afterSequence, timeoutMs: 8000 }),
        new Promise((_, reject) => { timer = playerTimers.setTimeout(() => reject(fail('TRANSFER_FAILED',
          { detail: 'SDK did not confirm the expected track/play state within 8 seconds.' })), 8000); }),
      ]);
      check();
      debugTransfer('confirmed', { device_id: id, expectedUri, isPlaying });
    } catch (e) {
      check(); // Logout/reauth/cancellation must never bring a previous device back.
      const sdkState = adapter?.getState?.();
      let detail = safeText(e.detail) || (sdkState?.state === 'error' ? sdkState.code : null) || 'SDK playback was not confirmed.';
      let restored = false, rollbackError = null;
      if (deviceOK(previous?.device?.id) && previous.device.id !== id) {
        try {
          await api('/me/player', 'PUT', {}, { device_ids: [previous.device.id], play: isPlaying });
          check(); restored = true;
        } catch (rollback) {
          check();
          rollbackError = rollback;
          const failed = controlFailure(rollback);
          detail += ` Rollback failed: ${failed.code}${failed.status === null ? '' : ` HTTP ${failed.status}`} (${failed.reason}).`;
        }
      }
      detail += restored ? ' Rollback accepted by Spotify.' : ' Playback could not be returned to a previous device.';
      check();
      debugTransfer('failed', { device_id: id, previous_device_id: previous?.device?.id || null, rollbackAccepted: restored, detail });
      throw fail('TRANSFER_FAILED', { reason: restored ? 'Xeni did not confirm playback. Spotify accepted a transfer back to the previous device.'
        : 'Xeni did not confirm playback. Could not restore the previous device.', detail, rollbackError });
    } finally { playerTimers.clearTimeout(timer); }
  }
  async function startRecent(id, call) {
    const history = await call('/me/player/recently-played', 'GET', { limit: 1 });
    const sdk = getLocalPlayer()?.isLocalDevice?.(id) ? getLocalPlayer()?.getPlaybackState?.() : null;
    const known = [lastPlayed, auth.getLastPlayback?.(), sdk && { uri: sdk.uri, positionMs: Number.isFinite(sdk.position) ? Math.floor(sdk.position) : null, durationMs: sdk.duration,
      contextUri: sdk.context?.uri, ts: sdk.isPlaying ? sdk.sampledAt : sdk.observedAt }]
      .filter(value => value && trackOK(value.uri) && Number.isSafeInteger(value.positionMs) && value.positionMs >= 0 && Number.isFinite(value.ts))
      .sort((a, b) => b.ts - a.ts);
    const recent = history?.items?.[0], latest = known[0];
    const recentAt = Date.parse(recent?.played_at || '');
    const useKnown = latest && (!recent || (sdk?.paused && !sdk.stopped && latest.uri === sdk.uri)
      || (Number.isFinite(recentAt) && latest.ts > recentAt));
    const last = useKnown ? { track: { uri: latest.uri }, context: { uri: latest.contextUri
      || (latest.uri === recent?.track?.uri ? recent.context?.uri : null) } } : recent;
    const resume = getLocalPlayer()?.isLocalDevice?.(id) ? known.find(value => value.uri === last?.track?.uri) : null;
    const context = last?.context?.uri;
    const body = resume && trackOK(last?.track?.uri) ? {
      ...(contextOK(context) && !context.startsWith('spotify:artist:') ? { context_uri: context, offset: { uri: last.track.uri } } : { uris: [last.track.uri] }),
      position_ms: Math.min(resume.durationMs > 0 ? resume.durationMs - 1 : 2147483647, resume.positionMs),
    } : contextOK(context) ? { context_uri: context }
      : trackOK(last?.track?.uri) ? { uris: [last.track.uri] } : null;
    if (!body) throw fail('EMPTY');
    await call('/me/player/play', 'PUT', { device_id: id }, body);
  }
  function localResumeBody(current) {
    if (!getLocalPlayer()?.isLocalDevice?.(current?.device?.id)) return undefined;
    const sdk = getLocalPlayer()?.getPlaybackState?.();
    const position = sdk?.paused && sdk.uri === current?.item?.uri && Number.isSafeInteger(sdk.position)
      ? sdk.position : current?.progress_ms;
    if (!Number.isSafeInteger(position) || position < 0) return undefined;
    const duration = current?.item?.duration_ms || sdk?.duration || 0;
    return { position_ms: Math.min(duration > 0 ? duration - 1 : 2147483647, position) };
  }
  async function smartPlay(currentEpoch) {
    const check = () => { if (currentEpoch !== epoch || stopped) throw fail('AUTH'); requireReady(); };
    const call = async (...args) => { check(); const value = await api(...args); check(); return value; };
    const readPlayer = async () => {
      try { const value = await call('/me/player'); getLocalPlayer()?.observePlayback?.(value); rememberActive(value); return value; }
      catch (e) { if (e.code === 'NO_DEVICE') return null; throw e; }
    };
    const current = await readPlayer();
    if (current?.device?.is_active === true && deviceOK(current.device.id)) {
      const device = current.device;
      if (!current.is_playing) { await guardLocalTransfer(device.id); check(); }
      if (!current.is_playing) {
        if (!current.item && !current.context) await startRecent(device.id, call);
        else await call('/me/player/play', 'PUT', { device_id: device.id }, localResumeBody(current));
      }
      return { ok: true, deviceName: device.name || '' };
    }
    const available = await call('/me/player/devices');
    const adapter = getLocalPlayer();
    const hasOther = (available?.devices || []).some((d) => !adapter?.isLocalDevice?.(d.id));
    const devices = (available?.devices || []).filter((d) => deviceOK(d.id) && d.is_restricted !== true
      && !(hasOther && adapter?.isLocalDevice?.(d.id)));
    const activeDevice = devices.find((d) => d.is_active === true);
    if (activeDevice) rememberActive({ device: activeDevice });
    const lastId = auth.getLastDeviceId?.();
    let device = devices.find((d) => d.id === lastId)
      || devices.find((d) => String(d.type).toLowerCase() !== 'computer') || devices[0];
    let newlyRegistered = false;
    if (!device) {
      // An advertised but restricted device is not a missing local player.
      if (!Array.isArray(available?.devices) || available.devices.length) throw fail('NO_DEVICE');
      if (!getLocalPlayer()) throw fail('NO_DEVICE');
      const id = await ensureLocal(false, check);
      newlyRegistered = true;
      device = { id, name: '' };
    }
    await transferTo(device.id, newlyRegistered ? Boolean(current?.is_playing) : true, newlyRegistered, false, check);
    // Connect transfers are asynchronous; give the new target time to report itself.
    await wait(350); check();
    let after = await readPlayer();
    if (after?.device?.id !== device.id) {
      await wait(350); check(); after = await readPlayer();
    }
    if (!after?.is_playing || after?.device?.id !== device.id) await startRecent(device.id, call);
    return { ok: true, deviceName: after?.device?.id === device.id ? after.device.name || device.name || '' : device.name || '' };
  }
  async function execute(cmd, arg, options) {
    requireReady();
    const currentEpoch = epoch;
    let result = { ok: true };
    if (cmd === 'smartPlay') result = await smartPlay(currentEpoch);
    else if (cmd === 'play' || cmd === 'pause') {
      // A fresh active device is authoritative; never create or transfer a player here.
      const current = await api('/me/player');
      if (currentEpoch !== epoch) throw fail('AUTH');
      if (!deviceOK(current?.device?.id)) throw fail('NO_DEVICE');
      rememberActive(current);
      if (cmd === 'play' && getLocalPlayer()?.isLocalDevice?.(current.device.id) && !current.item && !current.context) {
        await startRecent(current.device.id, async (...args) => {
          if (currentEpoch !== epoch) throw fail('AUTH');
          const value = await api(...args);
          if (currentEpoch !== epoch) throw fail('AUTH');
          return value;
        });
      } else await api(`/me/player/${cmd}`, 'PUT', { device_id: current.device.id }, cmd === 'play' ? localResumeBody(current) : undefined);
    }
    else if (['next', 'previous'].includes(cmd)) await api(`/me/player/${cmd}`, 'POST');
    else if (cmd === 'seek') await api('/me/player/seek', 'PUT', { position_ms: arg });
    else if (cmd === 'volume') await api('/me/player/volume', 'PUT', { volume_percent: arg });
    else if (cmd === 'shuffle' || cmd === 'repeat') await api(`/me/player/${cmd}`, 'PUT', { state: arg });
    else if (cmd === 'transfer') {
      let id = arg;
      const current = await api('/me/player').catch(e => { if (e.code === 'NO_DEVICE') return null; throw e; });
      const check = () => { if (currentEpoch !== epoch || stopped) throw fail('AUTH'); requireReady(); };
      check();
      if (arg === 'xeni-local') {
        id = await ensureLocal(true, check);
      }
      const local = arg === 'xeni-local' || getLocalPlayer()?.isLocalDevice?.(id);
      const adapter = getLocalPlayer();
      const sequence = current?.device?.id === id ? -1 : adapter?.getPlaybackState?.()?.sequence ?? -1;
      if (currentEpoch !== epoch) throw fail('AUTH');
      // transfer is the explicit device-picker action, including a real Xeni device ID.
      if (local) adapter?.setTransferPending?.(true);
      try {
        await transferTo(id, Boolean(current?.is_playing), arg === 'xeni-local', true, check);
        if (local) await verifyLocalTransfer(id, current, sequence, check);
      } finally { if (local) adapter?.setTransferPending?.(false); }
    }
    else if (cmd === 'addToQueue') await api('/me/player/queue', 'POST', { uri: arg });
    else if (cmd === 'like') {
      if (!trackOK(playback.uri)) throw fail('NO_DEVICE');
      const uri = playback.uri;
      await api('/me/library', arg ? 'PUT' : 'DELETE', { uris: uri });
      if (currentEpoch !== epoch) throw fail('AUTH');
      rememberLike(uri, arg);
      for (const key of cache.keys()) if (key.startsWith('tracks:liked:') || key.startsWith('playlists:')) cache.delete(key);
    } else if (cmd === 'playContext') {
      let body;
      if (likedContext(arg)) {
        // Saved songs are not a playback context. Send at most one page as explicit URIs.
        const saved = await getPlaylistTracks('liked', 0);
        if (currentEpoch !== epoch) throw fail('AUTH');
        let uris = saved.items.slice(0, 50).map((item) => item.uri);
        if (!uris.length) throw fail('EMPTY');
        if (options?.offsetUri) {
          const index = uris.indexOf(options.offsetUri);
          if (index < 0) throw fail('RESTRICTED');
          // URI-list playback has no documented context offset: rotate the list instead.
          uris = uris.slice(index).concat(uris.slice(0, index));
        }
        body = { uris };
      } else body = { context_uri: arg, ...(options?.offsetUri ? { offset: { uri: options.offsetUri } } : {}) };
      await api('/me/player/play', 'PUT', {}, body);
      if (currentEpoch !== epoch) throw fail('AUTH');
      if (options?.shuffle !== undefined) await api('/me/player/shuffle', 'PUT', { state: options.shuffle });
    }
    if (currentEpoch !== epoch) throw fail('AUTH');
    cache.delete('queue');
    // Preserve diagnostics for failed follow-up reads as well as failed writes.
    await refreshPlayback(true);
    schedule();
    return result;
  }
  function control(cmd, arg, options) {
    if (typeof cmd !== 'string' || !validateCommand(cmd, arg, options)) return Promise.resolve(controlFailure(fail('INVALID', { reason: 'Invalid Spotify command arguments.' })));
    const currentEpoch = epoch;
    const task = commands.then(() => withCommand(cmd, () => { if (currentEpoch !== epoch) throw fail('AUTH'); return execute(cmd, arg, options); }))
      .catch(async (e) => {
        if (currentEpoch === epoch && ['transfer', 'play', 'smartPlay', 'playContext'].includes(cmd)
            && status.state === 'ready' && !['AUTH', 'SCOPE'].includes(e.code)) {
          // A failed/rolled-back command invalidates the old display snapshot. Read
          // reality now and schedule an immediate retry if the network is still down.
          playbackStale = false;
          try { await refreshPlayback(true); } catch (fresh) { if (currentEpoch === epoch) controlError(fresh); }
          schedule(true);
        }
        if (currentEpoch === epoch) controlError(e);
        return controlFailure(e);
      });
    commands = task;
    return task;
  }
  return { restore, login, logout, control, getDevices, getQueue, getPlaylists, getPlaylistTracks,
    getStatus: () => ({ ...status }),
    getSession: () => epoch,
    getPlayback: async () => {
      requireReady();
      if (playbackStale) return snapshot();
      if (!playback.ts || !playback.uri) {
        try { return await refreshPlayback(); }
        catch (e) { if (isConnectionFailure(e)) return snapshot(); throw e; }
      }
      return snapshot();
    },
    setActive: (value) => { if (typeof value !== 'boolean') throw fail('NET'); const changed = active !== value; active = value; schedule(changed && value); },
    visibilityChanged: () => { beginStartupRead(); schedule(true); },
    handleError: error,
    stop: () => { stopped = true; reset(); auth.stop(); },
  };
}
module.exports = { createService, track, art, emptyPlayback };
