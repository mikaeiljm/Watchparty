function listRoomPeople(app, roomId, now) {
  const cutoff = (typeof now === "number" ? now : Date.now()) - 30 * 1000;
  const records = app.findRecordsByFilter(
    "watch_room_presence",
    "roomId = {:roomId} && lastSeenAt >= {:cutoff}",
    "-lastSeenAt",
    0,
    0,
    { roomId: roomId, cutoff: cutoff },
  );

  const seen = {};
  const people = [];
  for (const record of records) {
    const guestId = String(record.get("guestId") || "");
    // Deduplicate by guestId when present (a guest should appear once).
    if (guestId && seen[guestId]) continue;
    if (guestId) seen[guestId] = true;

    let displayName = "Guest";
    if (guestId) {
      try {
        const guest = app.findRecordById("watch_guests", guestId);
        const n = Number(guest.get("guestNumber"));
        const stored = typeof guest.get("displayName") === "string" ? guest.get("displayName").trim() : "";
        displayName = stored || ("Guest-" + (Number.isFinite(n) ? n : ""));
      } catch (_error) {
        displayName = "Guest";
      }
    }

    people.push({
      guestId: guestId,
      displayName: displayName,
    });
  }

  return people;
}

module.exports = {
  listRoomPeople: listRoomPeople,
};
