// Reminders: the list view in island 1 (agent A owns this file; see docs/reminders-contract.md).
// STUB: a plain text list, newest data on every change. A click on a row opens it in the editor
// (rem:edit { id }); "New" opens an empty editor (rem:edit { id: null }).

window.XeniReminders.modules.listView = {
  init(ctx) {
    const newButton = document.createElement('button');
    newButton.type = 'button';
    newButton.className = 'rem-stub-new';
    newButton.textContent = 'New';
    newButton.addEventListener('click', () => ctx.bus.emit('rem:edit', { id: null }));
    const list = document.createElement('ul');
    list.className = 'rem-stub-list';
    ctx.root.append(newButton, list);

    const refresh = async () => {
      const items = await ctx.api.list().catch(() => null);
      if (!Array.isArray(items)) return;
      list.replaceChildren(
        ...items.map((r) => {
          const row = document.createElement('li');
          const due = r.dueAt ? ` · ${new Date(r.dueAt).toLocaleString()}` : '';
          row.textContent = `${r.done ? '✓ ' : ''}${r.title}${due}`;
          row.addEventListener('click', () => ctx.bus.emit('rem:edit', { id: r.id }));
          return row;
        }),
      );
    };
    ctx.api.onChanged(refresh);
    refresh();
  },
};
