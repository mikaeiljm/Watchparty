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

- Host commands: `setVideo`, `wait`, `play`, `pause`, `seek`, `heartbeat`
- Server cleanup: `stale-timeout` (stale playback cron)

## Who may send what

- Host only (requires valid host token): `POST /api/watchparty/rooms/{roomId}/command` with actions `setVideo`, `wait`, `play`, `pause`, `seek`, `heartbeat`.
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
- The cleanup cron runs every minute and treats presence records with `lastSeenAt` older than 60 seconds as disconnected: it broadcasts a `left` system chat event (when `guestId` is known) and then deletes that presence record. Detection/announcement takes about 1 to 2 minutes (60s staleness threshold + up to ~60s cron interval). A quick refresh within 60 seconds keeps the same presence record alive via heartbeats, so it produces no leave/join messages.

## Chat system events (current)

System chat events are **not stored** in `watch_messages`, do not count toward the chat message cap/history, and are not returned by the messages history endpoint. They are broadcast on the existing room realtime topic (`watchparty-room-<roomId>`).

Payload shape (generic/extensible):

- `type`: `"system"`
- `kind`: `"joined" | "left" | "name-changed"` (future kinds may be added, e.g. `"connection-lost"`)
- `guestId`: guest identity id (server-resolved)
- `displayName`: server-resolved display name at the time of the event
- `at`: server timestamp (ms)
- `roomId`: room id

Current producers:
- `POST /api/watchparty/rooms/{roomId}/presence`: emits `joined` only when a presence record is created for the first time (not on refresh/heartbeat updates).
- `POST /api/watchparty/rooms/{roomId}/leave`: emits `left` when an explicit leave removes an existing presence record.
- `watchparty-cleanup` cron: emits `left` for stale/disconnected presence records older than 60s before deleting them.
- `POST /api/watchparty/guests/name`: emits `name-changed` to active rooms where that guest has a presence record (used to refresh the people panel; no chat line is rendered).

Constraints:
- Display names are resolved on the server from the guest identity; clients must not supply/trust a name for system events.
- Flood protection: at most 10 system events per minute per room (extra events are dropped).
- Clients must render unknown `kind` values with a safe neutral fallback and must not show a system event back to its own `guestId`.

## People panel (current)

- `GET /api/watchparty/rooms/{roomId}/people` returns the current non-stale room participants.
- A participant is included only when their presence `lastSeenAt` is within the last 30 seconds (same freshness window as room online counts).
- Response shape: `{ roomId, hostGuestId, people: [{ guestId, displayName }] }`.
- `hostGuestId` is the room creator's guest identity id when known (set at room creation when a guest token was provided); clients use it to show the "Host" label.
- Only `guestId` and `displayName` are returned per person. **Never** return tokens, participantIds, owner/client IP hashes, or host tokens.
- Display names are resolved on the server from `watch_guests`; participants without a guest identity are shown as `"Guest"`.
- The client fetches the list on room join and on realtime reconnect, and updates it from existing realtime `joined`/`left` (and `name-changed`) system events. No periodic polling.
- The list follows the same join/leave detection as presence/chat: explicit leave is immediate; closed-tab/lost-connection removal is announced/removed by cleanup after ~1-2 minutes.

## Planned extension points (not implemented)

### (a) Optional "wait for guests"
- Add a room mode/setting where selected guest buffering/disconnect can place room into waiting.
- Represent with `waiting=true`, `playing=false`, and `waitingFor.kind="guest"` plus `guestId`/`displayName`.
- Clients already must render waiting message from `waitingFor` generically.

### (b) More system chat event kinds
- Add more informational system event kinds as needed (e.g. reconnect notices) using the same generic payload.
- Keep playback state and chat system events separate (chat is informational; room state remains authoritative for sync).

### (c) Disconnect-vs-leave notice
- Distinguish intentional leave (`POST /rooms/{id}/leave`, presence removed) from unexpected disconnect/stale presence (presence record ages out / heartbeat timeout without leave).
- When waiting is caused by unexpected disconnect, include/derive participant identity in `waitingFor` and show a notice naming who the room is waiting for.
- Do not treat an explicit leave the same as a connection loss.
