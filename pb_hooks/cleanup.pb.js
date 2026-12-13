/// <reference path="../pb_data/types.d.ts" />

cronAdd("watchparty-cleanup", "0 * * * *", () => {
  const now = Date.now();
  const presenceCutoff = now - 5 * 60 * 1000;
  const roomCutoff = now - 24 * 60 * 60 * 1000;

  const stalePresence = $app.findRecordsByFilter(
    "watch_room_presence",
    "lastSeenAt < {:cutoff}",
    "",
    0,
    0,
    { cutoff: presenceCutoff },
  );
  for (const presence of stalePresence) $app.delete(presence);

  const staleRooms = $app.findRecordsByFilter(
    "watch_rooms",
    "last_activity_at < {:cutoff}",
    "",
    0,
    0,
    { cutoff: roomCutoff },
  );
  for (const room of staleRooms) {
    const roomPresence = $app.findRecordsByFilter(
      "watch_room_presence",
      "roomId = {:roomId}",
      "",
      0,
      0,
      { roomId: room.id },
    );
    for (const presence of roomPresence) $app.delete(presence);
    $app.delete(room);
  }
});

cronAdd("watchparty-stale-playback", "* * * * *", () => {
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
    room.set("playing", false);
    $app.save(room);

    const topic = "watchparty-room-" + room.id;
    const state = {
      roomId: room.id,
      originalVideoUrl: room.get("originalVideoUrl") || "",
      playing: false,
      position: Number(room.get("position")) || 0,
      stateTimestamp: Number(room.get("stateTimestamp")) || 0,
      serverNow: Date.now(),
    };
    const message = new SubscriptionMessage({
      name: topic,
      data: JSON.stringify(state),
    });
    const clients = $app.subscriptionsBroker().clients();
    for (const clientId in clients) {
      const client = clients[clientId];
      if (client.hasSubscription(topic)) client.send(message);
    }
  }
});
