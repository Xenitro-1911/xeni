# Reminders contract

The source of truth for the Reminders feature. Three agents build on the foundation in
parallel: **A** the list, editor and parser; **B** the calendar; **C** the notch integration.
Anything not described here is not part of the contract. If you need a change to it, ask for
one rather than working around it.

Xeni's renderer uses classic scripts (`<script defer>`) and page globals, not ES modules.
"Exports `init(ctx)`" means the file registers `{ init(ctx) }` on
`window.XeniReminders.modules`, and `feature.js` calls it.

---

## 1. File ownership

| Owner | Files | Notes |
|---|---|---|
| Foundation | `src/main/reminders.js`, the Reminders sections of `src/main/index.js` and `src/preload/index.js`, `src/shared/reminders-dates.js`, `src/renderer/reminders/bus.js`, `src/renderer/reminders/model.js`, `src/renderer/reminders/feature.js`, `src/renderer/reminders/reminders.css`, `FEATURE_COLORS.reminders` in `launcher.js`, this file | Don't edit these. Ask for changes. |
| **A** | `src/renderer/reminders/list-view.js`, `src/renderer/reminders/editor-view.js`, `src/renderer/reminders/day-list.js`, `src/renderer/reminders/parse.js`, `src/renderer/reminders/time-mask.js`, `src/renderer/reminders/list.css`, `tests/reminders-parse.test.js`, `tests/reminders-time-dates.test.js` | |
| **B** | Everything under `src/renderer/reminders/calendar/` (`index.js`, `calendar.css`, any new files) | |
| **C** | `src/renderer/notch/reminders-notch.js`, `src/renderer/notch/reminders-notch.css`, any new files under `src/renderer/notch/`, plus the edits needed in the existing circle code (`circle.js`) and long-island cycling code (`system.js`'s long island) | Keep edits to the existing files minimal, and don't change other features' behaviour. Section 9 lists the hooks those edits added. |

**`index.html`:** it has one marked block per owner, inside `<!-- reminders: ... -->`
comments, for both stylesheets and scripts. Add `<link>` and `<script defer>` tags **only inside
your own block**. Script order is fixed: the foundation's `reminders-dates.js` and `bus.js`
first, then A, B and C, then `feature.js` last (it starts every module). Your scripts may use
anything defined by earlier scripts. They must not run reminders code at load time except for
registering the module.

**`styles.css`:** nobody edits it for Reminders. Use your own CSS file. Prefix every class with
`rem-` (A and B) or `rem-notch-` (C).

**Security:** CSP is `script-src 'self'; style-src 'self'; img-src data:`. That means no inline
scripts or styles, no `innerHTML` with data, and all text set with `textContent`. Inline SVG from
string constants is fine (see `svgIcon` in `launcher.js`). There is no Node or `ipcRenderer` in
the page. Only `window.xeni.reminders` (section 4) talks to main.

---

## 2. Data model

A reminder, as `list()` and the other calls return it:

| Field | Type | Meaning |
|---|---|---|
| `id` | string | A lowercase UUID, assigned by main. |
| `title` | string | 1 to 200 characters. Main replaces control characters and line breaks with spaces, collapses runs of spaces, and trims. |
| `dueAt` | string \| null | ISO 8601 UTC (`"2026-11-14T09:30:00.000Z"`), always in `toISOString()` form. `null` means undated. |
| `repeat` | `"none"` \| `"daily"` \| `"weekly"` \| `"monthly"` | Needs a `dueAt`. An undated reminder is always stored as `"none"`, even if you send another value. |
| `snoozedUntil` | string \| null | ISO. When set, this is the reminder's due moment instead of `dueAt`. |
| `createdAt` | string | ISO. |
| `updatedAt` | string | ISO. Changes on every change made through the API, and when the launch catch-up moves a repeating reminder. |

Other rules:

- **Limit:** at most **500** reminders. `create` returns `null` once the limit is reached.
- **Sort order:** `list()` returns dated reminders first, soonest `dueAt` first, then undated
  ones. Ties are ordered by `createdAt`.
- **No "done" state:** a finished reminder is **deleted**, not kept (see "Completing a reminder"
  below). There are no `done` or `doneAt` fields, no green state, and nothing is pruned later.
  Files saved by an older version with `"done": true` entries have those dropped when they are
  loaded, and the file is rewritten without them.
- **Due moment:** this is `snoozedUntil` if set, otherwise `dueAt`.
- **Date keys:** the calendar's unit is a **local** day written `"YYYY-MM-DD"`. Weeks start on
  **Monday**. Convert with `ctx.dates` (section 7). Never slice the date out of `dueAt`, because
  `dueAt` is in UTC.

Main also stores a private `notifiedFor` field in the file, recording which moment has already
been announced. It is never sent to the page.

---

## 3. Store and scheduler (main, `src/main/reminders.js`)

### Storage

The data lives in `reminders.json` in Xeni's app data folder (`%APPDATA%\Xeni`), as
`{ "version": 1, "reminders": [...] }`.

- **Loading:** the file is read with a 2 MB limit. Each entry is validated and sanitized, and a
  bad entry is dropped on its own without discarding the rest. A file from a newer version is
  read as far as it matches this one.
- **Saving:** saves are debounced by 400 ms and written atomically. The previous good save is
  written to `reminders.json.bak` (temp file, then rename), then the new data to
  `reminders.json.tmp`, which is renamed over `reminders.json`. A pending save is written
  synchronously on quit.
- **Recovery:** an unreadable or invalid `reminders.json` falls back to the `.bak`, and if that
  also fails, to an empty list. A corrupt file is never copied into the `.bak`.
- **Persistence:** reminders persist across restarts.

### Scheduling

Main never polls. It keeps **one timeout**, set to the soonest of:

- the due moment of a reminder that hasn't been announced yet.

The timeout is recomputed after every change, on system resume and unlock, and when Windows
reports a clock or time-zone change (`WM_TIMECHANGE`).

**Announcing:**

- When a due moment arrives, main sends one **`due`** event per reminder, once per moment.
- Snoozing gives a reminder a new moment, so it can fire again.
- Setting `dueAt` to a moment that has already passed announces nothing.
- After sleep or a clock jump forward, moments that passed while Xeni was running fire as
  `due` events.

**Completing a reminder** (`setDone(id)`, the **one** place it happens: the I1 list's menu, the
editor's "Mark done", the alert's Done button):

- A **repeating** reminder moves `dueAt` to its next occurrence after now (at least one step on).
  It stays in the list, and its snooze is cleared.
- **Any other reminder is deleted**: a one-time one, or a repeating one with no next occurrence
  left. It leaves the list, the saved file, the I2 day rows, the calendar's dots and the notch
  circle's count, all through the same `onChanged`.
- The result is the reminder's copy, with `deleted: true` when it was deleted.
- There is no undo.

**At launch:** main looks at reminders whose moment passed while Xeni wasn't running and
hadn't been announced.

- **Non-repeating ones:** counted into **one `missed` event**, `{ count, ids }`. Main sends it
  once, when the page is ready. They stay in the list and won't be announced again.
- **Repeating ones:** moved silently to their next future occurrence. They are not counted.

**Repeat stepping:** each occurrence keeps the local wall-clock time across DST changes. A
monthly reminder on a day the next month doesn't have lands on that month's last day. The new
`dueAt` keeps that day from then on, so Jan 31 becomes Feb 28, then Mar 28.

---

## 4. IPC: `window.xeni.reminders`

Every call goes through the preload and is checked again in main. Main verifies the sender is
Xeni's window, and checks types, keys, lengths and values. Calls that write return `null` (or
`false` for `remove`) when anything is invalid, and nothing changes.

