'use strict';
// Runs in the hidden window (served from http://127.0.0.1, a secure context).
const bridge = window.spikeBridge;
let player = null;

window.onSpotifyWebPlaybackSDKReady = () => bridge.report('sdk_loaded', {});

function slim(s) {
  if (!s) return null;
  const t = s.track_window && s.track_window.current_track;
  return {
    paused: s.paused, loading: s.loading, position: s.position, duration: s.duration,
    track: t ? `${t.name} - ${(t.artists || []).map((a) => a.name).join(', ')}` : null,
    uri: t ? t.uri : null,
  };
}

window.spike = {
  // Diagnostic only: asks the browser whether Widevine is exposed via EME.
  async probeEme() {
    const cfg = [{
      initDataTypes: ['cenc'],
      audioCapabilities: [{ contentType: 'audio/mp4;codecs="mp4a.40.2"', robustness: 'SW_SECURE_CRYPTO' }],
    }];
    try {
      const a = await navigator.requestMediaKeySystemAccess('com.widevine.alpha', cfg);
      return { ok: true, keySystem: a.keySystem };
    } catch (e) { return { ok: false, error: `${e.name}: ${e.message}` }; }
  },
  async connect() {
    if (!window.Spotify) throw new Error('Spotify SDK not loaded');
    player = new Spotify.Player({
      name: 'Xeni Spike',
      volume: 0.5,
      getOAuthToken: (cb) => bridge.getToken().then(cb),
    });
    for (const ev of ['initialization_error', 'authentication_error', 'account_error', 'playback_error']) {
      player.addListener(ev, (e) => bridge.report(ev, { message: e && e.message }));
    }
    player.addListener('ready', (e) => bridge.report('ready', { device_id: e.device_id }));
    player.addListener('not_ready', (e) => bridge.report('not_ready', { device_id: e.device_id }));
    player.addListener('autoplay_failed', () => bridge.report('autoplay_failed', {}));
    player.addListener('player_state_changed', (s) => bridge.report('player_state_changed', slim(s)));
    const ok = await player.connect();
    bridge.report('connect_result', { ok });
    return ok;
  },
  async disconnect() { if (player) { player.disconnect(); player = null; } },
  pause: () => player && player.pause(),
  resume: () => player && player.resume(),
  setVolume: (v) => player && player.setVolume(v),
  async state() { return player ? slim(await player.getCurrentState()) : null; },
};
