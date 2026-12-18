/// <reference path="../pb_data/types.d.ts" />

routerAdd("POST", "/api/watchparty/rooms/create", (e) => {
  const body = e.requestInfo().body || {};
  const roomName = typeof body.roomName === "string" ? body.roomName.trim() : "";
  if (roomName.length > 80) return e.json(400, { error: "Room names must be 80 characters or fewer." });

  const ownerId = typeof body.ownerId === "string" ? body.ownerId : "";
  if (!/^[a-f0-9]{32}$/i.test(ownerId)) {
    return e.json(400, { error: "A valid owner ID is required." });
  }

  if (typeof body.isPrivate !== "undefined" && typeof body.isPrivate !== "boolean") {
    return e.json(400, { error: "isPrivate must be a boolean." });
  }
  const isPrivate = body.isPrivate === true;

  const systemChat = require(`${__hooks}/lib/system-chat.js`);
  const hostGuest = systemChat.resolveGuestByToken(e.app, body.guestToken);
  const hostGuestId = hostGuest ? hostGuest.id : "";

  const ownerIdHash = $security.sha256(ownerId);
  const clientIpHash = $security.sha256(e.realIP());
  const hostToken = $security.randomString(48);
  const now = Date.now();
  const lifetimeCutoff = now - 12 * 60 * 60 * 1000;
  const idleCutoff = now - 60 * 60 * 1000;

  let roomId = "";
  let limitExceeded = null;

  try {
    e.app.runInTransaction((txApp) => {
      const collection = txApp.findCollectionByNameOrId("watch_rooms");
      const room = new Record(collection, {
        hostTokenHash: $security.sha256(hostToken),
        originalVideoUrl: "",
        playing: false,
        position: 0,
        stateTimestamp: now,
        last_activity_at: now,
        created_at: now,
        ownerIdHash: ownerIdHash,
        clientIpHash: clientIpHash,
        isPrivate: isPrivate,
        roomName: roomName,
        hostGuestId: hostGuestId,
      });

      // Save first so concurrent creates serialize on SQLite's write lock.
      // If either limit is exceeded, the thrown error rolls this insert back.
      txApp.save(room);

      const liveFilter = "created_at >= {:lifetimeCutoff} && last_activity_at >= {:idleCutoff}";
      const ownerRooms = txApp.findRecordsByFilter(
        "watch_rooms",
        "ownerIdHash = {:ownerIdHash} && " + liveFilter,
        "-created_at",
        0,
        0,
        { ownerIdHash: ownerIdHash, lifetimeCutoff: lifetimeCutoff, idleCutoff: idleCutoff },
      );
      if (ownerRooms.length > 1) {
        const existing = ownerRooms.find((record) => record.id !== room.id);
        limitExceeded = {
          status: 409,
          error: "This browser already has an active room. Open it instead of creating another one.",
          roomId: existing ? existing.id : "",
        };
        throw new Error("watchparty-owner-limit");
      }

      const ipRooms = txApp.findRecordsByFilter(
        "watch_rooms",
        "clientIpHash = {:clientIpHash} && " + liveFilter,
        "",
        0,
        0,
        { clientIpHash: clientIpHash, lifetimeCutoff: lifetimeCutoff, idleCutoff: idleCutoff },
      );
      if (ipRooms.length > 3) {
        limitExceeded = {
          status: 429,
          error: "Too many active rooms from this IP address. Try again after an existing room expires or is deleted.",
        };
        throw new Error("watchparty-ip-limit");
      }

      roomId = room.id;
    });
  } catch (error) {
    if (!limitExceeded) throw error;
  }

  if (limitExceeded) {
    const payload = { error: limitExceeded.error };
    if (limitExceeded.roomId) payload.roomId = limitExceeded.roomId;
    return e.json(limitExceeded.status, payload);
  }

  if (!roomId) return e.json(500, { error: "Could not create the room." });

  return e.json(200, {
    roomId: roomId,
    roomName: roomName,
    isPrivate: isPrivate,
    hostToken: hostToken,
    originalVideoUrl: "",
    playing: false,
    waiting: false,
    position: 0,
    stateTimestamp: now,
    serverNow: now,
  });
});

