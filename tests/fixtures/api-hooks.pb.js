/// <reference path="../../pb_data/types.d.ts" />

// Test-only routes. tests/api.test.js copies this file into a temporary hooks
// directory; it is never loaded by the production pb_hooks directory.

routerAdd("POST", "/api/watchparty/test/cleanup", (e) => {
  const jobs = $app.cron().jobs();
  for (const job of jobs) {
    if (job.id() === "watchparty-cleanup") {
      job.run();
      return e.json(200, { ok: true });
    }
  }
  return e.json(500, { error: "watchparty-cleanup job not found." });
});

routerAdd("POST", "/api/watchparty/test/stale-playback", (e) => {
  const jobs = $app.cron().jobs();
  for (const job of jobs) {
    if (job.id() === "watchparty-stale-playback") {
      job.run();
      return e.json(200, { ok: true });
    }
  }
  return e.json(500, { error: "watchparty-stale-playback job not found." });
});

routerAdd("POST", "/api/watchparty/test/room", (e) => {
  const body = e.requestInfo().body || {};
  let room;
  try {
    room = $app.findRecordById("watch_rooms", String(body.roomId || ""));
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  if (typeof body.createdAt === "number" && isFinite(body.createdAt)) {
    room.set("created_at", body.createdAt);
  }
  if (typeof body.lastActivityAt === "number" && isFinite(body.lastActivityAt)) {
    room.set("last_activity_at", body.lastActivityAt);
  }
  if (typeof body.stateTimestamp === "number" && isFinite(body.stateTimestamp)) {
    room.set("stateTimestamp", body.stateTimestamp);
  }
  if (typeof body.position === "number" && isFinite(body.position)) {
    room.set("position", body.position);
  }
  if (typeof body.playing === "boolean") {
    room.set("playing", body.playing);
  }
  if (typeof body.waiting === "boolean") {
    room.set("waiting", body.waiting);
  }
  if (typeof body.waitingForKind === "string") {
    room.set("waitingForKind", body.waitingForKind);
  }
  if (typeof body.waitingForGuestId === "string") {
    room.set("waitingForGuestId", body.waitingForGuestId);
  }
  if (typeof body.waitingForDisplayName === "string") {
    room.set("waitingForDisplayName", body.waitingForDisplayName);
  }
  if (typeof body.originalVideoUrl === "string") {
    room.set("originalVideoUrl", body.originalVideoUrl);
  }
  $app.save(room);
  return e.json(200, { ok: true });
});

routerAdd("GET", "/api/watchparty/test/room", (e) => {
  const roomId = e.request.url.query().get("roomId") || "";
  let room;
  try {
    room = $app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  return e.json(200, {
    roomId: room.id,
    ownerIdHash: room.get("ownerIdHash") || "",
    clientIpHash: room.get("clientIpHash") || "",
    createdAt: Number(room.get("created_at")) || 0,
    lastActivityAt: Number(room.get("last_activity_at")) || 0,
    subtitleVtt: room.get("subtitleVtt") || "",
    subtitleVersion: Number(room.get("subtitleVersion")) || 0,
  });
});

routerAdd("GET", "/api/watchparty/test/stats", (e) => {
  const query = e.request.url.query();
  const ownerIdHash = query.get("ownerIdHash") || "";
  const roomId = query.get("roomId") || "";

  const rooms = ownerIdHash
    ? $app.findRecordsByFilter("watch_rooms", "ownerIdHash = {:ownerIdHash}", "", 0, 0, { ownerIdHash: ownerIdHash })
    : $app.findRecordsByFilter("watch_rooms", "1=1", "", 0, 0);
  const presence = roomId
    ? $app.findRecordsByFilter("watch_room_presence", "roomId = {:roomId}", "", 0, 0, { roomId: roomId })
    : $app.findRecordsByFilter("watch_room_presence", "1=1", "", 0, 0);

  return e.json(200, { rooms: rooms.length, presence: presence.length });
});

routerAdd("POST", "/api/watchparty/test/guest-cleanup", (e) => {
  const jobs = $app.cron().jobs();
  for (const job of jobs) {
    if (job.id() === "watchparty-guest-cleanup") {
      job.run();
      return e.json(200, { ok: true });
    }
  }
  return e.json(500, { error: "watchparty-guest-cleanup job not found." });
});

routerAdd("GET", "/api/watchparty/test/guest", (e) => {
  const guestNumber = Number(e.request.url.query().get("guestNumber") || "0");
  let record;
  try {
    record = $app.findFirstRecordByFilter("watch_guests", "guestNumber = {:guestNumber}", { guestNumber: guestNumber });
  } catch (_error) {
    return e.json(404, { error: "Guest not found." });
  }

  return e.json(200, {
    guestId: record.id,
    guestNumber: Number(record.get("guestNumber")),
    tokenHash: record.get("tokenHash") || "",
    displayName: record.get("displayName") || "",
    lastSeenAt: Number(record.get("lastSeenAt")) || 0,
  });
});

routerAdd("POST", "/api/watchparty/test/guest", (e) => {
  const body = e.requestInfo().body || {};
  const guestNumber = Number(body.guestNumber || 0);
  let record;
  try {
    record = $app.findFirstRecordByFilter("watch_guests", "guestNumber = {:guestNumber}", { guestNumber: guestNumber });
  } catch (_error) {
    return e.json(404, { error: "Guest not found." });
  }
  if (typeof body.lastSeenAt === "number" && isFinite(body.lastSeenAt)) {
    record.set("lastSeenAt", body.lastSeenAt);
  }
  $app.save(record);
  return e.json(200, { ok: true });
});

routerAdd("POST", "/api/watchparty/test/presence", (e) => {
  const body = e.requestInfo().body || {};
  const roomId = String(body.roomId || "");
  const participantId = String(body.participantId || "");
  let presence;
  try {
    presence = $app.findFirstRecordByFilter(
      "watch_room_presence",
      "roomId = {:roomId} && participantId = {:participantId}",
      { roomId: roomId, participantId: participantId },
    );
  } catch (_error) {
    return e.json(404, { error: "Presence not found." });
  }
  if (typeof body.lastSeenAt === "number" && isFinite(body.lastSeenAt)) {
    presence.set("lastSeenAt", body.lastSeenAt);
  }
  $app.save(presence);
  return e.json(200, { ok: true });
});

routerAdd("GET", "/api/watchparty/test/chat-stats", (e) => {
  const query = e.request.url.query();
  const roomId = query.get("roomId") || "";
  const guestId = query.get("guestId") || "";

  let filter = "1=1";
  const params = {};
  if (roomId) {
    filter += " && roomId = {:roomId}";
    params.roomId = roomId;
  }
  if (guestId) {
    filter += " && guestId = {:guestId}";
    params.guestId = guestId;
  }

  const rows = $app.findRecordsByFilter("watch_messages", filter, "-createdAt", 0, 0, params);
  const oldest = rows.length ? rows[rows.length - 1] : null;
  const newest = rows.length ? rows[0] : null;
  return e.json(200, {
    count: rows.length,
    oldestCreatedAt: oldest ? Number(oldest.get("createdAt")) || 0 : 0,
    newestCreatedAt: newest ? Number(newest.get("createdAt")) || 0 : 0,
  });
});

routerAdd("GET", "/api/watchparty/test/guest-by-token", (e) => {
  const token = e.request.url.query().get("token") || "";
  if (!/^[A-Za-z0-9]{48}$/.test(token)) {
    return e.json(400, { error: "Invalid token." });
  }
  const tokenHash = $security.sha256(token);
  let record;
  try {
    record = $app.findFirstRecordByFilter("watch_guests", "tokenHash = {:tokenHash}", { tokenHash: tokenHash });
  } catch (_error) {
    return e.json(404, { error: "Guest not found." });
  }
  return e.json(200, {
    id: record.id,
    guestNumber: Number(record.get("guestNumber")),
    displayName: record.get("displayName") || "",
  });
});

routerAdd("POST", "/api/watchparty/test/reset", (e) => {
  const presence = $app.findRecordsByFilter("watch_room_presence", "1=1", "", 0, 0);
  for (const record of presence) $app.delete(record);

  const messages = $app.findRecordsByFilter("watch_messages", "1=1", "", 0, 0);
  for (const record of messages) $app.delete(record);

  const rooms = $app.findRecordsByFilter("watch_rooms", "1=1", "", 0, 0);
  for (const record of rooms) $app.delete(record);

  const guests = $app.findRecordsByFilter("watch_guests", "1=1", "", 0, 0);
  for (const record of guests) $app.delete(record);

  return e.json(200, { ok: true });
});
