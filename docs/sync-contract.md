# Watch Party Sync Contract

This document describes the current room sync state contract and the intended extension points for future sync features. It is a contract/reference, not a full design for unimplemented features.

## State payload (canonical)

Built by `pb_hooks/lib/room-state.js` (`roomStateForRecord`) and used by:

- `POST /api/watchparty/rooms/{roomId}/command` responses (command route)
- `GET /api/watchparty/rooms/{roomId}` (room fetch; same fields, plus `roomName`/`active`/`isPrivate`)
- realtime broadcasts (`watchparty-room-<roomId>`), including stale-playback cron transitions

Payload fields:

- `roomId` (string): room id.
- `originalVideoUrl` (string): current source URL (empty before host sets video).
- `subtitleUrl` (string): optional subtitle URL for the current video; empty when unset or after `setVideo`. Either an external HTTP(S) `.vtt`/`.srt` URL (max 2000 characters, local-network/loopback hosts blocked, no server-side fetch) or a same-origin uploaded-subtitle path `/api/watchparty/rooms/{roomId}/subtitle.vtt?v=<subtitleVersion>`. Only the URL is ever included in state or realtime payloads; subtitle text is never broadcast.
- `playing` (boolean): authoritative playback intent.
- `waiting` (boolean): room is paused waiting for someone to recover.
- `waitingFor` (`null` or object): who/what the room is waiting for when `waiting` is true.
  - Current shape: `{ kind: "host" }`
  - Generic/extensible shape: `{ kind: "host" | "guest", guestId?, displayName? }`
  - Clients must render from `waitingFor` and must not assume host-only waiting.
- `position` (number): authoritative playback position in seconds.
- `stateTimestamp` (number, ms): server timestamp for this authoritative state.
- `serverNow` (number, ms): server clock at response/broadcast time (used by clients for clock offset estimation).
- `action` (string, optional): command/reason that produced the state (present on command responses/broadcasts where available).

`action` values currently produced:

- Host commands: `setVideo`, `setSubtitle`, `setUploadedSubtitle`, `wait`, `play`, `pause`, `seek`, `heartbeat`
- Server cleanup: `stale-timeout` (stale playback cron)

## Who may send what

- Host only (requires valid host token): `POST /api/watchparty/rooms/{roomId}/command` with actions `setVideo`, `setSubtitle`, `setUploadedSubtitle`, `wait`, `play`, `pause`, `seek`, `heartbeat`.
- Guests: no playback control commands; they receive state via realtime subscription and can fetch room state.
- Server (cron/internal): may persist and broadcast authoritative state transitions (e.g. stale playback timeout).

## Guest reaction rules (current)

- States older than the latest applied `stateTimestamp` are ignored.
- `waiting=true`:
  - pause locally, clear local stale-host freeze, show waiting message from `waitingFor`.
  - keep position pinned to host/waiting position (only large drift correction >5s while waiting).
- Normal playback sync (not waiting, not locally stale-frozen):
  - periodic `heartbeat` updates tolerate drift up to **10s** (no seek for small jitter/drift).
  - explicit host commands (`seek`, `play`, `pause`, `setVideo`, and non-heartbeat recovery states) are followed promptly when drift is > **1.5s**.
  - play/pause is applied to match authoritative state.
- Local stale-host safety (guest-side): if a playing state becomes stale (>12s by server-clock-adjusted age), guest pauses locally, freezes extrapolation, and shows waiting-for-host UI until a fresh authoritative non-stale state arrives. This is a safety net; server-side transitions are authoritative when present.
- A `subtitleUrl` change (`action="setSubtitle"` or `action="setUploadedSubtitle"`) is metadata only: playback fields and `stateTimestamp` are untouched, so clients must not pause, seek, or resync because of it. `setVideo` clears both subtitle sources.

## Host behavior notes (current)

