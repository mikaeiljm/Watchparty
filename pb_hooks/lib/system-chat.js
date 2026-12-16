function guestDisplayName(app, guestId) {
  if (!guestId) return "Guest";
  try {
    const guest = app.findRecordById("watch_guests", guestId);
    const n = Number(guest.get("guestNumber"));
    const stored = typeof guest.get("displayName") === "string" ? guest.get("displayName").trim() : "";
    return stored || ("Guest-" + (Number.isFinite(n) ? n : ""));
  } catch (_error) {
    return "Guest";
  }
}

function resolveGuestByToken(app, guestToken) {
  const token = typeof guestToken === "string" ? guestToken : "";
  if (!/^[A-Za-z0-9]{48}$/.test(token)) return null;
  try {
    const tokenHash = $security.sha256(token);
    return app.findFirstRecordByFilter("watch_guests", "tokenHash = {:tokenHash}", { tokenHash: tokenHash });
  } catch (_error) {
    return null;
  }
}

function buildSystemEvent(kind, guestId, displayName, at, roomId) {
  return {
    type: "system",
    kind: String(kind || ""),
    guestId: String(guestId || ""),
    displayName: String(displayName || "Guest"),
    at: typeof at === "number" ? at : Date.now(),
    roomId: String(roomId || ""),
  };
}

function allowSystemEvent(app, roomId, now) {
  // Limit system events to 10 per minute per room (flood protection).
  const key = "watchparty-sysevt:" + roomId;
  const store = app.store();
  let entry = null;
  try {
    entry = store.get(key);
  } catch (_error) {
    entry = null;
  }
  if (!entry || typeof entry.windowStart !== "number" || now - entry.windowStart >= 60 * 1000) {
    entry = { windowStart: now, count: 0 };
  }
  if (entry.count >= 10) {
    store.set(key, entry);
    return false;
  }
  entry.count += 1;
  store.set(key, entry);
  return true;
}

function broadcastSystemEvent(app, roomId, payload) {
  const topic = "watchparty-room-" + roomId;
  const message = new SubscriptionMessage({
    name: topic,
    data: JSON.stringify(payload),
  });
  const clients = app.subscriptionsBroker().clients();
  for (const clientId in clients) {
    const client = clients[clientId];
    if (client.hasSubscription(topic)) client.send(message);
  }
}

function emitSystemEvent(app, roomId, kind, guestId, displayName, at) {
  const now = typeof at === "number" ? at : Date.now();
  if (!allowSystemEvent(app, roomId, now)) return null;
  const payload = buildSystemEvent(kind, guestId, displayName, now, roomId);
  broadcastSystemEvent(app, roomId, payload);
  return payload;
}

module.exports = {
  guestDisplayName: guestDisplayName,
  resolveGuestByToken: resolveGuestByToken,
  buildSystemEvent: buildSystemEvent,
  emitSystemEvent: emitSystemEvent,
};
