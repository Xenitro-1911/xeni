// Settings: tiny row helpers for categories (docs/settings-contract.md), styled in settings.css.
// All text is set with textContent. None of them takes the focus (the panel keeps the keyboard
// for its own keys); each returns { el, ... } to append and update.
//   ui.heading(text)                                    a section heading
//   ui.note(text)                                       a muted line
//   ui.toggleRow({ label, description?, value, disabled?, onChange(value) })
//                                                       -> { el, set(value), setDisabled(on) }
//   ui.selectRow({ label, description?, options: [{ value, label }], value, onChange(value) })
//                                                       -> { el, set(value) } (a segmented row)
//   ui.buttonRow({ label, description?, button, onClick() })  -> { el, setDisabled(on) }
// onChange gets what was chosen; the row shows it at once, and set() puts it right if the
// change was refused (call it with the answer's value).

(function () {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // A button that never takes the focus.
  function plainButton(className, text) {
    const node = el('button', className, text);
    node.type = 'button';
    node.tabIndex = -1;
    node.addEventListener('mousedown', (event) => event.preventDefault());
    return node;
  }

  // The row's text side: its label, and a description under it.
  function rowText(label, description) {
    const text = el('div', 'settings-row-text');
    text.append(el('div', 'settings-row-label', label));
    if (description) text.append(el('div', 'settings-row-desc', description));
    return text;
  }

  function heading(text) {
    return el('div', 'settings-heading', text);
  }

  function note(text) {
    return el('div', 'settings-note', text);
  }

  function toggleRow({ label, description, value, disabled = false, onChange }) {
    const row = el('div', 'settings-row');
    const toggle = plainButton('settings-toggle');
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', label);
    toggle.append(el('span', 'settings-toggle-knob'));
    row.append(rowText(label, description), toggle);
    let on = value === true;
    const set = (next) => {
      on = next === true;
      toggle.classList.toggle('on', on);
      toggle.setAttribute('aria-checked', String(on));
    };
    const setDisabled = (off) => {
      toggle.disabled = off === true;
      row.classList.toggle('disabled', off === true);
    };
    set(on);
    setDisabled(disabled);
    toggle.addEventListener('click', () => {
      if (toggle.disabled) return;
      set(!on);
      if (typeof onChange === 'function') onChange(on);
    });
    return { el: row, set, setDisabled };
  }

  function selectRow({ label, description, options, value, onChange }) {
    const row = el('div', 'settings-row');
    const group = el('div', 'settings-segments');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);
    const buttons = (Array.isArray(options) ? options : []).map((option) => {
      const button = plainButton('settings-segment', option.label);
      button.setAttribute('role', 'radio');
      button.dataset.value = String(option.value);
      button.addEventListener('click', () => {
        set(option.value);
        if (typeof onChange === 'function') onChange(option.value);
      });
      return button;
    });
    group.append(...buttons);
    row.append(rowText(label, description), group);
    function set(next) {
      for (const button of buttons) {
        const on = button.dataset.value === String(next);
        button.classList.toggle('on', on);
        button.setAttribute('aria-checked', String(on));
      }
    }
    set(value);
    return { el: row, set };
  }

  function buttonRow({ label, description, button: text, onClick }) {
    const row = el('div', 'settings-row');
    const button = plainButton('settings-button', text);
    row.append(rowText(label, description), button);
    button.addEventListener('click', () => {
      if (!button.disabled && typeof onClick === 'function') onClick();
    });
    return {
      el: row,
      setDisabled(off) {
        button.disabled = off === true;
      },
    };
  }

  window.XeniSettings.ui = Object.freeze({ heading, note, toggleRow, selectRow, buttonRow });
})();