- Host sends `wait` when buffering/stall/quality switch is detected (after immediate local pause) and resumes with explicit `play`/`pause` after recovery.
- Heartbeats are periodic telemetry (5s) and are suppressed during active host wait/reload suppression.
- Manual pause is authoritative (`pause` action) and must not be resumed by heartbeats.

## Disconnect / staleness detection (today)

- Host heartbeat command updates room `stateTimestamp`/position while actively playing (and is ignored when room is waiting or manually paused).
- `watchparty-stale-playback` cron (every minute): if `playing=true` and `stateTimestamp` is older than 60s, it transitions room to `playing=false`, `waiting=true`, sets a fresh `stateTimestamp=now`, and broadcasts the full canonical state with `action="stale-timeout"`.
- Client-side stale guard (12s) provides fast local protection against guest drift/loops when host updates stop arriving.
- Presence heartbeats are separate (`watch_room_presence`) and used for room activity/participant liveness metadata, not playback control.
- Presence identity: `roomId` + `participantId` (session/browser tab id) is the unique presence key; `guestId` is stored as metadata for server-resolved system chat names.
- Explicit leave (`POST /rooms/{id}/leave`) removes that presence record immediately.
- The cleanup cron runs every minute and treats presence records with `lastSeenAt` older than 180 seconds as disconnected: it broadcasts a `left` system chat event (when `guestId` is known) and then deletes that presence record. Detection/announcement takes about 3 to 4 minutes (180s staleness threshold + up to ~60s cron interval). This tolerance avoids false left/joined churn when a phone is locked or the app is briefly switched away; clients also send a presence heartbeat immediately when the tab becomes visible again. A quick refresh within 180 seconds keeps the same presence record alive via heartbeats, so it produces no leave/join messages.

## Chat system events (current)

System chat events are **not stored** in `watch_messages`, do not count toward the chat message cap/history, and are not returned by the messages history endpoint. They are broadcast on the existing room realtime topic (`watchparty-room-<roomId>`).

Payload shape (generic/extensible):

- `type`: `"system"`
- `kind`: `"joined" | "left" | "name-changed" | "connection-lost" | "connection-restored"` (clients must tolerate future kinds)
- `guestId`: guest identity id (server-resolved)
- `displayName`: server-resolved display name at the time of the event
- `at`: server timestamp (ms)
- `roomId`: room id

Current producers:
- `POST /api/watchparty/rooms/{roomId}/presence`: emits `joined` only when a presence record is created for the first time (not on refresh/heartbeat updates). A heartbeat that returns an existing presence previously marked `reconnecting` emits `connection-restored`.
- `POST /api/watchparty/rooms/{roomId}/leave`: emits `left` when an explicit leave removes an existing presence record.
- `watchparty-cleanup` cron: emits `connection-lost` and then `left` for stale/disconnected presence records older than 180s before deleting them (if the client had already reported the loss, only `left` is emitted, so the two flows never duplicate the loss line).
- `POST /api/watchparty/rooms/{roomId}/connection`: guest-token report with `{ participantId, status: "lost" | "restored" }`; requires a valid guest token and a presence for that guest in the room. Emits `connection-lost` / `connection-restored` and marks presence `reconnecting` / `active`. Duplicate reports are deduped (no duplicate system line).
- `POST /api/watchparty/guests/name`: emits `name-changed` to active rooms where that guest has a presence record (used to refresh the people panel; no chat line is rendered).

Constraints:
- Display names are resolved on the server from the guest identity; clients must not supply/trust a name for system events.
- Flood protection: at most 10 system events per minute per room (extra events are dropped).
- Clients must render unknown `kind` values with a safe neutral fallback and must not show a system event back to its own `guestId`.

## People panel (current)

