# Watch Party

A small proof-of-concept watch-party app for video links. PocketBase serves the
static frontend, exposes custom API routes, and provides realtime room updates.
Video playback is requested directly from the source by each viewer's browser;
the server does not fetch, proxy, download, or store video content.

## Supported sources

- Direct HTTP(S) media links ending in `.mp4`, `.webm`, `.mkv`, or `.m3u8`.
- Aparat page links in `/v/HASH` form, handled by the Aparat provider.

Other page links, such as YouTube links, are **not supported**. The app does not
extract streams from arbitrary web pages.

## Requirements

- **PocketBase 0.43.0**. The binary is not included; download it separately from
  the [official PocketBase releases](https://github.com/pocketbase/pocketbase/releases/tag/v0.43.0).
- A modern browser with HLS support. The frontend loads `hls.js` from jsDelivr,
  so the browser also needs access to that CDN.
- Network access to Aparat when using Aparat page links.
- No npm packages or `node_modules` are required. Node.js 18+ is needed only to
  run the API tests; the application itself does not depend on Node.

## Run

Place the PocketBase 0.43.0 executable in this directory as `./pocketbase`, then
start it from the repository root:

```sh
./pocketbase serve
```

Open <http://127.0.0.1:8090>.

If port 8090 is already in use, choose another port:

```sh
./pocketbase serve --http 127.0.0.1:8091
```

PocketBase serves `pb_public/`, loads `pb_hooks/`, and applies migrations from
`pb_migrations/` automatically. Runtime data is written to `pb_data/`. To apply
migrations manually instead:

```sh
./pocketbase migrate up
```

## Tests

The API tests use Node's built-in `node:test` runner and have no npm
dependencies. Keep the PocketBase 0.43.0 binary at `./pocketbase`, then run from
the repository root:

```sh
node --test tests/
```

The suite starts a real PocketBase on a free port with a temporary `--dir` and
passes `--hooksDir`, `--migrationsDir`, and `--publicDir`. It copies `pb_hooks/`
into a temporary hooks directory and adds `tests/fixtures/api-hooks.pb.js` so it
can trigger the cleanup cron and inspect stored room metadata. Test-only routes
never load from the production `pb_hooks/` directory. The suite stops the server
and deletes the temporary directories when finished. The tests only exercise
local API routes; invalid resolver cases do not contact Aparat or any other
external service.

For browser playback, sync, fullscreen, and leaving-room checks, see
[`docs/manual-test.md`](docs/manual-test.md).

## Folder structure

```text
pb_public/            Frontend served by PocketBase
  index.html          Loads /js/main.js as a native ES module
  styles.css          Page styles
  js/
    main.js           Entry point and DOM/window event wiring
    state.js          Shared mutable application state
    dom.js            Cached element references
    api.js            JSON request helpers
    player.js         Source parsing, HLS/file playback, quality controls
    sync.js           Room state application, playback sync, host commands
    room.js           Room entry/leave/create/delete, presence, realtime
    lobby.js          Active-room list
    ui.js             Status text and player permissions
    fullscreen.js     Fullscreen behavior and layout
    subtitle-format.js Subtitle URL validation, decoding, and SRT/WebVTT conversion
    subtitles.js      Subtitle loading, cue overlay, on/off preference, and offset
    zip.js            Dependency-free .srt/.vtt ZIP extraction
pb_hooks/
  resolve.pb.js       Generic resolver route: GET /api/watchparty/resolve
  rooms.pb.js         Room API and realtime subscription rules
  cleanup.pb.js       Ten-minute cleanup and per-minute stale-playback cron jobs
  lib/
    subtitle-url.js   Shared subtitle URL, host block, and WebVTT validation
    room-state.js     Canonical room state payload builder/broadcaster
    system-chat.js    Realtime system chat events
  providers/
    aparat.js         Aparat URL parsing and Aparat API resolution
pb_migrations/        Collection migrations for rooms and presence
pb_data/              PocketBase runtime data (ignored by Git, created on first run)
tests/
  api.test.js         Node API tests (start a temporary PocketBase)
  fixtures/
    api-hooks.pb.js   Test-only cleanup and metadata routes, copied into temp hooks
docs/
  sample.json         Captured example of an Aparat video-info API response
  manual-test.md      Two-browser manual checklist
pocketbase            PocketBase 0.43.0 executable (ignored by Git, not committed)
```

## Using the app

1. From the lobby, optionally enter a room name (up to 80 characters), choose the
   room type (**Public** by default or **Private**), and select **Create room**.
   The host receives a share link and a badge showing the room type. If this
   browser already has a live room, the lobby shows a limit message and an
   **Open existing room** button that opens that room instead of creating
   another one. Each browser is also assigned a guest identity (for example
   `Guest-1`) on first use; you can edit the display name from the lobby.
2. As host, enter a direct media link or an Aparat page link.
3. Share the room link (`?room=<roomId>`) with guests. Guests open the link and
   see an invite card with the room name (when set), the message
   **You've been invited to a watch party**, and a **Join room** button. The
   lobby controls and active-room list are hidden until they join or select
   **Back to room list**, which removes `?room` and restores the lobby. Joining
   is not blocked by preview media loading, so invite links work even when the
   preview video is slow or unavailable.
4. The host controls play, pause, seek, and video changes, and can optionally set
   a subtitle URL or upload a local subtitle file for the current video. Guests
   follow the host's playback and can choose their own quality, volume, subtitle
   on/off setting, and cue timing offset.

Direct media links are played by the browser without contacting the resolver.
For Aparat page links, the frontend calls
`GET /api/watchparty/resolve?url=...`; the route loads the Aparat provider. The
provider tries Aparat's newer video-info endpoint first and the legacy endpoint
as a fallback. It returns HLS when enabled, otherwise the available MP4 qualities.
The resolver currently supports Aparat page links only.

## People panel

- The room view includes a collapsible **People** panel (closed by default) that
  shows who is currently in the room.
- Each entry shows the server-resolved display name, a **Host** label for the
  room host, and a **You** marker for your own identity.
- The host can toggle **Wait for this guest** per guest (off by default, never
  for the host). Everyone can see which guests are waited for and which are
  currently buffering. Each guest also shows how many stalls they reported in
  the last 10 minutes (server-side, reset on restart).
- The list is fetched on join/reconnect and updated from existing realtime
  join/leave (and name-change) system events. No periodic polling.
- It uses the same presence freshness as room counts (30 seconds) and the same
  leave detection (explicit leave is immediate; closed tab/lost connection is
  removed after about 1-2 minutes).

## Wait for this guest

- There is no global "wait for guests" option. The host chooses specific guests.
- Selections are stored per room by guest identity, so a selected guest who
  reconnects with the same guest identity stays selected.
- When a selected guest's player stalls for more than 2 seconds while the room is
  playing (not during first load after joining), the room pauses at the host
  position and shows who is being waited for. Non-selected guest stalls never
  pause the room (they are only counted).
- When the stalled guest has at least 5 seconds buffered (or reaches the end),
  they report ready. When no waited guest is stalled, the room resumes only if it
  was playing before the stall. A manual host pause stays paused.
- Switching a waited guest off releases them immediately. Leaving/disconnecting
  guests are released by the usual leave/stale-presence rules. Host waiting keeps
  priority over guest waiting.

## Room chat

- Each room has a lightweight chat. Messages are stored one row per message in
  `watch_messages` and broadcast over the same room realtime topic.
- Join/leave system messages appear as muted chat lines (for example
  `Guest-1 joined` / `Guest-1 left`). They are broadcast as realtime `type:
  "system"` events only (not stored in `watch_messages`, not in chat history,
  and not counted toward message limits). The joining participant does not see
  their own join line.
- Explicit leave (Leave button) announces immediately. Closing a tab or losing
  connection without a report is announced by the cleanup cron after the presence
  record has been stale for 180 seconds (detection/announcement takes about 3 to
  4 minutes), then that stale presence is removed. The 180s threshold tolerates
  brief phone lock/app-switch; clients also send a presence heartbeat immediately
  when the tab becomes visible again. Refreshing within 180 seconds keeps the
  same presence alive and produces no join/leave spam.
- Connection notices: when a guest browser goes offline (or a request fails at
  the network level, not an HTTP error status), it reports `connection-lost` as
  soon as it can and `connection-restored` on recovery. Chat shows muted lines
  like `Guest-2 lost connection` / `Guest-2 reconnected`; the People panel marks
  that person as `Reconnecting` until the connection is back. If a report cannot
  be delivered, the cleanup cron still detects the lost connection via stale
  presence. Explicit leave and closed tabs keep the existing `left` line; the
  reported and unreported paths never duplicate the same loss message.
- A guest can send at most 5 messages per 10 seconds in a room. Extra messages
  return HTTP `429` with a clear English error, and the typed text stays in the
  input.
- Each room keeps only the newest 400 chat messages. Older messages are trimmed
  automatically after inserts.
- Chat messages include the movie timeline timestamp when playback is known;
  before playback starts the timestamp is `[00:00:00]`.

## Subtitles

- The host can set an optional subtitle URL (HTTP(S) ending in `.vtt` or `.srt`,
  up to 2000 characters) or use **Upload subtitles** next to the URL field to
  pick a local `.srt`, `.vtt`, or `.zip` file. RAR is not supported and shows an
  explicit message. For ZIP archives, the host chooses which `.srt`/`.vtt` entry
  to use; ZIPs are limited to 5 MB, 50 entries, and 2 MB per entry.
- Clearing the URL field removes the current subtitle source, and changing the
  video clears both the URL and an uploaded subtitle automatically. External and
  uploaded sources replace each other.
- External URLs are validated (local-network and loopback hosts such as
  `localhost`, `127.x`, `10.x`, `172.16-31.x`, `192.168.x`, `169.254.x`, and
  `.local` are blocked) and the server never fetches them; the subtitle host
  must allow cross-origin access (CORS). Uploaded files are decoded in the
  browser (strict UTF-8 with `windows-1256` fallback and BOM stripping),
  converted/sanitized to clean WebVTT, and sent to the server (max 500 KB,
  `WEBVTT` header, valid cue timings, max 5000 cues, 5 changes/min/room).
  Only WebVTT text and a version number are stored on the room; subtitle text is
  never included in room state or realtime broadcasts. Guests fetch the
  same-origin `/api/watchparty/rooms/{roomId}/subtitle.vtt?v=<version>` endpoint
  (served as `text/vtt` with an ETag). Changing subtitles does not pause or
  desync the room.
- Every browser fetches the file itself, converts `.srt` to WebVTT on the client
  (comma to dot in timestamps plus a `WEBVTT` header), and attaches a `TextTrack`
  to the video via a Blob URL. Cues are rendered as plain text only (no
  `innerHTML`), with Persian and other RTL text supported.
- Each user has a **Subtitles: Off / On** button, remembered per browser and off
  by default, available in the player and inside fullscreen via the auto-hiding
  fullscreen controls. **-0.5s** / **+0.5s** buttons shift cue timing for that
  browser only (remembered per browser, reset when the subtitle changes) without
  changing playback sync. Cue text uses larger type on phones, a dark outline,
  and a position clear of the fullscreen controls.
- If the subtitle file cannot be loaded (CORS, 404, or invalid file), a short
  English message appears and the video keeps playing. An HTTP subtitle link on
  an HTTPS page is blocked by browsers as mixed content.

## How room sync works

### Rooms and host access

- `POST /api/watchparty/rooms/create` creates a room with an optional name and
  an optional boolean `isPrivate` (default `false`), and generates a random
  48-character host token. Only the SHA-256 hash of the token is stored in the
  `watch_rooms` record. Public rooms are listed; private rooms are unlisted and
  are joined only through their invite link (`?room=<roomId>`).
- Both room types join the same way by ID. Private rooms are not access-controlled
  beyond being unlisted, so anyone who has the room ID or link can open them.
- The plaintext host token is returned once to the creating browser, which keeps
  it in `localStorage` under `watch-party-host:<roomId>`. It is not included in
  the share link or in room state responses.
- The same browser also sends a random 32-character owner ID, kept in
  `localStorage` under `watch-party-owner-id`. The server stores only its
  SHA-256 hash in `ownerIdHash`; the plaintext owner ID is never stored.
- The server stores only the SHA-256 hash of the client IP from `e.realIP()` in
  `clientIpHash`. No plaintext IP address is written to `watch_rooms`.
- Room creation allows one live room per owner ID and three live rooms per client
  IP. A second room for the same owner returns `409` with `{ error, roomId }`;
  the lobby shows a limit message and an **Open existing room** button.
  A fourth live room from the same IP returns `429`. The limit checks and the
  insert run in one transaction, so a rejected request leaves no room behind.
- A room is live for these limits while it is younger than 12 hours and its
  `last_activity_at` is within the last hour.
- If PocketBase runs behind a reverse proxy, configure its Trusted proxy headers
  in Settings so `e.realIP()` receives the forwarded client IP. Only trust proxy
  headers when PocketBase itself is not directly reachable, because clients can
  spoof those headers otherwise. Without a trusted proxy, `e.realIP()` falls back
  to the socket's remote IP.
- Host-only routes require the token: `POST /api/watchparty/rooms/{roomId}/command`
  and `POST /api/watchparty/rooms/{roomId}/delete`. Requests without the matching
  token are rejected.
- Guests open `?room=<roomId>`, preview the room state, and join. They cannot
  control playback; guest video controls are disabled and commands without the
  host token are rejected by the server.

### Guest identities

- `POST /api/watchparty/guests` creates a guest identity, assigns the next
  sequential number atomically (`Guest-1`, `Guest-2`, ...), and returns a secret
  guest token. The browser stores the token in `localStorage` under
  `watch-party-guest-token`.
- The server stores only a SHA-256 hash of the token in the `watch_guests`
  collection; the plaintext token is never stored. The collection API rules are
  locked.
- `POST /api/watchparty/guests/session` resolves an existing token to the current
  guest number and display name. If the stored token is unknown, the client
  requests a new identity.
- `POST /api/watchparty/guests/name` updates the display name. Names are trimmed,
  must be 1-24 characters when non-empty, must not contain control characters,
  and names starting with `Guest-` are reserved. An empty name restores the
  default `Guest-<number>`.
- The current name is shown in the UI and rendered with `textContent` only.

### State updates and realtime

- `GET /api/watchparty/rooms/{roomId}` returns the room's name, original video
  URL, `subtitleUrl`, playing state, position, `stateTimestamp`, current
  `serverNow`, an `active` flag based on the 12-hour lifetime and 1-hour activity
  cutoffs, and `isPrivate`.
- `GET /api/watchparty/rooms/{roomId}/subtitle.vtt` serves uploaded WebVTT as
  `text/vtt` with an ETag, or `404` when no subtitle is uploaded.
- Host commands are sent to `POST /api/watchparty/rooms/{roomId}/command` with
  actions `setVideo`, `setSubtitle`, `setUploadedSubtitle`, `play`, `pause`,
  `seek`, `wait`, or `heartbeat`.
- After a valid command, the server saves the new state and broadcasts it on the
  PocketBase realtime topic `watchparty-room-<roomId>`.
- Guests subscribe to that topic through PocketBase's `/api/realtime` endpoint.
  The hook only permits subscriptions to room topics that belong to an existing
  room.
- When a room is deleted by its host or by cleanup, the server broadcasts a
  `deleted` event before removing the room record so connected guests leave the
  room view.

### Host buffering / quality-switch waiting

- If the host's video stalls for more than 1.5 seconds (not a user seek) or the host changes quality, the room enters a waiting state at the host's current position and guests see "Waiting for the host...".
- Guests are not pulled back by host buffering. Guest stalls/quality changes do not affect others.
- When the host recovers at the same position, playback resumes only if the room was playing before the stall. If the host paused manually during the stall, the room stays paused.
- If the host cannot recover within 30 seconds, the room stays paused and the host sees an error.

### Playback drift and presence

- While a video is loaded, the host sends a heartbeat every 5 seconds with its
  current position and playing state.
- Guests estimate the room clock using the server's `serverNow` value and the
  request timing. When playing, the expected position is the saved position plus
  elapsed time. A guest seeks only when its current position differs from the
  expected position by more than 1.5 seconds, and mirrors the host's play/pause
  state.
- Each joined browser sends a presence heartbeat every 10 seconds.
  `POST /api/watchparty/rooms/{roomId}/presence` updates `last_activity_at` and
  the participant's `lastSeenAt`.
- The active-room list counts a participant as online when `lastSeenAt` is within
  the last 30 seconds.
- `GET /api/watchparty/rooms` lists public rooms created within the last 12 hours
  whose `last_activity_at` is within the last hour, newest activity first. The
  database filter excludes `isPrivate = true`, so private rooms do not consume
  page slots. The default page size is 20, the maximum is 50, and `offset` is
  capped at 10000.
- `POST /api/watchparty/rooms/{roomId}/leave` removes the caller's presence and
  is idempotent. Deleting a room removes its presence records and the room itself.
- `pb_hooks/cleanup.pb.js` runs every 10 minutes. It deletes presence records
  older than 5 minutes, rooms created more than 12 hours ago even if they are
  still being watched, and rooms whose `last_activity_at` is older than 1 hour
  (including rooms that were never joined).

### Authorization model

The `watch_rooms` and `watch_room_presence` collections have all collection API
rules locked. Clients cannot read or write them directly; all access goes through
the custom routes in `pb_hooks/rooms.pb.js`.

## Known limitations

- **Public room list:** `GET /api/watchparty/rooms` is unauthenticated and lists
  active public rooms, including their IDs, names, last activity, and online
  count. Anyone who can reach the server can discover and join listed rooms.
- **Private means unlisted, not access-controlled:** private rooms are omitted
  from the room list, but anyone who knows or receives the room link can still
  open and join them.
- **Cleanup runs every 10 minutes, not immediately:** `pb_hooks/cleanup.pb.js`
  deletes presence records with `lastSeenAt` older than 5 minutes, rooms created
  more than 12 hours ago, and rooms with `last_activity_at` older than 1 hour,
  together with their presence records. It broadcasts a `deleted` event before
  removal. Because the job runs every 10 minutes, expired records can remain
  until the next run, and deleted rooms cannot be recovered.
- **No general rate limiting:** the custom routes do not rate-limit resolver
  requests, commands, or presence updates. Room creation has the per-browser and
  per-IP caps described above; chat (5/10s/guest), system chat (10/min/room),
  wait-for-guest config (30/min/room), and uploaded subtitle changes
  (5/min/room) have their own limits.
- **Shared client IPs:** the three-room limit is per client IP, so users behind
  the same NAT or proxy share that quota unless a trusted proxy supplies distinct
  client IPs.
- **Limited source support:** only direct media links and Aparat page links are
  supported. Other page links, including YouTube, are not resolved.
- **No video or subtitle proxy:** playback and subtitle loads go directly from
  the browser to the source host, so CORS, referrer, mixed-content, and codec
  restrictions are handled by the browser. In particular, an HTTP media or
  subtitle URL on an HTTPS page is rejected, and MKV playback depends on
  browser/OS codec support.
- **No user accounts or passwords:** host access is based only on the host token,
  and rooms are not password-protected.

## Reference data

`docs/sample.json` is a captured example of an Aparat video-info API response,
kept for reference when working on the Aparat provider. It is not loaded by the
application at runtime.
