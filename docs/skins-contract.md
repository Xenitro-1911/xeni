# Mascot skins contract

A skin changes how the mascot looks, never how it behaves. Every behaviour (blink, glance,
cursor follow, eating mouth, yawn, status light, lock badge, mic and camera wands, the holding
and zip tints, the docked dot) keeps working, because a skin must provide the ids and classes
the page animates.

---

## 1. A skin's folder

`assets/skins/<id>/`, where `<id>` matches `^[a-z0-9-]{1,24}$` and is the same as the manifest's
`id`. A folder may contain only `.json` and `.svg` files; the package check enforces this.

### `skin.json` (16 KB at most)

```json
{
  "id": "classic",
  "name": "Classic",
  "version": 1,
  "mascot": "mascot.svg",
  "preview": "preview.svg",
  "glow": "#3ddc84",
  "accent": "#eceef3",
  "tintHolding": "#c3e0fd",
  "tintZip": "#ffd9e8",
  "tintTarget": ["face-plate"]
}
```

| Field | Rule | Used for |
|---|---|---|
| `id` | `[a-z0-9-]{1,24}`, the folder's name | The setting `mascot.skin` |
| `name` | 1 to 40 characters (control characters removed) | The picker's card |
| `version` | exactly `1` | |
| `mascot`, `preview` | A file name in the same folder: `[A-Za-z0-9_-][A-Za-z0-9_.-]{0,59}.svg`, no separators, no `..` | |
| `glow` | Hex colour (`#rgb` or `#rrggbb`) | The soft glow around the body (`--skin-glow`) |
| `accent` | Hex colour | The body colour the page draws outside the SVG: the wands' nubs (`--skin-accent`) |
| `tintHolding` (optional) | Hex colour | The nubs while the shelf holds items (`--skin-tint-holding`) |
| `tintZip` (optional) | Hex colour | The nubs in zip mode (`--skin-tint-zip`) |
| `tintTarget` (optional) | Array of at most 8 element ids matching `[A-Za-z][A-Za-z0-9_-]{0,31}` | Restricts both SVG tint overlays to the union of those mascot artwork elements |

A missing optional colour falls back to today's value (`styles.css`). The blue and pink tint
*gradients* themselves are part of the skin's SVG (section 2).

By default, the `.shelf-tint` and `.zip-tint` artwork a skin supplies paints across the whole
mascot exactly as it did before. A skin can provide `tintTarget` to clip those existing overlay
layers to selected artwork. Each id must name an element or group in the sanitized `mascot.svg`.
The target is a union: the blue holding tint and pink zip tint draw only inside those shapes;
hair, accessories, status and lock indicators, wand artwork, and external glow remain unchanged.
The normal CSS opacity fades and zip-mode replacement behavior still apply.

`tintTarget` is intentionally non-fatal. If it is absent, empty, malformed, or none of its ids
survive sanitizing, the skin keeps the original whole-mascot tint behavior. The loader emits one
warning only when the field was supplied but cannot be used; it never skips a skin for this field.

### `mascot.svg` (512 KB at most)

`mascot.svg` is the mascot's art. Its root is `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0
72 72">`, the 72-unit art box. The page uses only the root's children, placed inside its own
`<svg id="mascot">`. These must exist, with these exact ids and classes:

| Element | Required | What the page does with it |
|---|---|---|
| The body | The **first `<rect>` directly under the root** | The wands are inserted just before it, so they sit behind the body |
| `<g class="eyes" id="eyes">` holding two `.eye` | yes | Glance and cursor follow (a CSS transform on `#eyes`), blink and yawn (`.eye` scale) |
| `.yawn-mouth` | yes | Fades and scales in during the wake-up yawn |
| `.drop-mouth` | yes | Opens while something is dragged over Xeni |
| `.status-light` | yes | Its fill is the status colour |
| `.status-glyph` | yes (may be empty) | Reserved for a future attention glyph |
| `.lock-badge` (with `.lock-shackle`, `.lock-body` inside) | yes | Shown while the panel is locked |
| `.shelf-tint` | yes (one or more) | Fades in while the shelf holds items |
| `.zip-tint` | yes (one or more) | Fades in in zip mode |

