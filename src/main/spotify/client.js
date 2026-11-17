const { AsyncLocalStorage } = require('node:async_hooks');
const commandContext = new AsyncLocalStorage();
// Only bounded, credential-redacted error fields cross IPC; never whole bodies/URLs.
class SpotifyError extends Error {
  constructor(code, details = {}) { super(code); this.code = code; Object.assign(this, details); }
}
const fail = (code, details) => new SpotifyError(code, details);
const rateError = (retryAt, details = {}) => fail('RATE', { status: 429, reason: 'Spotify rate limit reached.', retryAt, ...details });
function safeText(value, secrets = []) {
  let text = typeof value === 'string' ? value.slice(0, 2000) : '';
  for (const secret of secrets) if (secret) text = text.split(secret).join('[redacted]');
  return text.replace(/https?:\/\/\S+/gi, '[URL]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:access_token|refresh_token|client_id|code|authorization)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/\b[a-zA-Z0-9_.~-]{32,}\b/g, '[redacted]').replace(/[\r\n\t]/g, ' ').slice(0, 500);
}
function httpCode(status, reason) {
  if (status === 429) return 'RATE';
  if (/insufficient[_ ]scope|insufficient.*scope|missing.*scope/i.test(reason)) return 'SCOPE';
  if (/premium[_ ]required|not[_ ]premium|premium.*required|required.*premium|premium account/i.test(reason)) return 'PREMIUM';
  if (status === 401) return 'AUTH';
  if (status === 404 || /no[_ ]active[_ ]device/i.test(reason)) return 'NO_DEVICE';
  return 'NET';
}
function controlFailure(error) {
  const status = Number.isInteger(error.status) ? error.status : null;
  const code = ({ NO_DEVICE: 'NO_ACTIVE_DEVICE', PREMIUM: 'PREMIUM_REQUIRED', SCOPE: 'INSUFFICIENT_SCOPE',
    RATE: 'RATE_LIMITED', NET: status === null ? 'NETWORK' : 'UNKNOWN', BUILTIN_PLAYER_UNAVAILABLE: 'BUILTIN_PLAYER_UNAVAILABLE',
    TRANSFER_FAILED: 'TRANSFER_FAILED' })[error.code] || 'UNKNOWN';
  const fallback = { NO_ACTIVE_DEVICE: 'No active Spotify device.', PREMIUM_REQUIRED: 'Spotify Premium is required.',
    INSUFFICIENT_SCOPE: 'Spotify needs a new permission. Log in again.', RATE_LIMITED: 'Spotify rate limit reached.',
    NETWORK: 'Could not reach Spotify.', UNKNOWN: 'Spotify could not complete the command.',
    BUILTIN_PLAYER_UNAVAILABLE: 'The built-in Spotify player could not start.', TRANSFER_FAILED: 'Playback did not start on Xeni.' };
  const localReason = { EMPTY: 'No playable saved or recently played track is available.', RESTRICTED: 'That item is unavailable for this playback context.',
    AUTH: 'Spotify authorization expired. Log in again.' }[error.code];
  return { ok: false, code, status, reason: safeText(error.reason) || localReason || fallback[code],
    ...(['NETWORK', 'TRANSFER_FAILED'].includes(code) && error.detail ? { detail: safeText(error.detail) } : {}) };
}
function debugRequest(entry) {
  if (process.env.XENI_SPOTIFY_DEBUG === '1') console.log('[xeni] Spotify request failure', JSON.stringify(entry));
}
function debugQueueResponse(status, data) {
  if (process.env.XENI_SPOTIFY_DEBUG === '1') console.log('[xeni] Spotify queue response', JSON.stringify({ status,
    currentlyPlaying: Boolean(data?.currently_playing), length: Array.isArray(data?.queue) ? data.queue.length : Array.isArray(data?.items) ? data.items.length : null }));
}
function isConnectionFailure(error) {
  return error?.code === 'NET' && !Number.isInteger(error.status) && error.connection !== false;
}
function idempotent(method, pathname) {
  return method === 'GET' || (method === 'PUT' && /^\/v1\/me\/player(?:\/(?:play|pause|seek|volume|shuffle|repeat))?$/.test(pathname));
}
function nativeFailure(error, secrets, ownTimeout) {
  const text = value => safeText(value, secrets);
  const name = text(error?.name) || 'Error';
  const code = text(String(error?.code ?? ''));
  const causeCode = text(String(error?.cause?.code ?? ''));
  const message = text(error?.message), causeMessage = text(error?.cause?.message);
  const chromiumCode = message.match(/net::(ERR_[A-Z_]+)/)?.[1] || '';
  const errno = causeCode || code || chromiumCode;
  const retryable = ownTimeout || ['AbortError', 'TimeoutError'].includes(name)
    || /^(ECONNRESET|ECONNABORTED|ETIMEDOUT|EPIPE|UND_ERR_(SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|ERR_(CONNECTION_RESET|CONNECTION_CLOSED|TIMED_OUT|ABORTED|NETWORK_CHANGED))$/.test(errno)
    || (!errno && /stale.*socket|socket.*closed|other side closed|aborted/i.test(message + ' ' + causeMessage));
  const detail = [name, errno].filter(Boolean).map(part => part.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 70)).join('/');
  return { errorName: name, errorCode: code || null, causeCode: causeCode || null,
    causeMessage, message, ownTimeout, retryable, detail };
}
function createTransport(fetchImpl = globalThis.fetch, {
  apiFetch = fetchImpl, apiTransport = 'globalThis.fetch',
  timers = { setTimeout, clearTimeout }, wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(),
} = {}) {
  const blockedUntil = new Map();
  return async function request(url, options = {}) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !['api.spotify.com', 'accounts.spotify.com'].includes(target.hostname)
        || target.port || target.username || target.password) throw fail('NET');
    const method = (options.method || 'GET').toUpperCase();
    const apiRequest = target.hostname === 'api.spotify.com';
    const transport = apiRequest ? apiTransport : 'globalThis.fetch';
    const endpoint = apiRequest ? target.pathname.replace(/^\/v1/, '') : target.pathname;
    const secrets = [String(options.headers?.Authorization || '').replace(/^Bearer /i, '')];
    if (!apiRequest) {
      const fields = new URLSearchParams(options.body);
      for (const key of ['client_id', 'code', 'refresh_token']) secrets.push(fields.get(key));
    }
    let deviceId = target.searchParams.get('device_id');
    if (apiRequest && !deviceId && typeof options.body === 'string') {
      try { deviceId = JSON.parse(options.body)?.device_ids?.[0] || null; } catch { /* no request bodies in logs */ }
    }
    const base = { command: commandContext.getStore() || null, endpoint, method, transport, device_id: deviceId };
    const emptyWrite = ['PUT', 'POST'].includes(method) && options.body === undefined;
    // Fetch owns request finalization. An explicit empty binary body produces a zero-byte
    // upload without adding a text Content-Type. No ClientRequest/end() is used here.
    const body = emptyWrite ? new Uint8Array(0) : options.body;
    for (let attempt = 0; ; attempt++) {
      if ((blockedUntil.get(target.hostname) || 0) > Date.now()) {
        const error = rateError(blockedUntil.get(target.hostname));
        debugRequest({ ...base, attempt: attempt + 1, status: 429, reason: error.reason, elapsedMs: 0, ownTimeout: false,
          errorName: error.name, errorCode: error.code, causeCode: null, causeMessage: '', message: '' });
        throw error;
      }
      const controller = new AbortController();
      let ownTimeout = false;
      const started = now();
      const timer = timers.setTimeout(() => { ownTimeout = true; controller.abort(); }, 10000);
      let failure;
      try {
        const response = await (apiRequest ? apiFetch : fetchImpl)(target.href, {
          ...options, ...(body === undefined ? {} : { body }), redirect: 'error', signal: controller.signal,
        });
        if (apiRequest && ['PUT', 'POST', 'DELETE'].includes(method) && response.status >= 200 && response.status < 300) {
          // Spotify accepted the write. Its optional body is not part of the control
          // contract, and must never turn a successful action into a parse failure.
          try { response.body?.cancel()?.catch(() => {}); } catch { /* Ignore optional-body cleanup failures. */ }
          return null;
        }
        // Read the body while the timeout still protects the whole exchange. A stream
        // failure is a connection error; a completed, invalid JSON answer is not.
        const raw = await response.text();
        let data;
        try { data = raw ? JSON.parse(raw) : null; }
        catch { if (response.ok) {
          if (apiRequest && method === 'GET' && endpoint === '/me/player/queue') debugQueueResponse(response.status, null);
          throw fail('NET', { status: response.status, reason: 'Spotify returned an invalid response.', connection: false });
        } }
        if (apiRequest && method === 'GET' && endpoint === '/me/player/queue') debugQueueResponse(response.status, data);
        if (!response.ok) {
          const message = safeText(data?.error?.message || data?.error_description, secrets);
          const details = { status: response.status, reason: safeText(data?.error?.reason, secrets) || message || `Spotify returned HTTP ${response.status}.`, spotifyMessage: message };
          if (response.status === 429) {
            const header = response.headers.get('retry-after');
            const seconds = header === null ? NaN : Number(header);
            const until = Number.isFinite(seconds) ? Date.now() + Math.max(1, seconds) * 1000 : Date.parse(header);
            blockedUntil.set(target.hostname, Number.isFinite(until) ? Math.max(Date.now() + 1000, until) : Date.now() + 30000);
            throw rateError(blockedUntil.get(target.hostname), details);
          }
          throw fail(!apiRequest && response.status === 400 ? 'AUTH'
            : httpCode(response.status, `${details.reason} ${details.spotifyMessage}`), details);
        }
        return data;
      } catch (error) {
        if (error instanceof SpotifyError) {
          failure = error;
          debugRequest({ ...base, attempt: attempt + 1, status: error.status ?? null,
            reason: safeText(error.reason), message: safeText(error.spotifyMessage),
            errorName: error.name, errorCode: error.code, causeCode: null, causeMessage: '',
            elapsedMs: Math.round(now() - started), ownTimeout });
        } else {
          if (apiRequest && method === 'GET' && endpoint === '/me/player/queue') debugQueueResponse(null, null);
          const native = nativeFailure(error, secrets, ownTimeout);
          failure = fail('NET', { connection: true, detail: native.detail, native });
          debugRequest({ ...base, attempt: attempt + 1, status: null, reason: 'Could not reach Spotify.',
            ...native, elapsedMs: Math.round(now() - started), emptyBody: emptyWrite });
        }
      } finally { timers.clearTimeout(timer); }
      if (attempt === 0 && failure.native?.retryable && idempotent(method, target.pathname)) {
        await wait(300);
        continue;
      }
      throw failure;
    }
  };
}

function createClient(auth, request) {
  return async (endpoint, method = 'GET', query = {}, body) => {
    if (!/^\/(?:me|playlists)(?:\/|$)/.test(endpoint) || /[?#]/.test(endpoint)) throw fail('NET');
    const url = new URL(`https://api.spotify.com/v1${endpoint}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    if (endpoint === '/me/player/play' && method === 'PUT' && process.env.XENI_SPOTIFY_DEBUG === '1') {
      console.log('[xeni] Spotify play body', JSON.stringify({ kind: body?.context_uri ? 'context_uri' : Array.isArray(body?.uris) ? 'uris' : 'resume',
        ...(Array.isArray(body?.uris) ? { count: body.uris.length } : {}) }));
    }
    const execute = async (force) => {
      const token = await auth.accessToken(force);
      return request(url.href, { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    };
    try { return await execute(false); }
    catch (error) { if (error.code !== 'AUTH') throw error; return execute(true); }
  };
}
module.exports = { createTransport, createClient, fail, controlFailure, isConnectionFailure, safeText, withCommand: (cmd, fn) => commandContext.run(cmd, fn) };
