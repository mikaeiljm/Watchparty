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
passes `--hooksDir`, `--migrationsDir`, and `--publicDir`. It stops the server
and deletes the temporary directory when finished. The tests only exercise local
API routes; invalid resolver cases do not contact Aparat or any other external
service.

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
pb_hooks/
  resolve.pb.js       Generic resolver route: GET /api/watchparty/resolve
  rooms.pb.js         Room API and realtime subscription rules
  cleanup.pb.js       Hourly cleanup and per-minute stale-playback cron jobs
  providers/
    aparat.js         Aparat URL parsing and Aparat API resolution
pb_migrations/        Collection migrations for rooms and presence
pb_data/              PocketBase runtime data (ignored by Git, created on first run)
tests/
  api.test.js         Node API tests (start a temporary PocketBase)
docs/
  sample.json         Captured example of an Aparat video-info API response
  manual-test.md      Two-browser manual checklist
pocketbase            PocketBase 0.43.0 executable (ignored by Git, not committed)
```

## Using the app

1. From the lobby, optionally enter a room name (up to 80 characters) and select
   **Create room**. The host receives a share link.
2. As host, enter a direct media link or an Aparat page link.
3. Share the room link (`?room=<roomId>`) with guests. Guests open the link and
   select **ورود به اتاق** to join.
4. The host controls play, pause, seek, and video changes. Guests follow the
   host's playback and can choose their own quality and volume.

Direct media links are played by the browser without contacting the resolver.
For Aparat page links, the frontend calls
`GET /api/watchparty/resolve?url=...`; the route loads the Aparat provider. The
provider tries Aparat's newer video-info endpoint first and the legacy endpoint
as a fallback. It returns HLS when enabled, otherwise the available MP4 qualities.
The resolver currently supports Aparat page links only.

## How room sync works

### Rooms and host access

- `POST /api/watchparty/rooms/create` creates a room with an optional name and
  generates a random 48-character host token. Only the SHA-256 hash of the token
  is stored in the `watch_rooms` record.
- The plaintext host token is returned once to the creating browser, which keeps
  it in `localStorage` under `watch-party-host:<roomId>`. It is not included in
  the share link or in room state responses.
- Host-only routes require the token: `POST /api/watchparty/rooms/{roomId}/command`
  and `POST /api/watchparty/rooms/{roomId}/delete`. Requests without the matching
  token are rejected.
- Guests open `?room=<roomId>`, preview the room state, and join. They cannot
  control playback; guest video controls are disabled and commands without the
  host token are rejected by the server.

### State updates and realtime

- `GET /api/watchparty/rooms/{roomId}` returns the room's original video URL,
  playing state, position, `stateTimestamp`, and current `serverNow`.
- Host commands are sent to `POST /api/watchparty/rooms/{roomId}/command` with
  actions `setVideo`, `play`, `pause`, `seek`, or `heartbeat`.
- After a valid command, the server saves the new state and broadcasts it on the
  PocketBase realtime topic `watchparty-room-<roomId>`.
- Guests subscribe to that topic through PocketBase's `/api/realtime` endpoint.
  The hook only permits subscriptions to room topics that belong to an existing
  room.
- When a room is deleted, the server also broadcasts a `deleted` event so
  connected guests leave the room view.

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
- `GET /api/watchparty/rooms` lists rooms whose `last_activity_at` is within the
  last 24 hours, newest activity first. The default page size is 20, the maximum
  is 50, and `offset` is capped at 10000.
- `POST /api/watchparty/rooms/{roomId}/leave` removes the caller's presence and
  is idempotent. Deleting a room removes its presence records and the room itself.

### Authorization model

The `watch_rooms` and `watch_room_presence` collections have all collection API
rules locked. Clients cannot read or write them directly; all access goes through
the custom routes in `pb_hooks/rooms.pb.js`.

## Known limitations

- **Public room list:** `GET /api/watchparty/rooms` is unauthenticated and lists
  active rooms, including their IDs, names, last activity, and online count.
  Anyone who can reach the server can discover and join listed rooms.
- **Cleanup runs hourly, not immediately:** `pb_hooks/cleanup.pb.js` deletes
  presence records with `lastSeenAt` older than 5 minutes and rooms with
  `last_activity_at` older than 24 hours, together with their presence records.
  Because the job runs once an hour, stale records can remain until the next
  hourly run, and deleted rooms cannot be recovered.
- **No app-level rate limiting:** the custom routes do not add rate limits or
  quotas for room creation, resolver requests, commands, or presence updates.
- **Limited source support:** only direct media links and Aparat page links are
  supported. Other page links, including YouTube, are not resolved.
- **No video proxy:** playback goes directly from the browser to Aparat or the
  provided media host, so CORS, referrer, mixed-content, and codec restrictions
  are handled by the browser. In particular, an HTTP media URL on an HTTPS page
  is rejected, and MKV playback depends on browser/OS codec support.
- **No user accounts or passwords:** host access is based only on the host token,
  and rooms are not password-protected.

## Reference data

`docs/sample.json` is a captured example of an Aparat video-info API response,
kept for reference when working on the Aparat provider. It is not loaded by the
application at runtime.
