# Settings contract

The source of truth for the Settings panel and its storage. A feature that wants settings adds a
category (section 5) and, if it stores something, allowlisted keys (section 3). Nothing else in
the panel needs to change.

The renderer uses classic scripts (`<script defer>`) and page globals, not ES modules.

---

## 1. Files

| Part | Files |
|---|---|
| Storage and allowlist (main) | `src/main/settings.js` (the one owner of `settings.json`); the Settings sections of `src/main/index.js` (`defineSettings`, the `xeni:settings-*` handlers, the panel layout); `src/main/startup.js` stores its keys through `settings.js` |
| Preload | `window.xeni.settings`, plus `settingsOpen` / `settingsClose` (internal to the panel) in `src/preload/index.js` |
| Panel (renderer) | `src/renderer/settings/registry.js`, `ui.js`, `panel.js`, `settings.css` |
| Categories | `src/renderer/settings/categories/*.js`, one file per category |
| Hooks in existing files | `app.js` (the menu item, `setGeometry` for the Settings view, no lock and no hover expand while Settings is up), `shelf.js` (no drops), `reminders-notch.js` (alerts wait; `XeniReminders.alertShowing`) |

**Load order** (`index.html`): `registry.js`, `ui.js`, `panel.js`, then the categories. A
feature's own category file goes after them. It may also live in the feature's own folder, as
long as it loads after `registry.js` and `ui.js`.

---

## 2. The panel

**Size.** The constants live in one place, `src/main/index.js`:

| Constant | Value | Meaning |
|---|---|---|
| `SETTINGS_PANEL_SCALE` | 3 | Times the expanded panel: 572×176 becomes 1716×528 |
| `SETTINGS_MAX_WORK_WIDTH` | 0.85 | At most 85% of the work area's width |
| `SETTINGS_MAX_WORK_HEIGHT` | 0.8 | At most 80% of the work area's height |

The panel is never smaller than the normal panel. It is centred at the top of the display Xeni is
on, like the notch. The window adds the notch's side and bottom room (12 px each side, 16 px at
the bottom).

**Example** (1536×960 scaled work area): the panel is 1305×528, and the window 1329×544.

**How it works.** Main applies `settingsLayout(display)` through `applyLayout`, the one resize
path. The view carries `settings: { w, h }`. In the renderer, `setGeometry` sizes the expanded
notch shape to that and moves the collapsed pill by half the extra width, so it stays where it is
on screen. The expand is the shape's own: the background first, then the mascot (70 ms later),
then the contents (fading in from 170 ms, about 320 ms in all). Closing reverses it.

**Layout** (panel coordinates):

- The mascot at the top-left (20 px inset), unchanged.
- The sidebar under it: 16 px from the left, from 108 px down, 200 px wide, 36 px rows. It is
  the only part that scrolls (vertically, thin dark scrollbar).
- The content on the right: 232 px from the left to 16 px from the right. It has the
  category's title, a close (×) button at the top-right, and the category's container.

Both the sidebar and the content are islands (`#161616`, the island radius and shadow). The
selected row uses the blue accent. Everything except the sidebar clips.

