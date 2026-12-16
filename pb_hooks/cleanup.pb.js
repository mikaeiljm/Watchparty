/// <reference path="../pb_data/types.d.ts" />

cronAdd("watchparty-cleanup", "* * * * *", () => {
  const now = Date.now();
  const disconnectCutoff = now - 60 * 1000;
  const lifetimeCutoff = now - 12 * 60 * 60 * 1000;
  const idleCutoff = now - 60 * 60 * 1000;
  const systemChat = require(`${__hooks}/lib/system-chat.js`);

  // Announce unexpected disconnects (tab closed / lost connection) once the
  // presence record is older than 60s, then delete that presence record.
  // This is separate from explicit Leave and avoids refresh-spam (a quick
  // refresh keeps the same presence record alive via heartbeats).
  const stalePresence = $app.findRecordsByFilter(
    "watch_room_presence",
    "lastSeenAt < {:cutoff}",
    "",
    0,
    0,
    { cutoff: disconnectCutoff },
  );
  for (const presence of stalePresence) {
    const guestId = String(presence.get("guestId") || "");
    const roomId = String(presence.get("roomId") || "");
    if (guestId && roomId) {
      const displayName = systemChat.guestDisplayName($app, guestId);
      systemChat.emitSystemEvent($app, roomId, "left", guestId, displayName, now);
    }
    $app.delete(presence);
  }

  const staleRooms = $app.findRecordsByFilter(
    "watch_rooms",
    "created_at < {:lifetimeCutoff} || last_activity_at < {:idleCutoff}",
    "",
    0,
    0,
    { lifetimeCutoff: lifetimeCutoff, idleCutoff: idleCutoff },
  );
  for (const room of staleRooms) {
    const topic = "watchparty-room-" + room.id;
    const message = new SubscriptionMessage({
      name: topic,
      data: JSON.stringify({ roomId: room.id, deleted: true }),
    });
    const clients = $app.subscriptionsBroker().clients();
    for (const clientId in clients) {
      const client = clients[clientId];
      if (client.hasSubscription(topic)) client.send(message);
    }

    const roomPresence = $app.findRecordsByFilter(
      "watch_room_presence",
      "roomId = {:roomId}",
      "",
      0,
      0,
      { roomId: room.id },
    );
    for (const presence of roomPresence) $app.delete(presence);

    // Remove all chat messages for the room in one SQL statement.
    $app.db().newQuery("DELETE FROM watch_messages WHERE roomId = {:roomId}").bind({ roomId: room.id }).execute();
    $app.delete(room);
  }
});

cronAdd("watchparty-stale-playback", "* * * * *", () => {
  const roomState = require(`${__hooks}/lib/room-state.js`);
  const cutoff = Date.now() - 60 * 1000;
  const staleRooms = $app.findRecordsByFilter(
    "watch_rooms",
    "playing = true && stateTimestamp < {:cutoff}",
    "",
    0,
    0,
    { cutoff: cutoff },
  );

  for (const room of staleRooms) {
    const now = Date.now();
    room.set("playing", false);
    room.set("waiting", true);
    room.set("stateTimestamp", now);
    $app.save(room);

    // Broadcast full canonical state (includes waitingFor/action/serverNow).
    roomState.broadcastRoomState($app, room, "stale-timeout");
  }
});
