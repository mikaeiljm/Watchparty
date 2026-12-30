/// <reference path="../pb_data/types.d.ts" />

cronAdd("watchparty-cleanup", "* * * * *", () => {
  const now = Date.now();
  // 180s: tolerate brief phone lock/app-switch without false left/joined churn.
  const disconnectCutoff = now - 180 * 1000;
  const lifetimeCutoff = now - 12 * 60 * 60 * 1000;
  const idleCutoff = now - 60 * 60 * 1000;
  const systemChat = require(`${__hooks}/lib/system-chat.js`);

  // Announce unexpected disconnects (tab closed / lost connection) once the
  // presence record is older than 180s, then delete that presence record.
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
      const prevStatus = systemChat.presenceConnectionStatus(presence);
      // Client-reported loss (reconnecting) still ends as left when presence
      // ages out: closed tabs / deliberate leaves keep the existing left event.
      // When no report was possible, announce the loss and then the final left;
      // deduplication at the client prevents contradictory messages for the
      // same participant transition.
      if (prevStatus !== "reconnecting") {
        systemChat.emitSystemEvent($app, roomId, "connection-lost", guestId, displayName, now);
      }
      systemChat.emitSystemEvent($app, roomId, "left", guestId, displayName, now);
    }
    $app.delete(presence);

    // If a selected/stalled guest leaves via stale presence, release them.
    if (guestId && roomId) {
      try {
        const wfg = require(`${__hooks}/lib/wait-for-guests.js`);
        const ws = wfg.getRoomWaitState($app, roomId);
        if (ws && ws.stalled && ws.stalled[guestId]) {
          const room = $app.findRecordById("watch_rooms", roomId);
          wfg.removeStalledGuest($app, roomId, guestId);
          if (room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest" && !wfg.hasAnyStalled($app, roomId)) {
            const roomStateLib = require(`${__hooks}/lib/room-state.js`);
            const shouldResume = wfg.wasPlayingBeforeGuestWait($app, roomId);
            wfg.clearStalledSet($app, roomId);
            room.set("waiting", false);
            room.set("waitingForKind", "");
            room.set("waitingForGuestId", "");
            room.set("waitingForDisplayName", "");
            room.set("playing", shouldResume ? true : false);
            room.set("stateTimestamp", now);
            room.set("last_activity_at", now);
            $app.save(room);
            roomStateLib.broadcastRoomState($app, room, shouldResume ? "play" : "pause");
          } else if (room.getBool("waiting") && String(room.get("waitingForKind") || "") === "guest" && wfg.hasAnyStalled($app, roomId)) {
            const roomStateLib = require(`${__hooks}/lib/room-state.js`);
            const waitingFor = wfg.waitingForGuestPayload($app, roomId);
            room.set("waitingForGuestId", String(waitingFor.guestId || ""));
            room.set("waitingForDisplayName", String(waitingFor.displayName || "Guest"));
            room.set("stateTimestamp", now);
            room.set("last_activity_at", now);
            $app.save(room);
            roomStateLib.broadcastRoomState($app, room, "wait");
          }
        }
      } catch (_error) {
        // Best effort: stale presence was still removed.
      }
    }
  }

  // Waiting safety: if room is guest-waiting but in-memory stalled set is empty
  // (e.g. after restart), release by the usual rule and broadcast state.
  try {
    const wfg = require(`${__hooks}/lib/wait-for-guests.js`);
    const roomStateLib = require(`${__hooks}/lib/room-state.js`);
    const waitingRooms = $app.findRecordsByFilter(
      "watch_rooms",
      "waiting = true && waitingForKind = 'guest'",
      "",
      0,
      0,
      {},
    );
    for (const room of waitingRooms) {
      if (wfg.hasAnyStalled($app, room.id)) continue;
      const shouldResume = wfg.wasPlayingBeforeGuestWait($app, room.id);
      wfg.clearStalledSet($app, room.id);
      room.set("waiting", false);
      room.set("waitingForKind", "");
      room.set("waitingForGuestId", "");
      room.set("waitingForDisplayName", "");
      room.set("playing", shouldResume ? true : false);
      room.set("stateTimestamp", now);
      room.set("last_activity_at", now);
      $app.save(room);
      roomStateLib.broadcastRoomState($app, room, shouldResume ? "play" : "pause");
    }
  } catch (_error) {
    // Best effort safety net.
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

    // Remove in-memory wait/stall keys for deleted room.
    try {
      const wfg = require(`${__hooks}/lib/wait-for-guests.js`);
      wfg.clearRoomWaitState($app, room.id);
      $app.store().remove("watchparty-stallcounts:" + room.id);
      $app.store().remove("watchparty-sysevt:" + room.id);
      $app.store().remove("watchparty-wfgcfg:" + room.id);
      $app.store().remove("watchparty-subtitlevtt:" + room.id);
    } catch (_e) {}

    $app.delete(room);
  }


});

cronAdd("watchparty-guest-cleanup", "0 4 * * *", () => {
  const now = Date.now();
  const guestCutoff = now - 30 * 24 * 60 * 60 * 1000;
  const staleGuests = $app.findRecordsByFilter(
    "watch_guests",
    "lastSeenAt > 0 && lastSeenAt < {:cutoff}",
    "",
    500,
    0,
    { cutoff: guestCutoff },
  );
  for (const guest of staleGuests) {
    let presences = [];
    try {
      presences = $app.findRecordsByFilter("watch_room_presence", "guestId = {:guestId}", "", 1, 0, { guestId: guest.id });
    } catch (_e) { presences = []; }
    if (presences.length > 0) continue;
    try { $app.delete(guest); } catch (_e) {}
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
