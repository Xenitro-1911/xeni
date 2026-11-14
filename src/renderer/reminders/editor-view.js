// Reminders: the editor in island 2's .rem-editor-slot (agent A owns this file; see
// docs/reminders-contract.md). STUB: a title field and Save. rem:edit { id } loads that
// reminder, { id: null } starts a new one; Save creates or updates it.

window.XeniReminders.modules.editorView = {
  init(ctx) {
    let editingId = null;
    const title = document.createElement('input');
    title.type = 'text';
    title.className = 'rem-stub-title';
    title.maxLength = 200;
    title.placeholder = 'New reminder';
    title.spellcheck = false;
    title.autocomplete = 'off';
    ctx.keyboardField(title);
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'rem-stub-save';
    save.textContent = 'Save';
    ctx.root.append(title, save);

    ctx.bus.on('rem:edit', async ({ id }) => {
      editingId = id;
      title.value = '';
      title.placeholder = id ? 'Reminder' : 'New reminder';
      if (!id) return;
      const items = await ctx.api.list().catch(() => null);
      const found = Array.isArray(items) ? items.find((r) => r.id === id) : null;
      if (editingId === id && found) title.value = found.title;
    });

    save.addEventListener('click', async () => {
      const text = title.value.trim();
      if (!text) return;
      const result = editingId ? await ctx.api.update(editingId, { title: text }) : await ctx.api.create({ title: text });
      if (!result) return;
      editingId = null;
      title.value = '';
      title.placeholder = 'New reminder';
    });
  },
};
