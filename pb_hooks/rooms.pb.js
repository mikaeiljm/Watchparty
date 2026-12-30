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
    subtitleUrl: "",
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
  const page = records.slice(0, pageSize);
  const presenceCutoff = now - 30 * 1000;

  // One grouped query for all rooms on the page.
  const countsByRoom = {};
  if (page.length > 0) {
    const ids = page.map((room) => String(room.id));
    const placeholders = ids.map((_, i) => "{:id" + i + "}").join(",");
    const params = { cutoff: presenceCutoff };
    for (let i = 0; i < ids.length; i++) params["id" + i] = ids[i];
    const rows = arrayOf(new DynamicModel({ roomId: "", c: 0 }));
    e.app.db().newQuery(
      "SELECT roomId, COUNT(*) as c FROM watch_room_presence WHERE lastSeenAt >= {:cutoff} AND roomId IN (" + placeholders + ") GROUP BY roomId"
    ).bind(params).all(rows);
    for (const row of rows) {
      countsByRoom[String(row.roomId)] = Number(row.c) || 0;
    }
  }

  const rooms = page.map((room) => ({
    roomId: room.id,
    roomName: room.get("roomName") || "",
    lastActivityAt: Number(room.get("last_activity_at")) || 0,
    onlineParticipants: countsByRoom[room.id] || 0,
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
  const people = roomPeople.listRoomPeople(e.app, roomId, Date.now(), room);
  return e.json(200, {
    roomId: room.id,
    hostGuestId: String(room.get("hostGuestId") || ""),
    waitForGuestIds: (() => {
      try { const wfg = require(`${__hooks}/lib/wait-for-guests.js`); return wfg.parseWaitGuestIds(room.get("waitForGuestIds")); } catch (_e) { return []; }
    })(),
    people: people,
  });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/wait-for-guest", (e) => {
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
    return e.json(403, { error: "Only this room's host can change wait settings." });
  }

  const guestId = String(body.guestId || "");
  if (!/^[a-z0-9]{15}$/i.test(guestId)) {
    return e.json(400, { error: "A valid guest ID is required." });
  }
  if (typeof body.enabled !== "boolean") {
    return e.json(400, { error: "enabled must be a boolean." });
  }

  // Rate limit host setting changes: 30/min/room.
  const rlKey = "watchparty-wfgcfg:" + roomId;
  const now = Date.now();
  let entry = null;
  try { entry = e.app.store().get(rlKey); } catch (_error) { entry = null; }
  if (!entry || typeof entry.windowStart !== "number" || now - entry.windowStart >= 60000) {
    entry = { windowStart: now, count: 0 };
  }
  if (entry.count >= 30) {
    e.app.store().set(rlKey, entry);
    return e.json(429, { error: "Too many wait-setting changes. Please wait a moment." });
  }
  entry.count += 1;
  e.app.store().set(rlKey, entry);

  // Validate guest exists.
  try {
    e.app.findRecordById("watch_guests", guestId);
  } catch (_error) {
    return e.json(404, { error: "Guest not found." });
  }

  const wfg = require(`${__hooks}/lib/wait-for-guests.js`);
  const ids = wfg.parseWaitGuestIds(room.get("waitForGuestIds"));
  const has = ids.indexOf(guestId) !== -1;
  let next = ids;
  if (body.enabled && !has) next = ids.concat([guestId]);
  if (!body.enabled && has) next = ids.filter((id) => id !== guestId);
  const saved = wfg.saveWaitGuestIds(room, next);
  // Field-level update: do not overwrite concurrent host playback commands.
  e.app.db().newQuery("UPDATE watch_rooms SET waitForGuestIds = {:v} WHERE id = {:id}").bind({
    v: JSON.stringify(saved),
    id: roomId,
  }).execute();
  room.set("waitForGuestIds", JSON.stringify(saved));

  // If host switched off a guest currently being waited for, release it.
  let released = false;
  if (!body.enabled) {
    const stalled = wfg.getRoomWaitState(e.app, roomId).stalled || {};
    if (stalled[guestId]) {
      wfg.removeStalledGuest(e.app, roomId, guestId);
      released = true;
    }
  }

  // If the room is currently in guest-wait and the stalled set is now empty, resume by usual rule.
  if (released && room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest" && !wfg.hasAnyStalled(e.app, roomId)) {
    const shouldResume = wfg.wasPlayingBeforeGuestWait(e.app, roomId);
    wfg.clearStalledSet(e.app, roomId);
    const now = Date.now();
    e.app.db().newQuery(
      "UPDATE watch_rooms SET waiting = false, waitingForKind = '', waitingForGuestId = '', waitingForDisplayName = '', playing = {:playing}, stateTimestamp = {:now}, last_activity_at = {:now} WHERE id = {:id}"
    ).bind({ playing: shouldResume ? true : false, now: now, id: roomId }).execute();
    room.set("waiting", false);
    room.set("waitingForKind", "");
    room.set("waitingForGuestId", "");
    room.set("waitingForDisplayName", "");
    room.set("playing", shouldResume ? true : false);
    room.set("stateTimestamp", now);
    room.set("last_activity_at", now);
    const roomStateLib = require(`${__hooks}/lib/room-state.js`);
    roomStateLib.broadcastRoomState(e.app, room, shouldResume ? "play" : "pause");
  }

  return e.json(200, { ok: true, waitForGuestIds: saved });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/stall", (e) => {
  const roomId = e.request.pathValue("roomId");
  let room;
  try {
    room = e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const body = e.requestInfo().body || {};
  const status = String(body.status || "");
  if (status !== "stalled" && status !== "ready") {
    return e.json(400, { error: "status must be 'stalled' or 'ready'." });
  }

  const systemChat = require(`${__hooks}/lib/system-chat.js`);
  const guest = systemChat.resolveGuestByToken(e.app, body.guestToken);
  if (!guest) {
    return e.json(403, { error: "A valid guest token is required." });
  }
  const guestId = guest.id;

  // Accept reports only from a valid token with a presence in that room.
  try {
    e.app.findFirstRecordByFilter(
      "watch_room_presence",
      "roomId = {:roomId} && guestId = {:guestId}",
      { roomId: roomId, guestId: guestId },
    );
  } catch (_error) {
    return e.json(403, { error: "Only active room participants can report playback status." });
  }

  const now = Date.now();
  const wfg = require(`${__hooks}/lib/wait-for-guests.js`);

  // Rate limit reports: 1 per second per guest per room.
  if (!wfg.canAcceptStallReport(e.app, roomId, guestId, now)) {
    return e.json(429, { error: "Too many stall reports. Please wait a moment." });
  }

  const selected = wfg.isSelected(room, guestId);
  const displayName = systemChat.guestDisplayName(e.app, guestId);

  if (status === "stalled") {
    // Count every accepted stall report (selected or not) for the last 10 minutes.
    const count = wfg.recordStallCount(e.app, roomId, guestId, now);

    // A report from a guest that is NOT selected never pauses the room.
    if (!selected) {
      return e.json(200, { ok: true, selected: false, waiting: room.getBool("waiting"), stallCount: count });
    }

    // Existing host waiting keeps priority over guest waiting.
    if (room.getBool("waiting") && String(room.get("waitingForKind") || "") === "host") {
      return e.json(200, { ok: true, selected: true, ignored: true, waiting: true, stallCount: count });
    }

    const guestWaitActive = room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest";

    // Only trigger guest-wait while room is playing, or add to an already-active guest wait.
    if (!room.getBool("playing") && !guestWaitActive) {
      return e.json(200, { ok: true, selected: true, ignored: true, waiting: room.getBool("waiting"), stallCount: count });
    }

    const wasPlayingBefore = room.getBool("playing") && !room.getBool("waiting");
    wfg.addStalledGuest(e.app, roomId, guestId, displayName, wasPlayingBefore);
    const waitingFor = wfg.waitingForGuestPayload(e.app, roomId);

    // Pause at host position (authoritative room position). Keep position unchanged.
    // Field-level update: do not overwrite concurrent host playback commands.
    e.app.db().newQuery(
      "UPDATE watch_rooms SET playing = {:playing}, waiting = {:waiting}, waitingForKind = {:kind}, waitingForGuestId = {:gid}, waitingForDisplayName = {:gname}, stateTimestamp = {:now}, last_activity_at = {:now} WHERE id = {:id}"
    ).bind({
      playing: false,
      waiting: true,
      kind: "guest",
      gid: String(waitingFor.guestId || ""),
      gname: String(waitingFor.displayName || "Guest"),
      now: now,
      id: roomId,
    }).execute();

    room.set("playing", false);
    room.set("waiting", true);
    room.set("waitingForKind", "guest");
    room.set("waitingForGuestId", String(waitingFor.guestId || ""));
    room.set("waitingForDisplayName", String(waitingFor.displayName || "Guest"));
    room.set("stateTimestamp", now);
    room.set("last_activity_at", now);

    const roomStateLib = require(`${__hooks}/lib/room-state.js`);
    roomStateLib.broadcastRoomState(e.app, room, "wait");
    return e.json(200, { ok: true, selected: true, waiting: true, stallCount: count });
  }

  // ready
  if (!selected) {
    // Not selected: nothing to do to room state.
    return e.json(200, { ok: true, selected: false, waiting: room.getBool("waiting") });
  }

  // If room is in host wait, do not touch it.
  if (room.getBool("waiting") && String(room.get("waitingForKind") || "") === "host") {
    wfg.removeStalledGuest(e.app, roomId, guestId);
    return e.json(200, { ok: true, selected: true, waiting: true, hostPriority: true });
  }

  const before = wfg.getRoomWaitState(e.app, roomId).stalled || {};
  if (!before[guestId]) {
    return e.json(200, { ok: true, selected: true, waiting: room.getBool("waiting"), noop: true });
  }

  wfg.removeStalledGuest(e.app, roomId, guestId);
  if (!wfg.hasAnyStalled(e.app, roomId) && room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest") {
    const shouldResume = wfg.wasPlayingBeforeGuestWait(e.app, roomId);
    wfg.clearStalledSet(e.app, roomId);
    // Field-level update: do not overwrite concurrent host playback commands.
    e.app.db().newQuery(
      "UPDATE watch_rooms SET waiting = false, waitingForKind = '', waitingForGuestId = '', waitingForDisplayName = '', playing = {:playing}, stateTimestamp = {:now}, last_activity_at = {:now} WHERE id = {:id}"
    ).bind({ playing: shouldResume ? true : false, now: now, id: roomId }).execute();
    room.set("waiting", false);
    room.set("waitingForKind", "");
    room.set("waitingForGuestId", "");
    room.set("waitingForDisplayName", "");
    room.set("playing", shouldResume ? true : false);
    room.set("stateTimestamp", now);
    room.set("last_activity_at", now);
    const roomStateLib = require(`${__hooks}/lib/room-state.js`);
    roomStateLib.broadcastRoomState(e.app, room, shouldResume ? "play" : "pause");
    return e.json(200, { ok: true, selected: true, waiting: false, resumed: shouldResume });
  }

  // Still waiting for others: update waitingFor display.
  if (room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest" && wfg.hasAnyStalled(e.app, roomId)) {
    const waitingFor = wfg.waitingForGuestPayload(e.app, roomId);
    e.app.db().newQuery(
      "UPDATE watch_rooms SET waitingForGuestId = {:gid}, waitingForDisplayName = {:gname}, stateTimestamp = {:now}, last_activity_at = {:now} WHERE id = {:id}"
    ).bind({ gid: String(waitingFor.guestId || ""), gname: String(waitingFor.displayName || "Guest"), now: now, id: roomId }).execute();
    room.set("waitingForGuestId", String(waitingFor.guestId || ""));
    room.set("waitingForDisplayName", String(waitingFor.displayName || "Guest"));
    room.set("stateTimestamp", now);
    room.set("last_activity_at", now);
    const roomStateLib = require(`${__hooks}/lib/room-state.js`);
    roomStateLib.broadcastRoomState(e.app, room, "wait");
  }

  return e.json(200, { ok: true, selected: true, waiting: room.getBool("waiting") });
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

  const prevStatus = isNew ? "active" : systemChat.presenceConnectionStatus(presence);
  presence.set("lastSeenAt", now);
  if (guestId) presence.set("guestId", guestId);
  // Any successful heartbeat means the participant is connected again.
  presence.set("connectionStatus", "active");
  if (isNew) presence.set("connectionStatus", "active");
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
      presence.set("connectionStatus", "active");
      e.app.save(presence);
      // Another request created the record first; do not emit a duplicate join.
      joined = false;
    } catch (_retryError) {
      return e.json(500, { error: "Could not update room presence." });
    }
  }

  const lastActivityAt = Number(room.get("last_activity_at")) || 0;
  if (now - lastActivityAt > 60 * 1000) {
    // Field-level update: do not overwrite concurrent host playback commands.
    e.app.db().newQuery("UPDATE watch_rooms SET last_activity_at = {:now} WHERE id = {:id}").bind({
      now: now,
      id: roomId,
    }).execute();
  }

  if (joined && guestId) {
    // Broadcast to everyone else; the joining client skips its own guestId locally.
    const displayName = systemChat.guestDisplayName(e.app, guestId);
    systemChat.emitSystemEvent(e.app, roomId, "joined", guestId, displayName, now);
  } else if (!joined && prevStatus === "reconnecting" && guestId) {
    // Presence already existed but was marked reconnecting (reported loss or stale disconnect detection).
    const displayName = systemChat.guestDisplayName(e.app, guestId);
    systemChat.emitSystemEvent(e.app, roomId, "connection-restored", guestId, displayName, now);
  }

  return e.json(200, { ok: true, joined: joined });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/connection", (e) => {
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
  const status = String(body.status || "");
  if (status !== "lost" && status !== "restored") {
    return e.json(400, { error: "A valid connection status is required." });
  }

  const systemChat = require(`${__hooks}/lib/system-chat.js`);
  const guest = systemChat.resolveGuestByToken(e.app, body.guestToken);
  if (!guest) {
    return e.json(401, { error: "A valid guest token is required." });
  }

  let presence;
  try {
    presence = e.app.findFirstRecordByFilter(
      "watch_room_presence",
      "roomId = {:roomId} && participantId = {:participantId}",
      { roomId: roomId, participantId: participantId },
    );
  } catch (_error) {
    return e.json(403, { error: "A presence record in this room is required." });
  }

  const presenceGuestId = String(presence.get("guestId") || "");
  if (!presenceGuestId || presenceGuestId !== guest.id) {
    return e.json(403, { error: "This guest does not own this presence record." });
  }

  const now = Date.now();
  const prevStatus = systemChat.presenceConnectionStatus(presence);
  if (status === "lost") {
    if (prevStatus === "reconnecting") {
      return e.json(200, { ok: true, deduped: true });
    }
    presence.set("connectionStatus", "reconnecting");
    presence.set("lastSeenAt", now);
    e.app.save(presence);
    const displayName = systemChat.guestDisplayName(e.app, guest.id);
    systemChat.emitSystemEvent(e.app, roomId, "connection-lost", guest.id, displayName, now);
    return e.json(200, { ok: true });
  }

  // restored
  if (prevStatus !== "reconnecting") {
    // Still touch presence; idempotent restore.
    presence.set("connectionStatus", "active");
    presence.set("lastSeenAt", now);
    e.app.save(presence);
    return e.json(200, { ok: true, deduped: true });
  }
  presence.set("connectionStatus", "active");
  presence.set("lastSeenAt", now);
  e.app.save(presence);
  const displayName = systemChat.guestDisplayName(e.app, guest.id);
  systemChat.emitSystemEvent(e.app, roomId, "connection-restored", guest.id, displayName, now);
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

  // If a selected/stalled guest leaves explicitly, remove from stalled set and resume if empty.
  if (leftGuestId) {
    try {
      const wfg = require(`${__hooks}/lib/wait-for-guests.js`);
      const ws = wfg.getRoomWaitState(e.app, roomId);
      if (ws && ws.stalled && ws.stalled[leftGuestId]) {
        const room = e.app.findRecordById("watch_rooms", roomId);
        wfg.removeStalledGuest(e.app, roomId, leftGuestId);
        if (room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest" && !wfg.hasAnyStalled(e.app, roomId)) {
          const roomStateLib = require(`${__hooks}/lib/room-state.js`);
          const shouldResume = wfg.wasPlayingBeforeGuestWait(e.app, roomId);
          wfg.clearStalledSet(e.app, roomId);
          const now = Date.now();
          e.app.db().newQuery(
            "UPDATE watch_rooms SET waiting = false, waitingForKind = '', waitingForGuestId = '', waitingForDisplayName = '', playing = {:playing}, stateTimestamp = {:now}, last_activity_at = {:now} WHERE id = {:id}"
          ).bind({ playing: shouldResume ? true : false, now: now, id: roomId }).execute();
          room.set("waiting", false);
          room.set("waitingForKind", "");
          room.set("waitingForGuestId", "");
          room.set("waitingForDisplayName", "");
          room.set("playing", shouldResume ? true : false);
          room.set("stateTimestamp", now);
          room.set("last_activity_at", now);
          roomStateLib.broadcastRoomState(e.app, room, shouldResume ? "play" : "pause");
        } else if (room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest" && wfg.hasAnyStalled(e.app, roomId)) {
          const roomStateLib = require(`${__hooks}/lib/room-state.js`);
          const waitingFor = wfg.waitingForGuestPayload(e.app, roomId);
          const now = Date.now();
          e.app.db().newQuery(
            "UPDATE watch_rooms SET waitingForGuestId = {:gid}, waitingForDisplayName = {:gname}, stateTimestamp = {:now}, last_activity_at = {:now} WHERE id = {:id}"
          ).bind({ gid: String(waitingFor.guestId || ""), gname: String(waitingFor.displayName || "Guest"), now: now, id: roomId }).execute();
          room.set("waitingForGuestId", String(waitingFor.guestId || ""));
          room.set("waitingForDisplayName", String(waitingFor.displayName || "Guest"));
          room.set("stateTimestamp", now);
          room.set("last_activity_at", now);
          roomStateLib.broadcastRoomState(e.app, room, "wait");
        }
      }
    } catch (_error) {
      // Leave already succeeded; stalled state will be reconciled by later events.
    }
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

  // Remove in-memory wait/stall keys for deleted room.
  try {
    const wfg = require(`${__hooks}/lib/wait-for-guests.js`);
    wfg.clearRoomWaitState(e.app, roomId);
    e.app.store().remove("watchparty-stallcounts:" + roomId);
    e.app.store().remove("watchparty-sysevt:" + roomId);
    e.app.store().remove("watchparty-wfgcfg:" + roomId);
    e.app.store().remove("watchparty-subtitlevtt:" + roomId);
  } catch (_e) {}

  e.app.delete(room);

  return e.json(200, { ok: true });
});

