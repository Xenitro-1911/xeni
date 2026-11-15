// Settings category: About (docs/settings-contract.md): the name, the version (package.json,
// read in main: settings key appVersion) and who made it.

window.XeniSettings.registerCategory({
  id: 'about',
  title: 'About',
  order: 90,
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><path d="M12 11v5.2"/><path d="M12 7.6v.1"/></svg>',
  render(container, api) {
    const box = document.createElement('div');
    box.className = 'settings-about';
    const name = document.createElement('div');
    name.className = 'settings-about-name';
    name.textContent = 'Xeni';
    const version = document.createElement('div');
    version.className = 'settings-about-version';
    version.textContent = 'Version …';
    const maker = document.createElement('div');
    maker.className = 'settings-about-maker';
    maker.textContent = 'Made by Xenitro';
    box.append(name, version, maker);
    container.append(box);
    api.settings
      .get('appVersion')
      .then((answer) => {
        if (answer && typeof answer.value === 'string') version.textContent = `Version ${answer.value}`;
      })
      .catch(() => {});
  },
});
