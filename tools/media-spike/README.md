# Media spike (F3): XeniMedia helper

A tiny console helper that reads the current Windows media session (System Media Transport
Controls, the panel Spotify, browsers and most players report to) and sends it commands. Xeni
would start it as a child process and talk to it over stdin/stdout. Nothing here is wired into
Xeni yet.

- `XeniMedia.cs`: the whole helper (C# 5, about 400 lines)
- `build.cmd`: builds `XeniMedia.exe` (about 17 KB) by running `scripts/build-helper.js`

## Build

No SDK or packages needed. Windows 10/11 ships .NET Framework 4.8 with its C# compiler
(`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`) and the WinRT metadata
(`%WINDIR%\System32\WinMetadata`). From the repository root:

    npm run build:helper

(`npm run dist` runs it first.) It builds `XeniMedia.exe` and records its SHA-256 and size in
`src/main/generated/media-helper.json` (and `XeniMedia.exe.sha256`), which Xeni checks before
every start of the helper (see `src/main/media.js`). `build.cmd` in this folder does exactly the
same (it runs the same script, from any current folder), so the hash is never left stale. Both
need Node.js.

Requirements at run time: Windows 10 1809 or later (the `Windows.Media.Control` API) with .NET
Framework 4.8 (part of Windows 10 1903+ and Windows 11). Nothing else.

## Run

    XeniMedia.exe

It prints the current state at once, then one line whenever something changes, and reads
commands from stdin. Type a command and press Enter. It exits as soon as stdin closes (Ctrl+Z
then Enter in a console; closing the pipe from a parent process), so it can never outlive Xeni.

## Protocol

UTF-8, one JSON object per line.

### stdout: state (printed only when something changed)

    {"type":"state","sessions":["Spotify.exe"],"session":{"app":"Spotify.exe","title":"Song","artist":"Artist","album":"Album","status":"playing","rate":1,"controls":{"play":false,"pause":true,"toggle":true,"next":true,"previous":true,"seek":true},"start":0,"end":215.4,"position":42.1,"lastUpdated":1790000000000,"artAvailable":true,"art":"C:\\Users\\me\\AppData\\Local\\Temp\\xeni-media\\art-1a2b3c4d5e6f7a8b.png","positionNow":43.2}}

    {"type":"state","sessions":[],"session":null}

- `sessions`: the app ids of all sessions Windows knows about; `session`: the one Windows calls
  current (null when there is none).
- `status`: `closed`, `opened`, `changing`, `stopped`, `playing` or `paused`.
- `controls`: what the player says it accepts right now (`seek` = position changes).
- Times are seconds; `lastUpdated` is the Unix time in ms when the player last reported
  `position`. The position is not polled: while `status` is `playing`, the position now is
  `position + (Date.now() - lastUpdated) / 1000 * rate`, capped at `end`. `positionNow` is that
  value at the moment the line was printed (it is not compared when deciding whether something
  changed).
- `art`: a PNG (at most 2 MB) with the current album art, re-encoded from whatever the player
  sends; null if there is none or it couldn't be read. One file at a time in
  `%TEMP%\xeni-media`, under a new random name (`art-<guid>.png`, created new, never
  overwriting an existing file); the old one is deleted when the track changes, and the last
  one when the helper exits.

### stdin: commands

    {"cmd":"play"}            {"cmd":"pause"}          {"cmd":"toggle"}
    {"cmd":"next"}            {"cmd":"previous"}
    {"cmd":"seek","seconds":90}                         seconds from the start of the track
    {"cmd":"restart"}                                   seek to 0

An optional `"id"` is echoed back.

### stdout: results and errors

    {"type":"result","id":7,"cmd":"next","ok":true}
    {"type":"result","id":8,"cmd":"play","ok":false,"error":"no session"}
    {"type":"result","id":9,"cmd":"seek","ok":false,"error":"seconds missing"}
    {"type":"error","error":"bad json"}

`ok` is the player's own answer (Windows' `Try...Async` result). Other errors: `unknown cmd`,
`timeout` (the player didn't answer within 3 s), `player error`.

### stdout: fatal (then the helper exits)

    {"type":"fatal","error":"TypeLoadException"}

Printed once, right at start, when the Windows media session API can't be used (for example
Windows older than 10 1809); `error` is the exception's type name. The helper then exits with
code 1. Xeni treats that exit like a crash (it retries, then turns media off for the run).

## Behaviour

- Event-driven only: `CurrentSessionChanged`, `SessionsChanged`, and on the current session
  `MediaPropertiesChanged`, `PlaybackInfoChanged`, `TimelinePropertiesChanged`. One player action
  fires several of these; they are read together 40 ms after the first (a one-shot timer, armed
  only by an event), so each action gives one line. No polling loop.
- Session switching: the handlers move to the new current session; a player that closes gives
  `"session":null`; calls into a player that has gone are caught.
- Every call into a player has a 3 s timeout, so a hung player can't block the helper.
- Privacy: it reads the media session and sends commands only. No network, no other windows,
  no files except the temporary album art; nothing is logged.

## Testing it yourself

Open a console in this folder and run `XeniMedia.exe`, then:

1. **Spotify desktop**: play a song. Check the title and artist line. Type `{"cmd":"toggle"}`,
   `{"cmd":"next"}`, `{"cmd":"previous"}`, `{"cmd":"restart"}` and `{"cmd":"seek","seconds":60}`.
   Watch `status` and `position`; whether the seek is honoured shows as `"ok":true` plus a new
   `position`, or `"ok":false` (`controls.seek` tells in advance).
2. **Browser**: play a YouTube video in Chrome or Edge; repeat the same commands. The app id is
   the browser's (e.g. `Chrome`, `MSEdge`).
3. **No session**: close all players: `"session":null`.
4. **Two players**: start Spotify, then a YouTube video. `sessions` lists both; `session` is the
   one Windows calls current (see the results below).
5. **Lifecycle**: press Ctrl+Z, Enter: the helper exits at once and `%TEMP%\xeni-media` is gone.

## Shipping it with Xeni (when F3 is built)

- electron-builder: `"extraResources": [{ "from": "tools/media-spike/XeniMedia.exe", "to": "media/XeniMedia.exe" }]`;
  at run time `path.join(process.resourcesPath, 'media', 'XeniMedia.exe')`.
- Started from main with `child_process.spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })`,
  only while the media feature is in use; Xeni closing its stdin (or quitting) ends it.
- Unsigned: SmartScreen checks files you start from Explorer that came from the internet, not a
  helper an installed app starts, so it should not prompt; the unsigned installer is what
  SmartScreen warns about. Heuristic antivirus may look harder at a small unsigned exe started
  hidden; signing Xeni's build (installer and helper) later removes most of that.
