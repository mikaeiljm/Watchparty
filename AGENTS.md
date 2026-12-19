# AGENTS.md

## Project shape
- PocketBase 0.43.0 app with no npm build/lint/typecheck tooling. API tests use Node's built-in `node:test`; do not reintroduce `package.json` or `node_modules`.
- `pb_public/` is the static frontend; it uses native ES modules under `pb_public/js/` with `main.js` as the entry point. No bundler, framework, or npm packages. Keep shared mutable state in `pb_public/js/state.js` and avoid circular imports.
- `pb_hooks/` holds custom routes/hooks, `pb_migrations/` holds schema migrations, and `pb_data/` is ignored runtime state.
- `tests/` holds Node `node:test` API tests; `docs/manual-test.md` is the two-browser checklist. Node is development-only.
- `./pocketbase` is expected at the repo root and is gitignored. Keep the version at 0.43.0 unless explicitly upgrading.
- Keep UI/README branding generic ("Watch Party"); mention Aparat only as a supported source/provider or in Aparat-specific errors.
- All UI copy, docs, and error messages are English. Do not add Persian text; the only exception is the captured Aparat API data in `docs/sample.json`.

## Run and verify
- Run from the repo root so PocketBase finds `pb_public/`, `pb_hooks/`, and `pb_data/`.
- `./pocketbase serve` serves the app at <http://127.0.0.1:8090>; use `--http 127.0.0.1:8091` if the port is busy.
- `serve` applies migrations automatically; `./pocketbase migrate up` applies them manually.
- Run API tests with `node --test tests/` (Node 18+). The suite starts its own PocketBase on a free port with a temporary `--dir` plus explicit `--hooksDir`, `--migrationsDir`, and `--publicDir`, then stops it and removes the temp dirs. It copies `pb_hooks/` into a temporary hooks dir and adds `tests/fixtures/api-hooks.pb.js` so it can trigger cleanup and inspect room metadata. Keep test-only routes in that fixture, never in `pb_hooks/`. It requires `./pocketbase` and must not depend on Aparat or network access.
- Smoke-test with a running server:
  - `curl -s http://127.0.0.1:8090/api/health`
  - `curl -s http://127.0.0.1:8090/api/watchparty/rooms`
  - `curl -s 'http://127.0.0.1:8090/api/watchparty/resolve?url=not-a-url'` → `400` JSON.
- Unknown paths fall through to `pb_public/index.html` with `200` HTML. Verify API routes by body/content type, not status alone.
- `node --check <file>` can syntax-check JS. Node is not a runtime dependency.

## PocketBase hook gotchas
- A file must end in `.pb.js` to be auto-loaded as a hook. Plain `.js` helper modules such as `pb_hooks/providers/aparat.js` must be loaded with `require(`${__hooks}/...`)`.
- Each handler is serialized into an isolated JSVM context. Do not reference module-scope helpers directly inside a handler; require them inside the handler or define them inside it.
- `pb_hooks/resolve.pb.js` owns the generic `GET /api/watchparty/resolve` route. Aparat-specific parsing and API logic belong in `pb_hooks/providers/aparat.js`.
- Supported sources are only direct HTTP(S) `.mp4`, `.webm`, `.mkv`, `.m3u8` links and Aparat `/v/HASH` page links. Do not add YouTube or other extractors unless explicitly requested.
- `pb_hooks/rooms.pb.js` owns rooms and realtime sync. Preserve host-token checks, the `watchparty-room-<roomId>` topic, the 5s host heartbeat, 10s guest presence, and >1.5s drift correction. Room state includes a `waiting` flag for host buffering/quality-switch stalls; guests should show “Waiting for the host...” and must not be pulled back by host buffering.
- Room creation runs in one `e.app.runInTransaction` and stores only SHA-256 hashes of the browser `ownerId` (`ownerIdHash`) and `e.realIP()` (`clientIpHash`). It accepts an optional boolean `isPrivate` (default `false`). It allows one live room per owner and three per client IP, returning `409` with the existing `roomId` or `429`, and rolls back the insert on rejection. A room is live while `created_at` is within 12 hours and `last_activity_at` is within 1 hour.
- `GET /api/watchparty/rooms` must keep excluding private rooms in the database filter (`isPrivate = false`), not after pagination, so private rooms never consume page slots. Private rooms still open and join normally by `?room=<roomId>`; privacy means unlisted, not access-controlled.
- `?room=<roomId>` links show a dedicated invite card instead of the lobby. Keep the explicit **Join room** click (no auto-join), and restore the lobby when the guest joins, leaves, is deleted, selects **Back to room list**, or opens an invalid link.
- If PocketBase runs behind a reverse proxy, configure its Trusted proxy headers so `e.realIP()` sees the forwarded client IP. Only trust those headers when PocketBase is not directly reachable; otherwise `realIP()` can be spoofed.
- `pb_hooks/cleanup.pb.js` owns both cron jobs: `watchparty-cleanup` runs every minute, announces disconnect `left` system chat events for presence records with `lastSeenAt` older than 180 seconds (then deletes those stale presence records), and also deletes rooms created over 12 hours ago or with `last_activity_at` over 1 hour old (plus their presence), broadcasting `deleted` before room removal; per-minute `watchparty-stale-playback` flips `playing` to false when `stateTimestamp` is over 60 seconds old and broadcasts the canonical waiting state. Cron handlers are isolated too; keep the work inside the callback and use `$app` there.
- `pb_hooks/lib/system-chat.js` is the shared server-side builder/broadcaster for realtime chat system events (`type:"system"`, generic `kind`). System events are not stored in `watch_messages`; resolve display names on the server and keep flood protection (10/min/room).
- Sync state payload contract is documented in `docs/sync-contract.md`. `pb_hooks/lib/room-state.js` is the single source of truth for room state payload building/broadcast (`require(\`${__hooks}/lib/room-state.js\`)` inside handlers); command route, GET room, and stale-playback cron must use it.

- Every UI change must work on desktop and phones (responsive layout, touch targets, and no horizontal overflow).
- Never rewrite fullscreen CSS or JS during UI work; treat `pb_public/js/fullscreen.js` and fullscreen-related styles as regression-sensitive and only make minimal, verified fixes.

## Data and migrations
- Do not edit already-applied migrations; add a new timestamped file in `pb_migrations/` instead.
- `watch_rooms` stores `created_at` (numeric milliseconds), `ownerIdHash`, `clientIpHash`, and `isPrivate` in addition to the host token hash and playback state; only hashes of the owner ID and client IP are stored. Existing rooms remain public (`isPrivate = false`).
- `watch_rooms` and `watch_room_presence` have locked collection API rules; access them through the custom routes, not direct collection APIs.
- `watch_messages` stores room chat (one row per message) with locked API rules. It includes `guestId` and indexes `(roomId, createdAt)` and `(roomId, guestId, createdAt)`. Chat POST enforces 5 messages / 10 seconds / guest / room (429), inserts+rate-check atomically in a transaction, and trims to the newest 400 messages per room with one parameterized SQL delete. Room deletion/cleanup must remove all room messages.
- `docs/sample.json` is only a captured Aparat API example, not runtime input.
- Keep `.gitignore` covering `/pocketbase`, `/pb_data/`, and `/node_modules/`.
