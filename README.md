# Aparat Watch Party Proof of Concept

This project now includes a PocketBase version alongside the original Node/Express version. The original Node files are intentionally still present; use the PocketBase command below to run the new version.

## Run with PocketBase

The included executable is PocketBase 0.43.0. From this directory:

```sh
./pocketbase serve
```

Open <http://127.0.0.1:8090>. If another process is already using that port, start PocketBase on another one:

```sh
./pocketbase serve --http 127.0.0.1:8091
```

PocketBase serves the frontend from `pb_public`, loads custom routes from `pb_hooks`, and applies this project's migrations from `pb_migrations`. Runtime data and generated JSVM declarations are in this project's `pb_data` directory, which is ignored by Git.

The resolver calls Aparat's video-info API with PocketBase's `$http.send`, using the newer endpoint first and the legacy endpoint as fallback. It returns HLS when enabled, or the MP4 quality links when HLS is unavailable. Each room member resolves the original video URL in their own browser, so quality remains a viewer-local choice. Direct `.mp4`, `.webm`, `.mkv`, and `.m3u8` URLs also go straight to the browser. The server does not fetch, proxy, download, or store video content or direct links.

The Aparat resolver route is `GET /api/watchparty/aparat?url=...`. Quality selection is per browser viewer. Unsupported MKV playback displays a Persian error, and an HTTP media URL on an HTTPS page is rejected with a mixed-content explanation.

## Watch-party rooms

On the PocketBase version, select **Create room** to create a room and a private host token. The token is stored in the host browser's localStorage and is not included in the share link or room updates. Guests open the share link and select **ورود به اتاق** before joining.

The `watch_rooms` collection is created by `pb_migrations/1797000200_create_watch_rooms.js`; all collection API rules are locked. Room state reads and host commands use custom routes in `pb_hooks/rooms.pb.js`. Guests receive state updates on a room-specific PocketBase realtime topic. Only requests with the room's host token can set its video URL or change playback state. Host heartbeats are sent every five seconds; guests use a server-clock offset and seek only when their playback differs by more than 1.5 seconds.

PocketBase applies the migration automatically when serving, or it can be applied manually with `./pocketbase migrate up`.

## Original Node version

The earlier Express implementation remains in `server.js` and `public/`; it can still be started with `npm install` and `npm start`. The PocketBase frontend is a separate copy in `pb_public`, so changes to either version do not overwrite the other.

## JSVM API reference

The installed binary generated `pb_data/types.d.ts` for PocketBase 0.43.0. That file was used to verify routing, migration, request/response, hashing, and realtime bindings. The hook keeps route helpers inside each handler because PocketBase serializes handlers into isolated JSVM contexts. See the [PocketBase migration docs](https://pocketbase.io/docs/js-migrations/), [routing docs](https://pocketbase.io/docs/js-routing/), [HTTP request docs](https://pocketbase.io/docs/js-sending-http-requests/), and [JSVM overview](https://pocketbase.io/docs/js-overview/).
