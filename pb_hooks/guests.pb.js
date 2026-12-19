/// <reference path="../pb_data/types.d.ts" />

routerAdd("POST", "/api/watchparty/guests", (e) => {
  function makeToken() {
    return $security.randomString(48);
  }

  function defaultName(number) {
    return "Guest-" + number;
  }

  let result = null;
  const now = Date.now();

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      e.app.runInTransaction((txApp) => {
        const row = new DynamicModel({ maxN: 0 });
        txApp.db().newQuery("SELECT COALESCE(MAX(guestNumber), 0) as maxN FROM watch_guests").one(row);
        const nextNumber = (Number(row.maxN) || 0) + 1;

        const token = makeToken();
        const tokenHash = $security.sha256(token);
        const collection = txApp.findCollectionByNameOrId("watch_guests");
        const record = new Record(collection, {
          guestNumber: nextNumber,
          tokenHash: tokenHash,
          displayName: "",
          lastSeenAt: now,
        });
        txApp.save(record);
        result = {
          guestId: record.id,
          guestToken: token,
          guestNumber: nextNumber,
          displayName: defaultName(nextNumber),
          isDefault: true,
        };
      });
      break;
    } catch (error) {
      // Retry on unique conflicts caused by concurrent identity creation.
      if (attempt === 4) throw error;
    }
  }

  if (!result) return e.json(500, { error: "Could not create a guest identity." });
  return e.json(200, result);
});

routerAdd("POST", "/api/watchparty/guests/session", (e) => {
  function defaultName(number) {
    return "Guest-" + number;
  }

  const body = e.requestInfo().body || {};
  const token = typeof body.guestToken === "string" ? body.guestToken : "";
  if (!/^[A-Za-z0-9]{48}$/.test(token)) {
    return e.json(400, { error: "A valid guest token is required." });
  }

  const tokenHash = $security.sha256(token);
  let record;
  try {
    record = e.app.findFirstRecordByFilter("watch_guests", "tokenHash = {:tokenHash}", { tokenHash: tokenHash });
  } catch (_error) {
    return e.json(404, { error: "Guest identity not found." });
  }

  // Update lastSeenAt at most once per hour.
  try {
    const now = Date.now();
    const lastSeenAt = Number(record.get("lastSeenAt")) || 0;
    if (now - lastSeenAt >= 60 * 60 * 1000) {
      e.app.db().newQuery("UPDATE watch_guests SET lastSeenAt = {:now} WHERE id = {:id}").bind({ now: now, id: record.id }).execute();
      record.set("lastSeenAt", now);
    }
  } catch (_error) {}

  const guestNumber = Number(record.get("guestNumber"));
  const storedName = typeof record.get("displayName") === "string" ? record.get("displayName").trim() : "";
  return e.json(200, {
    guestId: record.id,
    guestNumber: guestNumber,
    displayName: storedName || defaultName(guestNumber),
    isDefault: !storedName,
  });
});

routerAdd("POST", "/api/watchparty/guests/name", (e) => {
  function defaultName(number) {
    return "Guest-" + number;
  }

  function hasDisallowedNameChars(value) {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code <= 31 || code === 127) return true;
      // Zero-width characters.
      if (code === 0x200B || code === 0x200C || code === 0x200D || code === 0xFEFF) return true;
      // Bidirectional control characters.
      if (code === 0x200E || code === 0x200F) return true;
      if (code >= 0x202A && code <= 0x202E) return true;
      if (code >= 0x2066 && code <= 0x2069) return true;
    }
    return false;
  }

  const body = e.requestInfo().body || {};
  const token = typeof body.guestToken === "string" ? body.guestToken : "";
  if (!/^[A-Za-z0-9]{48}$/.test(token)) {
    return e.json(400, { error: "A valid guest token is required." });
  }

  if (typeof body.displayName !== "string") {
    return e.json(400, { error: "A display name is required." });
  }

  const trimmed = body.displayName.trim();
  if (trimmed.length > 24) {
    return e.json(400, { error: "Display names must be 24 characters or fewer." });
  }
  if (hasDisallowedNameChars(trimmed)) {
    return e.json(400, { error: "Display names must not contain control, bidirectional, or zero-width characters." });
  }
  if (/^Guest-/i.test(trimmed)) {
    return e.json(400, { error: "Names starting with \"Guest-\" are reserved." });
  }
  // Empty name restores the default.

  const tokenHash = $security.sha256(token);
  let record;
  try {
    record = e.app.findFirstRecordByFilter("watch_guests", "tokenHash = {:tokenHash}", { tokenHash: tokenHash });
  } catch (_error) {
    return e.json(404, { error: "Guest identity not found." });
  }

  const guestNumber = Number(record.get("guestNumber"));
  const resolvedName = trimmed || defaultName(guestNumber);
  const normalizedName = resolvedName.toLowerCase();

  // Disallow a name equal to another current participant's name in the same room (case-insensitive).
  const myPresences = e.app.findRecordsByFilter(
    "watch_room_presence",
    "guestId = {:guestId}",
    "",
    0,
    0,
    { guestId: record.id },
  );
  for (const presence of myPresences) {
    const roomId = String(presence.get("roomId") || "");
    if (!roomId) continue;
    const others = e.app.findRecordsByFilter(
      "watch_room_presence",
      "roomId = {:roomId} && guestId != {:guestId}",
      "",
      0,
      0,
      { roomId: roomId, guestId: record.id },
    );
    const seen = {};
    for (const other of others) {
      const otherGuestId = String(other.get("guestId") || "");
      if (!otherGuestId || seen[otherGuestId]) continue;
      seen[otherGuestId] = true;
      let otherName = "Guest";
      try {
        const g = e.app.findRecordById("watch_guests", otherGuestId);
        const n = Number(g.get("guestNumber"));
        const stored = typeof g.get("displayName") === "string" ? g.get("displayName").trim() : "";
        otherName = stored || defaultName(n);
      } catch (_e) {}
      if (otherName.toLowerCase() === normalizedName) {
        return e.json(409, { error: "That name is already being used by someone in this room. Please choose a different name." });
      }
    }
  }

  record.set("displayName", trimmed);
  // Token was used; keep lastSeenAt fresh (also saved below).
  const now = Date.now();
  const lastSeenAt = Number(record.get("lastSeenAt")) || 0;
  if (now - lastSeenAt >= 60 * 60 * 1000) {
    record.set("lastSeenAt", now);
  }
  e.app.save(record);

  // Broadcast a name-change system event to active rooms so people panels update (no polling).
  try {
    const systemChat = require(`${__hooks}/lib/system-chat.js`);
    const presences = e.app.findRecordsByFilter(
      "watch_room_presence",
      "guestId = {:guestId}",
      "",
      0,
      0,
      { guestId: record.id },
    );
    const seenRooms = {};
    for (const presence of presences) {
      const roomId = String(presence.get("roomId") || "");
      if (!roomId || seenRooms[roomId]) continue;
      seenRooms[roomId] = true;
      // Use generic system event kind; clients refresh/update on this too.
      systemChat.emitSystemEvent(e.app, roomId, "name-changed", record.id, resolvedName, Date.now());
    }
  } catch (_error) {
    // Name update already succeeded; people lists will refresh on reconnect/join.
  }

  return e.json(200, {
    guestId: record.id,
    guestNumber: guestNumber,
    displayName: resolvedName,
    isDefault: trimmed.length === 0,
  });
});