- `GET /api/watchparty/rooms/{roomId}/people` returns the current non-stale room participants.
- A participant is included only when their presence `lastSeenAt` is within the last 30 seconds (same freshness window as room online counts).
- Response shape: `{ roomId, hostGuestId, waitForGuestIds, people: [{ guestId, displayName, connectionStatus, waitForGuest, stallCount10m, stalled }] }`.
- `hostGuestId` is the room creator's guest identity id when known (set at room creation when a guest token was provided); clients use it to show the "Host" label.
- `waitForGuestIds` is the per-room host-selected guestId list (persisted in `watch_rooms` as JSON text). Only guestIds are stored.
- Per person: `connectionStatus` is `"active"` or `"reconnecting"` (from presence state); `waitForGuest` is whether the host selected that guest; `stallCount10m` is the number of accepted stall reports in the last 10 minutes (server app-store counter, bounded, reset on restart); `stalled` is true while that guest is in the current guest-wait stalled set.
- Only safe people fields are returned. **Never** return tokens, participantIds, owner/client IP hashes, or host tokens.
- Display names are resolved on the server from `watch_guests`; participants without a guest identity are shown as `"Guest"`.
- The client fetches the list on room join and on realtime reconnect, and updates it from realtime `joined`/`left`, `connection-lost`/`connection-restored`, and `name-changed` system events. No periodic polling.
- The list follows the same join/leave detection as presence/chat: explicit leave is immediate; closed-tab/lost-connection removal is announced/removed by cleanup after ~3-4 minutes. A reported/unreported connection loss marks the participant as `reconnecting` (shown as “Reconnecting”) until a heartbeat or restore report clears it; an explicit leave removes the participant.

## Wait-for-this-guest (current, part 2)

- No global "wait for guests" option. The host can toggle **Wait for this guest** per guest in the People panel (never for the host). Selections are stored per room by `guestId` in `watch_rooms.waitForGuestIds` (JSON text). Reconnecting with the same guestId keeps selection.
- `POST /api/watchparty/rooms/{roomId}/wait-for-guest` (host token required): body `{ hostToken, guestId, enabled }`. Validates host token and guestId, rate-limited (30/min/room). Switching off a guest that the room is currently waiting for releases that guest immediately and resumes by the usual rule (resume only if room was playing before the stall).
- `POST /api/watchparty/rooms/{roomId}/stall` (guest token required): body `{ guestToken, status: "stalled" | "ready" }`. Server accepts only a valid guest token with an active presence in that room; display name resolved server-side. Rate-limited to 1 report/second/guest/room.
- A `stalled` report from a **not selected** guest never pauses the room; it is only counted (`stallCount10m`, last 10 minutes, app-store, bounded, reset on restart).
- A `stalled` report from a **selected** guest (while room is playing and not in host wait) adds guest to the stalled set and pauses room at host position with `waiting=true`, `waitingFor={kind:"guest", guestId, displayName}` (several: `"Waiting for <name> and N others"`). Guests who are not stalled pause in place and must not seek backward.
- A `ready` report (or end) removes guest from stalled set. When stalled set becomes empty, room resumes only if it was playing before the stall; manual host pause stays paused.
- Guest leave/stale presence removes guest from stalled set; if empty, resume by usual rule.
- Existing host waiting keeps priority over guest waiting. Host play/pause/seek/setVideo clears guest-wait stalled set. No timeouts; no automatic rules.

## Subtitles (current)

- Two host-only commands on `POST /api/watchparty/rooms/{roomId}/command` (non-hosts get `403`):
  - `action="setSubtitle"` with `subtitleUrl` (empty string clears). Validation in `pb_hooks/lib/subtitle-url.js`: HTTP(S) only, path ending in `.vtt` or `.srt`, max 2000 characters, local-network/loopback hosts blocked (including `localhost`, `127.x`, `10.x`, `172.16-31.x`, `192.168.x`, `169.254.x`, `.local`, numeric/hex IP forms, and IPv6 loopback/link-local/mapped-private). Invalid values return `400`.
  - `action="setUploadedSubtitle"` with `subtitleVtt` (clean WebVTT text; empty string clears). Validation in `pb_hooks/lib/subtitle-url.js`: max 500 KB UTF-8, starts with `WEBVTT`, valid cue timings, at least 1 and at most 5000 cues. Invalid values return `400`; accepted changes are rate-limited to 5 per minute per room (`429`).
