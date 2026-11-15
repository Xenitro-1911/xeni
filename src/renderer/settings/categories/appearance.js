// Settings category: Appearance (docs/settings-contract.md, docs/skins-contract.md).
//   Mascot style: a grid of the loaded skins (window.xeni.skins.list(): a preview and the name
//   each), the chosen one outlined in the blue accent. A click chooses it (the setting
//   mascot.skin) and the mascot changes at once (skins.js). A change made elsewhere moves the
//   outline (api.onChanged). Previews are data: URLs from main, shown as <img> (an image never
//   runs anything).

window.XeniSettings.registerCategory({
  id: 'appearance',
  title: 'Appearance',
  order: 20,
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><path d="M12 3.8a8.2 8.2 0 0 0 0 16.4z" fill="currentColor"/></svg>',
  render(container, api) {
    const { ui, settings } = api;
    const PREVIEW = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/;
    const grid = document.createElement('div');
    grid.className = 'settings-skins';
    grid.setAttribute('role', 'radiogroup');
    grid.setAttribute('aria-label', 'Mascot style');
    container.append(ui.heading('Mascot style'), grid);

    const cards = new Map(); // id -> card
    let chosen = null;

    function mark(id) {
      chosen = id;
      for (const [cardId, card] of cards) {
        const on = cardId === id;
        card.classList.toggle('selected', on);
        card.setAttribute('aria-checked', String(on));
      }
    }

    function card(skin) {
      const node = document.createElement('button');
      node.type = 'button';
      node.className = 'settings-skin';
      node.tabIndex = -1;
      node.setAttribute('role', 'radio');
      node.addEventListener('mousedown', (event) => event.preventDefault());
      const art = document.createElement('img');
      art.className = 'settings-skin-preview';
      art.alt = '';
      art.draggable = false;
      if (typeof skin.preview === 'string' && PREVIEW.test(skin.preview)) art.src = skin.preview;
      const name = document.createElement('span');
      name.className = 'settings-skin-name';
      name.textContent = skin.name;
      node.append(art, name);
      node.addEventListener('click', async () => {
        if (skin.id === chosen) return;
        const before = chosen;
        mark(skin.id);
        const answer = await settings.set('mascot.skin', skin.id).catch(() => null);
        mark(answer && answer.ok ? answer.value : before);
      });
      cards.set(skin.id, node);
      return node;
    }

    Promise.all([window.xeni.skins.list(), settings.get('mascot.skin')])
      .then(([skins, current]) => {
        if (!Array.isArray(skins) || !skins.length) {
          grid.replaceWith(ui.note('No mascot styles found'));
          return;
        }
        grid.replaceChildren(...skins.filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string').map(card));
        mark(current && typeof current.value === 'string' ? current.value : null);
      })
      .catch(() => {});

    api.onChanged((change) => {
      if (change.key === 'mascot.skin' && typeof change.value === 'string') mark(change.value);
    });
  },
});