routerAdd("GET", "/api/watchparty/rooms/{roomId}/subtitle.vtt", (e) => {
  const roomId = e.request.pathValue("roomId");
  let room;
  try {
    room = e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const vtt = String(room.get("subtitleVtt") || "");
  if (!vtt) return e.json(404, { error: "No uploaded subtitles for this room." });

  const version = Number(room.get("subtitleVersion")) || 0;
  const etag = '"subtitle-' + roomId + '-' + version + '"';
  e.response.header().set("Content-Type", "text/vtt; charset=utf-8");
  e.response.header().set("ETag", etag);
  e.response.header().set("Cache-Control", "public, max-age=31536000, immutable");
  e.response.header().set("X-Content-Type-Options", "nosniff");
  if (e.request.header.get("If-None-Match") === etag) {
    e.response.writeHeader(304);
    return;
  }
  e.response.writeHeader(200);
  e.response.write(vtt);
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
    subtitleUrl: base.subtitleUrl,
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

  function clearGuestWaitState() {
    const wfg = require(`${__hooks}/lib/wait-for-guests.js`);
    wfg.clearStalledSet(e.app, roomId);
  }

  function setWaitingFields(waiting, kind, guestId, displayName) {
    room.set("waiting", !!waiting);
    if (!waiting) {
      room.set("waitingForKind", "");
      room.set("waitingForGuestId", "");
      room.set("waitingForDisplayName", "");
      return;
    }
    room.set("waitingForKind", String(kind || "host"));
    room.set("waitingForGuestId", String(guestId || ""));
    room.set("waitingForDisplayName", String(displayName || ""));
  }

  if (action === "setSubtitle" || action === "setUploadedSubtitle") {
    // Subtitle changes are metadata only: never touch playback fields or stateTimestamp,
    // so setting/clearing subtitles cannot pause or desync the room.
    const subtitleLib = require(`${__hooks}/lib/subtitle-url.js`);
    let subtitleUrl = "";
    let subtitleVtt = "";

    if (action === "setUploadedSubtitle") {
      // An empty or omitted subtitleVtt clears uploaded subtitles.
      const rawVtt = body.subtitleVtt === undefined || body.subtitleVtt === null
        ? ""
        : body.subtitleVtt;
      if (rawVtt !== "") {
        const validated = subtitleLib.validateUploadedVtt(rawVtt);
        if (!validated.ok) return e.json(400, { error: validated.error });
        subtitleVtt = validated.vtt;
      }
    } else {
      const validated = subtitleLib.validateSubtitleUrl(body.subtitleUrl);
      if (!validated.ok) return e.json(400, { error: validated.error });
      subtitleUrl = validated.url;
    }

    if (action === "setUploadedSubtitle") {
      // Rate limit accepted uploaded subtitle changes: 5/min/room (set or clear).
      const rlKey = "watchparty-subtitlevtt:" + roomId;
      let entry = null;
      try { entry = e.app.store().get(rlKey); } catch (_error) { entry = null; }
      if (!entry || typeof entry.windowStart !== "number" || now - entry.windowStart >= 60000) {
        entry = { windowStart: now, count: 0 };
      }
      if (entry.count >= 5) {
        e.app.store().set(rlKey, entry);
        return e.json(429, { error: "Too many subtitle changes. Please wait a moment." });
      }
      entry.count += 1;
      e.app.store().set(rlKey, entry);
    }

    const nextVersion = (Number(room.get("subtitleVersion")) || 0) + 1;
    if (subtitleVtt) {
      subtitleUrl = "/api/watchparty/rooms/" + roomId + "/subtitle.vtt?v=" + nextVersion;
    }
    e.app.db().newQuery(
      "UPDATE watch_rooms SET subtitleUrl = {:url}, subtitleVtt = {:vtt}, subtitleVersion = {:ver}, last_activity_at = {:now} WHERE id = {:id}"
    ).bind({ url: subtitleUrl, vtt: subtitleVtt, ver: nextVersion, now: now, id: roomId }).execute();
    // Keep only metadata on the in-memory record used for state/broadcast;
    // never put subtitle text into room state or realtime broadcasts.
    room.set("subtitleVtt", "");
    room.set("subtitleVersion", nextVersion);
    room.set("subtitleUrl", subtitleUrl);
    return e.json(200, broadcastState(room, action));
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
    // Subtitles belong to the current video; changing the video clears both sources.
    room.set("subtitleUrl", "");
    room.set("subtitleVtt", "");
    room.set("subtitleVersion", (Number(room.get("subtitleVersion")) || 0) + 1);
    room.set("position", body.position);
    room.set("playing", body.playing);
    setWaitingFields(false);
    clearGuestWaitState();
  } else if (action === "wait") {
    if (!room.get("originalVideoUrl")) {
      return e.json(400, { error: "The host must set a video before controlling playback." });
    }
    if (!validPosition(body.position)) {
      return e.json(400, { error: "A valid playback position is required." });
    }
    // Existing host waiting keeps priority over guest waiting.
    const waitingFor = body.waitingFor && typeof body.waitingFor === "object" ? body.waitingFor : null;
    const kind = waitingFor && waitingFor.kind === "guest" ? "guest" : "host";
    room.set("position", body.position);
    room.set("playing", false);
    if (kind === "host") {
      // Host wait takes over; clear guest stalled set.
      clearGuestWaitState();
      setWaitingFields(true, "host", "", "");
    } else {
      // Guest wait is managed by the server-side stall/ready endpoints.
      // Ignore host-emitted guest waits to keep server authoritative.
      return e.json(200, stateForRoom(room, action));
    }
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
    // Any explicit host play/pause/seek clears waiting (host or guest) and stalled set.
    setWaitingFields(false);
    clearGuestWaitState();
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
