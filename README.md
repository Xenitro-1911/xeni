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
    |-- scripts/           build-helper.js: builds the media helper (npm run build:helper)
    |-- tools/
    |   `-- media-spike/   XeniMedia.cs, the media helper's source, and its protocol (README)
    |-- assets/
    |-- .gitignore
    |-- LICENSE
    `-- README.md

## Getting Started

    npm install
    npm run build:helper
    npm start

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

## Roadmap

- [ ] Pill window
- [ ] Expand/collapse animation
- [ ] Shelf: drop files in
- [ ] Shelf: drag files out
- [ ] Claude Code hooks
- [ ] Installer build

## License

MIT
