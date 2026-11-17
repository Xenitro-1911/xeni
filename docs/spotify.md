# Spotify backend

## Setup

1. Create a Web API app in the [Spotify developer dashboard](https://developer.spotify.com/dashboard). Add development test users in its access settings. New development apps require a Premium app owner and allow at most five users. July 2026 increased the app limit to 25 per developer; development apps share account quota buckets.
2. Register exactly `http://127.0.0.1:53682/callback` as the redirect URI. Port 53682 must be free during login.
3. Replace `YOUR_SPOTIFY_CLIENT_ID` in `src/main/spotify/config.js` with the public client ID. There is no client secret. Login uses the default browser, PKCE S256, random state, and a loopback-only callback listener that closes after the callback or two minutes.
4. Use the castLabs Electron build with Widevine supplied by the separate runtime update. Stock Electron continues to support browser login and remote controls, but the built-in player reports `PLAYER_UNAVAILABLE`. No package/runtime changes are part of this backend change.
5. Test manually in Xeni. Tokens, granted scopes, and the last-used device ID are encrypted by Electron safeStorage in `userData/spotify-tokens.bin`; unavailable encryption fails closed. Logout deletes that file, cancels login, stops polling and clears caches. The UI never receives tokens; only the isolated SDK window receives the current access token through validated IPC. Tokens are never logged.

The authorization request includes `user-read-recently-played`, `streaming`, `user-read-email` and `user-read-private` alongside the existing scopes. A token file without every required scope from config.js is retained encrypted, but status becomes `{state:'needsReauth',message:'Spotify needs a new permission. Log in again.'}`. Controls return `INSUFFICIENT_SCOPE` without API requests until login succeeds. One new login records the actual granted scopes; refresh responses that omit scope preserve the existing grant, so the permission migration does not repeat after a successful login. Partial grants are persisted encrypted and keep the integration in `needsReauth`; refresh responses that include scope replace the recorded grant and are checked again. Select Web Playback SDK in the Spotify dashboard app configuration as well as Web API.

After token exchange (and when restoring saved tokens), Xeni calls `GET /me` for the display name. Missing `product` means the subscription is unknown and login continues as `ready`; it does not prove the account has Premium. Only an explicit `product: "free"` deletes tokens and reports `notPremium` at login. New development apps can therefore log in even though Spotify no longer returns `product`.

The first `PREMIUM_REQUIRED` error from a control call sets a session flag and pushes `notPremium` through `onStatus`, retaining the name and encrypted tokens. Further controls return `PREMIUM_REQUIRED` without repeated status events; polling stops. Logout still deletes tokens. A new login or restored session starts with a fresh flag. Spotify remains responsible for enforcing Premium requirements on its playback endpoints.

Browser authentication works without the Spotify desktop application. Remote Web API controls use an available Spotify Connect device. The optional lazy built-in SDK player makes this laptop a Connect device named **Xeni**, appearing in the real Spotify device list as **Computer**. No device/window is created at Xeni startup.

## Renderer contract

All methods are under `window.xeni.spotify`. Invoke methods return promises. Subscribe first, then call the corresponding getter to obtain initial state. `onStatus(cb)` and `onPlayback(cb)` pass data only and return an unsubscribe function. IPC accepts only Xeni's main frame; all arguments are checked in main.

| Method | Result / arguments |
| --- | --- |
| `getStatus()`, `onStatus(cb)` | `{state:'loggedOut'|'loggingIn'|'ready'|'notPremium'|'needsReauth'|'error', name?, message?}` |
| `login()`, `logout()` | Resolve the resulting status; repeated pending login calls share the same attempt. |
| `getPlayback()`, `onPlayback(cb)` | `{isPlaying,progressMs,durationMs,title,artists:[string],albumName,artUrl,uri,shuffle,repeat:'off'|'context'|'track',liked,device:{id,name,type,volumePercent,canVolume}\|null,context:{uri,type}\|null,ts}` |
| `control(cmd,arg,options?)` | `{ok:true,deviceName?:string}` or `{ok:false,code,status:number|null,reason:string}`; codes below |
| `getDevices()` | `[{id,name,type,isActive,volumePercent}]`; device ID and volume may be null. |
| `getQueue()` | `{current:track\|null,queue:[track]}` on success; `{ok:false,code,status,reason,detail?}` on failure. |
| `getPlaylists(offset=0)` | `{items:[{id,uri,name,artUrl,trackCount,isLikedSongs?}],next:boolean}` |
| `getPlaylistTracks(id,offset=0)` | `{items:[track],next:boolean,note?:'RESTRICTED'}` |
| `setActive(bool)` | Set true while Spotify pages are open **or the notch shows Spotify**; false otherwise. Resolves undefined. |
| `onPlayerState(cb)` | Pushes `{state:'idle'|'starting'|'ready'|'error',code?,message?}`; returns an unsubscribe function. Subscribe before reading the setting. |
| `getPlayerEnabled()` | Boolean; also pushes the current player state for initial UI hydration. |
| `setPlayerEnabled(bool)` | `{ok,enabled}`; invalid arguments/storage failures leave the actual value unchanged. Disabling disconnects and destroys any player. |

`track` is `{uri,title,artists:[string],artUrl,durationMs}`. Only non-local music tracks are returned; null, unavailable and non-track entries are skipped. Art URLs are restricted to the exact HTTPS image hosts in renderer/index.html's img-src (the single source also read by images.js and the SDK session). Missing art is null. Choose the smallest available image at least 128 px, otherwise the first valid image. No device/current track yields an empty playback snapshot. `ts` is the local Unix timestamp in milliseconds. Interpolate in renderer with `Math.min(durationMs, progressMs + (isPlaying ? Math.max(0, Date.now() - ts) : 0))`. Getters also interpolate cached progress without a network request when a track is cached.

Commands: `play`, `pause`, `next`, `previous` take no argument; `seek` takes integer milliseconds; `volume` an integer 0–100; `shuffle` and `like` booleans; `repeat` takes `off|context|track`; `addToQueue` takes a track URI; `transfer` takes a device ID; `playContext` takes an album/artist/playlist URI as its second argument and optional `{shuffle?:bool,offsetUri?:trackUri}` as its third argument. Offset is supported for albums/playlists only. `like` targets the current cached track. Commands are serialized; each successful command triggers an immediate playback read. A failed follow-up read returns its structured error too, so a reported failure can occur after Spotify already accepted the write; do not automatically replay controls.

Pages contain up to 50 API entries (filtered results can contain fewer). Advance offsets by 50, not by the filtered array length. The first playlist page additionally prepends synthetic Liked Songs, `id: 'liked'`, `uri: 'spotify:collection:tracks'`; one saved-tracks request obtains its total count. Use `getPlaylistTracks('liked',offset)` to read it. Unknown playlist counts are zero.

Liked Songs remains readable via `getPlaylistTracks('liked', offset)`, but cannot be started as a full Spotify playback context. `control('playContext', 'spotify:collection:tracks', options)` (including legacy `liked`/empty aliases) now returns `{ok:false,code:'UNKNOWN',status:null,reason:'Spotify cannot play Liked Songs as a full context. Open a playlist instead.'}`. The old first-50 saved-track URI-list fallback has been removed: it limited shuffle to that page's playable tracks.

Playlist contents remain restricted to playlists the user owns or collaborates on. A playlist-items 403 resolves to `{items:[],next:false,note:'RESTRICTED'}` and is cached like other pages. This does not change account status or delete tokens. Saved-track read failures still reject normally.

Read methods other than getQueue retain their internal sanitized rejection codes (AUTH, NET, RATE, NO_DEVICE, PREMIUM or SCOPE), except the restricted playlist result above. Controls return data rather than rejected promises for valid main-frame requests:

```js
{ ok: false, code: 'NO_ACTIVE_DEVICE', status: 404, reason: 'NO_ACTIVE_DEVICE' }
```

`status` is Spotify's HTTP status, or null for local failures. NETWORK results additionally carry a short `detail` containing only native error name/code, for example `TypeError/ECONNRESET` or `AbortError/20`; `reason` remains user-friendly. `reason` is a bounded, credential-redacted Spotify reason/message or a clear local explanation. Web API control codes are `NO_ACTIVE_DEVICE`, `PREMIUM_REQUIRED`, `INSUFFICIENT_SCOPE`, `RATE_LIMITED`, `NETWORK`, `UNKNOWN`. A 403 is Premium-related only when Spotify explicitly says Premium is required; insufficient-scope messages produce `INSUFFICIENT_SCOPE` and `needsReauth`, while other 403s remain `UNKNOWN` with their actual reason. Network failures have no HTTP status. A 401 refreshes once and retries once; continued authorization failure clears invalid tokens and reports error. A 429 establishes the existing host-wide Retry-After cooldown without automatically replaying commands.

Renderer changes required: spotify-api.js currently discards status/reason in control() and smartPlay(); preserve these fields. Its normalizeStatus() also needs a needsReauth entry. In spotify-pages.js, the NOTES/noteCode path currently recognizes older codes; display reason instead of the generic message, offer login for needsReauth, map the six codes above, and also handle BUILTIN_PLAYER_UNAVAILABLE for SDK startup/disabled/timeout failures. Player-state events still use PLAYER_* codes. Local playback verification failures use TRANSFER_FAILED with reason/detail as documented below; the UI should display those fields. No renderer, preload, settings or CSP changes are part of this update.

For diagnostics, set `XENI_SPOTIFY_DEBUG=1` before launching Xeni. Every failed request attempt is logged, including background playback/device/queue/playlist GETs and OAuth requests, not just controls. Each connection failure includes `errorName`, `errorCode`, `causeCode`, `causeMessage`, `message`, `elapsedMs`, `method`, `endpoint` (path only), `ownTimeout`, transport name, attempt number, optional command and explicit device ID. Messages are bounded and credential-redacted; query strings, tokens, authorization headers, OAuth codes, client IDs and whole response bodies are never printed. A failed HTTP answer instead records its HTTP status and Spotify reason/message. Playlist cover diagnostics remain removed. The renderer must preserve the optional NETWORK `detail` field if it wants to show the native error class/code.

Play/pause first reads GET /me/player and explicitly targets that active device ID via device_id. It never calls ensureDevice or transfers playback, so a phone or TV remains the playback target.

Polling runs only when the native Xeni window is visible, and pauses during lock/suspend. It uses one timeout, 3 seconds with setActive(true), 10 seconds otherwise, and no progress timer. Startup restoration also uses this timeout when reconnecting an offline profile. Show/resume causes an immediate read unless a retry cooldown is pending; hide/logout/quit cancels the timeout. UI code should update setActive when the Spotify page/notch content changes. Explicit reads and commands can still request data while hidden. Playlist pages cache for 60 seconds and queue for 10 seconds; only explicit getters fetch these, with concurrent reads deduplicated. Commands/track changes invalidate the queue, and likes invalidate saved-track pages. Caches are memory-only and bounded.

## Smart playback

Call `window.xeni.spotify.control('smartPlay')` without arguments. It returns `{ok,code?,deviceName?}` through the existing narrow control wrapper; no new renderer privilege is exposed.

1. Read `GET /me/player`. When an active device is already playing, leave it playing. When paused, resume it explicitly with `device_id`. If the active device has neither an item nor a context, seed it from recent history instead of attempting an empty resume.
2. With no active device, read `/me/player/devices`, excluding restricted or invalid devices. Prefer the last-used ID when still online, then the first non-computer, then the first available computer. Transfer with `{device_ids:[id],play:true}`. Wait briefly for Connect to report the target, reading playback once or twice. If the target still is not playing, start recent history on that explicit device.
3. Only if Spotify's real device response is explicitly `{devices:[]}`, call the registered lazy player's `ensureDevice()`, validate its returned ID, then recheck the device list before transferring. Unknown/malformed device lists never authorize creation. Existing but restricted devices return `NO_ACTIVE_DEVICE`. Built-in startup, disabled-player or missing-runtime failures return `BUILTIN_PLAYER_UNAVAILABLE`. Automatic startup remains forbidden while any other device is online.

Recent history is fetched on demand with `GET /me/player/recently-played?limit=1`. Start the most recent item's playlist, album or artist context when valid; otherwise send its track URI as `{uris:[uri]}`. History is for music tracks, not podcast episodes. Empty or unusable history returns `UNKNOWN` with an explanatory reason; API authorization, rate and network errors retain their normal codes. Transfers and starts use current documented Player parameters. Spotify does not guarantee execution order across Player endpoints, so real device timing still needs manual testing.

Whenever a playback read or device listing reports an active device, remember its ID. As agreed for this task's file scope, this preference lives alongside the encrypted Spotify data instead of adding a private key to the shared settings module. It survives token refresh/app restart and is removed by logout. No shared settings-store file was changed.

Smart playback is serialized with other controls. A logout/session change cancels subsequent steps of an in-flight smart command. Successful commands still trigger an immediate playback refresh. It never launches the Spotify desktop app.

## Main-process local player hook

`require('./spotify').registerLocalPlayer(adapter)` accepts `{ensureDevice(): Promise<string>|string, dispose(): Promise<void>|void}`. It returns an async unregister/dispose function. Only one adapter may be registered; malformed or duplicate registration throws. The built-in adapter is registered during main-process setup, without creating a window/server or initializing Widevine. It is re-registered after logout on the next login. No renderer can register an adapter or request an SDK token directly.

## Built-in player and device rule

**Hard rule:** automatic ensure/start and any automatic transfer to the built-in player are refused while any other Spotify device is online or active. Device presence counts even when paused or restricted. Only an empty real device list authorizes automatic creation. The adapter checks before Widevine initialization, again afterward and after readiness; the service rechecks immediately before a local transfer. A remembered Xeni device is excluded from automatic selection when another device is online. These checks fail closed on API errors or malformed responses. Spotify offers no atomic device-list/transfer operation, so the guard uses fresh API observations at each boundary.

The sole user-directed exception is selecting **This PC (Xeni)** in the device picker: call `control('transfer','xeni-local')`. This explicitly enables creation/transfer even with another device online. A transfer to a real existing Xeni device ID is also the explicit picker action. `getDevices()` itself is unchanged: it returns only Spotify's real list and never fabricates an offline Xeni entry. The UI may offer its own This PC row using the sentinel above. The built-in setting still applies to explicit selection; it cannot override `PLAYER_DISABLED`.

`builtInPlayer` defaults true and is saved as encrypted JSON in `userData/spotify-preferences.bin`, separately from credentials so logout/re-login does not reset the user's choice. No shared settings-store change is required. Unavailable safeStorage prevents setting persistence. No idle process/window is created merely by enabling the setting.

On first eligible ensure, `localPlayer.js` awaits `components.whenReady()`, starts an ephemeral loopback-only HTTP server on `127.0.0.1` with a random port and random page path, and creates a hidden sandboxed BrowserWindow using `persist:xeni-spotify-player`. It has context isolation, no Node integration, no DevTools, no background throttling, and denies navigation/new windows and every permission request/check. The same file runs a small Electron-only preload branch inside that window; no code is imported from the spike or the UI renderer.

The local page has no inline script/eval, a strict CSP and no token endpoint. It loads only its own bootstrap and Spotify's SDK script. The SDK's getOAuthToken callback invokes main from the exact owned webContents/main frame and expected local URL; auth automatically refreshes when fewer than 60 seconds remain. Tokens go only to that isolated page, not the Xeni UI, HTTP server or logs. Player-state messages use fixed safe text. Transfer failure detail can include a bounded, credential-redacted SDK error message.

The current SDK bootstrap and embedded bundle were read directly on 2026-11-17: `https://sdk.scdn.co/spotify-player.js` creates `https://sdk.scdn.co/embedded/index.html`; its embedded bundle uses Spotify API/resolver/streaming endpoints including `api.spotify.com`, `api-partner.spotify.com`, `apresolve.spotify.com`, `spclient.wg.spotify.com`, and `seektables.scdn.co`. The CSP limits script/frame loading to sdk.scdn.co and network/media to Spotify services and CDN families (`*.spotify.com`, `*.scdn.co`, `*.spotifycdn.com`, with WSS for Spotify Connect and blob media/workers). The dedicated session additionally blocks requests outside those families and the two exact local routes. CDN/region behavior can still require manual validation; no arbitrary HTTP(S), unsafe-inline, or unsafe-eval allowance is used.

### State, errors and cleanup

- `initialization_error` -> `PLAYER_INIT`, `authentication_error` -> `PLAYER_AUTH`, `account_error` -> `PLAYER_ACCOUNT` (Premium), `playback_error`/autoplay failure -> `PLAYER_PLAYBACK`.
- Init/auth/account failures disconnect and destroy the window/server. Playback errors push an error state. SDK readiness has a 10-second timeout; the entire ensureDevice operation is also bounded to 10 seconds, including components readiness. Player-state events keep `PLAYER_UNAVAILABLE` for missing components and `PLAYER_DISABLED` for a disabled setting. Controls translate startup failures to `BUILTIN_PLAYER_UNAVAILABLE`.
- The one lazy SDK instance is retained across pause, idle, playback moving to another device, recoverable playback errors and failed-transfer rollback. There is no idle-destruction timer. This deliberately replaces the earlier ten-minute/transfer-away cleanup policy to keep a stable Connect identity. Coalesced SDK state events now update the full Spotify playback snapshot directly, including track metadata and device ID; a stopped SDK triggers one discovery read for a possible remote takeover.
- Logout, expired authorization, disabling, window close and app quit dispose the player. Disconnect is requested first, with a bounded 250 ms acknowledgement wait before forced destruction. App quit waits for cleanup and then resumes. The HTTP server and player IPC listeners/handler are removed.
- A renderer crash or unexpected main-page reload reports PLAYER_INIT, logs its reason and does not automatically recreate/reconnect. Further ensureDevice calls fail visibly until an explicit login/enable session or app restart. This avoids reconnect loops manufacturing more Xeni devices. SDK not_ready retains the existing instance and waits for its own ready event; main never calls connect again.

### Manual validation and metrics

Use Premium and the castLabs runtime; log in once for the added scopes. Test automatic creation with **no other device listed**, explicit This PC selection while a phone is online, normal remote controls on stock Electron, pause/idle reuse and stable device identity, concurrent startup, token refresh, not_ready recovery, logout and disable. Confirm audibility manually. Xeni's own hidden player is excluded from the Local media path as described below; its track is shown through the Spotify source.

Set `XENI_PLAYER_METRICS=1` in the launching environment to print `app.getAppMetrics()` snapshots at ready, after 30 seconds of continuous playback and after destruction. Output includes per-process PID/type, working-set/private memory in KiB and CPU percentage, with no tokens. Without that variable no metrics are printed. Process teardown is asynchronous, so a just-destroyed renderer can briefly remain in the final snapshot.

Spotify does not officially support Electron for this SDK; the [documented supported environments](https://developer.spotify.com/documentation/web-playback-sdk) are browsers. castLabs/Widevine is an integration dependency, not a Spotify support guarantee. Spotify's [SDK reference and platform terms](https://developer.spotify.com/documentation/web-playback-sdk/reference) restrict commercial streaming integrations; obtain Spotify's approval before treating this as a commercial streaming feature.

## Startup pickup

With a valid scoped token file, visible startup begins the first `GET /me/player` immediately, in parallel with profile restoration, rather than waiting for a panel/page or setActive call. On a healthy connection this starts well inside about two seconds; token refresh and network latency still determine when the result arrives. The result is published after the profile allows the session. Hidden startup defers playback requests until Xeni is visible.

Network errors during profile restore or initial playback pickup retain tokens and retry after 2, 4, 8, 16, 30 seconds, then every 30 seconds until a playback read succeeds. The same backoff applies to connection failures during ordinary polling. HTTP 204/no active device is a successful read, not a network failure. On success, resume the adaptive cadence below. Retry-After establishes a host-wide cooldown and the scheduler waits for it; HTTP rate errors never replay commands. Connection retries follow the restricted policy below. Hidden/locked/suspended windows stop the timer while preserving the pending cooldown. Requests are not duplicated while a polling tick is in flight. Startup pickup reads state only and does not start music.

## Local-media isolation and adaptive polling

Before app ready, main adds `MediaSessionService` and `HardwareMediaKeyHandling` to Chromium's existing disabled features and sets Xeni's Windows AppUserModelID to its packaged app ID. This disables Xeni Chromium's OS media integration; the external XeniMedia helper still reads and controls other apps through Windows directly. The SDK also explicitly uses `enableMediaSession:false`. This applies to Xeni's Chromium windows, not to other applications. Verify suppression on the installed castLabs runtime manually; no Electron app was launched for these tests.

The defensive filter lives in `src/main/media-session-filter.js`, called before sanitization/publication in `media.js`. The current XeniMedia protocol supplies `session.app` (Windows SourceAppUserModelId) and `sessions` as app-ID strings, with no PID. Exact case-insensitive matches against Xeni's app ID, its `!App` form, executable path and branded executable name are dropped from both the selected session and the Local media list. An explicit own PID is also supported if the helper supplies one in future. Page titles and generic `electron.exe` names never identify an own session. Commands cannot target an excluded selected session. If Windows selects an own session despite suppression, local state is empty rather than exposing the hidden page; the helper does not supply full metadata for an alternate session.

Visible playback intervals depend on the actual player state, independently of which Spotify page is open:

| State | Playback polling |
| --- | --- |
| Remote device playing | 3 seconds |
| Remote device paused with a track | 10 seconds |
| No current track | 30 seconds |
| Hidden/locked/suspended | Stopped |
| Local SDK active, playing or paused | 30-second sanity check; SDK events supply immediate track/progress/state updates |

Remote playing tracks additionally schedule one read at `durationMs - progressMs + 600ms`, consumed once per track/end deadline and rearmed on a track change or significant seek. After a user command or transfer, the existing immediate read is followed by a burst at 400, 1200 and 2500 ms, then ordinary polling resumes. Local SDK playback skips the burst and track-end reads. All scheduled deadlines share one wakeup timer; a newer command replaces its burst, hiding/logout cancels pending deadlines, and an in-flight playback request is shared. SDK events do not postpone an already scheduled sanity check. Rate-limit cooldowns and connection backoff take precedence over normal, end-of-track and burst deadlines.

## Verified API changes and limitations (2026-11-17)

- [February migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide): `/playlists/{id}/items` replaces `/tracks`; contents are available only for owned/collaborative playlists. Other playlist metadata can still be listed; denied contents return an empty page with `note:'RESTRICTED'`. No deprecated endpoint fallback is attempted. Development mode requires a Premium app owner and limits new apps to five allowlisted test users; if the owner's Premium lapses, the app stops working until the subscription resumes.
- [Library save](https://developer.spotify.com/documentation/web-api/reference/save-library-items), [remove](https://developer.spotify.com/documentation/web-api/reference/remove-library-items), and [contains](https://developer.spotify.com/documentation/web-api/reference/check-library-contains): use `/me/library` and `/me/library/contains` with URI query parameters. Liked Songs reading still uses `GET /me/tracks`.
- [Profile reference](https://developer.spotify.com/documentation/web-api/reference/get-current-users-profile) marks product deprecated; the migration guide explicitly removes it for new development apps. Missing product now permits login with unknown subscription status; playback enforcement occurs through Spotify's control responses.
- [Playback start](https://developer.spotify.com/documentation/web-api/reference/start-a-users-playback), [queue](https://developer.spotify.com/documentation/web-api/reference/get-queue), and the Player references document the commands used here. Plain shuffle is a boolean; no Smart Shuffle control is exposed or implemented. Spotify does not guarantee ordering across Player endpoints, even though Xeni awaits each request.
- [July changelog](https://developer.spotify.com/documentation/web-api/references/changes/july-2026) updates app limits and quota handling. No search, recommendations, public playlist contents, or unsupported new-app endpoint workarounds are included. SDK streaming is isolated in the optional built-in player described above.
- [Recently played reference](https://developer.spotify.com/documentation/web-api/reference/get-recently-played) documents `limit=1`, track/context history and the `user-read-recently-played` scope. The [development-mode endpoint list](https://developer.spotify.com/documentation/web-api/references/changes/february-2026) retains this endpoint; no new-app workaround is needed. [Transfer Playback](https://developer.spotify.com/documentation/web-api/reference/transfer-a-users-playback) documents the single device ID and `play:true` body; playback still requires Premium.

Run backend checks without Electron: `node --test src/main/spotify/*.test.js`. Real browser authorization, Windows safeStorage and playback need manual validation with your client ID and account. No app start is needed for the automated checks.


## Local transfer ordering and registration delay

`control('transfer','xeni-local')` reads the existing play state, calls the lazy adapter with `{explicit:true}`, awaits its real SDK device ID (never sending the synthetic xeni-local ID to Spotify), then sends `PUT /me/player` with `{device_ids:[id],play:<captured is_playing>}`. Paused playback stays paused. No adapter or a failed/disabled/timed-out startup returns `BUILTIN_PLAYER_UNAVAILABLE` with a clear reason; timeout cleanup cancels pending SDK creation. Remote-device transfers and ordinary remote controls do not start the SDK.

With no advertised devices, smartPlay uses the same bounded lazy startup and transfers with the previously observed play state (false when no playback exists). It then follows the existing smartPlay behavior to resume a recent context/track if the device remains idle. Normal smartPlay still chooses an existing remote device first and never creates/transfers to the built-in player while another device is online. Explicit This PC selection is the sole exception.

For a freshly registered SDK device, a transfer 404/NO_ACTIVE_DEVICE receives at most three retries after 250, 500 and 1000 ms. The real ID and captured play state remain unchanged. Other HTTP failures are not retried; eligible connection failures follow the one-retry transport policy below, and the final failure retains its HTTP status and reason. Logout and the existing remote-device guard are rechecked before retrying.

Verified Player parameters: [Pause playback](https://developer.spotify.com/documentation/web-api/reference/pause-a-users-playback), [transfer playback](https://developer.spotify.com/documentation/web-api/reference/transfer-a-users-playback). Playback on real devices still requires manual validation; automated tests use fake responses/windows and never start Xeni.


## Transport, connection retries and stale playback

Production registration passes Electron's `net.fetch` for api.spotify.com requests. This is Chromium's network stack and uses Electron's default session/system proxy handling; it does not use the hidden SDK partition. OAuth accounts.spotify.com exchanges retain Node's globalThis.fetch. If Electron net.fetch is unavailable (plain-Node test doubles), API calls fall back to global fetch. The log's `transport` field identifies the selected implementation. There is no https.request or net.request implementation and therefore no manual request.end() to forget. Redirects remain forbidden and only the two exact HTTPS API/auth hosts are accepted.

Every attempt has its own AbortController with a 10-second timer covering fetch and response-body consumption. The timer is cleared in finally before either returning, throwing or waiting to retry. Body-less PUT/POST requests receive an explicit zero-byte binary body, without adding a text Content-Type; Fetch finalizes the request and owns Content-Length. Automated loopback HTTP tests confirm Content-Length: 0, zero received bytes and normal request completion for both this explicit form and the original omitted-body Node fetch form. Chromium wire behavior still needs manual validation because the app was not launched.

A connection reset/timeout, UND_ERR_SOCKET, abort or recognized stale/closed-socket failure receives exactly one retry after 300 ms only for GETs and PUT /me/player (transfer), /play, /pause, /seek, /volume, /shuffle and /repeat. POST next/previous/queue, OAuth POST, library PUT/DELETE and other writes are never replayed for a connection failure. HTTP failures, malformed completed JSON, DNS and certificate failures are not given this connection retry. Existing 401 refresh and 429 cooldown policies remain separate. A new attempt gets a fresh controller. Error detail is also captured if a socket fails while reading a required response body. Successful control-write bodies are ignored as described below.

On a connection-level playback-fetch failure, main marks its cache stale and preserves the complete last snapshot, artwork and device without emitting null/empty playback. Getters return the retained snapshot without another request while stale; normal polling or the startup exponential backoff performs recovery. A successful poll replaces the cache and clears the stale flag. A real no-playback response still emits the empty snapshot. Logout, scope migration and rejected authorization keep their explicit reset behavior. The stale flag is private to main; the renderer playback contract is unchanged.

Startup debug lines identify fetch-start, fetch-result (playback/no-playback/failed), hidden deferral, and playback-emitted. They include whether the first fetch ran, its attempt, connection detail and whether Spotify playback was emitted as a source candidate. `notchSourceSet` is null because choosing the displayed notch source is renderer-owned and there is no source-selection acknowledgement in the existing IPC. These lines prove backend fetch/handoff, not actual renderer selection; no renderer changes were made.

Read-only investigation on 2026-11-17: unauthenticated Node global-fetch probes outside the tool network sandbox returned HTTP 401 for GET /me in 269 ms and empty PUT /me/player/pause in 175 ms. The sandbox itself returned EACCES for both, which is a tool restriction and not evidence of Xeni's error. Together with the loopback test, these results do not support a persistent Node write-framing bug or a writes-only outage. The intermittent app failure was not reproduced without launching Xeni. A process-specific proxy/security path or stale Node/Undici socket is a hypothesis; the new native cause/timing logs are needed to distinguish it from timeout, DNS or certificate errors.

References: [Electron net.fetch and system proxy support](https://www.electronjs.org/docs/latest/api/net), [Electron ClientRequest](https://www.electronjs.org/docs/latest/api/client-request) (a different API requiring end(), not the one used here).


## Accepted writes and verified local transfers

Any 2xx answer to a Web API PUT/POST/DELETE is a successful write, whether Spotify returns 200 or 204 and whether the body is empty, JSON or garbage. The optional response body is cancelled/ignored; body parsing or cleanup cannot turn an accepted write into a failure. Web API GETs still parse JSON, and OAuth token POSTs still require their token JSON. A failed subsequent GET can still produce a separate structured read error, but it is no longer confused with parsing the accepted write's body.

The SDK script calls connect(), then immediately activateElement(), before waiting for readiness. The hidden BrowserWindow already has autoplayPolicy: no-user-gesture-required and backgroundThrottling: false, and is created only after castLabs components.whenReady() resolves. Tests verify this ordering without launching Electron.

For an explicit transfer to xeni-local (or a known real Xeni SDK ID), main records the previous device, track and play state before transferring. It then waits at most eight seconds for a fresh player_state_changed report matching that track and play state; Web API transfer acceptance or SDK ready alone is insufficient. A paused track stays paused and is verified as paused. An intentionally idle transfer with no track does not start music or require a playing state. During the handoff, lagging Web API reports that still name the old phone cannot trigger disposal of the SDK; the same SDK instance is retained when the operation finishes, including on transfer-away.

If SDK confirmation times out, the device disconnects or an SDK error occurs, main attempts PUT /me/player with the previous device ID and original play flag. It retains the existing player for a later retry (unless a fatal SDK error already ended the session) and returns:

```js
{ ok: false, code: 'TRANSFER_FAILED', status: null,
  reason: 'Xeni did not confirm playback. Spotify accepted a transfer back to the previous device.',
  detail: 'autoplay_failed: ... Rollback accepted by Spotify.' }
```

Reason/detail distinguish accepted rollback, failed rollback and no previous device. An accepted rollback is Spotify's HTTP acknowledgement, not a promise of audible output. If rollback fails, detail contains its code/status/reason and the next read reports the actual current device or no playback. Logout or reauthorization cancels verification without restoring a device. Actual transfer-write HTTP failures retain their existing structured code.

Failed transfer/play/smartPlay/context operations invalidate the display cache, trigger a fresh GET /me/player and schedule the short visible recovery burst (unless SDK events own local playback). A real no-playback answer clears the display; connection errors retain the last known state until a successful read. Connection backoff and Retry-After override the burst. This prevents the cached empty snapshot from masking a phone that resumed after rollback. No renderer, settings or CSP changes are required for the refresh path; the renderer must recognize TRANSFER_FAILED and preserve/display reason/detail.

With XENI_SPOTIFY_DEBUG=1, main logs SDK ready (device_id), not_ready, initialization_error, authentication_error, account_error, playback_error, autoplay_failed and coalesced player_state_changed summaries (paused, URI, position). Error messages are bounded and stripped of tokens, client IDs, OAuth codes and URLs; raw SDK objects are never logged. Transfer logs additionally show the previous/target IDs, expected track/play state, verification result and rollback outcome. The flag is off by default.

Investigation of silent local playback: autoplayPolicy, unthrottled rendering and components readiness were already configured. Missing activateElement(), collapsed autoplay diagnostics and the absence of SDK playback verification were concrete gaps. A lagging old-device Web API answer could also dispose an active SDK during a handoff. Activation blocking is a hypothesis for the real audio failure, not a confirmed diagnosis without runtime SDK events; the next debug run will distinguish autoplay, account/authentication, initialization/Widevine and playback failures. Reference: [Spotify activateElement and SDK events](https://developer.spotify.com/documentation/web-playback-sdk/reference).


## One Player session, coalesced events and identity

The SDK page guards both bootstrap execution and repeated onSpotifyWebPlaybackSDKReady callbacks: one Spotify.Player construction and one connect() call per live authenticated/enabled session. Main serializes ensureDevice before its first await, so concurrent calls share startup. Token refresh uses getOAuthToken -> existing main token IPC; it never constructs, reloads or reconnects a Player. The same hidden window survives normal pause/idle, transfer-away, rollback and not_ready. Explicit logout/new login, disabling, fatal initialization/auth/account failure and app quit still disconnect/destroy; these end that authenticated/enabled session. A later explicit login/enable starts a new lazy session. Normal idle no longer reclaims the SDK process memory: stable identity is the requested tradeoff, with no extra polling loop.

Debug lifecycle records carry action/reason for window-create, SDK create/connect, ensure reuse, retained pause/transfer/rollback state, SDK-managed reconnect, unexpected reload, fatal teardown, logout, disabling and app quit. Old code destroyed and recreated on idle, transfer-away, not_ready, rollback and crash recovery, and its SDK-ready callback was unguarded. Those are concrete paths to repeated ready events/new device IDs; token refresh was not a constructor path. The old logs cannot identify which path produced each historical ID. A new ready with a different ID but no new create/window-create is explicitly logged as an SDK-managed ID reassignment, not an app reconstruction; Spotify controls retirement of old server-side device entries.

State coalescing runs in the SDK page before IPC and again in main before debug logs and renderer events, from the same state-events.js policy. Identical packets are dropped. Paused/stopped, track URI, duration, shuffle, repeat, volume and context changes are immediate. Expected position advancement is interpolated locally without forwarding. Position jumps greater than 1500 ms are forwarded at most once per second; bursts retain only one deferred latest update. Paused clocks do not advance. Transfer preparation resets the gates so a fresh transfer confirmation is not lost as a duplicate. No steady timer or polling is added by the gate.

Existing IPC additions (no new preload methods needed):

- getStatus() now includes localDeviceId: string|null.
- onPlayerState(cb) payloads include deviceId: string|null and optional playback: {paused,stopped,uri,position,duration,shuffle,repeat,volume,context,sequence,observedAt}|null. Position/duration are milliseconds; volume is 0?1. These are compact SDK summaries, distinct from the full Web API onPlayback payload.
- getPlayerEnabled() already pushes the current player-state snapshot, so subscribe to onPlayerState before requesting initial status/settings. Preserve these added fields in the renderer adapter.
- Identify This PC (Xeni) using device-list entry.id === playerState.deviceId (or status.localDeviceId), never its name. The current local ID becomes null on not_ready/destruction and updates on ready. Old IDs are not treated as the current local player.
- Full onPlayback/getPlayback snapshots use Spotify GET /me/player's device.id for remote playback, and the current SDK device ID for local SDK state updates. If a phone is playing while Xeni is idle, playback.device.id is the phone and localDeviceId is still Xeni's separate Connect identity. SDK summaries additionally include sanitized track metadata used by main; no new renderer methods are needed.

## Resume position

When a local device has lost its playback context, smartPlay or play reads the recent track and resumes the matching last-known position with position_ms rather than starting at zero. Main keeps the latest API sample and considers a newer paused SDK sample; ordinary playing position is locally interpolated. A newer known track or paused SDK track can override lagging recently-played history; otherwise the most recent matching URI wins, never a position belonging to another track. Positions are clamped below a known duration. For playlist/album contexts, body is {context_uri,offset:{uri:trackUri},position_ms}; artist contexts retain {context_uri} without an offset or saved position, because Spotify only documents context offsets for albums/playlists and seeking could target a different track. Without a context, only the single matching track is sent as {uris:[trackUri],position_ms}. Without a known matching position, the existing recent-context/track behavior remains. Local resume with an intact context sends only position_ms with the targeted device ID, preserving the existing context and queue; a paused matching SDK position takes precedence over a lagging API sample. Remote-device resume remains unchanged.

The last API track/position/context is stored with the encrypted Spotify tokens, preserved across refresh/restart and deleted on logout. Writes are limited to track/play-state changes, significant seeks or 30 seconds of progression; in-memory samples remain current between writes. No shared settings file is used. [Spotify's current play reference](https://developer.spotify.com/documentation/web-api/reference/start-a-users-playback) documents position_ms and the album/playlist offset restriction.


## Full-context shuffle and queue results

Playback audit: ordinary playlist cover play/shuffle and track-row actions already invoke playContext with a playlist context and optional offset; they do not submit the loaded page or queue. No client-side shuffle or Smart Shuffle action exists in the audited renderer. The backend's old Liked Songs path was the only multi-track URI pool (at most 50 saved tracks, fewer after filtering). A second reduction occurred on local artist-context resume, which replaced the artist context with one track. Both reductions are removed. These are concrete code findings, not proof of the reported five-song behavior on a regular playlist; no authenticated app run was performed.

playContext always sends a full playlist/album/artist context_uri, with an offset only for albums/playlists. For an explicit shuffle option, main reads the active device, awaits PUT /me/player/shuffle with state and device_id, then sends PUT /me/player/play with the same device_id and context_uri. A failed shuffle does not start playback. Standalone shuffle also targets the freshly read active device. Plain play leaves the current shuffle setting unchanged when options.shuffle is omitted. SmartPlay and resume-history retain a valid recent or matching saved context; playlist/album history resumes with that track as offset, while artists retain their full context without an unsupported offset. Without a context, only one recent track is played, never a loaded page, queue or invented partial pool. Spotify documents that ordering between Player endpoints is not guaranteed server-side, even though Xeni awaits each request.

GET /me/player/queue still documents currently_playing and queue; items is accepted defensively as an alternate array, without claiming a documented rename. A real empty array is a successful empty queue. A malformed response or connection/HTTP failure returns an error result rather than an empty list. Success keeps the existing {current,queue} shape. The exact failure shape is:

```js
{ ok: false, code: 'NETWORK', status: null,
  reason: 'Could not reach Spotify.', detail: 'TypeError/ECONNRESET' }
```

code uses the same mapping as controls (NO_ACTIVE_DEVICE, PREMIUM_REQUIRED, INSUFFICIENT_SCOPE, RATE_LIMITED, NETWORK, UNKNOWN); status is HTTP status or null, and detail is optional. Errors are not cached. Concurrent reads share their pending request. Playback/command invalidation starts a new queue generation; late old responses cannot replace the newer cache and their callers resolve through the current generation. Logout invalidates pending reads too.

Renderer follow-up required (outside this change's scope): inspect raw getQueue results for ok === false before normalization. The existing spotify-api.js normalizeQueue currently converts this object to an empty list; preserve code/status/reason/detail and display the error instead. No backend API can fix that presentation within the allowed file scope.

With XENI_SPOTIFY_DEBUG=1, every Web API play invocation logs only kind (context_uri, uris or resume) and count for uris; it never logs the playback body or IDs in that summary. Queue responses log actual HTTP status (null for a connection failure), presence of currently_playing and queue/items length before filtering (null when absent). Existing sanitized transport failure diagnostics remain available. Debug output is off by default.

Verified references: [Start/Resume Playback](https://developer.spotify.com/documentation/web-api/reference/start-a-users-playback), [Toggle Shuffle](https://developer.spotify.com/documentation/web-api/reference/toggle-shuffle-for-users-playback), [Get Queue](https://developer.spotify.com/documentation/web-api/reference/get-queue).
