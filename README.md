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
    |   |                  shelf.js: the shelf's items and temp copies)
    |   |-- preload/       bridge between main and UI
    |   |-- renderer/      pill UI (shelf.js: drops, the dots grid and drag-out;
    |   |                  launcher.js and dotgrid.js: the panel's first island)
    |   |-- shared/        geometry shared by main and the UI
    |   `-- modules/       placeholders for future widgets (empty for now)
    |-- assets/
    |-- .gitignore
    |-- LICENSE
    `-- README.md

## Getting Started

    npm install
    npm start

## Roadmap

- [ ] Pill window
- [ ] Expand/collapse animation
- [ ] Shelf: drop files in
- [ ] Shelf: drag files out
- [ ] Claude Code hooks
- [ ] Installer build

## License

MIT
