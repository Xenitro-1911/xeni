// Settings category: General (docs/settings-contract.md).
//   Start with Windows: the same setting as the mascot menu's tick (settings key
//   startWithWindows: what Windows will really do at login). Either place changes it and the
//   other follows (main reports every change). Greyed where it can't be changed (not the
//   installed app: startWithWindowsAvailable).

window.XeniSettings.registerCategory({
  id: 'general',
  title: 'General',
  order: 10,
  icon: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4L18 18M6 18l1.6-1.6M16.4 7.6L18 6"/></svg>',
  render(container, api) {
    const { ui, settings } = api;
    const startup = ui.toggleRow({
      label: 'Start with Windows',
      description: 'Open Xeni when you sign in.',
      value: false,
      disabled: true,
      onChange: async (on) => {
        const answer = await settings.set('startWithWindows', on).catch(() => null);
        startup.set(answer && answer.ok ? answer.value : !on);
      },
    });
    container.append(ui.heading('Startup'), startup.el);
    settings
      .getAll()
      .then((all) => {
        if (!all) return;
        startup.set(all.startWithWindows === true);
        startup.setDisabled(all.startWithWindowsAvailable !== true);
      })
      .catch(() => {});
    api.onChanged((change) => {
      if (change.key === 'startWithWindows') startup.set(change.value === true);
    });
  },
});