| Call | Returns (Promise) | Accepts |
|---|---|---|
| `list()` | `Reminder[]` | |
| `create(data)` | `Reminder \| null` | `data`: `{ title, dueAt?, repeat? }`, those keys only. `title` is required. `dueAt` defaults to `null` and `repeat` to `"none"`. |
| `update(id, patch)` | `Reminder \| null` | `patch`: any non-empty subset of `{ title, dueAt, repeat }`. A new `dueAt` clears the snooze. Use `setDone` to complete it and `snooze` for snoozing. |
| `remove(id)` | `boolean` | |
| `setDone(id)` | `Reminder` (with `deleted: true` when it was deleted), or `null` | Completes it: a repeating reminder moves to its next occurrence, any other is deleted. See "Completing a reminder". |
| `snooze(id, minutes)` | `Reminder \| null` | `minutes`: an integer from 1 to 10080 (7 days). Sets `snoozedUntil` to now + `minutes`. |
| `openFromNotch(id)` | nothing | `id`: string or `null`. Main checks that the id exists, then asks the page to open the panel (if Xeni allows it right now), the reminders views, and the editor for `id`. `null` opens only the views. Call it from a user click. |
| `onChanged(cb)` | | `cb()` with **no payload**, after any change (API calls, pruning, launch catch-up). Call `list()` to get the new data. |
| `onDue(cb)` | | `cb(reminder)`: one reminder whose moment has arrived. |
| `onMissed(cb)` | | `cb({ count, ids })`: once per launch, and only if `count` is more than 0. |