- Setting one source replaces the other; `setVideo` clears both.
- `watch_rooms.subtitleUrl` (migration `1797001800_room_subtitle_url.js`) stores either the external URL or the same-origin path `/api/watchparty/rooms/{roomId}/subtitle.vtt?v=<subtitleVersion>`. `watch_rooms.subtitleVtt` and `watch_rooms.subtitleVersion` (migration `1797001900_room_uploaded_subtitle.js`) store uploaded WebVTT text and a monotonically increasing cache version; `subtitleVtt` is hidden and never included in state or realtime payloads.
- Both commands perform field-level SQL updates and broadcast the canonical room state (`action="setSubtitle"` or `action="setUploadedSubtitle"`); `playing`, `position`, `waiting`, and `stateTimestamp` are unchanged. Deleting a room deletes the stored subtitle with it.
- `GET /api/watchparty/rooms/{roomId}/subtitle.vtt` serves the uploaded WebVTT as `text/vtt; charset=utf-8` with an ETag based on room id + `subtitleVersion` (`304` on matching `If-None-Match`; `404` when empty or room missing).
- The host picks a local `.srt`, `.vtt`, or `.zip` with **Upload subtitles**. ZIPs are parsed in-browser with no dependencies (central directory + `DecompressionStream("deflate-raw")`; limits: ZIP ≤ 5 MB, entry ≤ 2 MB, ≤ 50 entries, Store/Deflate only, no encryption). `.srt`/`.vtt` entries are listed for host selection; RAR is rejected with an English message. Bytes are decoded as strict UTF-8 with `windows-1256` fallback and BOM stripping, converted/sanitized to WebVTT, escaped, and only clean WebVTT is sent to the server.
- Each client fetches `subtitleUrl` in its own browser using the same decoding path (external subtitle hosts must allow CORS), converts `.srt` to WebVTT client-side (comma to dot in timestamps, `WEBVTT` header, escape markup), creates a Blob URL, and attaches a `<track>` element to the video as a `TextTrack`. Cues are rendered as plain text (`textContent`) in an overlay; no `innerHTML`.
- Subtitle on/off is a per-browser preference stored in `localStorage` (`watch-party-subtitles-enabled`), off by default, available to hosts and guests, and also available inside fullscreen via the auto-hiding fullscreen controls. A fetch/parse failure shows a short English error and never pauses playback.
- `-0.5s` / `+0.5s` buttons shift cue timing for that browser only (stored in `localStorage` as `watch-party-subtitle-offset`, bounded to ±60s) and reset whenever `subtitleUrl` changes; playback sync is untouched.

## Planned extension points (not implemented)

### (a) Optional "wait for guests"
- Add a room mode/setting where selected guest buffering/disconnect can place room into waiting.
- Represent with `waiting=true`, `playing=false`, and `waitingFor.kind="guest"` plus `guestId`/`displayName`.
- Clients already must render waiting message from `waitingFor` generically.

### (b) More system chat event kinds
- Add more informational system event kinds as needed (e.g. reconnect notices) using the same generic payload.
- Keep playback state and chat system events separate (chat is informational; room state remains authoritative for sync).

### (c) Disconnect-vs-leave notice
- Intentional leave (`POST /rooms/{id}/leave`) removes presence and emits `left` only. Closed tabs / unreported disconnects age out in the cleanup cron and emit `connection-lost` followed by `left`. Client-reported losses emit `connection-lost` immediately and `connection-restored` on recovery; a later stale/leave cleanup emits only `left`, avoiding duplicate or contradictory lines for the same participant.
- A guest client reports `lost` on browser `offline` and on transport-level request failures (not HTTP error statuses), and `restored` when the browser comes back online or the next request succeeds. If the report cannot be delivered, cleanup still detects stale presence.
- System events for connection notices use the same generic payload, rate limit, and realtime-only storage rules as other system chat kinds. Names are always resolved on the server; reports require a valid guest token with presence in the room and never send a name.
