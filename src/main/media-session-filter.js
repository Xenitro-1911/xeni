// XeniMedia sends SourceAppUserModelId as `app` and string[] `sessions`, not
// process IDs. Never identify our player by its title or generic Electron branding.
function createOwnSessionFilter({ appId, executablePath, executableName, pid }) {
  const key = value => typeof value === 'string' ? value.trim().replace(/\\/g, '/').toLowerCase() : '';
  const ids = new Set([appId, appId ? `${appId}!App` : null, executablePath, executableName].map(key).filter(Boolean));
  const own = session => {
    if (typeof session === 'string') return ids.has(key(session));
    if (!session || typeof session !== 'object') return false;
    if (Number.isSafeInteger(session.pid) && session.pid === pid) return true;
    return [session.app, session.appId, session.sourceApp].some(value => ids.has(key(value)));
  };
  return { own, filter: message => ({ ...message,
    sessions: Array.isArray(message.sessions) ? message.sessions.filter(value => !own(value)) : [],
    session: own(message.session) ? null : message.session }) };
}
module.exports = { createOwnSessionFilter };