**Subscriptions** add a listener every time they're called and can't be removed. Subscribe once,
in your `init`.

`onOpenRequest(cb)` also exists, but it is internal to `feature.js`. Don't use it.

The IPC channels are `xeni:reminders-list`, `-create`, `-update`, `-remove`, `-set-done`,
`-snooze` (invoke), `xeni:reminders-open` (send), and `xeni:reminders-changed`, `-due`,
`-missed`, `-open-request` (main to page). Nothing outside the preload uses them.

---

## 5. Renderer bus: `window.XeniReminders.bus` (`bus.js`)

| Method | |
|---|---|
| `on(name, fn)` | Returns an `off` function. |
| `off(name, fn)` | |
| `emit(name, payload)` | Returns the number of listeners called. |
| `pickDate(initial)` | Returns a Promise of `"YYYY-MM-DD" \| null`. It wraps `rem:pick-date` and resolves `null` if nobody listens. |

Listeners run synchronously, in the order they were added. One that throws is reported, and the
others still run. An unknown event name or a bad payload throws a `TypeError` at the emitter.

| Event | Payload | Emitted by | Handled by |
|---|---|---|---|
| `rem:day-selected` | `{ date: "YYYY-MM-DD" \| null }` (`null`: no day selected) | B, when a day is picked or cleared | A: shows that day's rows in the editor slot (the day list) and presets the date of a new reminder. The I1 list ignores it and always shows every reminder. Others may listen. |
| `rem:edit` | `{ id: string \| null }` (`null`: a new reminder) | A (list rows, "new"), `feature.js` (`openFromNotch`), anyone | A's editor opens it. B may highlight its day. |
| `rem:pick-date` | `{ initial: "YYYY-MM-DD", resolve(dateOrNull) }` | A's editor (use `bus.pickDate(initial)`) | B: shows a picker and calls `resolve` once. Only the first call counts. |

---

## 6. Launcher and views (`feature.js`)

**The dot:** a teal bell (`FEATURE_COLORS.reminders`, `#1f9e96`) on island 1's home layer. Its
label is "Reminders", and its preview line is "N reminders" or "No reminders yet".

**Clicking it** opens both views, the same way other features open theirs:

- **Island 1:** the reminders layer, with launcher.js's back button. Its content is
  `.rem-list-view`, which A fills and lays out. The back button sits over its top-left corner,
  so keep that corner clear.
