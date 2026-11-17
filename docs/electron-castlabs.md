# Electron for Content Security (castLabs)

Xeni runs on castLabs' **Electron for Content Security** (`+wvcus`), a drop-in fork of Electron that
adds the Widevine CDM and Verified Media Path (VMP) signing. Spotify's Web Playback SDK plays
DRM-protected audio, so it only works in a Widevine-capable, VMP-signed Electron. Everything else
behaves like stock Electron 45 (Chromium 156). The proof of concept is `tools/spotify-sdk-spike/`.

Pinned release: **v45.2.1+wvcus** (the newest stable `wvcus` tag when this was written; v46 was
still alpha). It is referenced in three places that must stay equal: `devDependencies.electron`,
`build.electronVersion` (both in `package.json`) and the lockfile.

## Dev setup

1. Python 3 with the EVS client: `pip install castlabs-evs`.
2. An EVS account, logged in once: `python -m castlabs_evs.account reauth` (already done on this machine).
3. `npm install`. This installs the fork from GitHub and its `postinstall`
   (`scripts/ensure-electron.js`) downloads the binary into `node_modules/electron/dist`.
4. `npm run sign:dev`: VMP-signs that binary with your EVS account. **Run it after every
   `npm install`** (a reinstall brings back castLabs' own development signature, which Widevine
   production servers and Spotify may refuse).
5. `npm start` as before.

Without step 4 the app still starts, but DRM playback may be refused.

### Why `npm install` didn't download the binary

Stock Electron's `package.json` has `"postinstall": "node install.js"`, which downloads the
binary. The castLabs package is installed from GitHub, not the npm registry, and its
`package.json` has no scripts at all, so npm never runs `install.js`. `scripts/ensure-electron.js`
(Xeni's own `postinstall`) runs it, only when `dist/` is missing or at another version.
`ELECTRON_SKIP_BINARY_DOWNLOAD=1` skips it. Manual fallback: `node node_modules/electron/install.js`.

## Widevine in code

The CDM is installed on first launch by Chromium's component updater. A window that plays DRM
content should wait for it: `await components.whenReady()` (castLabs' `components` API, from
`electron`) before creating that window. Xeni's main window doesn't use DRM and doesn't wait.
Stock Electron has no `components`, so guard it (`if (components)`) if code must also run there.

## Release build

1. Same Python / `castlabs-evs` / EVS login as above (the build fails with a clear message if
   one is missing; secrets are never printed).
2. `npm run dist` (build helper, then electron-builder). electron-builder downloads
   `electron-v45.2.1+wvcus-win32-x64.zip` from
   `https://github.com/castlabs/electron-releases/releases/download/v` (`build.electronDownload.mirror`).
3. `scripts/vmp-sign.js` (the `afterSign` hook) runs
   `python -m castlabs_evs.vmp -n sign-pkg -H Xeni dist\win-unpacked` and then `verify-pkg`, which
   writes `Xeni.exe.sig` next to the exe. This happens before the ZIP (or an NSIS installer) is made.
4. `npm run check:package` (checks the +wvcus runtime, the `.sig`, fuses, asar integrity, koffi).

**Why `afterSign`, not `afterPack`:** electron-builder flips the fuses and edits the exe's
resources (icon, ASAR integrity) *after* `afterPack`, and any change to the exe invalidates its
VMP signature. `afterSign` runs once the exe is final and still before the targets pack the
folder. On Windows VMP signing must come after code signing: if a certificate is ever added,
electron-builder signs first and the hook follows, so no change is needed. The hook runs even
without a certificate. Don't add anything that edits `Xeni.exe` after it.

## Fuses

castLabs' free EVS signs only binaries with exactly this fuse set (all other fuses at their
default; `LoadBrowserProcessSpecificV8Snapshot` off), which is what `build.electronFuses` already
sets: RunAsNode off, EnableCookieEncryption on, EnableNodeOptionsEnvironmentVariable off,
EnableNodeCliInspectArguments off, EnableEmbeddedAsarIntegrityValidation on, OnlyLoadAppFromAsar
on, GrantFileProtocolExtraPrivileges on. Don't flip another fuse (for example WasmTrapHandlers) or
signing fails with "Binary signature denied". `check:package` reads the fuses with
`@electron/fuses` (the castLabs binary uses the same V1 fuse wire) and checks the set.

## Electron 44 to 45 notes

Breaking changes reviewed against Xeni's main process and preload; **no code change was needed**:
sandboxed preloads lose `events`/`timers`/`url`/`Buffer` (the preload only requires `electron`);
`window.open` children are sandboxed (Xeni denies every `window.open`); permission handler types
(Xeni denies every request); `openAsHidden`, renderer clipboard and the clipboard rework (44;
Xeni's main process already uses the promise-based `clipboard.read()`).
Heads-up for the Spotify backend (`src/main/spotify/auth.js`): `safeStorage.isEncryptionAvailable`,
`encryptString` and `decryptString` are deprecated in 45 and removed in 46; move to
`isAsyncEncryptionAvailable`, `encryptStringAsync` and `decryptStringAsync` before upgrading to 46.
