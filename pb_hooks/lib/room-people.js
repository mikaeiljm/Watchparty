function parseWaitGuestIds(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((v) => String(v || "")).filter((v) => /^[a-z0-9]{15}$/i.test(v));
  } catch (_error) {
    return [];
  }
}

function listRoomPeople(app, roomId, now, room) {
  const t = typeof now === "number" ? now : Date.now();
  const cutoff = t - 30 * 1000;
  const records = app.findRecordsByFilter(
    "watch_room_presence",
    "roomId = {:roomId} && lastSeenAt >= {:cutoff}",
    "-lastSeenAt",
    0,
    0,
    { roomId: roomId, cutoff: cutoff },
  );

  let waitIds = [];
  let stalled = {};
  let stallCounts = {};
  try {
    if (room) {
      waitIds = parseWaitGuestIds(room.get("waitForGuestIds"));
    }
  } catch (_error) {}
  try {
    const waitState = app.store().get("watchparty-wait:" + roomId);
    if (waitState && typeof waitState === "object" && waitState.stalled && typeof waitState.stalled === "object") {
      stalled = waitState.stalled;
    }
  } catch (_error) {}
  try {
    const counts = app.store().get("watchparty-stallcounts:" + roomId);
    if (counts && typeof counts === "object") stallCounts = counts;
  } catch (_error) {}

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

    const countEntries = Array.isArray(stallCounts[guestId]) ? stallCounts[guestId] : [];
    const stallCount10m = countEntries.filter((ts) => typeof ts === "number" && ts >= t - 10 * 60 * 1000).length;

    let connectionStatus = "active";
    try {
      const v = String(record.get("connectionStatus") || "");
      if (v === "reconnecting") connectionStatus = "reconnecting";
    } catch (_error) {}

    people.push({
      guestId: guestId,
      displayName: displayName,
      connectionStatus: connectionStatus,
      waitForGuest: guestId ? waitIds.indexOf(guestId) !== -1 : false,
      stallCount10m: stallCount10m,
      stalled: guestId ? !!stalled[guestId] : false,
    });
  }

  return people;
}

module.exports = {
  listRoomPeople: listRoomPeople,
};
