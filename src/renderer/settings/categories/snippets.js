// Settings category: Snippets (docs/settings-contract.md): where a snippet may be pasted
// automatically. The switch "Paste into any app" (on by default) lets snippets paste wherever
// they are dropped, except into the apps on the "Never paste into" list; off, they paste only
// into text boxes Windows can verify, and everywhere else they are copied for Ctrl+V. Xeni never
// presses Enter.
// The settings are loaded when the category opens (render), and again only after a change: no
// timers, no polling. Results that arrive after leaving the category are ignored.
// window.xeni.snippets: getPasteSettings, setPasteAnywhere, pickAndAddBlockedApp,
// addBlockedApp, removeBlockedApp, getSuggestedBlockedApps (all guarded: a missing function is
// answered by a small in-memory mock, so the panel works before the backend lands).

(function () {
  const MAX_APPS = 20; // the mock's limit; the real one is main's
  // main's codes. CANCELLED (the picker was closed) shows nothing.
  const CANCELLED = 'CANCELLED';
  const ERRORS = {
    INVALID_PATH: "That isn't a usable .exe file. Pick an installed app's .exe on a local drive.",
    NOT_FOUND: "That app wasn't found.",
    NOT_FILE: "That isn't a file. Pick the app's .exe.",
    DUPLICATE: 'That app is already on the list.',
    LIMIT: 'The list is full. Remove an app first.',
    STORE: "Couldn't save the list. Try again.",
    BUSY: 'The file picker is already open.',
    PICKER: "Couldn't open the file picker.",
    INVALID_REQUEST: "That request wasn't accepted.",
    UNAVAILABLE: 'Auto-paste settings are not available right now.',
  };
  const FALLBACK_ERROR = "Couldn't add that app.";
  const TOGGLE_ERROR = "Couldn't change that setting. Try again.";

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const baseName = (path) => String(path).split(/[\\/]/).pop().replace(/\.exe$/i, '') || String(path);

  // --- The backend, guarded ----------------------------------------------------------------------

  const mock = {
    anywhere: true,
    blocked: [],
    suggested: [
      { name: '1Password', path: 'C:\\Program Files\\1Password\\app\\8\\1Password.exe' },
      { name: 'Bitwarden', path: 'C:\\Program Files\\Bitwarden\\Bitwarden.exe' },
      { name: 'KeePass', path: 'C:\\Program Files\\KeePass Password Safe 2\\KeePass.exe' },
    ],
  };

  function mockAdd(path) {
    if (typeof path !== 'string' || !/\.exe$/i.test(path)) return { ok: false, error: 'INVALID_PATH' };
    if (mock.blocked.some((app) => app.path.toLowerCase() === path.toLowerCase())) return { ok: false, error: 'DUPLICATE' };
    if (mock.blocked.length >= MAX_APPS) return { ok: false, error: 'LIMIT' };
    mock.blocked = [...mock.blocked, { path, name: baseName(path) }];
    return { ok: true, list: mock.blocked };
  }

  const mockApi = {
    getPasteSettings: async () => ({ anywhere: mock.anywhere, blocked: mock.blocked }),
    setPasteAnywhere: async (value) => {
      mock.anywhere = value === true;
      return { ok: true, anywhere: mock.anywhere };
    },
    pickAndAddBlockedApp: async () => mockAdd(`C:\\Program Files\\Example\\App${mock.blocked.length + 1}.exe`),
    addBlockedApp: async (path) => mockAdd(path),
    removeBlockedApp: async (path) => {
      const next = mock.blocked.filter((app) => app.path !== path);
      const removed = next.length !== mock.blocked.length;
      mock.blocked = next;
      return { ok: removed, list: mock.blocked };
    },
    getSuggestedBlockedApps: async () => mock.suggested.filter((app) => !mock.blocked.some((item) => item.path === app.path)),
  };

  async function call(name, ...args) {
    const real = window.xeni && window.xeni.snippets;
    const fn = real && typeof real[name] === 'function' ? real[name].bind(real) : mockApi[name];
    try {
      return await fn(...args);
    } catch (err) {
      console.warn(`[xeni] snippets settings: ${name} failed:`, err && err.message);
      return undefined;
    }
  }

  const cleanList = (value) =>
    Array.isArray(value)
      ? value
          .filter((app) => app && typeof app.path === 'string' && app.path)
          .map((app) => ({ path: app.path, name: typeof app.name === 'string' && app.name ? app.name : baseName(app.path) }))
      : null;

  function plainButton(className, text) {
    const node = el('button', className, text);
    node.type = 'button';
    node.tabIndex = -1;
    node.addEventListener('mousedown', (event) => event.preventDefault());
    return node;
  }

  // --- The category --------------------------------------------------------------------------------

  window.XeniSettings.registerCategory({
    id: 'snippets',
    title: 'Snippets',
    order: 25,
    icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="4" width="14" height="16" rx="2.4"/><path d="M8.6 9h6.8M8.6 12.5h6.8M8.6 16h3.6"/></svg>',
    render(container, api) {
      const { ui } = api;
      let shown = true;
      let busy = false;
      let anywhere = true;
      let blocked = [];
      let suggested = [];

      const toggle = ui.toggleRow({
        label: 'Paste into any app',
        description:
          'On: snippets paste wherever you drop them, except apps on the list below. Off: snippets paste only into text boxes Windows can verify; everywhere else they are copied and you press Ctrl+V. Xeni never presses Enter.',
        value: true,
        onChange: onToggle,
      });
      const toggleError = el('div', 'snip-error snip-toggle-error');
      toggleError.hidden = true;
      const intro = ui.note('Apps listed here never get auto-paste. Use it for password managers and banking apps.');
      intro.classList.add('snip-intro');
      const list = el('div', 'snip-list');
      const error = el('div', 'snip-error');
      error.hidden = true;
      const addButton = plainButton('settings-button', 'Add app');
      const actions = el('div', 'snip-actions');
      actions.append(addButton, error);
      const suggestedBox = el('div', 'snip-suggested');
      suggestedBox.hidden = true;

      container.append(toggle.el, toggleError, ui.heading('Never paste into'), intro, list, actions, suggestedBox);
      api.onHide(() => {
        shown = false;
      });

      const showError = (text) => {
        error.textContent = text || '';
        error.hidden = !text;
      };

      // The switch shows the change at once; a refusal puts it back, with a short note.
      async function onToggle(value) {
        if (busy) {
          toggle.set(anywhere);
          return;
        }
        busy = true;
        toggleError.hidden = true;
        const result = await call('setPasteAnywhere', value);
        busy = false;
        if (!shown) return;
        if (result && result.ok === true) {
          anywhere = typeof result.anywhere === 'boolean' ? result.anywhere : value;
        } else {
          toggleError.textContent = TOGGLE_ERROR;
          toggleError.hidden = false;
        }
        toggle.set(anywhere);
      }

      function renderApps() {
        if (!blocked.length) {
          list.replaceChildren(el('div', 'snip-empty', 'No apps blocked.'));
          return;
        }
        list.replaceChildren(
          ...blocked.map((app) => {
            const row = el('div', 'settings-row snip-row');
            const text = el('div', 'settings-row-text');
            text.append(el('div', 'settings-row-label', app.name), el('div', 'snip-path', app.path));
            text.title = app.path;
            const remove = plainButton('settings-button snip-remove', 'Remove');
            remove.setAttribute('aria-label', `Remove ${app.name}`);
            remove.addEventListener('click', () => change(() => call('removeBlockedApp', app.path)));
            row.append(text, remove);
            return row;
          }),
        );
      }

      function renderSuggested() {
        const items = suggested.filter((s) => !blocked.some((a) => a.path.toLowerCase() === s.path.toLowerCase()));
        suggestedBox.hidden = items.length === 0;
        if (!items.length) {
          suggestedBox.replaceChildren();
          return;
        }
        suggestedBox.replaceChildren(
          el('div', 'snip-suggested-label', 'Suggested'),
          ...items.map((item) => {
            const chip = plainButton('snip-chip', `+ ${item.name}`);
            chip.title = item.path;
            chip.addEventListener('click', () => change(() => call('addBlockedApp', item.path)));
            return chip;
          }),
        );
      }

      function renderAll() {
        renderApps();
        renderSuggested();
        addButton.disabled = busy;
      }

      // One change at a time. The answer's list is used when it has one, otherwise the settings
      // are read again; the suggestions are asked again (an added app leaves them). A failed
      // removal ({ ok: false, list }) has no error: the refreshed list is the answer.
      async function change(action) {
        if (busy) return;
        busy = true;
        showError('');
        addButton.disabled = true;
        const result = await action();
        busy = false;
        if (!shown) return;
        if (!result) {
          showError(FALLBACK_ERROR);
        } else if (result.ok === false && result.error && result.error !== CANCELLED) {
          showError(ERRORS[result.error] || FALLBACK_ERROR);
        }
        let next = cleanList(result && result.list);
        if (!next) {
          const settings = await call('getPasteSettings');
          next = cleanList(settings && settings.blocked);
        }
        if (next) blocked = next;
        suggested = cleanList(await call('getSuggestedBlockedApps')) || suggested;
        if (shown) renderAll();
      }

      addButton.addEventListener('click', () => change(() => call('pickAndAddBlockedApp')));

      renderAll();
      (async () => {
        const [settings, found] = await Promise.all([call('getPasteSettings'), call('getSuggestedBlockedApps')]);
        if (!shown) return;
        if (settings && typeof settings.anywhere === 'boolean') anywhere = settings.anywhere;
        blocked = cleanList(settings && settings.blocked) || [];
        suggested = cleanList(found) || [];
        toggle.set(anywhere);
        renderAll();
      })();
    },
  });
})();
