// Settings category: Music. The switch "Built-in Spotify player" (window.xeni.spotify:
// getPlayerEnabled, setPlayerEnabled). The value is read when the category opens and again only
// after a change: no timers, no polling. A refusal puts the switch back, with a short note.
// A backend without these functions is answered by a small in-memory fallback, so the panel
// works before the backend lands.

(function () {
  const TOGGLE_ERROR = "Couldn't change that setting. Try again.";
  let fallbackEnabled = true;

  const fallback = {
    getPlayerEnabled: async () => fallbackEnabled,
    setPlayerEnabled: async (value) => {
      fallbackEnabled = value === true;
      return { ok: true, enabled: fallbackEnabled };
    },
  };

  async function call(name, ...args) {
    const real = window.xeni && window.xeni.spotify;
    const fn = real && typeof real[name] === 'function' ? real[name].bind(real) : fallback[name];
    try {
      return await fn(...args);
    } catch (err) {
      console.warn(`[xeni] music settings: ${name} failed:`, err && err.message);
      return undefined;
    }
  }

  const enabledOf = (answer) => (typeof answer === 'boolean' ? answer : answer && typeof answer.enabled === 'boolean' ? answer.enabled : null);

  window.XeniSettings.registerCategory({
    id: 'music',
    title: 'Music',
    order: 26,
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/></svg>',
    render(container, api) {
      const { ui } = api;
      let shown = true;
      let busy = false;
      let enabled = true;

      const toggle = ui.toggleRow({
        label: 'Built-in Spotify player',
        description:
          'Lets Xeni play Spotify on this PC without the Spotify app. It starts only when you press play with nothing else playing, uses extra memory while playing, and closes after 10 minutes idle. Needs Spotify Premium.',
        value: true,
        onChange: onToggle,
      });
      const error = document.createElement('div');
      error.className = 'snip-error snip-toggle-error';
      error.hidden = true;
      container.append(toggle.el, error);
      api.onHide(() => {
        shown = false;
      });

      // The switch shows the change at once; a refusal puts it back, with a short note.
      async function onToggle(value) {
        if (busy) {
          toggle.set(enabled);
          return;
        }
        busy = true;
        error.hidden = true;
        const result = await call('setPlayerEnabled', value);
        busy = false;
        if (!shown) return;
        const answered = enabledOf(result && result.ok === true ? result : null);
        if (result && result.ok === true) {
          enabled = answered === null ? value : answered;
        } else {
          error.textContent = TOGGLE_ERROR;
          error.hidden = false;
        }
        toggle.set(enabled);
      }

      (async () => {
        const value = enabledOf(await call('getPlayerEnabled'));
        if (!shown) return;
        if (value !== null) enabled = value;
        toggle.set(enabled);
      })();
    },
  });
})();
