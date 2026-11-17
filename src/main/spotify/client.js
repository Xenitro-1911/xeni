// Never propagate Spotify response bodies, URLs, tokens or native fetch errors to IPC/logs.
class SpotifyError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => new SpotifyError(code);
const rateError = (retryAt) => Object.assign(fail('RATE'), { retryAt });

function createTransport(fetchImpl = globalThis.fetch) {
  const blockedUntil = new Map();
  return async function request(url, options = {}) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !['api.spotify.com', 'accounts.spotify.com'].includes(target.hostname)
        || target.port || target.username || target.password) throw fail('NET');
    if ((blockedUntil.get(target.hostname) || 0) > Date.now()) throw rateError(blockedUntil.get(target.hostname));
    let response;
    try {
      response = await fetchImpl(target.href, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
    } catch { throw fail('NET'); }
    if (response.status === 429) {
      const header = response.headers.get('retry-after');
      const seconds = header === null ? NaN : Number(header);
      const until = Number.isFinite(seconds) ? Date.now() + Math.max(1, seconds) * 1000 : Date.parse(header);
      blockedUntil.set(target.hostname, Number.isFinite(until) ? Math.max(Date.now() + 1000, until) : Date.now() + 30000);
      throw rateError(blockedUntil.get(target.hostname));
    }
    if (response.status === 401) throw fail('AUTH');
    if (response.status === 403) throw fail('PREMIUM');
    if (response.status === 404) throw fail(target.pathname.startsWith('/v1/me/player') ? 'NO_DEVICE' : 'NET');
    if (!response.ok) throw fail(target.hostname === 'accounts.spotify.com' && response.status === 400 ? 'AUTH' : 'NET');
    try { const body = await response.text(); return body ? JSON.parse(body) : null; }
    catch { throw fail('NET'); }
  };
}

function createClient(auth, request) {
  return async (endpoint, method = 'GET', query = {}, body) => {
    if (!/^\/(?:me|playlists)(?:\/|$)/.test(endpoint) || /[?#]/.test(endpoint)) throw fail('NET');
    const url = new URL(`https://api.spotify.com/v1${endpoint}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const execute = async (force) => {
      const token = await auth.accessToken(force);
      return request(url.href, { method, headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    };
    try { return await execute(false); }
    catch (error) { if (error.code !== 'AUTH') throw error; return execute(true); }
  };
}
module.exports = { createTransport, createClient, fail };
