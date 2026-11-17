# Xeni

Xeni is a lightweight, always-on-top overlay that sits at the top-center of your screen like a notch. Drop files into it, hold them, and drag them out to wherever you need them. Built on a modular widget system, so new features (Claude Code status, media controls, clipboard history, quick notes) plug in without touching the core.

## Features (planned)

- Notch-style pill overlay, top-center, always on top
- File shelf: drop files in, drag them out anywhere
- Claude Code status and permission prompts
- Modular widgets: media controls, clipboard history, quick notes

## Tech Stack

- Electron for Content Security (castLabs `+wvcus` build of Electron 45, for Widevine / Spotify's Web Playback SDK); see [docs/electron-castlabs.md](docs/electron-castlabs.md)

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
    |                      check-package.js: checks a build or the install (npm run check:package)
    |-- tools/
    |   `-- media-spike/   XeniMedia.cs, the media helper's source, and its protocol (README)
    |-- assets/
    |-- .gitignore
    |-- LICENSE
    `-- README.md

## Getting Started

    npm install
    npm run sign:dev
    npm run build:helper
    npm start

`npm install` also downloads the Electron binary (the castLabs package doesn't do it itself). `npm run sign:dev`
VMP-signs it with castLabs EVS and must be run after every `npm install` (it needs Python,
`pip install castlabs-evs` and an EVS login). Release builds sign by themselves. See
[docs/electron-castlabs.md](docs/electron-castlabs.md).

## The media helper

Media controls read the Windows media session through a small helper, `XeniMedia.exe`, built
from `tools/media-spike/XeniMedia.cs` with the C# compiler that ships with Windows 10/11 (.NET
Framework 4.8; no SDK, no packages, no network). It is the only child process Xeni starts:

- `npm run build:helper` compiles it and also writes its SHA-256 and size to
  `src/main/generated/media-helper.json` (and `XeniMedia.exe.sha256` next to the exe). Both
  outputs are build artifacts and are not committed. `npm run dist` runs it first; the exe is
  packaged as `resources/media/XeniMedia.exe`, the json inside `app.asar`.
- Before every start Xeni checks that the exe is a regular file whose size and SHA-256 match
  the json; if not, media stays off for that run.
- It talks to Xeni only over stdin/stdout (one JSON object per line, see
  `tools/media-spike/README.md`), has no network code, and exits when Xeni closes its stdin.
- Without a successful build:helper, Xeni runs normally with media turned off.

## Installer (per machine)

`npm run dist` builds `dist\Xeni Setup <version>.exe`, an NSIS installer that installs for all
users into `C:\Program Files\Xeni` (it asks for admin rights once; the folder can't be changed,
so Xeni never ends up in a folder a standard user can write). Xeni itself always runs as the
signed-in user (`asInvoker`), never elevated. The installer adds a Start menu shortcut named
Xeni and no desktop shortcut; the uninstaller keeps your data in `%APPDATA%\Xeni`.

The icon (exe, installer, uninstaller, Start menu shortcut) is the mascot on a dark rounded
tile: `build/icon.ico` (16 to 256 px) and `build/icon.png` (1024 px), made by
`npm run make:icon` (`scripts/make-icon.js`, which renders every size separately from the
mascot's SVG, with a pixel-aligned face at 16, 24 and 32 px, and writes a preview sheet to
`%TEMP%\xeni-icon-preview`). `build/` and `scripts/` are used at build time only and never end
up in `app.asar`.

### Start with Windows

Right-click the mascot: **Start with Windows** (above Quit Xeni) has a tick while Windows will
start Xeni when you sign in. It is on by default: the first time the installed Xeni runs, it
registers itself for your user. After that your choice wins: updates and reinstalls never turn
it back on once you turned it off. The choice is kept in `%APPDATA%\Xeni\settings.json`.

- It is a normal per-user startup entry: the value `Xeni` under
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, starting the installed `Xeni.exe` with
  no arguments. Xeni starts quietly: no window takes the focus, no sound, no wake animation.
- The tick shows what Windows will really do. If you disable Xeni in Task Manager > Startup apps
  (or Settings > Apps > Startup), the menu shows it unticked; ticking it turns it on again
  (Electron clears the "disabled" mark Task Manager keeps under
  `...\Explorer\StartupApproved\Run`). A later start of Xeni never re-enables an entry you
  disabled there.
- While running from source (`npm start`) the item is greyed out, so `electron.exe` is never
  registered.
- Uninstalling removes the `Xeni` startup entry (and its Task Manager state) for the user who
  runs the uninstaller; an update doesn't. Other users' entries can't be removed from there; a
  leftover entry points at the removed `Xeni.exe` and does nothing when they sign in (they can
  delete it in Task Manager > Startup apps).

Everything Xeni trusts lives in the install folder and is checked: `resources\app.asar` (Electron
refuses a modified one: embedded asar integrity, and the app is only loaded from it), the media
helper `resources\media\XeniMedia.exe` (its SHA-256, recorded inside `app.asar`, is checked before
every start) and koffi's native module (`resources\app.asar.unpacked`).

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

`npm run check:package` checks a build: layout, fuses, the asar integrity record, the
`asInvoker` manifest, the helper's hash and what `app.asar` contains (`dist\win-unpacked` by
default, or a folder you pass; no icon or other `build/` file may be in it). It also checks the
build config: the icons are set and exist, no desktop shortcut, the Start menu shortcut, and the
uninstall step for the startup entry (`build/installer.nsh`). After installing, run it from a
normal (not elevated) terminal as `npm run check:package -- --installed` to also check that the
install folder is read-only for standard users and registered for the machine, and that there is
a Start menu shortcut but no desktop shortcut. Add `--tamper` (with Xeni closed) to run the
tamper tests on copies in `%TEMP%`: a modified `app.asar` must stop Xeni from starting, and a
modified `XeniMedia.exe` must be refused. They need no admin rights.

## Roadmap

- [ ] Pill window
- [ ] Expand/collapse animation
- [ ] Shelf: drop files in
- [ ] Shelf: drag files out
- [ ] Claude Code hooks
- [ ] Installer build

## License

MIT
