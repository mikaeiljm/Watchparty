# AGENTS.md

## Project shape
- PocketBase 0.43.0 app with no npm build/lint/typecheck tooling. API tests use Node's built-in `node:test`; do not reintroduce `package.json` or `node_modules`.
- `pb_public/` is the static frontend; it uses native ES modules under `pb_public/js/` with `main.js` as the entry point. No bundler, framework, or npm packages. Keep shared mutable state in `pb_public/js/state.js` and avoid circular imports.
- `pb_hooks/` holds custom routes/hooks, `pb_migrations/` holds schema migrations, and `pb_data/` is ignored runtime state.
- `tests/` holds Node `node:test` API tests; `docs/manual-test.md` is the two-browser checklist. Node is development-only.
- `./pocketbase` is expected at the repo root and is gitignored. Keep the version at 0.43.0 unless explicitly upgrading.
- Keep UI/README branding generic ("Watch Party"); mention Aparat only as a supported source/provider or in Aparat-specific errors.

## Run and verify
- Run from the repo root so PocketBase finds `pb_public/`, `pb_hooks/`, and `pb_data/`.
- `./pocketbase serve` serves the app at <http://127.0.0.1:8090>; use `--http 127.0.0.1:8091` if the port is busy.
- `serve` applies migrations automatically; `./pocketbase migrate up` applies them manually.
- Run API tests with `node --test tests/` (Node 18+). The suite starts its own PocketBase on a free port with a temporary `--dir` plus explicit `--hooksDir`, `--migrationsDir`, and `--publicDir`, then stops it and removes the temp dir. It requires `./pocketbase` and must not depend on Aparat or network access.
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
- `pb_hooks/rooms.pb.js` owns rooms and realtime sync. Preserve host-token checks, the `watchparty-room-<roomId>` topic, the 5s host heartbeat, 10s guest presence, and >1.5s drift correction.
- `pb_hooks/cleanup.pb.js` owns both cron jobs: hourly `watchparty-cleanup` deletes presence older than 5 minutes and rooms idle for over 24 hours (plus their presence); per-minute `watchparty-stale-playback` flips `playing` to false when `stateTimestamp` is over 60 seconds old and broadcasts the state. Cron handlers are isolated too; keep the work inside the callback and use `$app` there.

## Data and migrations
- Do not edit already-applied migrations; add a new timestamped file in `pb_migrations/` instead.
- `watch_rooms` and `watch_room_presence` have locked collection API rules; access them through the custom routes, not direct collection APIs.
- `docs/sample.json` is only a captured Aparat API example, not runtime input.
- Keep `.gitignore` covering `/pocketbase`, `/pb_data/`, and `/node_modules/`.
