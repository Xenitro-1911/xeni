# Snippet paste

Settings > Snippets has a **Paste into any app** switch, enabled by default, and a **Never paste into** list that starts empty. There is no trusted-app list and no app is seeded automatically.

When `pasteAnywhere` is true, a custom Electron/terminal control does not need a native editable-class match. When false, the original strict rule applies: only verified writable Edit/RichEdit controls can receive automatic paste. Known disabled, hidden, read-only and password controls remain guarded in either mode. A blocked executable always receives clipboard-only delivery, including when its control is verified editable.

Target executables are identified from the actual window's PID, opened with `PROCESS_QUERY_LIMITED_INFORMATION` (`0x1000`), and queried for their full image path. Paths resolve through `fs.realpathSync.native`, including short 8.3 names and junctions, before Windows normalization and case-insensitive comparison. No title or filename-only matching is used. Child windows in another process must resolve to the same executable as the captured root window; both identities are rechecked. If the executable cannot be read, copy only: the blocklist cannot safely be enforced for an unknown app.

All other safeguards remain: exact captured HWND, PID/thread/process creation identity and drop point; held modifiers; clipboard sequence and restorable previous clipboard; screen bounds; serialized delivery, 500 ms throttling and the 10,000-character limit. Windows still blocks injection into higher-integrity targets. The backend never elevates Xeni, attaches input queues, appends Enter or adds a newline. It pastes the text exactly as stored after existing snippet-input substitution.

A custom control in anywhere mode may focus a verified descendant HWND of the captured control (Chromium), provided it belongs to the same root and executable and is not blocked. Focus and identities are rechecked after inspecting the child. Strict mode retains exact focused-control equality. The foreground is checked after the deliberate target click, not compared for equality with drop-time foreground: Xeni can briefly own it for a snippet prompt. A change to an unrelated external window after that click still prevents paste.

## Storage and migration

The existing settings store owns private keys `snippets.pasteAnywhere` (boolean, default true) and `snippets.blockedPasteApps` (`[{path,name}]`, default empty). Names are derived from selected executable basenames; suggestion labels are friendly app names. Generic settings IPC cannot write the list. Saves use the existing atomic/debounced store and quit flushing.

On the first startup with old data, `snippets.pasteApps` and `snippets.pasteAppsSeeded` are dropped from the schema and immediately saved out of settings.json. Their contents are never converted into blocks. Existing new settings and unrelated recognized settings are retained. No seed flag or app-default discovery remains.

The blocklist is limited to 20 entries and 48 KiB. Paths must be absolute local drive paths, at most 1024 characters, end in `.exe`, resolve to an existing regular file, and not resolve to UNC/network locations. Device namespaces, alternate streams, malformed/trailing characters and canonical duplicates are rejected. Entries are revalidated at startup and matching. Removal by stored path works after uninstall.

## Renderer contract

All methods return promises under `window.xeni.snippets`. Main checks every argument, arity, the sender's main frame and the local Xeni entry page. No IPC accepts a target HWND/PID, paste point or snippet text for injection.

| Method | Response |
| --- | --- |
| `getPasteSettings()` | `{anywhere:boolean,blocked:[{path,name}]}` |
| `setPasteAnywhere(bool)` | `{ok:boolean,anywhere:boolean}`; reports the actual value after validation/storage |
| `pickAndAddBlockedApp()` | `{ok:boolean,list?,error?}`; parented single-file picker filtered to `.exe`, then full main-process validation |
| `addBlockedApp(path)` | `{ok:boolean,list?,error?}` |
| `removeBlockedApp(path)` | `{ok:boolean,list?}` |
| `getSuggestedBlockedApps()` | `[{name,path}]`; installed known password managers not already blocked |