**Positions:** the code places a few things by fixed coordinates in the 72-unit box. Keep them
near these spots:

- The eyes centred at about (37, 42), for cursor follow.
- The status light at (13, 14), for its glow.
- The lock badge at (61, 14).
- The body around (37, 38), for the body glow.
- The wands' hands just outside the body's sides.

**Ids:** they only need to be unique inside the skin. Only one skin is in the page at a time, so
the same gradient ids in every skin (`tint-body`, …) are fine.

**Allowed:** drawing elements only:

- Structure: `svg`, `g`, `defs`, `symbol`, `use`, `title`, `desc`.
- Shapes: `rect`, `circle`, `ellipse`, `line`, `polyline`, `polygon`, `path`.
- Paint servers and masks: `linearGradient`, `radialGradient`, `stop`, `clipPath`, `mask`,
  `pattern`.
- Filters: `filter` and the `fe` primitives `feGaussianBlur`, `feOffset`, `feBlend`,
  `feColorMatrix`, `feComposite`, `feFlood`, `feMerge`, `feMergeNode`, `feMorphology`,
  `feDropShadow`.
- References: `href` / `xlink:href` and `url(...)` only to `#ids` in the same file.

**Not allowed** (removed, or the skin is skipped):

- `script`, `foreignObject`, `style` elements, `style="…"` attributes, and `on…` attributes.
- `@import`, and any external `href` or `url()`.
- `javascript:` (the skin is skipped).
- `image` / `iframe` / `object` / `embed` / media elements (the skin is skipped).
- `<!DOCTYPE>` and `<!ENTITY>` (the skin is skipped).

Use presentation attributes (`fill="…"`, `opacity="…"`) for styling. The page's CSS sets each
state.

### `preview.svg` (512 KB at most)

`preview.svg` is a picture for the Settings picker's card. Any viewBox works; a square one looks
best. The same cleaning applies. It is shown as an `<img>` (a `data:` URL), where the page's CSS
doesn't apply. So draw the mascot at rest, without tints, mouths or badges, or they will all
show.

---

## 2. Loading (main, `src/main/skins.js`)

