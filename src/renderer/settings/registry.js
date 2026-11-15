// Settings: the category registry (docs/settings-contract.md). Every category of the Settings
// panel registers itself here; the panel (panel.js) never changes when one is added.
//   window.XeniSettings.registerCategory({ id, title, icon, order, render(container, api) })
//     id     unique, /^[a-z][a-z0-9-]{0,31}$/
//     title  the sidebar name and the content's heading
//     icon   inline SVG markup (a constant, never user data), drawn in currentColor
//     order  a number: the sidebar's order (then the title)
//     render called each time the category is shown, with its empty content container and api:
//              api.settings   window.xeni.settings (get, getAll, set)
//              api.onChanged(fn)  fn({ key, value }) on any settings change, while the category
//                             is shown (removed by itself when another one is shown or the
//                             panel closes; window.xeni.settings.onChanged is never called
//                             again by categories)
//              api.onHide(fn) fn() when the category stops being shown
//              api.ui         the row helpers (ui.js)
//   window.XeniSettings.initSidebar(listEl, onSelect)  builds the sidebar rows from what is
//     registered (panel.js); returns { ids, select(id) }
//   window.XeniSettings.categories()  the registered ones, in order
// Loaded before ui.js, panel.js and the categories (index.html).

(function () {
  const ID = /^[a-z][a-z0-9-]{0,31}$/;
  const categories = [];
  const changeListeners = new Set(); // the shown category's api.onChanged functions

  function registerCategory(entry) {
    if (!entry || typeof entry !== 'object') throw new TypeError('settings: registerCategory needs an object');
    const { id, title, icon, order, render } = entry;
    if (typeof id !== 'string' || !ID.test(id) || categories.some((c) => c.id === id)) throw new TypeError(`settings: bad or taken category id ${id}`);
    if (typeof title !== 'string' || !title || title.length > 40) throw new TypeError(`settings: ${id} needs a title`);
    if (typeof icon !== 'string' || !icon.startsWith('<svg')) throw new TypeError(`settings: ${id} needs an SVG icon`);
    if (typeof order !== 'number' || !Number.isFinite(order)) throw new TypeError(`settings: ${id} needs a numeric order`);
    if (typeof render !== 'function') throw new TypeError(`settings: ${id} needs render(container, api)`);
    categories.push(Object.freeze({ id, title, icon, order, render }));
  }

  function list() {
    return categories.slice().sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  }

  // The sidebar: one row per category (icon and title). onSelect(id) on a click.
  function initSidebar(listEl, onSelect) {
    const ordered = list();
    const rows = new Map();
    listEl.replaceChildren(
      ...ordered.map((category) => {
        const row = document.createElement('div');
        row.className = 'settings-nav-item';
        row.setAttribute('role', 'option');
        row.dataset.id = category.id;
        const icon = document.createElement('span');
        icon.className = 'settings-nav-icon';
        icon.append(svgIcon(category.icon)); // launcher.js: parsed as SVG only
        const name = document.createElement('span');
        name.className = 'settings-nav-name';
        name.textContent = category.title;
        row.append(icon, name);
        row.addEventListener('click', () => onSelect(category.id));
        rows.set(category.id, row);
        return row;
      }),
    );
    return {
      ids: ordered.map((category) => category.id),
      select(id) {
        for (const [rowId, row] of rows) {
          const on = rowId === id;
          row.classList.toggle('selected', on);
          row.setAttribute('aria-selected', String(on));
        }
        return rows.get(id) || null;
      },
    };
  }

  // One subscription for the whole page; the shown category's listeners come and go.
  window.xeni.settings.onChanged((change) => {
    if (!change || typeof change !== 'object' || typeof change.key !== 'string') return;
    for (const fn of Array.from(changeListeners)) {
      try {
        fn(change);
      } catch (err) {
        console.error('[xeni] settings: a category listener failed:', err);
      }
    }
  });

  // The api a category's render gets, and how panel.js ends it (hide()).
  function categoryApi(ui) {
    const own = new Set();
    const hideFns = [];
    const api = Object.freeze({
      settings: window.xeni.settings,
      ui,
      onChanged(fn) {
        if (typeof fn !== 'function') return;
        own.add(fn);
        changeListeners.add(fn);
      },
      onHide(fn) {
        if (typeof fn === 'function') hideFns.push(fn);
      },
    });
    const hide = () => {
      for (const fn of own) changeListeners.delete(fn);
      own.clear();
      for (const fn of hideFns.splice(0)) {
        try {
          fn();
        } catch (err) {
          console.error('[xeni] settings: a category onHide failed:', err);
        }
      }
    };
    return { api, hide };
  }

  window.XeniSettings = { registerCategory, categories: list, initSidebar, categoryApi, ui: null };
})();