routerAdd("GET", "/api/watchparty/rooms", (e) => {
  const query = e.request.url.query();
  const requestedLimit = query.get("limit");
  const requestedOffset = query.get("offset");
  const limit = requestedLimit ? Number(requestedLimit) : 20;
  const offset = requestedOffset ? Number(requestedOffset) : 0;

  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(offset) || offset < 0 || offset > 10000) {
    return e.json(400, { error: "Limit must be a positive integer and offset must be an integer from 0 to 10000." });
  }

  const pageSize = Math.min(limit, 50);
  const now = Date.now();
  const lifetimeCutoff = now - 12 * 60 * 60 * 1000;
  const activityCutoff = now - 60 * 60 * 1000;
  const records = e.app.findRecordsByFilter(
    "watch_rooms",
    "created_at >= {:lifetimeCutoff} && last_activity_at >= {:activityCutoff} && isPrivate = false",
    "-last_activity_at",
    pageSize + 1,
    offset,
    { lifetimeCutoff: lifetimeCutoff, activityCutoff: activityCutoff },
  );
  const hasMore = records.length > pageSize;
  const presenceCutoff = now - 30 * 1000;
  const rooms = records.slice(0, pageSize).map((room) => ({
    roomId: room.id,
    roomName: room.get("roomName") || "",
    lastActivityAt: Number(room.get("last_activity_at")) || 0,
    onlineParticipants: e.app.findRecordsByFilter(
      "watch_room_presence",
      "roomId = {:roomId} && lastSeenAt >= {:cutoff}",
      "",
      0,
      0,
      { roomId: room.id, cutoff: presenceCutoff },
    ).length,
    passwordProtected: false,
  }));

  return e.json(200, { rooms: rooms, limit: pageSize, offset: offset, hasMore: hasMore });
});

