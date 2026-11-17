const { fail } = require('./client');
const idOK = (value) => typeof value === 'string' && /^[A-Za-z0-9]{22}$/.test(value);
const trackOK = (value) => typeof value === 'string' && /^spotify:track:[A-Za-z0-9]{22}$/.test(value);
const contextOK = (value) => typeof value === 'string' && /^spotify:(album|artist|playlist):[A-Za-z0-9]{22}$/.test(value);
const offsetOK = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100000;
const deviceOK = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
const repeats = ['off', 'context', 'track'];
const LIKED_URI = 'spotify:collection:tracks';
// Accept the old synthetic entry's empty URI and its ID as well.
const likedContext = (value) => value === LIKED_URI || value === 'liked' || value === '';
function art(images) {
  for (const image of images || []) {
    try { const u = new URL(image.url); if (u.origin === 'https://i.scdn.co' && !u.username && !u.password) return u.href; } catch { /* skip */ }
  }
  return '';
}
function track(item) {
  if (!item || item.is_local || !trackOK(item.uri)) return null;
  return { uri: item.uri, title: item.name || '', artists: (item.artists || []).map((a) => a.name || ''),
    artUrl: art(item.album?.images), durationMs: item.duration_ms || 0 };
}
function emptyPlayback() {
  return { isPlaying: false, progressMs: 0, durationMs: 0, title: '', artists: [], albumName: '', artUrl: '', uri: '',
    shuffle: false, repeat: 'off', liked: false, device: null, context: null, ts: Date.now() };
}
function createService({ auth, api, emit, visible, clock = () => Date.now() }) {
  let status = { state: 'loggedOut' };
  let playback = emptyPlayback();
  let active = false;
  let timer = null;
  let stopped = false;
  let epoch = 0;
  let polling = null;
  let loginTask = null;
  let commands = Promise.resolve();
  let premiumDenied = false;
  const cache = new Map();
  const likes = new Map();
  const pending = new Map();
  function rememberLike(uri, value) {
    if (likes.size >= 128) likes.delete(likes.keys().next().value);
    likes.set(uri, { value, until: clock() + 60000 });
  }
  const setStatus = (value) => { status = value; emit('status', { ...value }); };
  function requireReady() { if (status.state !== 'ready') throw fail(status.state === 'notPremium' ? 'PREMIUM' : 'AUTH'); }
  function reset() {
    epoch++;
    premiumDenied = false;
    clearTimeout(timer); timer = null;
    cache.clear(); pending.clear(); likes.clear();
    playback = emptyPlayback(); emit('playback', playback);
  }
  function error(error) {
    if (error.code === 'AUTH') {
      reset(); auth.clear(); setStatus({ state: 'error', message: 'Spotify authorization expired. Log in again.' });
    }
  }
  function controlError(e) {
    if (e.code === 'PREMIUM' && !premiumDenied && status.state === 'ready') {
      premiumDenied = true;
      setStatus({ ...status, state: 'notPremium', message: 'Spotify Premium is required for playback controls.' });
      schedule(); // Stop polling, but retain encrypted tokens until explicit logout.
    }
    error(e);
  }
  function schedule(immediate = false) {
    clearTimeout(timer); timer = null;
    if (stopped || status.state !== 'ready' || !visible()) return;
    timer = setTimeout(async () => {
      const currentEpoch = epoch;
      try { await refreshPlayback(); } catch (e) { if (currentEpoch === epoch) error(e); }
      schedule();
    }, immediate ? 0 : active ? 3000 : 10000);
  }
  async function refreshPlayback(force = false) {
    requireReady();
    if (polling) { await polling; if (!force) return snapshot(); }
    const currentEpoch = epoch;
    const task = (async () => {
      let data;
      try { data = await api('/me/player'); }
      catch (e) { if (e.code !== 'NO_DEVICE') throw e; data = null; }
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
          } catch (e) { if (e.code === 'AUTH') throw e; liked = known?.value === true; }
        }
      }
      if (currentEpoch !== epoch || stopped) return;
      const d = data?.device;
      const previousUri = playback.uri;
      playback = { ...emptyPlayback(), ...(item || {}), isPlaying: data?.is_playing === true,
        progressMs: Math.max(0, data?.progress_ms || 0), albumName: data?.item?.album?.name || '',
        shuffle: data?.shuffle_state === true, repeat: repeats.includes(data?.repeat_state) ? data.repeat_state : 'off', liked,
        device: d ? { id: d.id || null, name: d.name || '', type: d.type || '', volumePercent: d.volume_percent ?? null,
          canVolume: d.supports_volume === true && !d.is_restricted } : null,
        context: data?.context ? { uri: data.context.uri || '', type: data.context.type || '' } : null, ts: clock() };
      if (previousUri !== playback.uri) cache.delete('queue');
      emit('playback', playback);
    })();
    polling = task;
    try { await task; } finally { if (polling === task) polling = null; }
    return snapshot();
  }
  function snapshot() {
    const now = clock();
    return { ...playback, progressMs: Math.min(playback.durationMs, playback.progressMs + (playback.isPlaying ? Math.max(0, now - playback.ts) : 0)), ts: now };
  }
  async function loadProfile() {
    const currentEpoch = epoch;
    const me = await api('/me');
    if (currentEpoch !== epoch || stopped) throw fail('AUTH');
    if (me?.product === 'free') {
      reset(); auth.clear();
      setStatus({ state: 'notPremium', message: 'Spotify Premium is required.' });
      return;
    }
    setStatus({ state: 'ready', name: me?.display_name || '' });
    schedule(true);
  }
  async function restore() {
    const currentEpoch = epoch;
    try { if (auth.load()) await loadProfile(); }
    catch (e) { if (currentEpoch === epoch && !stopped) { reset(); auth.clear(); setStatus({ state: 'error', message: 'Could not restore Spotify login. Please log in again.' }); } }
  }
  function login() {
    if (loginTask) return loginTask;
    reset();
    const currentEpoch = epoch;
    setStatus({ state: 'loggingIn' });
    loginTask = (async () => {
      try { await auth.login(); if (currentEpoch === epoch && !stopped) await loadProfile(); }
      catch { if (currentEpoch === epoch && !stopped) { reset(); auth.clear(); setStatus({ state: 'error', message: 'Spotify login failed, was cancelled, or timed out. Check the client ID and redirect URI.' }); } }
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
    const data = await api('/me/player/devices');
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
      const items = (data?.items || []).filter(Boolean).map((p) => ({ id: p.id, uri: p.uri, name: p.name || '', artUrl: art(p.images), trackCount: p.items?.total ?? p.tracks?.total ?? 0 }));
      if (offset === 0) {
        const saved = await api('/me/tracks', 'GET', { limit: 1, offset: 0 });
        items.unshift({ id: 'liked', uri: LIKED_URI, name: 'Liked Songs', artUrl: '', trackCount: saved?.total || 0, isLikedSongs: true });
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
    if (['play', 'pause', 'next', 'previous'].includes(cmd)) return arg === undefined && options === undefined;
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
  async function execute(cmd, arg, options) {
    requireReady();
    const currentEpoch = epoch;
    if (['play', 'pause', 'next', 'previous'].includes(cmd)) await api(`/me/player/${cmd}`, ['next', 'previous'].includes(cmd) ? 'POST' : 'PUT');
    else if (cmd === 'seek') await api('/me/player/seek', 'PUT', { position_ms: arg });
    else if (cmd === 'volume') await api('/me/player/volume', 'PUT', { volume_percent: arg });
    else if (cmd === 'shuffle' || cmd === 'repeat') await api(`/me/player/${cmd}`, 'PUT', { state: arg });
    else if (cmd === 'transfer') await api('/me/player', 'PUT', {}, { device_ids: [arg] });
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
    // A successful command remains successful if its follow-up read fails.
    try { await refreshPlayback(true); } catch (e) { if (currentEpoch === epoch) controlError(e); }
    schedule();
    return { ok: true };
  }
  function control(cmd, arg, options) {
    if (typeof cmd !== 'string' || !validateCommand(cmd, arg, options)) return Promise.resolve({ ok: false, code: 'NET' });
    const currentEpoch = epoch;
    const task = commands.then(() => { if (currentEpoch !== epoch) throw fail('AUTH'); return execute(cmd, arg, options); })
      .catch((e) => { if (currentEpoch === epoch) controlError(e); return { ok: false, code: ['NO_DEVICE', 'PREMIUM', 'RATE', 'AUTH', 'NET', 'EMPTY', 'RESTRICTED'].includes(e.code) ? e.code : 'NET' }; });
    commands = task;
    return task;
  }
  return { restore, login, logout, control, getDevices, getQueue, getPlaylists, getPlaylistTracks,
    getStatus: () => ({ ...status }),
    getSession: () => epoch,
    getPlayback: async () => { requireReady(); if (!playback.ts || !playback.uri) return refreshPlayback(); return snapshot(); },
    setActive: (value) => { if (typeof value !== 'boolean') throw fail('NET'); const changed = active !== value; active = value; schedule(changed && value); },
    visibilityChanged: () => schedule(true),
    handleError: error,
    stop: () => { stopped = true; reset(); auth.stop(); },
  };
}
module.exports = { createService, track, art, emptyPlayback };
