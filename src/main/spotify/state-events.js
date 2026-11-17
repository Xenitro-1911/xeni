// Self-contained so the same policy can be embedded as ordinary JS in the SDK's
// local page, and run again in main. No polling; at most one deferred seek update.
function createStateCoalescer({ emit, now = () => Date.now(), setTimeout: later = setTimeout, clearTimeout: cancel = clearTimeout }) {
  let last = null, pending = null, timer = null;
  const signature = value => JSON.stringify(['paused', 'stopped', 'uri', 'duration', 'shuffle', 'repeat', 'volume', 'context'].map(key => value[key] ?? null));
  const clear = () => { if (timer !== null) cancel(timer); timer = null; pending = null; };
  const send = value => { clear(); last = { value: { ...value }, key: signature(value), at: now() }; emit(value); };
  const position = (value, elapsed) => Math.min(value.duration > 0 ? value.duration : Infinity,
    value.position + (!value.paused && !value.stopped ? Math.max(0, elapsed) : 0));
  function push(value) {
    const at = now(), key = signature(value);
    if (!last || key !== last.key) { send(value); return; }
    if (value.position === last.value.position) { clear(); return; }
    if (!Number.isFinite(value.position) || !Number.isFinite(last.value.position)) return;
    const jump = Math.abs(value.position - position(last.value, at - last.at));
    if (jump <= 1500) { clear(); return; }
    if (at - last.at >= 1000) { send(value); return; }
    if (pending?.value.position === value.position) return;
    pending = { value: { ...value }, at };
    if (timer === null) timer = later(() => {
      const next = pending;
      if (next) send({ ...next.value, position: position(next.value, now() - next.at) });
    }, Math.max(1, 1000 - (at - last.at)));
  }
  return { push, reset: () => { clear(); last = null; }, stop: clear };
}
module.exports = { createStateCoalescer };