The old five paste-app methods and IPC handlers are removed. Successful list mutations return the updated list. Cancellation changes nothing; only one picker can run at a time, and its caller is revalidated when it closes. Errors remain `INVALID_PATH`, `NOT_FOUND`, `NOT_FILE`, `DUPLICATE`, `LIMIT`, `STORE`, `BUSY`, `PICKER`, `INVALID_REQUEST`, `UNAVAILABLE`, `CANCELLED`.

Suggestions check known install paths for 1Password, Bitwarden, KeePass and KeePassXC under LOCALAPPDATA, ProgramFiles and ProgramFiles(x86). They are offered only when the actual executable exists, and are never added automatically. 1Password uses `1Password\app\8\1Password.exe`; Bitwarden uses `Programs\Bitwarden\Bitwarden.exe` or `Bitwarden\Bitwarden.exe`; KeePass uses `KeePass Password Safe 2\KeePass.exe` or `KeePass Password Safe\KeePass.exe`; KeePassXC uses `KeePassXC\KeePassXC.exe`. Custom and portable installs can be picked manually. No process or shell command is launched for discovery.

## Feedback and temporary diagnosis

Each fallback reports the first real refusal: a held modifier, changed target, blocked native input, unreadable app, explicit block, unverifiable text box in strict mode, failed focus or clipboard preparation. Every toast includes **The snippet is copied: press Ctrl+V.** A blocked app gets **Paste blocked for <app>. Press Ctrl+V yourself.** and the explanation that it is on the never-paste list. No toast claims the snippet remains copied after a concurrent user copy.

Every temporary diagnostic line starts `TEMP-DIAG` and goes only to the terminal. It records target/control HWNDs and PIDs, normalized/canonical executable paths and blocklist comparisons, the active anywhere flag, held modifiers, drop/current foreground and whether it is Xeni, target elevation (or unknown), clipboard sequence/preparation results and the return count/Win32 last error of each SendInput including cleanup/restore. Snippet text and clipboard contents are never logged. A zero last error cannot establish that UIPI did not block input.

The suspected VS Code refusal was exact focused-HWND equality: Chromium may focus a child instead of the HWND under the drop point. The previous stored Code.exe path matched correctly. Verified descendant focus and same-executable multi-process targets are supported in anywhere mode, but only a real manual run's first failing diagnostic can confirm the actual cause. Clipboard snapshot failures, held modifiers and Windows input blocking can still cause clipboard-only delivery.

## Native API audit

`src/main/pasteSettings.js`: user32 `GetWindowThreadProcessId`; kernel32 `OpenProcess`, `QueryFullProcessImageNameW`, `CloseHandle`. Image queries use Win32 path flags zero and limited non-inheritable rights; process handles close in finally. Temporary elevation diagnosis also uses advapi32 `OpenProcessToken` with TOKEN_QUERY and `GetTokenInformation` with TokenElevation; token handles are also closed. It does not read process memory or inject input.

`input.js` retains user32 `GetAsyncKeyState`, `SendInput`, `GetCursorPos`, `WindowFromPoint`, `GetAncestor`, `GetClassNameW`, `IsWindowEnabled`, `IsWindowVisible`, `GetWindowLongW`, `GetGUIThreadInfo`, `GetClipboardSequenceNumber`. Temporary diagnostics bind user32 `GetForegroundWindow` and kernel32 `SetLastError`/`GetLastError` around native input calls. No helper or runtime dependency is added. The package checker has no native-function allowlist to extend; README's native inventory is updated.

Microsoft references: [image path query](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-queryfullprocessimagenamew), [GUI focus information](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getguithreadinfo), [SendInput and UIPI](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-sendinput). Known install locations vary by installer and version; suggestions only expose files verified locally.

Run without Electron: `node --test tests/paste-settings.test.js`, `node tests/snippet-paste.test.js`, `node tests/snippet-flow.test.js`, `node tests/snippet-prompt-focus.test.js`. Tests cover switch modes, blocks, normalization, validation, migration, IPC guards, Chromium focus, diagnostics and retained safeguards. Windows focus, elevation and real application delivery need manual testing.
