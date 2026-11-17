# Spotify backend

## Setup

1. Create a Web API app in the [Spotify developer dashboard](https://developer.spotify.com/dashboard). Add development test users in its access settings. New development apps require a Premium app owner and allow at most five users. July 2026 increased the app limit to 25 per developer; development apps share account quota buckets.
2. Register exactly `http://127.0.0.1:53682/callback` as the redirect URI. Port 53682 must be free during login.
3. Replace `YOUR_SPOTIFY_CLIENT_ID` in `src/main/spotify/config.js` with the public client ID. There is no client secret. Login uses the default browser, PKCE S256, random state, and a loopback-only callback listener that closes after the callback or two minutes.
4. Use the castLabs Electron build with Widevine supplied by the separate runtime update. Stock Electron continues to support browser login and remote controls, but the built-in player reports `PLAYER_UNAVAILABLE`. No package/runtime changes are part of this backend change.
5. Test manually in Xeni. Tokens, granted scopes, and the last-used device ID are encrypted by Electron safeStorage in `userData/spotify-tokens.bin`; unavailable encryption fails closed. Logout deletes that file, cancels login, stops polling and clears caches. The UI never receives tokens; only the isolated SDK window receives the current access token through validated IPC. Tokens are never logged.

The authorization request includes `user-read-recently-played`, `streaming`, `user-read-email` and `user-read-private` alongside the existing scopes. An old token file without all required granted scopes is removed at startup and status becomes `{state:'loggedOut',message:'Spotify needs a new permission. Log in again.'}`. One new login records the actual granted scopes; refresh responses that omit scope preserve the existing grant, so the permission migration does not repeat after a successful login. Refusing a required permission keeps the integration logged out. Select Web Playback SDK in the Spotify dashboard app configuration as well as Web API.

After token exchange (and when restoring saved tokens), Xeni calls `GET /me` for the display name. Missing `product` means the subscription is unknown and login continues as `ready`; it does not prove the account has Premium. Only an explicit `product: "free"` deletes tokens and reports `notPremium` at login. New development apps can therefore log in even though Spotify no longer returns `product`.

The first `PREMIUM` error from a control call sets a session flag and pushes `notPremium` through `onStatus`, retaining the name and encrypted tokens. Further controls return `PREMIUM` without repeated status events; polling stops. Logout still deletes tokens. A new login or restored session starts with a fresh flag. Spotify remains responsible for enforcing Premium requirements on its playback endpoints.

Browser authentication works without the Spotify desktop application. Remote Web API controls use an available Spotify Connect device. The optional lazy built-in SDK player makes this laptop a Connect device named **Xeni**, appearing in the real Spotify device list as **Computer**. No device/window is created at Xeni startup.

## Renderer contract

All methods are under `window.xeni.spotify`. Invoke methods return promises. Subscribe first, then call the corresponding getter to obtain initial state. `onStatus(cb)` and `onPlayback(cb)` pass data only and return an unsubscribe function. IPC accepts only Xeni's main frame; all arguments are checked in main.

| Method | Result / arguments |
| --- | --- |
| `getStatus()`, `onStatus(cb)` | `{state:'loggedOut'|'loggingIn'|'ready'|'notPremium'|'error', name?, message?}` |
| `login()`, `logout()` | Resolve the resulting status; repeated pending login calls share the same attempt. |
| `getPlayback()`, `onPlayback(cb)` | `{isPlaying,progressMs,durationMs,title,artists:[string],albumName,artUrl,uri,shuffle,repeat:'off'|'context'|'track',liked,device:{id,name,type,volumePercent,canVolume}\|null,context:{uri,type}\|null,ts}` |
| `control(cmd,arg,options?)` | `{ok:boolean,code?:'NO_DEVICE'|'PREMIUM'|'RATE'|'AUTH'|'NET'|'EMPTY'|'RESTRICTED'}` |
| `getDevices()` | `[{id,name,type,isActive,volumePercent}]`; device ID and volume may be null. |
| `getQueue()` | `{current:track\|null,queue:[track]}` |
| `getPlaylists(offset=0)` | `{items:[{id,uri,name,artUrl,trackCount,isLikedSongs?}],next:boolean}` |
| `getPlaylistTracks(id,offset=0)` | `{items:[track],next:boolean,note?:'RESTRICTED'}` |
| `setActive(bool)` | Set true while Spotify pages are open **or the notch shows Spotify**; false otherwise. Resolves undefined. |
| `onPlayerState(cb)` | Pushes `{state:'idle'|'starting'|'ready'|'error',code?,message?}`; returns an unsubscribe function. Subscribe before reading the setting. |
| `getPlayerEnabled()` | Boolean; also pushes the current player state for initial UI hydration. |
| `setPlayerEnabled(bool)` | `{ok,enabled}`; invalid arguments/storage failures leave the actual value unchanged. Disabling disconnects and destroys any player. |

`track` is `{uri,title,artists:[string],artUrl,durationMs}`. Only non-local music tracks are returned; null, unavailable and non-track entries are skipped. Art URLs are restricted to HTTPS `i.scdn.co`; missing art is an empty string. No device/current track yields an empty playback snapshot. `ts` is the local Unix timestamp in milliseconds. Interpolate in renderer with `Math.min(durationMs, progressMs + (isPlaying ? Math.max(0, Date.now() - ts) : 0))`. Getters also interpolate cached progress without a network request when a track is cached.

Commands: `play`, `pause`, `next`, `previous` take no argument; `seek` takes integer milliseconds; `volume` an integer 0–100; `shuffle` and `like` booleans; `repeat` takes `off|context|track`; `addToQueue` takes a track URI; `transfer` takes a device ID; `playContext` takes an album/artist/playlist URI as its second argument and optional `{shuffle?:bool,offsetUri?:trackUri}` as its third argument. Offset is supported for albums/playlists only. `like` targets the current cached track. Commands are serialized; each successful command triggers an immediate playback read. A failed follow-up read does not falsely report the command itself failed.

Pages contain up to 50 API entries (filtered results can contain fewer). Advance offsets by 50, not by the filtered array length. The first playlist page additionally prepends synthetic Liked Songs, `id: 'liked'`, `uri: 'spotify:collection:tracks'`; one saved-tracks request obtains its total count. Use `getPlaylistTracks('liked',offset)` to read it. Unknown playlist counts are zero.

`control('playContext', 'spotify:collection:tracks', {shuffle?:bool,offsetUri?:trackUri})` reads the first 50 saved entries and starts playback with their valid track URIs using `PUT /me/player/play` with `{uris:[...]}`. The synthetic URI is recognized locally and is never sent as `context_uri`. The legacy empty URI and `liked` ID are also accepted. An explicit shuffle option is applied through the standard shuffle endpoint after playback starts, including `false`; omission keeps Spotify's current shuffle setting. Empty/no valid saved tracks returns `EMPTY`. If `offsetUri` belongs to this first page, the list rotates to start there; an offset outside it returns `RESTRICTED` without starting playback. No later pages are fetched for this operation.

Playlist contents remain restricted to playlists the user owns or collaborates on. A playlist-items 403 resolves to `{items:[],next:false,note:'RESTRICTED'}` and is cached like other pages. This does not change account status or delete tokens. Saved-track read failures still reject normally.

Read failures reject with a sanitized message equal to one of the original five codes, except the restricted playlist result above. Invalid command arguments return `NET`; invalid read/setActive arguments reject `NET`. A Spotify 403 maps to `PREMIUM` but can also mean insufficient scope; controls surface the Premium message without deleting tokens. Rejected/expired authorization clears tokens and reports `error`. Transient network/rate failures leave the login intact. A 429 establishes a host-wide cooldown using Retry-After (30 seconds if absent); calls during cooldown reject `RATE`, with no automatic replay of commands. A 401 refreshes once and retries once. Tokens refresh on demand 60 seconds before expiry, including during polling; no idle refresh timer runs.

Polling runs only when the native Xeni window is visible, and pauses during lock/suspend. It uses one timeout, 3 seconds with setActive(true), 10 seconds otherwise, and no progress timer. Startup restoration also uses this timeout when reconnecting an offline profile. Show/resume causes an immediate read unless a retry cooldown is pending; hide/logout/quit cancels the timeout. UI code should update setActive when the Spotify page/notch content changes. Explicit reads and commands can still request data while hidden. Playlist pages cache for 60 seconds and queue for 10 seconds; only explicit getters fetch these, with concurrent reads deduplicated. Commands/track changes invalidate the queue, and likes invalidate saved-track pages. Caches are memory-only and bounded.

## Smart playback

Call `window.xeni.spotify.control('smartPlay')` without arguments. It returns `{ok,code?,deviceName?}` through the existing narrow control wrapper; no new renderer privilege is exposed.

1. Read `GET /me/player`. When an active device is already playing, leave it playing. When paused, resume it explicitly with `device_id`. If the active device has neither an item nor a context, seed it from recent history instead of attempting an empty resume.
2. With no active device, read `/me/player/devices`, excluding restricted or invalid devices. Prefer the last-used ID when still online, then the first non-computer, then the first available computer. Transfer with `{device_ids:[id],play:true}`. Wait briefly for Connect to report the target, reading playback once or twice. If the target still is not playing, start recent history on that explicit device.
3. Only if Spotify's real device response is explicitly `{devices:[]}`, call the registered lazy player's `ensureDevice()`, validate its returned ID, then recheck the device list before transferring. Unknown/malformed device lists never authorize creation. Existing but restricted devices return `NO_DEVICE`. Disabled built-in playback maps to `NO_DEVICE` in smartPlay; missing castLabs/Widevine reports `PLAYER_UNAVAILABLE`. SDK errors use the player codes below.

Recent history is fetched on demand with `GET /me/player/recently-played?limit=1`. Start the most recent item's playlist, album or artist context when valid; otherwise send its track URI as `{uris:[uri]}`. History is for music tracks, not podcast episodes. Empty or unusable history returns `EMPTY`; API authorization, rate and network errors retain their normal codes. Transfers and starts use current documented Player parameters. Spotify does not guarantee execution order across Player endpoints, so real device timing still needs manual testing.

Whenever a playback read or device listing reports an active device, remember its ID. As agreed for this task's file scope, this preference lives alongside the encrypted Spotify data instead of adding a private key to the shared settings module. It survives token refresh/app restart and is removed by logout. No shared settings-store file was changed.

Smart playback is serialized with other controls. A logout/session change cancels subsequent steps of an in-flight smart command. Successful commands still trigger an immediate playback refresh. It never launches the Spotify desktop app.

## Main-process local player hook

`require('./spotify').registerLocalPlayer(adapter)` accepts `{ensureDevice(): Promise<string>|string, dispose(): Promise<void>|void}`. It returns an async unregister/dispose function. Only one adapter may be registered; malformed or duplicate registration throws. The built-in adapter is registered during main-process setup, without creating a window/server or initializing Widevine. It is re-registered after logout on the next login. No renderer can register an adapter or request an SDK token directly.

## Built-in player and device rule

**Hard rule:** automatic ensure/start and any automatic transfer to the built-in player are refused while any other Spotify device is online or active. Device presence counts even when paused or restricted. Only an empty real device list authorizes automatic creation. The adapter checks before Widevine initialization, again afterward and after readiness; the service rechecks immediately before a local transfer. A remembered Xeni device is excluded from automatic selection when another device is online. These checks fail closed on API errors or malformed responses. Spotify offers no atomic device-list/transfer operation, so the guard uses fresh API observations at each boundary.

The sole user-directed exception is selecting **This PC (Xeni)** in the device picker: call `control('transfer','xeni-local')`. This explicitly enables creation/transfer even with another device online. A transfer to a real existing Xeni device ID is also the explicit picker action. `getDevices()` itself is unchanged: it returns only Spotify's real list and never fabricates an offline Xeni entry. The UI may offer its own This PC row using the sentinel above. The built-in setting still applies to explicit selection; it cannot override `PLAYER_DISABLED`.

`builtInPlayer` defaults true and is saved as encrypted JSON in `userData/spotify-preferences.bin`, separately from credentials so logout/re-login does not reset the user's choice. No shared settings-store change is required. Unavailable safeStorage prevents setting persistence. No idle process/window is created merely by enabling the setting.

On first eligible ensure, `localPlayer.js` awaits `components.whenReady()`, starts an ephemeral loopback-only HTTP server on `127.0.0.1` with a random port and random page path, and creates a hidden sandboxed BrowserWindow using `persist:xeni-spotify-player`. It has context isolation, no Node integration, no DevTools, no background throttling, and denies navigation/new windows and every permission request/check. The same file runs a small Electron-only preload branch inside that window; no code is imported from the spike or the UI renderer.

The local page has no inline script/eval, a strict CSP and no token endpoint. It loads only its own bootstrap and Spotify's SDK script. The SDK's getOAuthToken callback invokes main from the exact owned webContents/main frame and expected local URL; auth automatically refreshes when fewer than 60 seconds remain. Tokens go only to that isolated page, not the Xeni UI, HTTP server or logs. SDK error messages are replaced by fixed safe messages before reaching the UI.

The current SDK bootstrap and embedded bundle were read directly on 2026-11-17: `https://sdk.scdn.co/spotify-player.js` creates `https://sdk.scdn.co/embedded/index.html`; its embedded bundle uses Spotify API/resolver/streaming endpoints including `api.spotify.com`, `api-partner.spotify.com`, `apresolve.spotify.com`, `spclient.wg.spotify.com`, and `seektables.scdn.co`. The CSP limits script/frame loading to sdk.scdn.co and network/media to Spotify services and CDN families (`*.spotify.com`, `*.scdn.co`, `*.spotifycdn.com`, with WSS for Spotify Connect and blob media/workers). The dedicated session additionally blocks requests outside those families and the two exact local routes. CDN/region behavior can still require manual validation; no arbitrary HTTP(S), unsafe-inline, or unsafe-eval allowance is used.

### State, errors and cleanup

- `initialization_error` -> `PLAYER_INIT`, `authentication_error` -> `PLAYER_AUTH`, `account_error` -> `PLAYER_ACCOUNT` (Premium), `playback_error`/autoplay failure -> `PLAYER_PLAYBACK`.
- Init/auth/account failures disconnect and destroy the window/server. Playback errors push an error state. Ready has a 30-second timeout. Missing components -> `PLAYER_UNAVAILABLE`; disabled setting -> `PLAYER_DISABLED` (smartPlay translates this to `NO_DEVICE`). The usual control codes remain available alongside these new player codes.
- Paused/stopped or unused-ready playback starts one 10-minute cleanup timer; repeat state events do not extend it, and playing clears it. Playback observed on another active device disposes the player immediately after it was active locally. SDK transition events trigger a one-shot Web API read to detect transfer-away even if the Xeni panel is hidden; normal visibility polling rules remain unchanged.
- Logout, expired authorization, disabling, window close and app quit dispose the player. Disconnect is requested first, with a bounded 250 ms acknowledgement wait before forced destruction. App quit waits for cleanup and then resumes. The HTTP server and player IPC listeners/handler are removed.
- A renderer crash while Xeni is active restarts the player once. Recovery waits briefly for a stale local device to disappear, refuses other online devices, reconnects and delegates resumption to guarded smartPlay. A second crash reports `PLAYER_INIT`; logout/disable/quit cancels pending recovery.

### Manual validation and metrics

Use Premium and the castLabs runtime; log in once for the added scopes. Test automatic creation with **no other device listed**, explicit This PC selection while a phone is online, normal remote controls on stock Electron, pause/idle cleanup, logout and disable. Confirm audibility manually. The built-in player may appear in the Windows media session and Xeni notch capsule; this is accepted without attempting to hide or suppress it.

Set `XENI_PLAYER_METRICS=1` in the launching environment to print `app.getAppMetrics()` snapshots at ready, after 30 seconds of continuous playback and after destruction. Output includes per-process PID/type, working-set/private memory in KiB and CPU percentage, with no tokens. Without that variable no metrics are printed. Process teardown is asynchronous, so a just-destroyed renderer can briefly remain in the final snapshot.

Spotify does not officially support Electron for this SDK; the [documented supported environments](https://developer.spotify.com/documentation/web-playback-sdk) are browsers. castLabs/Widevine is an integration dependency, not a Spotify support guarantee. Spotify's [SDK reference and platform terms](https://developer.spotify.com/documentation/web-playback-sdk/reference) restrict commercial streaming integrations; obtain Spotify's approval before treating this as a commercial streaming feature.

## Startup pickup

With a valid scoped token file, visible startup begins the first `GET /me/player` immediately, in parallel with profile restoration, rather than waiting for a panel/page or setActive call. On a healthy connection this starts well inside about two seconds; token refresh and network latency still determine when the result arrives. The result is published after the profile allows the session. Hidden startup defers playback requests until Xeni is visible.

Network errors during profile restore or initial playback pickup retain tokens and retry after 2, 4, 8, 16, 30 seconds, then every 30 seconds until a playback read succeeds. HTTP 204/no active device is a successful read, not a network failure. On success, resume adaptive 3/10-second polling. Retry-After establishes a host-wide cooldown and the scheduler waits for it; it never automatically replays commands. Hidden/locked/suspended windows stop the timer while preserving the pending cooldown. Requests are not duplicated while a polling tick is in flight. Startup pickup reads state only and does not start music.

## Verified API changes and limitations (2026-11-17)

- [February migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide): `/playlists/{id}/items` replaces `/tracks`; contents are available only for owned/collaborative playlists. Other playlist metadata can still be listed; denied contents return an empty page with `note:'RESTRICTED'`. No deprecated endpoint fallback is attempted. Development mode requires a Premium app owner and limits new apps to five allowlisted test users; if the owner's Premium lapses, the app stops working until the subscription resumes.
- [Library save](https://developer.spotify.com/documentation/web-api/reference/save-library-items), [remove](https://developer.spotify.com/documentation/web-api/reference/remove-library-items), and [contains](https://developer.spotify.com/documentation/web-api/reference/check-library-contains): use `/me/library` and `/me/library/contains` with URI query parameters. Liked Songs reading still uses `GET /me/tracks`.
- [Profile reference](https://developer.spotify.com/documentation/web-api/reference/get-current-users-profile) marks product deprecated; the migration guide explicitly removes it for new development apps. Missing product now permits login with unknown subscription status; playback enforcement occurs through Spotify's control responses.
- [Playback start](https://developer.spotify.com/documentation/web-api/reference/start-a-users-playback), [queue](https://developer.spotify.com/documentation/web-api/reference/get-queue), and the Player references document the commands used here. Plain shuffle is a boolean; no Smart Shuffle control is exposed or implemented. Spotify does not guarantee ordering across Player endpoints, even though Xeni awaits each request.
- [July changelog](https://developer.spotify.com/documentation/web-api/references/changes/july-2026) updates app limits and quota handling. No search, recommendations, public playlist contents, or unsupported new-app endpoint workarounds are included. SDK streaming is isolated in the optional built-in player described above.
- [Recently played reference](https://developer.spotify.com/documentation/web-api/reference/get-recently-played) documents `limit=1`, track/context history and the `user-read-recently-played` scope. The [development-mode endpoint list](https://developer.spotify.com/documentation/web-api/references/changes/february-2026) retains this endpoint; no new-app workaround is needed. [Transfer Playback](https://developer.spotify.com/documentation/web-api/reference/transfer-a-users-playback) documents the single device ID and `play:true` body; playback still requires Premium.

Run backend checks without Electron: `node --test src/main/spotify/*.test.js`. Real browser authorization, Windows safeStorage and playback need manual validation with your client ID and account. No app start is needed for the automated checks.
