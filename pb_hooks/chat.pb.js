/// <reference path="../pb_data/types.d.ts" />

routerAdd("GET", "/api/watchparty/rooms/{roomId}/messages", (e) => {
  const roomId = e.request.pathValue("roomId");
  if (!/^[a-z0-9]{15}$/i.test(roomId)) {
    return e.json(400, { error: "Invalid room ID." });
  }

  try {
    e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const rows = e.app.findRecordsByFilter(
    "watch_messages",
    "roomId = {:roomId}",
    "-createdAt",
    50,
    0,
    { roomId: roomId },
  );

  const messages = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    messages.push({
      id: row.id,
      senderName: row.get("senderName") || "",
      message: row.get("message") || "",
      positionSeconds: Number(row.get("positionSeconds")) || 0,
      createdAt: Number(row.get("createdAt")) || 0,
    });
  }

  return e.json(200, { roomId: roomId, messages: messages });
});

routerAdd("POST", "/api/watchparty/rooms/{roomId}/messages", (e) => {
  function hasControlChars(value) {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code <= 31 || code === 127) return true;
    }
    return false;
  }

  const roomId = e.request.pathValue("roomId");
  if (!/^[a-z0-9]{15}$/i.test(roomId)) {
    return e.json(400, { error: "Invalid room ID." });
  }

  let room;
  try {
    room = e.app.findRecordById("watch_rooms", roomId);
  } catch (_error) {
    return e.json(404, { error: "Room not found." });
  }

  const body = e.requestInfo().body || {};
  const token = typeof body.guestToken === "string" ? body.guestToken : "";
  if (!/^[A-Za-z0-9]{48}$/.test(token)) {
    return e.json(400, { error: "A valid guest token is required." });
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return e.json(400, { error: "Message cannot be empty." });
  if (message.length > 500) return e.json(400, { error: "Messages must be 500 characters or fewer." });
  if (hasControlChars(message)) {
    return e.json(400, { error: "Messages must not contain control characters." });
  }

  const tokenHash = $security.sha256(token);
  let guest;
  try {
    guest = e.app.findFirstRecordByFilter("watch_guests", "tokenHash = {:tokenHash}", { tokenHash: tokenHash });
  } catch (_error) {
    return e.json(404, { error: "Guest identity not found." });
  }

  const guestId = guest.id;

  // Require an active presence record of that guest in the room to post.
  try {
    e.app.findFirstRecordByFilter(
      "watch_room_presence",
      "roomId = {:roomId} && guestId = {:guestId}",
      { roomId: roomId, guestId: guestId },
    );
  } catch (_error) {
    return e.json(403, { error: "Join the room before sending chat messages." });
  }

  const guestNumber = Number(guest.get("guestNumber"));
  const storedName = typeof guest.get("displayName") === "string" ? guest.get("displayName").trim() : "";
  const senderName = storedName || ("Guest-" + guestNumber);

  const timelineKnown = body.timelineKnown === true;
  const positionSeconds = Number(body.positionSeconds);
  const safePosition = timelineKnown && isFinite(positionSeconds) && positionSeconds >= 0 && positionSeconds <= 31536000
    ? Math.floor(positionSeconds)
    : 0;

  const now = Date.now();
  const rateLimitWindowMs = 10 * 1000;
  const rateLimitMax = 5;
  const maxMessagesPerRoom = 400;
  const cutoff = now - rateLimitWindowMs;

  let rateLimited = false;
  let payload = null;

  try {
    e.app.runInTransaction((txApp) => {
      // Bound the query: we only need to know if 5 messages already exist in the window.
      const recent = txApp.findRecordsByFilter(
        "watch_messages",
        "roomId = {:roomId} && guestId = {:guestId} && createdAt > {:cutoff}",
        "-createdAt",
        rateLimitMax,
        0,
        { roomId: roomId, guestId: guestId, cutoff: cutoff },
      );
      if (recent.length >= rateLimitMax) {
        rateLimited = true;
        return;
      }

      const collection = txApp.findCollectionByNameOrId("watch_messages");
      const record = new Record(collection, {
        roomId: roomId,
        guestId: guestId,
        senderName: senderName,
        message: message,
        positionSeconds: safePosition,
        createdAt: now,
      });
      txApp.save(record);

      // Keep only newest 400 messages per room with one parameterized SQL delete.
      txApp.db().newQuery(
        "DELETE FROM watch_messages WHERE roomId = {:roomId} AND id NOT IN (SELECT id FROM watch_messages WHERE roomId = {:roomId} ORDER BY createdAt DESC, id DESC LIMIT {:limit})",
      ).bind({
        roomId: roomId,
        limit: maxMessagesPerRoom,
      }).execute();

      payload = {
        type: "chat",
        roomId: roomId,
        id: record.id,
        senderName: senderName,
        message: message,
        positionSeconds: safePosition,
        timelineKnown: timelineKnown,
        createdAt: now,
      };
    });
  } catch (_err) {
    return e.json(500, { error: "Could not send chat message." });
  }

  if (rateLimited) {
    return e.json(429, { error: "You are sending messages too quickly. Please wait a few seconds and try again." });
  }

  const topic = "watchparty-room-" + roomId;
  const msg = new SubscriptionMessage({
    name: topic,
    data: JSON.stringify(payload),
  });
  const clients = e.app.subscriptionsBroker().clients();
  for (const clientId in clients) {
    const client = clients[clientId];
    if (client.hasSubscription(topic)) client.send(msg);
  }

  return e.json(200, payload);
});
