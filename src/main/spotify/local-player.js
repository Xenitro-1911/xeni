// Main-process hook only. Registering an adapter never creates a device or starts audio.
let current = null;
function registerLocalPlayer(adapter) {
  if (!adapter || typeof adapter.ensureDevice !== 'function' || typeof adapter.dispose !== 'function') throw new TypeError('Invalid Spotify player adapter');
  if (current) throw new Error('A Spotify player adapter is already registered');
  let disposed = false;
  const registration = {
    adapter,
    dispose: (reason = 'adapter-unregistered') => {
      if (disposed) return Promise.resolve();
      disposed = true;
      if (current === registration) current = null;
      try { return Promise.resolve(adapter.dispose(false, reason)).catch(() => {}); } catch { return Promise.resolve(); }
    },
  };
  current = registration;
  return registration.dispose;
}
const getLocalPlayer = () => current?.adapter || null;
const disposeLocalPlayer = (reason) => current ? current.dispose(reason) : Promise.resolve();
module.exports = { registerLocalPlayer, getLocalPlayer, disposeLocalPlayer };
