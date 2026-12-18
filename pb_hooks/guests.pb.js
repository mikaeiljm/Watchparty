/// <reference path="../pb_data/types.d.ts" />

routerAdd("POST", "/api/watchparty/guests", (e) => {
  function makeToken() {
    return $security.randomString(48);
  }

  function defaultName(number) {
    return "Guest-" + number;
  }

  let result = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      e.app.runInTransaction((txApp) => {
        const existing = txApp.findRecordsByFilter("watch_guests", "1=1", "", 0, 0);
        let nextNumber = 1;
        for (const record of existing) {
          const value = Number(record.get("guestNumber"));
          if (Number.isFinite(value) && value >= nextNumber) nextNumber = value + 1;
        }

        const token = makeToken();
        const tokenHash = $security.sha256(token);
        const collection = txApp.findCollectionByNameOrId("watch_guests");
        const record = new Record(collection, {
          guestNumber: nextNumber,
          tokenHash: tokenHash,
          displayName: "",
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

  function hasControlChars(value) {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code <= 31 || code === 127) return true;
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
  if (hasControlChars(trimmed)) {
    return e.json(400, { error: "Display names must not contain control characters." });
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

  record.set("displayName", trimmed);
  e.app.save(record);

  const guestNumber = Number(record.get("guestNumber"));
  const resolvedName = trimmed || defaultName(guestNumber);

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
