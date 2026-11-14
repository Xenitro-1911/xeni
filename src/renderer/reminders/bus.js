// Reminders: the shared renderer bus, and the namespace the reminders modules register on.
// Loaded first of the reminders scripts (index.html); feature.js, loaded last, calls each
// registered module's init(ctx). docs/reminders-contract.md is the contract.
//
//   window.XeniReminders.bus      on(name, fn) -> off, off(name, fn), emit(name, payload) -> the
//                                 number of listeners called, pickDate(initial) -> Promise
//   window.XeniReminders.modules  { listView, editorView, calendar, notch }: each { init(ctx) }
//   window.XeniReminders.dates    the shared date helpers (src/shared/reminders-dates.js)
//
// Events (payloads are checked; a bad one throws a TypeError at the emitter):
//   rem:day-selected  { date: 'YYYY-MM-DD' | null }       a day picked in the calendar (null: none)
//   rem:edit          { id: string | null }              open the editor for id (null: a new one)
//   rem:pick-date     { initial: 'YYYY-MM-DD', resolve }  ask for a date; resolve(key | null),
//                                                        only the first call counts
// Listeners run synchronously, in the order they were added; one that throws is reported and
// the others still run.

(function () {
  const dates = window.XENI_REM_DATES;
  const EVENTS = ['rem:day-selected', 'rem:edit', 'rem:pick-date'];
  const listeners = new Map(EVENTS.map((name) => [name, new Set()]));

  const isKeyOrNull = (value) => value === null || dates.isKey(value);

  function check(name, payload) {
    if (!listeners.has(name)) throw new TypeError(`reminders bus: unknown event ${name}`);
    if (payload === null || typeof payload !== 'object') throw new TypeError(`reminders bus: ${name} needs an object`);
    if (name === 'rem:day-selected' && !isKeyOrNull(payload.date)) throw new TypeError('rem:day-selected: date must be YYYY-MM-DD or null');
    if (name === 'rem:edit' && payload.id !== null && typeof payload.id !== 'string') throw new TypeError('rem:edit: id must be a string or null');
    if (name === 'rem:pick-date' && (!dates.isKey(payload.initial) || typeof payload.resolve !== 'function')) {
      throw new TypeError('rem:pick-date: initial must be YYYY-MM-DD and resolve a function');
    }
  }

  function on(name, fn) {
    if (!listeners.has(name)) throw new TypeError(`reminders bus: unknown event ${name}`);
    if (typeof fn !== 'function') throw new TypeError('reminders bus: listener must be a function');
    listeners.get(name).add(fn);
    return () => off(name, fn);
  }

  function off(name, fn) {
    listeners.get(name)?.delete(fn);
  }

  function emit(name, payload) {
    check(name, payload);
    const set = listeners.get(name);
    let called = 0;
    for (const fn of Array.from(set)) {
      if (!set.has(fn)) continue; // removed by an earlier listener
      called++;
      try {
        fn(payload);
      } catch (err) {
        console.error(`[xeni] reminders: a ${name} listener failed:`, err);
      }
    }
    return called;
  }

  // rem:pick-date as a promise: the chosen key, or null (also when nobody listens).
  function pickDate(initial) {
    return new Promise((resolve) => {
      let settled = false;
      const once = (value) => {
        if (settled) return;
        settled = true;
        resolve(dates.isKey(value) ? value : null);
      };
      if (emit('rem:pick-date', { initial, resolve: once }) === 0) once(null);
    });
  }

  window.XeniReminders = {
    bus: Object.freeze({ on, off, emit, pickDate, EVENTS: Object.freeze(EVENTS.slice()) }),
    modules: {},
    dates,
  };
})();
