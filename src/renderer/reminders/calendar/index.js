// Reminders: the calendar in island 2's .rem-calendar-slot (agent B owns calendar/*; see
// docs/reminders-contract.md). STUB: an empty placeholder.

window.XeniReminders.modules.calendar = {
  init(ctx) {
    const placeholder = document.createElement('div');
    placeholder.className = 'rem-stub-calendar';
    ctx.root.append(placeholder);
  },
};