- **When:** once, at startup, from `path.join(app.getAppPath(), 'assets', 'skins')`. That is the
  `app.asar` when packaged (read with Electron's asar-aware `fs`), and the project folder in dev.
  Nothing there is ever written.
- **Which folders:** only those whose name is a valid id are looked at, up to 64.
- **Checks:** each skin's manifest, files and SVGs are checked as in section 1. The mascot also
  has to have the required ids and classes. An invalid or unresolved optional `tintTarget` is
  ignored with one warning and leaves the skin's whole-mascot tint behavior in place.
- **Failures:** a skin that fails is skipped with one log line: `[xeni] skins: skipped "<folder>":
  <reason>`. The SVG's content is never logged. Nothing here throws.
- **Choice:** the saved `mascot.skin` if that skin loaded, otherwise `classic`, otherwise the
  first that loaded. The choice is stored as `mascot.skin` in `settings.json` (through
  `settings.js`).

The renderer (`src/renderer/skins.js`) parses the SVG text with `DOMParser` as SVG, never as
HTML. It cleans the DOM again (elements against the allowlist, the attributes above), checks the
root's viewBox and `#eyes`, and only then uses it. The page's CSP (`script-src 'self'`, no inline
styles) is a third layer.

---

## 3. IPC and settings

| | |
|---|---|
| `window.xeni.skins.list()` | `[{ id, name, preview (data:image/svg+xml;base64,…), glow, accent, tintHolding, tintZip }]`, for every loaded skin. |
| `window.xeni.skins.get()` | The chosen skin: `{ id, name, svg (cleaned), glow, accent, tintHolding, tintZip, tintTarget }`, or `null`. |
| `window.xeni.skins.set(id)` | Chooses a loaded skin and saves it. Returns `{ ok: true, id }` or `{ ok: false }`. |
| `window.xeni.skins.onChanged(cb)` | `cb(skin)` (as `get()` returns it) after any change. |
| Setting `mascot.skin` | A string, allowed only when it is a loaded skin's id. It is the same choice: `settings.set('mascot.skin', id)` does what `skins.set(id)` does, and either one reports `xeni:settings-changed` and `xeni:skin-changed`. |

The channels are `xeni:skins-list`, `xeni:skins-get` and `xeni:skins-set` (invoke), and
`xeni:skin-changed` (main to page). Each handler checks the sender, and checks the id against
the pattern and the loaded skins.

---

## 4. Switching (renderer, `src/renderer/skins.js`)

The new skin's children replace `#mascot`'s children. **The `<svg id="mascot">` element itself
stays**, so its classes (`blink`, `yawn`, `mouth-open`, `chewing`, `zip-mode`, `mic-on`,
`camera-on`), its listeners and its eating scale carry on through a switch. After the swap:

- `app.js` `rebindMascotParts()` finds `#eyes` again. Glance and follow restart from rest.
- `xeni:mascot-skin` (a DOM event) makes `privacy.js` put the wands back behind the new body.
- The colours are set on `.mascot-wrap` as `--skin-*` (section 1).

At startup the first skin is in before the page reports ready (`app.js` waits up to 1 s). Later
switches are live, with no restart, and nothing animates because of a switch. The art is plain
SVG with no `will-change`, so it stays sharp at the 7.5× eating size and on the docked dot,
as before. A skin that can't be shown leaves the current one in place.

---

## 5. The picker

Settings › Appearance › Mascot style is a carousel of the loaded skins. Each card shows the preview,
the name, and the glow and accent colours. Moving through the carousel only previews; a click on
the centre card (or Enter / Space) applies that skin at once. The applied card is outlined in the
blue accent and has a check badge. Its controls are in `docs/settings-contract.md` section 6.

---

## 6. Packaging

`package.json` `build.files` includes `assets/skins/**/*`. `scripts/check-package.js` allows
`assets/skins/<id>/` with `.json` and `.svg` files only, and nothing else under `assets/`.

---

## Skins per mode

Setting `skinModes` (main-only, `src/main/skin-modes.js`; not in the generic settings IPC):

```json
{ "mode": "single", "single": "classic", "default": "classic", "zip": "lime", "holding": "frost" }
```

- `single` (default): one skin everywhere, exactly as before: blue tint while the shelf holds items,
  pink tint in zip mode, `tintTarget` respected. `single` is the same skin as `mascot.skin`; the two
  are kept equal.
- `perMode`: `default`, `zip` (scroll down over the mascot) and `holding` (shelf not empty) each have
  their own skin, no two the same, and the tints are off (class `skin-per-mode`). Priority when states
  overlap: zip > holding > default.

Rules live in `src/shared/skin-modes.js` (`window.XENI_SKIN_MODES` in the page):

- `resolveSkin(skinModes, { zipMode, holdingItems }) -> { skinId, tint: 'none' | 'blue' | 'pink' }`
- `validateSkinModes(skinModes, availableSkinIds) -> { ok, value, errors }`; `value` is the repaired
  config. An absent field is filled in (first switch to per mode: Default = `single`, Zip and Holding =
  the first two other available skins), unknown skins, unknown modes and duplicates are errors, and
  fewer than 3 skins cannot do `perMode`.

Main validates every change (`xeni:skin-modes-set`), not only the UI: a rejected one changes nothing and
answers the config in force. On load a skin that is gone or a duplicate is replaced and the fix saved.

IPC (`window.xeni.skinModes`): `get()`, `set(config) -> { ok, value, errors }`, `onChanged(cb)`
(`xeni:skin-modes-get`, `xeni:skin-modes-set`, `xeni:skin-modes-changed`); `window.xeni.skins.get(id?)`
returns any loaded skin (the chosen one without an id).

A change of mode cross-fades the skin in 300 ms inside the mascot's SVG (so it stays vector at every
size); reduced motion swaps instantly. A skin needs nothing new: the blink, glance, yawn and status
light work on any skin that follows section 2.
