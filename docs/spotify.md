# Spotify backend

## Setup

1. Create a Web API app in the [Spotify developer dashboard](https://developer.spotify.com/dashboard). Add development test users in its access settings. New development apps require a Premium app owner and allow at most five users. July 2026 increased the app limit to 25 per developer; development apps share account quota buckets.
2. Register exactly `http://127.0.0.1:53682/callback` as the redirect URI. Port 53682 must be free during login.
3. Replace `YOUR_SPOTIFY_CLIENT_ID` in `src/main/spotify/config.js` with the public client ID. There is no client secret. Login uses the default browser, PKCE S256, random state, and a loopback-only callback listener that closes after the callback or two minutes.
4. Test manually in Xeni. Tokens are encrypted by Electron safeStorage in `userData/spotify-tokens.bin`; unavailable encryption fails closed. Logout deletes that file, cancels login, stops polling and clears caches. No tokens reach the renderer or logs.

After token exchange (and when restoring saved tokens), Xeni calls `GET /me` for the display name. Missing `product` means the subscription is unknown and login continues as `ready`; it does not prove the account has Premium. Only an explicit `product: "free"` deletes tokens and reports `notPremium` at login. New development apps can therefore log in even though Spotify no longer returns `product`.

The first `PREMIUM` error from a control call sets a session flag and pushes `notPremium` through `onStatus`, retaining the name and encrypted tokens. Further controls return `PREMIUM` without repeated status events; polling stops. Logout still deletes tokens. A new login or restored session starts with a fresh flag. Spotify remains responsible for enforcing Premium requirements on its playback endpoints.

Browser authentication works without the Spotify desktop application. Web API controls require an available Spotify Connect device (for example an already open Spotify web player); this backend does not stream audio or create a playback device. Missing active devices return `NO_DEVICE`.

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

`track` is `{uri,title,artists:[string],artUrl,durationMs}`. Only non-local music tracks are returned; null, unavailable and non-track entries are skipped. Art URLs are restricted to HTTPS `i.scdn.co`; missing art is an empty string. No device/current track yields an empty playback snapshot. `ts` is the local Unix timestamp in milliseconds. Interpolate in renderer with `Math.min(durationMs, progressMs + (isPlaying ? Math.max(0, Date.now() - ts) : 0))`. Getters also interpolate cached progress without a network request when a track is cached.

Commands: `play`, `pause`, `next`, `previous` take no argument; `seek` takes integer milliseconds; `volume` an integer 0–100; `shuffle` and `like` booleans; `repeat` takes `off|context|track`; `addToQueue` takes a track URI; `transfer` takes a device ID; `playContext` takes an album/artist/playlist URI as its second argument and optional `{shuffle?:bool,offsetUri?:trackUri}` as its third argument. Offset is supported for albums/playlists only. `like` targets the current cached track. Commands are serialized; each successful command triggers an immediate playback read. A failed follow-up read does not falsely report the command itself failed.

Pages contain up to 50 API entries (filtered results can contain fewer). Advance offsets by 50, not by the filtered array length. The first playlist page additionally prepends synthetic Liked Songs, `id: 'liked'`, `uri: 'spotify:collection:tracks'`; one saved-tracks request obtains its total count. Use `getPlaylistTracks('liked',offset)` to read it. Unknown playlist counts are zero.

`control('playContext', 'spotify:collection:tracks', {shuffle?:bool,offsetUri?:trackUri})` reads the first 50 saved entries and starts playback with their valid track URIs using `PUT /me/player/play` with `{uris:[...]}`. The synthetic URI is recognized locally and is never sent as `context_uri`. The legacy empty URI and `liked` ID are also accepted. An explicit shuffle option is applied through the standard shuffle endpoint after playback starts, including `false`; omission keeps Spotify's current shuffle setting. Empty/no valid saved tracks returns `EMPTY`. If `offsetUri` belongs to this first page, the list rotates to start there; an offset outside it returns `RESTRICTED` without starting playback. No later pages are fetched for this operation.

Playlist contents remain restricted to playlists the user owns or collaborates on. A playlist-items 403 resolves to `{items:[],next:false,note:'RESTRICTED'}` and is cached like other pages. This does not change account status or delete tokens. Saved-track read failures still reject normally.

Read failures reject with a sanitized message equal to one of the original five codes, except the restricted playlist result above. Invalid command arguments return `NET`; invalid read/setActive arguments reject `NET`. A Spotify 403 maps to `PREMIUM` but can also mean insufficient scope; controls surface the Premium message without deleting tokens. Rejected/expired authorization clears tokens and reports `error`. Transient network/rate failures leave the login intact. A 429 establishes a host-wide cooldown using Retry-After (30 seconds if absent); calls during cooldown reject `RATE`, with no automatic replay of commands. A 401 refreshes once and retries once. Tokens refresh on demand 60 seconds before expiry, including during polling; no idle refresh timer runs.

Polling runs only when ready and the native Xeni window is visible, and pauses during lock/suspend. It uses one timeout, 3 seconds with setActive(true), 10 seconds otherwise, and no progress timer. Show/resume causes an immediate read; hide/logout/quit cancels the timeout. UI code should update setActive when the Spotify page/notch content changes. Explicit reads and commands can still request data while hidden. Playlist pages cache for 60 seconds and queue for 10 seconds; only explicit getters fetch these, with concurrent reads deduplicated. Commands/track changes invalidate the queue, and likes invalidate saved-track pages. Caches are memory-only and bounded.

## Verified API changes and limitations (2026-11-17)

- [February migration guide](https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide): `/playlists/{id}/items` replaces `/tracks`; contents are available only for owned/collaborative playlists. Other playlist metadata can still be listed; denied contents return an empty page with `note:'RESTRICTED'`. No deprecated endpoint fallback is attempted. Development mode requires a Premium app owner and limits new apps to five allowlisted test users; if the owner's Premium lapses, the app stops working until the subscription resumes.
- [Library save](https://developer.spotify.com/documentation/web-api/reference/save-library-items), [remove](https://developer.spotify.com/documentation/web-api/reference/remove-library-items), and [contains](https://developer.spotify.com/documentation/web-api/reference/check-library-contains): use `/me/library` and `/me/library/contains` with URI query parameters. Liked Songs reading still uses `GET /me/tracks`.
- [Profile reference](https://developer.spotify.com/documentation/web-api/reference/get-current-users-profile) marks product deprecated; the migration guide explicitly removes it for new development apps. Missing product now permits login with unknown subscription status; playback enforcement occurs through Spotify's control responses.
- [Playback start](https://developer.spotify.com/documentation/web-api/reference/start-a-users-playback), [queue](https://developer.spotify.com/documentation/web-api/reference/get-queue), and the Player references document the commands used here. Plain shuffle is a boolean; no Smart Shuffle control is exposed or implemented. Spotify does not guarantee ordering across Player endpoints, even though Xeni awaits each request.
- [July changelog](https://developer.spotify.com/documentation/web-api/references/changes/july-2026) updates app limits and quota handling. No search, recommendations, public playlist contents, SDK streaming, or unsupported new-app endpoint workarounds are included.

Run backend checks without Electron: `node --test src/main/spotify/*.test.js`. Real browser authorization, Windows safeStorage and playback need manual validation with your client ID and account. No app start is needed for the automated checks.