**Opening** (the mascot menu's "Settings", which sits above "Start with Windows"):

1. An open panel collapses.
2. A docked Xeni (left, right or top dock, the bottom dot, any display) first visits that
   display's notch, using the zip prompt's `zipVisitNotch` and `whenNotchShown`.
3. `settingsOpen()` runs, then the panel expands.

It can't open while the zip prompt or a reminder alert has the island; the menu item is greyed
then.

**While it is open:**

- It is held open (`holdPanelOpen('settings')`), so moving away never collapses it. The
  lost-mouseleave watchdog leaves it alone, and there's no lock badge.
- The keyboard is requested the way the zip prompt does it, focusing the sidebar with
  `preventScroll`. Esc closes the panel; Up and Down move through the sidebar. If Windows
  refuses the keyboard, or another app takes it, a click on the panel asks again.
- Other features' islands are hidden, and their background work keeps running.
- File drops are ignored.
- Reminder alerts wait.
- Main treats the whole panel as clickable using the real cursor (`overPanel` uses
  `view.settings`).

**Closing** (×, Esc, or the menu's "Settings" again):

1. The contents fade, and the shape collapses.
2. `settingsClose()` restores the placement's layout.
3. The keyboard is given back, so focus returns to the window that had it.
4. A docked Xeni goes home with `zipLeaveNotch`.
5. `xeni:island-free` is fired, so held reminder alerts may show.

**Dragging the mascot while Settings is up** ends it where it is. Main ends the visit on
`xeni:drag-start`, so Xeni stays where it is dropped. This is the same rule as the zip and alert
visits.

There is only ever one Settings panel.

---

## 3. Storage and the allowlist (main)

**`settings.json`** (in `userData`) is one flat JSON object, owned by `src/main/settings.js`.

- **Stored keys:** each has a type and a default in its `STORED` table. A wrong or missing value
  loads as the default, and unknown keys are dropped.
- **Limits:** the file is read with a 64 KB limit.
- **Saving:** saves are debounced by 300 ms and atomic (temp file, then rename). A pending save
  is written synchronously on quit.

Current stored keys:

| Key | Type | Used by |
|---|---|---|
| `startWithWindows` | boolean | `startup.js`: the saved choice |
| `startupDefaultApplied` | boolean | `startup.js`: the first-run default has been applied |
| `mascot.skin` | string | `skins.js`: the chosen mascot skin's id (default `classic`) |

**The renderer's allowlist:** the renderer can only see keys defined with `settings.define(key,
spec)` in `defineSettings()` in `index.js`.

- **Key names:** must match `/^[a-zA-Z][a-zA-Z0-9.]{0,63}$/`.
- **`spec` fields:** `{ type: 'boolean' | 'number' | 'string', readOnly?, validate?(value), get?(), set?(value) }`.
- **Stored keys:** a stored key needs no `get` or `set`.
- **Rejected:** unknown keys, read-only keys, wrong types and values failing `validate`.
- **Sender check:** every handler checks the sender and checks the key and value again.

| Key | Type | | |
|---|---|---|---|
| `startWithWindows` | boolean | read/write | What Windows will do at login: `startup.state().on`, and `startup.set(v)` to change it. The same setting as the menu's tick. |
| `startWithWindowsAvailable` | boolean | read-only | Whether it can be changed (packaged app only). |
| `appVersion` | string | read-only | `package.json`'s version. |
| `mascot.skin` | string | read/write | The mascot skin's id. Only a skin that loaded is accepted (`docs/skins-contract.md`). |

**IPC:**

| Channel | Kind | |
|---|---|---|
| `xeni:settings-get` | invoke | `(key)` gives `{ key, value }`, or `null`. |
| `xeni:settings-get-all` | invoke | `()` gives `{ key: value, … }` for every readable key. |
| `xeni:settings-set` | invoke | `(key, value)` gives `{ ok: true, value }` (the value now) or `{ ok: false }`. |
| `xeni:settings-changed` | main to page | `{ key, value }` after any change. That includes the menu's Start with Windows (`xeni:startup-set` reports it), so the menu and the panel stay in sync. |
| `xeni:settings-open`, `xeni:settings-close` | invoke | The panel's window. Each gives `true` once the bounds are applied, or `false` if they couldn't be. |

**Preload:** `window.xeni.settings` is `{ get(key), getAll(), set(key, value), onChanged(cb) }`.
Keys are passed as strings of at most 64 characters. Values are passed as booleans, numbers or
strings of at most 1000 characters.

---

## 4. The registry and row helpers (renderer)

### `window.XeniSettings` (`registry.js`)

| | |
|---|---|
| `registerCategory({ id, title, icon, order, render })` | `id` must match `/^[a-z][a-z0-9-]{0,31}$/` and be unique. `title` is the sidebar name and the heading. `icon` is SVG markup (a constant, drawn in `currentColor`). `order` is a number (the sidebar is sorted by it, then by title). `render(container, api)` is called each time the category is shown, with an empty container. A bad entry throws. |
| `categories()` | The registered categories, in order. |
| `initSidebar(listEl, onSelect)` | Builds the sidebar rows (used by `panel.js`). |
| `categoryApi(ui)` | The `api` a render gets (used by `panel.js`). |

**`api` fields** (passed to `render`):

- `api.settings`: `window.xeni.settings` (`get`, `getAll`, `set`).
- `api.onChanged(fn)`: `fn({ key, value })` on any change, while the category is shown. It is
  removed by itself when another category is shown or the panel closes.
- `api.onHide(fn)`: `fn()` when the category stops being shown.
- `api.ui`: the row helpers.

A category must not call `window.xeni.settings.onChanged` itself, because those listeners can't
be removed. Use `api.onChanged` instead.

### `window.XeniSettings.ui` (`ui.js`)

| Helper | Returns |
|---|---|
| `heading(text)` | An element |
| `note(text)` | An element (a muted line) |
| `toggleRow({ label, description?, value, disabled?, onChange(value) })` | `{ el, set(value), setDisabled(on) }` |
| `selectRow({ label, description?, options: [{ value, label }], value, onChange(value) })` | `{ el, set(value) }` (a segmented row) |
| `buttonRow({ label, description?, button, onClick() })` | `{ el, setDisabled(on) }` |

All text is set with `textContent`, and none of them takes the focus. A row shows the new value at
once; call `set()` with the answer's value if the change was refused.

---

## 5. How a feature adds a category

1. **Add stored keys if needed.** In `src/main/settings.js`, add each stored key to `STORED` with
   its type and default. Then, in `defineSettings()` in `index.js`, allow it:
   `settings.define('myFeature.enabled', { type: 'boolean' })`. Add `validate` for a rule, or
   `get`/`set` when the value lives elsewhere.
2. **Use the key in main** through `settings.read(key)`, or `settings.get(key)` for an allowed
   key. Call `settings.changed(key)` if it changes outside `settings.set`.
3. **Write the category** as `src/renderer/settings/categories/my-feature.js` (or in the
   feature's own folder), and add its `<script defer>` after the Settings scripts in
   `index.html`:

   ```js
   window.XeniSettings.registerCategory({
     id: 'my-feature',
     title: 'My feature',
     order: 40,
     icon: '<svg …>…</svg>',
     render(container, api) {
       const row = api.ui.toggleRow({
         label: 'Enabled',
         value: false,
         onChange: async (on) => {
           const answer = await api.settings.set('myFeature.enabled', on);
           row.set(answer && answer.ok ? answer.value : !on);
         },
       });
       container.append(row.el);
       api.settings.get('myFeature.enabled').then((a) => a && row.set(a.value));
       api.onChanged((c) => c.key === 'myFeature.enabled' && row.set(c.value));
     },
   });
   ```

4. **Document the key** in the allowlist table in section 3.

**Current categories:**

| Order | Category | Contents |
|---|---|---|
| 10 | General | Start with Windows |
| 20 | Appearance | Mascot style: the skin carousel (section 6) |
| 30 | Features | "Nothing here yet" |
| 90 | About | Xeni, the version, "Made by Xenitro" |

---

## 6. Appearance: the mascot style carousel

`categories/appearance.js`, with its pure index and gesture logic in `carousel-math.js`
(`window.XENI_CAROUSEL_MATH`) and its styles in `settings.css` (`.skin-*`).

**Layout:** one large centre card shows a skin's preview, its name, a glow chip and an accent chip
(from `skins.list()`), and a label: "Applied" or "Use this skin". The previous and next skins sit
on either side, smaller (70 %), dimmed (50 %), turned 12° and slightly behind the centre card.

- **3 or more skins** wrap around.
- **Fewer than 3** stop at the ends, and the unavailable arrow is disabled.
- **Under the cards:** dots, with the current one in blue, and a counter such as "3 / 7".
- **Sizing:** everything is sized from container units on the carousel, so it fits the panel at
  any display size.

**Moving only previews** the skin; it never changes the mascot. Ways to move:

| Control | |
|---|---|
| ‹ › buttons | One skin. |
| Left / Right | While the carousel has the focus. Up / Down (the sidebar) and Esc (close) are the panel's, and they're untouched. |
| Wheel or two-finger swipe | Over the carousel, on either axis. One skin per gesture (`createSwipe`), and at most one per 200 ms. The events are stopped at the carousel. |
| Click a side card | Brings it to the centre. |
| Drag | Mouse, pen or touch. 40 px or more moves one skin. |

**Applying:** a click on the centre card, or Enter / Space while the carousel is focused, calls
`window.xeni.skins.set(id)`. The mascot changes at once, as it does from anywhere (`skins.js`).

- **Applied card:** it has the blue outline and a check badge.
- **Opening:** the carousel starts on the applied skin, and follows a change made elsewhere
  (`api.onChanged`, `mascot.skin`).
- **Missing skins:** with none, it shows "No skins found".
- **Broken preview:** a preview that doesn't load gets a placeholder with the skin's initial.
- **Previews** are the `data:` URLs from main, shown as `<img>`, so the CSP doesn't change.

**Motion:** transform and opacity only.

- **Move:** 350 ms `cubic-bezier(0.22, 1, 0.36, 1)`, CSS transitions.
- **Centre pop:** the centre card scales up 4 % as it settles.
- **Apply:** a 400 ms glow pulse, and the badge springs in.
- **Entrance:** the visible cards fade and slide in, 250 ms each, 40 ms apart.
- **Hover:** a 150 ms lift.
- **Reduced motion:** short opacity fades only.

`will-change` is set only while a move runs. Nothing runs at rest: no loops, and no timers except
the one that ends a move's `will-change`.

**Accessibility:** the carousel is focusable, with a visible focus ring, and focus is always given
with `preventScroll`. The arrows have `aria-label`s. Each card is `role="button"` with
`aria-pressed` true for the applied skin. An `aria-live` region announces the shown skin and
"applied".

**Cleanup:** every listener is on the category's own elements, which go when it is hidden.
`api.onHide` clears the timer, ends a drag and cancels the animations.
