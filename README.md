# Xeni

Xeni is a lightweight, always-on-top overlay that sits at the top-center of your screen like a notch. Drop files into it, hold them, and drag them out to wherever you need them. Built on a modular widget system, so new features (Claude Code status, media controls, clipboard history, quick notes) plug in without touching the core.

## Features (planned)

- Notch-style pill overlay, top-center, always on top
- File shelf: drop files in, drag them out anywhere
- Claude Code status and permission prompts
- Modular widgets: media controls, clipboard history, quick notes

## Tech Stack

- Electron

## Project Structure

    xeni/
    |-- src/
    |   |-- main/          Electron main process (window, placement, always on top;
    |   |                  shelf.js: the shelf's items and temp copies;
    |   |                  media.js: runs the media helper)
    |   |-- preload/       bridge between main and UI
    |   |-- renderer/      pill UI (shelf.js: drops, the dots grid and drag-out;
    |   |                  launcher.js and dotgrid.js: the panel's first island;
    |   |                  media.js: the media capsule in the notch)
    |   |-- shared/        geometry shared by main and the UI
    |   `-- modules/       placeholders for future widgets (empty for now)
    |-- scripts/           build-helper.js: builds the media helper (npm run build:helper);
    |                      check-package.js: checks an extracted build or ZIP (npm run check:package)
    |-- tools/
    |   `-- media-spike/   XeniMedia.cs, the media helper's source, and its protocol (README)
    |-- assets/
    |-- .gitignore
    |-- LICENSE
    `-- README.md

## Getting Started

    npm install
    npm run build:helper
    npm run build:relay
    npm start

## The media helper

Media controls read the Windows media session through a small helper, `XeniMedia.exe`, built
from `tools/media-spike/XeniMedia.cs` with the C# compiler that ships with Windows 10/11 (.NET
Framework 4.8; no SDK, no packages, no network). Agent hooks also run `XeniRelay.exe`, built
with `npm run build:relay`; its size and SHA-256 metadata are packaged inside `app.asar` too:

- `npm run build:helper` compiles it and also writes its SHA-256 and size to
  `src/main/generated/media-helper.json` (and `XeniMedia.exe.sha256` next to the exe). Both
  outputs are build artifacts and are not committed. `npm run dist` runs it first; the exe is
  packaged as `resources/media/XeniMedia.exe`, the json inside `app.asar`.
- Before every start Xeni checks that the exe is a regular file whose size and SHA-256 match
  the json; if not, media stays off for that run.
- It talks to Xeni only over stdin/stdout (one JSON object per line, see
  `tools/media-spike/README.md`), has no network code, and exits when Xeni closes its stdin.
- Without a successful build:helper, Xeni runs normally with media turned off.

## Windows ZIP

`npm run dist` builds both helpers, creates the Windows x64 ZIP in `dist`, then runs
`check:package`; the command fails if any package check fails. Extract the entire ZIP to a
fixed folder, such as `%USERPROFILE%\Apps\Xeni`, and run `Xeni.exe` there. Keep all extracted
files together. Xeni runs as the signed-in user (`asInvoker`); there is no installer or
uninstaller and administrator rights are not required.

To update, quit Xeni, wait for its media helper to exit, and replace every file in the same
folder from the new ZIP. Settings and saved content stay in `%APPDATA%\Xeni`.

Before deleting or moving the Xeni folder, remove agent profiles in the Agents app, turn off
Start with Windows (even if disabled in Task Manager), then quit Xeni and wait for its media
helper to exit. Removing profiles removes Xeni's hooks from the agent config folders. After a
move, launch Xeni from its new location, reconnect profiles, review Codex hooks with `/hooks`,
and opt in to Start with Windows again if desired. Deleting the extracted folder does not
delete `%APPDATA%\Xeni`; remove that separately only if you want to discard saved data.

The application icon is the mascot on a dark rounded
tile: `build/icon.ico` (16 to 256 px) and `build/icon.png` (1024 px), made by
`npm run make:icon` (`scripts/make-icon.js`, which renders every size separately from the
mascot's SVG, with a pixel-aligned face at 16, 24 and 32 px, and writes a preview sheet to
`%TEMP%\xeni-icon-preview`). `build/` and `scripts/` are used at build time only and never end
up in `app.asar`.

### Start with Windows

Right-click the mascot: **Start with Windows** (above Quit Xeni) has a tick while Windows will
start Xeni when you sign in. It is off by default; enable it only after extracting the ZIP to
the folder you intend to keep. The choice is kept in `%APPDATA%\Xeni\settings.json`.

- It is a normal per-user startup entry: the value `Xeni` under
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, starting the extracted `Xeni.exe` with
  no arguments. Xeni starts quietly: no window takes the focus, no sound, no wake animation.
- The tick shows what Windows will really do. If you disable Xeni in Task Manager > Startup apps
  (or Settings > Apps > Startup), the menu shows it unticked; ticking it turns it on again
  (Electron clears the "disabled" mark Task Manager keeps under
  `...\Explorer\StartupApproved\Run`). A later start of Xeni never re-enables an entry you
  disabled there.
- While running from source (`npm start`) the item is greyed out, so `electron.exe` is never
  registered.
- If you accidentally move the folder, launching Xeni manually from its new location repairs
  the saved startup path while preserving a Task Manager disable. Deleting the folder does
  not remove its startup entry, so turn Start with Windows off first.

Electron validates `resources\app.asar` against its embedded integrity record and only loads
the app from that archive. Xeni checks the media helper before every start and the agent relay
at startup against size and SHA-256 metadata inside `app.asar`. Koffi's native module lives in
`resources\app.asar.unpacked`; `check:package` verifies it against its ASAR integrity hash.

Xeni reads other windows' state to stay on top. For snippet paste, it sends clicks and Ctrl+V
to other apps and uses the clipboard to deliver the snippet text. Agent hooks send event
payloads, including working directory and tool details, to Xeni over authenticated loopback
HTTP; Xeni sends permission decisions back through the relay. Profiles store names and config
folder paths, not credentials or transcripts. Shelf image downloads make network requests to
the image URLs you drop.

Snippet drag-out delivery (`src/main/paste.js` → `src/main/input.js`) leaves the text on the
clipboard, clicks the main-process release point, waits 80 ms, and sends only Ctrl+V after
`focus.js` confirms the foreground window is outside Xeni. It rejects Xeni window bounds,
serializes delivery and allows at most one run per 500 ms. No delivery IPC accepts text or
coordinates for pasting into other apps. `input.js` binds `GetAsyncKeyState`, `SendInput`,
`GetCursorPos`, `WindowFromPoint`, `GetAncestor`, `GetClassNameW`, `IsWindowEnabled`,
`IsWindowVisible`, `GetWindowLongW`, `GetGUIThreadInfo`, and `GetClipboardSequenceNumber`
from System32 user32.dll. `focus.js` binds `GetForegroundWindow`, `IsWindow`,
`IsWindowVisible`, `IsIconic`, `SetForegroundWindow`, `GetWindowThreadProcessId`,
`OpenProcess`, `GetProcessTimes`, and `CloseHandle` for exact window/process identity.
`pasteSettings.js` binds `QueryFullProcessImageNameW`, `GetWindowThreadProcessId`, `OpenProcess`
and `CloseHandle` to enforce the never-paste list by full executable path. It uses limited
query rights and always closes process handles.
The [snippet paste settings](docs/snippet-paste.md) default to **Paste into any app** with an
empty **Never paste into** list. Turning the switch off restores strict editable-control
verification. Blocks always win; the old trusted-app data is deleted on migration, never
converted into blocks. Other identity, focus, modifier and clipboard safeguards remain.
Electron screen conversion handles DIP release
points and mixed-DPI virtual desktop bounds. Elevated targets may reject injection; the
clipboard remains available for manual paste. Successful paste restores the previous clipboard
after a short delay unless another application changed it.

Only an active snippet prompt from an external drop may request one focus click, using its
one-shot main-process token and a validated field rectangle inside Xeni. Ordinary Electron
focus is tried first; if the foreground HWND is still elsewhere, `input.js` sends one left
click inside Xeni and restores the cursor, with no keys. This reuses `SendInput` and
`GetCursorPos`; no native functions are added. Input queues are not attached because
`SetForegroundWindow` with shared queues can block on another application. The prompt keeps
its "Click to type" fallback. Enter/Esc releases keyboard focus before answering the flow;
Enter's existing delivery then clicks the captured release point and pastes. Zip is unchanged.

`npm run check:package` checks `dist\win-unpacked` and all `Xeni*.zip` files in `dist`: layout,
fuses, embedded ASAR integrity, the `asInvoker` manifest, both helper hashes, unpacked Koffi,
source contents and inventory, and unexpected files throughout the distribution. It never
launches Xeni or changes startup registration. ZIP checks extract to a temporary folder and
remove it afterward. To check only an extracted folder, use
`npm run check:package -- dist\win-unpacked`; explicit ZIP paths are supported too.
There are no `--installed` or `--tamper` modes.

Run the agent checks without launching Xeni with `node tools/agent-hub-selftest.js` and
`node tools/codex-adapter-selftest.js`. `npm run make:icon` regenerates the build icons.

## Roadmap

- [ ] Pill window
- [ ] Expand/collapse animation
- [ ] Shelf: drop files in
- [ ] Shelf: drag files out
- [ ] Claude Code hooks
- [ ] Windows ZIP release

## License

MIT