routerAdd("GET", "/api/watchparty/rooms/{roomId}/people", (e) => {
  const roomId = e.request.pathValue("roomId");
  let room;
  try {
    room = e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const roomPeople = require(`${__hooks}/lib/room-people.js`);
  const people = roomPeople.listRoomPeople(e.app, roomId, Date.now());
  return e.json(200, {
    roomId: room.id,
    hostGuestId: String(room.get("hostGuestId") || ""),
    people: people,
  });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/presence", (e) => {
  const roomId = e.request.pathValue("roomId");
  let room;
  try {
    room = e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const body = e.requestInfo().body || {};
  const participantId = String(body.participantId || "");
  if (!/^[a-f0-9]{32}$/i.test(participantId)) {
    return e.json(400, { error: "A valid participant ID is required." });
  }

  const systemChat = require(`${__hooks}/lib/system-chat.js`);
  const guest = systemChat.resolveGuestByToken(e.app, body.guestToken);
  const guestId = guest ? guest.id : "";

  const now = Date.now();
  const collection = e.app.findCollectionByNameOrId("watch_room_presence");
  let presence;
  let isNew = false;
  try {
    presence = e.app.findFirstRecordByFilter(
      collection,
      "roomId = {:roomId} && participantId = {:participantId}",
      { roomId: roomId, participantId: participantId },
    );
  } catch (_error) {
    presence = new Record(collection, { roomId: roomId, participantId: participantId });
    isNew = true;
  }

  presence.set("lastSeenAt", now);
  if (guestId) presence.set("guestId", guestId);
  let joined = false;
  try {
    e.app.save(presence);
    joined = isNew;
  } catch (_error) {
    // A concurrent first heartbeat may win the unique room/participant insert.
    try {
      presence = e.app.findFirstRecordByFilter(
        collection,
        "roomId = {:roomId} && participantId = {:participantId}",
        { roomId: roomId, participantId: participantId },
      );
      presence.set("lastSeenAt", now);
      if (guestId) presence.set("guestId", guestId);
      e.app.save(presence);
      // Another request created the record first; do not emit a duplicate join.
      joined = false;
    } catch (_retryError) {
      return e.json(500, { error: "Could not update room presence." });
    }
  }

  const lastActivityAt = Number(room.get("last_activity_at")) || 0;
  if (now - lastActivityAt > 60 * 1000) {
    room.set("last_activity_at", now);
    e.app.save(room);
  }

  if (joined && guestId) {
    // Broadcast to everyone else; the joining client skips its own guestId locally.
    const displayName = systemChat.guestDisplayName(e.app, guestId);
    systemChat.emitSystemEvent(e.app, roomId, "joined", guestId, displayName, now);
  }

  return e.json(200, { ok: true });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/leave", (e) => {
  const roomId = e.request.pathValue("roomId");
  const body = e.requestInfo().body || {};
  const participantId = String(body.participantId || "");
  if (!/^[a-f0-9]{32}$/i.test(participantId)) {
    return e.json(400, { error: "A valid participant ID is required." });
  }

  const systemChat = require(`${__hooks}/lib/system-chat.js`);
  let leftGuestId = "";
  try {
    const presence = e.app.findFirstRecordByFilter(
      "watch_room_presence",
      "roomId = {:roomId} && participantId = {:participantId}",
      { roomId: roomId, participantId: participantId },
    );
    leftGuestId = String(presence.get("guestId") || "");
    e.app.delete(presence);
    if (leftGuestId) {
      const displayName = systemChat.guestDisplayName(e.app, leftGuestId);
      systemChat.emitSystemEvent(e.app, roomId, "left", leftGuestId, displayName, Date.now());
    }
  } catch (_error) {
    // Leaving is idempotent; an absent or already-removed presence needs no action.
  }

  return e.json(200, { ok: true });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/delete", (e) => {
  const roomId = e.request.pathValue("roomId");
  let room;
  try {
    room = e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const body = e.requestInfo().body || {};
  const hostToken = String(body.hostToken || "");
  if (!hostToken || !$security.equal(room.get("hostTokenHash"), $security.sha256(hostToken))) {
    return e.json(403, { error: "Only this room's host can delete it." });
  }

  const topic = "watchparty-room-" + roomId;
  const message = new SubscriptionMessage({
    name: topic,
    data: JSON.stringify({ roomId: roomId, deleted: true }),
  });
  const clients = e.app.subscriptionsBroker().clients();
  for (const clientId in clients) {
    const client = clients[clientId];
    if (client.hasSubscription(topic)) client.send(message);
  }

  const presences = e.app.findRecordsByFilter("watch_room_presence", "roomId = {:roomId}", "", 0, 0, { roomId: roomId });
  for (const presence of presences) e.app.delete(presence);

  // Remove all chat messages for the room in one SQL statement.
  e.app.db().newQuery("DELETE FROM watch_messages WHERE roomId = {:roomId}").bind({ roomId: roomId }).execute();
  e.app.delete(room);

  return e.json(200, { ok: true });
});

routerAdd("GET", "/api/watchparty/rooms/{roomId}", (e) => {
  let room;
  try {
    room = e.app.findRecordById("watch_rooms", e.request.pathValue("roomId"));
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const now = Date.now();
  const lastActivityAt = Number(room.get("last_activity_at")) || 0;
  const createdAt = Number(room.get("created_at")) || 0;
  const active = createdAt >= now - 12 * 60 * 60 * 1000 && now - lastActivityAt < 60 * 60 * 1000;
  const stateTimestamp = Number(room.get("stateTimestamp")) || 0;
  const playing = room.getBool("playing") && now - stateTimestamp <= 60 * 1000;

  const roomState = require(`${__hooks}/lib/room-state.js`);
  const base = roomState.roomStateForRecord(room);

  return e.json(200, {
    roomId: room.id,
    roomName: room.get("roomName") || "",
    active: active,
    isPrivate: room.getBool("isPrivate"),
    originalVideoUrl: base.originalVideoUrl,
    playing: playing,
    waiting: base.waiting,
    waitingFor: base.waitingFor,
    position: base.position,
    stateTimestamp: stateTimestamp,
    serverNow: now,
  });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/command", (e) => {
  const roomId = e.request.pathValue("roomId");
  let room;
  try {
    room = e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const body = e.requestInfo().body || {};
  const hostToken = String(body.hostToken || "");
  if (!hostToken || !$security.equal(room.get("hostTokenHash"), $security.sha256(hostToken))) {
    return e.json(403, { error: "Only this room's host can control playback." });
  }

  const action = String(body.action || "");
  const now = Date.now();
  const topic = "watchparty-room-" + roomId;
  const provider = require(`${__hooks}/providers/aparat.js`);

  function validPosition(value) {
    return typeof value === "number" && isFinite(value) && value >= 0 && value <= 31536000;
  }

  const roomStateLib = require(`${__hooks}/lib/room-state.js`);

  function stateForRoom(record, action) {
    return roomStateLib.roomStateForRecord(record, action);
  }

  function broadcastState(record, action) {
    return roomStateLib.broadcastRoomState(e.app, record, action);
  }

  if (action === "setVideo") {
    const originalVideoUrl = String(body.originalVideoUrl || "");
    const isAparatVideo = provider.isAparatPage(originalVideoUrl);
    const isDirectVideo = /^https?:\/\/[^\s\/?#]+(?::\d+)?\/[^?#]*\.(?:mp4|webm|mkv|m3u8)(?:[?#].*)?$/i.test(originalVideoUrl);
    if (!isAparatVideo && !isDirectVideo) {
      return e.json(400, { error: "Use a direct HTTP(S) media URL ending in .mp4, .webm, .mkv, or .m3u8, or an Aparat page URL in /v/HASH form." });
    }
    if (!validPosition(body.position) || typeof body.playing !== "boolean") {
      return e.json(400, { error: "Video position and playing state are required." });
    }
    room.set("originalVideoUrl", originalVideoUrl);
    room.set("position", body.position);
    room.set("playing", body.playing);
    room.set("waiting", false);
  } else if (action === "wait") {
    if (!room.get("originalVideoUrl")) {
      return e.json(400, { error: "The host must set a video before controlling playback." });
    }
    if (!validPosition(body.position)) {
      return e.json(400, { error: "A valid playback position is required." });
    }
    room.set("position", body.position);
    room.set("playing", false);
    room.set("waiting", true);
    // waitingFor is accepted for forward compatibility; host-wait is the only supported mode now.
  } else if (action === "play" || action === "pause" || action === "seek") {
    if (!room.get("originalVideoUrl")) {
      return e.json(400, { error: "The host must set a video before controlling playback." });
    }
    if (!validPosition(body.position)) {
      return e.json(400, { error: "A valid playback position is required." });
    }
    room.set("position", body.position);
    if (action === "play") room.set("playing", true);
    if (action === "pause") room.set("playing", false);
    room.set("waiting", false);
  } else if (action === "heartbeat") {
    if (!room.get("originalVideoUrl")) {
      return e.json(400, { error: "The host must set a video before sending heartbeats." });
    }
    if (!validPosition(body.position) || typeof body.playing !== "boolean") {
      return e.json(400, { error: "A valid playback position and playing state are required." });
    }
    // Heartbeat is liveness/telemetry only. It must not clear waiting, resume playback,
    // override manual pause, or override newer authoritative playback transitions.
    if (room.getBool("waiting") || !room.getBool("playing")) {
      return e.json(200, stateForRoom(room, action));
    }
    room.set("position", body.position);
    room.set("playing", true);
  } else {
    return e.json(400, { error: "Unknown room command." });
  }

  room.set("stateTimestamp", now);
  room.set("last_activity_at", now);
  e.app.save(room);

  const state = broadcastState(room, action);
  return e.json(200, state);
});

onRealtimeSubscribeRequest((e) => {
  const subscriptions = e.subscriptions || [];
  for (let i = 0; i < subscriptions.length; i++) {
    const match = String(subscriptions[i]).match(/^watchparty-room-([a-z0-9]{15})$/i);
    if (!match) throw new ForbiddenError("Only active watch-party room topics are allowed.");

    try {
      e.app.findRecordById("watch_rooms", match[1]);
    } catch (_error) {
      throw new NotFoundError("Room not found.");
    }
  }

  return e.next();
});