- **Island 2:** `.rem-panel`, which claims island 2 through `claimIsland2('reminders')`.

**The island 2 view closes** when the layer is left (back button), when another feature claims
island 2, or when the panel opens again. Island 1 always starts on the home layer, as for every
feature.

**`.rem-panel` slots:** two stacked slots, sized from the island, so they work in the horizontal
panel and in the vertical left/right docks.

| Slot | Owner | Size |
|---|---|---|
| `.rem-calendar-slot` (top) | B | Height is `var(--rem-calendar-h, min(44px, 33%))`. B may set `--rem-calendar-h` on `.rem-panel` from B's own CSS, for example to grow while a picker is open. |
| `.rem-editor-slot` (below) | A | Takes the rest (`flex: 1`). |

Both slots are `position: relative`, are size containers (named `rem-calendar` and
`rem-editor`), and clip their overflow. **Only the day list scrolls** (below); nothing else in the reminders view does, the editor slot
included. Every `focus()` call passes `preventScroll`. Use `@container rem-editor (max-width:
...)` and similar to adapt to the real space, not fixed panel pixels.

**The editor is step-based (A).** It shows one step at a time: Title (quick add and its preview),
When, Repeat, Finish (summary, Save, and for an existing reminder Mark done and Delete). Under
the steps there is always a 28 px nav row: Back, four position dots (the notch's `.ni-dot`),
Next (Save on the last step) and × (cancel). All steps share one draft.

- **Gestures:** the wheel and two-finger swipes over the editor move one step per gesture (with
  `createSwipe` and a 200 ms cooldown). They are stopped in the editor slot.
- **Keys:** Enter on the Title step saves. Enter elsewhere goes on (or saves on the last step).
  → and ← move between steps (inside a text field, only from its end or start). Esc cancels.

**The calendar folds while the editor is open.** A sets `data-rem-editor="open"` on `.rem-panel`
for as long as the editor is open, and removes it when the editor closes. The foundation CSS then
gives the calendar slot 20 px, with a 160 ms height transition there and back. B shows only one
date in that thin header (the edited reminder's day, else the selected day, else today), and its
wheel does nothing there.

**Measured sizes** (design px, panel padding included):

| | Island 2 inner | Editor slot, calendar folded | One step (minus nav row and gap) |
|---|---|---|---|
| Horizontal panel | 201×136 | 201×110 | about 201×74 (two rows of 28 px chips) |
| Vertical docks | 132×205 | 132×179 | about 132×143 (four rows) |

**Month view:** while B's month view is open, B sets `data-rem-calendar="month"` on `.rem-panel`.
The foundation CSS then gives the calendar slot the whole island and hides the editor slot
(`display: none`). This wins over the fold, so pick mode from the When step works the same with
the editor open. The editor keeps its state underneath. B removes the attribute when the month
view closes.

**Colours:** `reminders.css` defines `--rem-pending` (blue), `--rem-overdue` (red), `--rem-undated`
(grey) and `--rem-accent` (teal) on `:root`. Use these for reminder
states everywhere.

**Modules:** each module registers `window.XeniReminders.modules.<name> = { init(ctx) }`, with
these names:

| Name | Owner |
|---|---|
| `listView` | A |
| `editorView` | A |
| `calendar` | B |
| `notch` | C |

`feature.js` calls each `init` once, at load. If one throws, the error is reported and the rest
still start. A parser is a helper for A's own modules; it has no `init` of its own.

**`ctx`** (frozen; the same for every module except `root`):

| Field | |
|---|---|
| `root` | Your element: `.rem-list-view` (listView), `.rem-editor-slot` (editorView), `.rem-calendar-slot` (calendar), or `null` (notch). |
| `bus` | The bus (section 5). |
| `dates` | The date helpers (section 7). |
| `api` | `window.xeni.reminders` (section 4). |
| `slots` | `{ list, calendar, editor, panel }`, the elements, for reading only. Don't append to another owner's slot. |
| `isViewOpen()` | Whether island 2's reminders view is open. |
| `onViewChange(fn)` | `fn(true)` when the reminders views open and `fn(false)` when they close, once per change. Returns an `off` function. Use it to close an editor, end a pick, or lay out again on open. |
| `openReminders(id \| null)` | Opens the panel (if Xeni allows it), both views, and the editor for `id`. Returns `true` if the panel is open. C should normally call `api.openFromNotch(id)` instead, which ends up here. |
| `keyboardField(input)` | Makes a text field take the keyboard when pressed. This is needed because Xeni's window never takes focus on a click. Use it for every text field. |
| `holdPanel(holder, on)` | Keeps the panel open while `on` (for example while the editor has unsaved text or a picker is open). Always release it again. |
| `countdown.show(reminder)` / `countdown.hide()` | The hover "time left" line in island 2 (section 8). Call `show` from a `mouseenter` on a reminder and `hide` from its `mouseleave`. |

---

## 7. Date helpers: `src/shared/reminders-dates.js`

The same file is used by main (`require`) and the page (`window.XENI_REM_DATES`, also
`ctx.dates`). The functions are pure and never change their arguments. Bad input gives `null`
(or `false` for `isSameDay`).

| Function | |
|---|---|
| `toKey(dateLike)` | Returns the local `"YYYY-MM-DD"`. `dateLike` is a `Date`, a timestamp or an ISO string. |
| `parseKey(key)` | Returns a local `Date` at 00:00, or `null` (also for days that don't exist, such as `2026-02-30`). `isKey(key)` returns a boolean. |
| `addDays(dateLike, n)` | Returns a `Date`. Calendar days, same local time. |
| `addMonths(dateLike, n)` | Returns a `Date`. Clamps to the month's last day. |
| `startOfWeek(dateLike)` | Returns the **Monday**, 00:00 local. |
| `isSameDay(a, b)` | Each argument may be a `Date`, a timestamp, an ISO string or a date key. |
| `nextOccurrence(dueAt, repeat, after?)` | Returns the ISO string of the first occurrence strictly after `after` (default: one step after `dueAt`). Returns `null` for `"none"`. |
| `occurrencesInRange(reminder, startKey, endKey)` | The occurrences of `{ dueAt, repeat }` on the local days `startKey` to `endKey`, both included, as `[{ key, at }]` in order. Undated: none. Not repeating: its `dueAt` if it falls in the range. Repeating: `dueAt` itself, then every step after it, never before it. Daily is every day, weekly the same weekday, monthly the same day of the month (the last day of a shorter month), each at `dueAt`'s local time. A repeating reminder that was completed has already moved to its next date, so it starts from there. Only the range is computed. The calendar's dots and the day list both use it. |
| `REPEATS` | `["none", "daily", "weekly", "monthly"]` |

---

## 8. Shared helpers

### Hover countdown: `reminders-countdown.js` (foundation) and `ctx.countdown`

While a reminder is hovered (an I1 dot, or a day row in I2), one line under the calendar bar shows
the time left. The panel always reserves 12 px for it (net 8 px, since it pulls the panel's gap in
by 4), so nothing jumps; it fades with opacity only. While the editor or the month view has the
island (`data-rem-editor="open"` or `data-rem-calendar="month"`), the line takes no room and shows
nothing.

- **Tick:** `feature.js` redraws it once a second **only while a reminder is hovered**
  (`setInterval` started by `show`, cleared by `hide`). It also reads the reminder again when
  `onChanged` fires.
- **Rules** (`src/shared/reminders-countdown.js`, pure, tested):
  - **Due moment:** the scheduler's own, `snoozedUntil` else `dueAt`.
  - **Repeating reminder:** one whose moment has passed counts to its next occurrence, with the
    same `nextOccurrence` call that "Mark done" uses.
  - **No reminder:** shows nothing (a finished one is deleted, so it is never hovered).
  - **No time:** "No time set".

| Time left | Text |
|---|---|
| Days | `in 2d 3h` |
| Hours | `in 2h 15m` |
| Minutes | `in 14 min` |
| Under a minute | `in 40s`, counting down every second |
| Past | `overdue 10 min`, in the same units; `due now` in the first second |

### State helpers: `window.XeniReminders.model` (`model.js`, foundation)

Use these so the list, the calendar and the notch agree on a reminder's state. All are pure.

| Function | |
|---|---|
| `momentOf(r)` | The due moment (`snoozedUntil`, else `dueAt`), or `null`. |
| `statusOf(r, now?)` | `"overdue"` (moment passed), `"pending"` (moment ahead) or `"undated"`. There is no `"done"`. |
| `dayKeyOf(r)` | The local `"YYYY-MM-DD"` of `dueAt`, or `null`. This is the day the calendar and the list's day filter use. |
| `isReminder(r)` | Whether `r` has the shape `list()` promises. Filter `list()` results through it. |
| `occurrenceStatus(r, at, now?)` | The state of one occurrence. The stored one (`at === dueAt`) has the reminder's own state. A later occurrence of a repeating series is `"overdue"` once its moment has passed, otherwise `"pending"`. |

### Quick-add parser: `parse.js` (A)

`parse(text, now)` returns `{ title, dueAt, repeat }`. In the page it is
`window.XENI_REM_PARSE.parse`; in Node it is `require('src/renderer/reminders/parse.js')`. It
loads with the same dual pattern as `reminders-dates.js`. The file's header lists what it
understands and its rules (past times roll forward, a day without a time is 09:00, a past date
without a year rolls to next year). Run its tests with `node tests/reminders-parse.test.js`.

### Time field mask: `time-mask.js` (A)

`window.XENI_REM_TIME` in the page, `require(...)` in Node, same dual pattern. The When step's
time field is digits only and 24-hour, with `inputmode="numeric"` and `maxlength` 5.

- **Colon:** it comes by itself after two hour digits. A typed ":" also works.
- **Padding:** a first hour digit of 3–9 is padded at once ("5" becomes "05:"), and so is a
  first minute digit of 6–9.
- **Clamping:** hours stop at 23, minutes at 59.
- **Backspace** right after the colon removes the colon and the hour digit before it.
- **Paste:** "0211", "211", "2:11" and "02:11" all give 02:11.
- **Completion:** on blur or Enter, "14" becomes 14:00.
- **Draft:** it only ever holds a complete time.

| Function | |
|---|---|
| `mask(text, caret, deleting)` | The masked value and the new caret position while typing. |
| `complete(value)` | Completes a partial time on blur or Enter. |
| `paste(text)` | A pasted time as `hh:mm`, or `null`. |
| `toClock(value)` | `{ hour, minute }` from `hh:mm`, or `null`. |

Tests: `node tests/reminders-time-dates.test.js`, which also covers `occurrencesInRange`.

### Day list: `day-list.js` (A)

`editor-view.js` creates it with `window.XeniReminders.createDayList(ctx)`. It shows in the
editor slot whenever no reminder is being edited and the calendar has a day selected. With no
day selected the slot keeps its one-line hint.

- **Rows:** one 28 px row per occurrence that day (from `occurrencesInRange`), sorted by time. Each
  has a status dot (blue or red, from `occurrenceStatus`), the time as `hh:mm`, the title
  (with an ellipsis), and a repeat icon for a repeating one.
- **Click:** emits `rem:edit { id }`. For a later occurrence of a series this opens the whole
  series. There is no Done on a row; a reminder completed elsewhere fades out and the rows below
  slide up into the gap (opacity, scale and `translateY` only).
- **Empty day:** shows "Nothing on Mon 16 Nov".
- **Scrolling:** this list is the only scroll area in the reminders view. It scrolls vertically,
  snaps to rows, has a thin dark scrollbar and stops at its ends. A mouse wheel notch moves one
  row, and a trackpad scrolls natively. The wheel never leaves the editor slot.
- **Undated reminders** have no day, so they never appear here (grey is only used in the I1 list).


### Completed reminders disappear (the I1 list and the circle)

- **I1 list:** a reminder that goes (completed, or deleted) has its dot fade out (opacity and
  scale, 170 ms), then the honeycomb closes the gap with the grid's own transform glide. Reduced
  motion: a short fade and no glide.
- **Circle:** the notch circle's count and its solid light-blue ring (`src/shared/reminders-circle.js`)
  count the reminders that exist. When the last one goes, the slide and its ring go.

---

## 9. Notch hooks (C's edits to existing files)

| Hook | Where | |
|---|---|---|
| Circle slide id `'reminders'` | `circle.js` `CIRCLE_ORDER` (last) | Shown with `setCircleItem('reminders', el, 0)` while any reminder is unfinished. A `startedAt` of 0 means an update never pushes a timer or the shelf count aside. It shows the unfinished count inside a full, solid `#6fd3ff` 3 px ring with a 5 px, 80 % glow of the same blue. There is no progress arc and no track. The ring and glow fit inside the 32 px circle. |
| `setLongIslandNext(el \| null)` | `system.js` | The long island's third slide, after media and the system line, in the same wheel cycle and position dots. `null` removes it; if it was shown, the system line slides back. While it is shown, the slot has `show-system` (so media's gestures and wave stay off) and `show-next`. |
| `cycle-on` class | `system.js`, on the slot and the pill | Two or more slides exist. `reminders-notch.css` gives the slot the wheel and lifts the pill, as `media-on` does. |
| `xeni:island-free` (DOM event on `document`) | `zip.js` | Fired when a zip flow ends or is reset. Alerts held back for the zip prompt wait 450 ms after it, then show. |
| A drag ends a notch visit | `src/main/index.js` (`xeni:drag-start` clears `zipTrip`) | A reminder alert visits the notch from the docked circle with `zipVisitNotch` / `zipLeaveNotch`, as the zip prompt does. If the user drags Xeni during the visit, Xeni stays where it was put. The zip prompt blocks drags, so zip's own behaviour doesn't change. |
| Other prompts in zip's self-check | `zip.js` `zipSlides`, `zipCheckVisuals` | The next slide moves with zip's slide animation, and zip's visual check accepts another prompt (a reminder alert) or the next slide as "what shows now". |

**Alerts** are long-island prompts (`setLongIslandPrompt`), one at a time from a queue. They never
ask for the keyboard, so they never take it from the app in use. They wait while the zip prompt holds
the island, while the panel is open, during a drag, or during the notch intro. If one of those
starts mid-alert, the alert is silenced and goes back to the front of the queue; it comes back
quietly.

- **Time and sound:** an alert stays `ALERT_MS` (20 s), with an alarm of generated tones (Web
  Audio, no sound file) for the same time. The alarm is a rising A5 – E6 – A6 figure repeated
  every 1.25 s. The app's own level is at its maximum (master gain 1, notes at 0.84 of full
  scale, a limiter after them); the Windows volume and other apps are untouched. The timer and
  pomodoro beeps (`timers.js`) are unchanged.
- **Grouping:** reminders firing within 1.5 s of each other (or of the alert being shown) are one
  combined alert with one alarm: one line naming them, no buttons, and a click opens the reminders
  view. The bookkeeping is the pure `notch/reminder-alert-core.js` (tested).
- **Ending:** an alert, and its alarm with it, ends when:
  - it is clicked (one reminder: its editor opens);
  - Done or Snooze is pressed;
  - Esc is pressed while it shows, which is only heard when Xeni already has the keyboard for
    something else, because the alert never asks for it;
  - the reminder is completed or deleted elsewhere (a repeating one moves to its next date, which
    also ends the alert);
  - its 20 s run out.
