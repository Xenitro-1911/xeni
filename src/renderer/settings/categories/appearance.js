// Settings category: Appearance (docs/settings-contract.md). Nothing here yet.

window.XeniSettings.registerCategory({
  id: 'appearance',
  title: 'Appearance',
  order: 20,
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.2"/><path d="M12 3.8a8.2 8.2 0 0 0 0 16.4z" fill="currentColor"/></svg>',
  render(container, api) {
    container.append(api.ui.note('Nothing here yet'));
  },
});
