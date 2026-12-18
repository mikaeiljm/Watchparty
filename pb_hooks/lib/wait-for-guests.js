const MAX_WAIT_GUESTS = 50;
const MAX_STALL_EVENTS_PER_GUEST = 20;

function parseWaitGuestIds(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    const seen = {};
    for (const item of parsed) {
      const id = String(item || "");
      if (!/^[a-z0-9]{15}$/i.test(id)) continue;
      if (seen[id]) continue;
      seen[id] = true;
      out.push(id);
      if (out.length >= MAX_WAIT_GUESTS) break;
    }
    return out;
  } catch (_error) {
    return [];
  }
}

function saveWaitGuestIds(room, ids) {
  const clean = [];
  const seen = {};
  for (const item of Array.isArray(ids) ? ids : []) {
    const id = String(item || "");
    if (!/^[a-z0-9]{15}$/i.test(id)) continue;
    if (seen[id]) continue;
    seen[id] = true;
    clean.push(id);
    if (clean.length >= MAX_WAIT_GUESTS) break;
  }
  room.set("waitForGuestIds", JSON.stringify(clean));
  return clean;
}

function isSelected(room, guestId) {
  const ids = parseWaitGuestIds(room.get("waitForGuestIds"));
  return ids.indexOf(String(guestId || "")) !== -1;
}

function roomWaitStateKey(roomId) {
  return "watchparty-wait:" + roomId;
}

function getRoomWaitState(app, roomId) {
  try {
    const value = app.store().get(roomWaitStateKey(roomId));
    if (value && typeof value === "object") {
      if (!value.stalled || typeof value.stalled !== "object") value.stalled = {};
      if (typeof value.wasPlaying !== "boolean") value.wasPlaying = false;
      return value;
    }
  } catch (_error) {}
  return { stalled: {}, wasPlaying: false };
}

function setRoomWaitState(app, roomId, value) {
  app.store().set(roomWaitStateKey(roomId), value);
}

function clearRoomWaitState(app, roomId) {
  try { app.store().remove(roomWaitStateKey(roomId)); } catch (_error) {}
}

function roomStallCountsKey(roomId) {
  return "watchparty-stallcounts:" + roomId;
}

function getStallCounts(app, roomId) {
  try {
    const value = app.store().get(roomStallCountsKey(roomId));
    if (value && typeof value === "object") return value;
  } catch (_error) {}
  return {};
}

function setStallCounts(app, roomId, value) {
  app.store().set(roomStallCountsKey(roomId), value);
}

function pruneCountEntries(entries, now) {
  const cutoff = now - 10 * 60 * 1000;
  const out = [];
  for (const ts of Array.isArray(entries) ? entries : []) {
    if (typeof ts === "number" && ts >= cutoff) out.push(ts);
  }
  // bound size
  if (out.length > MAX_STALL_EVENTS_PER_GUEST) {
    return out.slice(out.length - MAX_STALL_EVENTS_PER_GUEST);
  }
  return out;
}

function recordStallCount(app, roomId, guestId, now) {
  const counts = getStallCounts(app, roomId);
  const key = String(guestId || "");
  const entries = pruneCountEntries(counts[key], now);
  // 1 per second rate limit for counting/report acceptance is enforced separately;
  // this records accepted reports.
  entries.push(now);
  counts[key] = pruneCountEntries(entries, now);

  // Bound total guests tracked per room.
  const keys = Object.keys(counts);
  if (keys.length > 200) {
    // drop oldest-empty/oldest entries opportunistically
    for (const k of keys) {
      counts[k] = pruneCountEntries(counts[k], now);
      if (!counts[k].length) delete counts[k];
      if (Object.keys(counts).length <= 150) break;
    }
  }
  setStallCounts(app, roomId, counts);
  return counts[key].length;
}

function stallCountForGuest(app, roomId, guestId, now) {
  const counts = getStallCounts(app, roomId);
  const key = String(guestId || "");
  const pruned = pruneCountEntries(counts[key], now);
  if (pruned.length !== ((counts[key] || []).length)) {
    counts[key] = pruned;
    if (!pruned.length) delete counts[key];
    setStallCounts(app, roomId, counts);
  }
  return pruned.length;
}

function canAcceptStallReport(app, roomId, guestId, now) {
  // Rate limit: 1 per second per guest per room.
  const key = "watchparty-stallrl:" + roomId + ":" + guestId;
  let last = 0;
  try { last = Number(app.store().get(key)) || 0; } catch (_error) { last = 0; }
  if (now - last < 1000) return false;
  app.store().set(key, now);
  return true;
}

function addStalledGuest(app, roomId, guestId, displayName, wasPlaying) {
  const state = getRoomWaitState(app, roomId);
  state.stalled[String(guestId)] = { displayName: String(displayName || "Guest"), at: Date.now() };
  if (wasPlaying) state.wasPlaying = true;
  setRoomWaitState(app, roomId, state);
  return state;
}

function removeStalledGuest(app, roomId, guestId) {
  const state = getRoomWaitState(app, roomId);
  delete state.stalled[String(guestId)];
  setRoomWaitState(app, roomId, state);
  return state;
}

function clearStalledSet(app, roomId) {
  const state = getRoomWaitState(app, roomId);
  state.stalled = {};
  state.wasPlaying = false;
  setRoomWaitState(app, roomId, state);
  return state;
}

function stalledGuestIds(app, roomId) {
  const state = getRoomWaitState(app, roomId);
  return Object.keys(state.stalled || {});
}

function stalledEntries(app, roomId) {
  const state = getRoomWaitState(app, roomId);
  const stalled = state.stalled || {};
  return Object.keys(stalled).map((id) => ({ guestId: id, displayName: stalled[id].displayName || "Guest" }));
}

function waitingForGuestPayload(app, roomId) {
  const entries = stalledEntries(app, roomId);
  if (!entries.length) return { kind: "guest" };
  if (entries.length === 1) {
    return { kind: "guest", guestId: entries[0].guestId, displayName: entries[0].displayName };
  }
  return {
    kind: "guest",
    guestId: entries[0].guestId,
    displayName: entries[0].displayName + " and " + (entries.length - 1) + " others",
  };
}

function hasAnyStalled(app, roomId) {
  return stalledGuestIds(app, roomId).length > 0;
}

function wasPlayingBeforeGuestWait(app, roomId) {
  const state = getRoomWaitState(app, roomId);
  return state.wasPlaying === true;
}

function markWaitingWasPlaying(app, roomId, wasPlaying) {
  const state = getRoomWaitState(app, roomId);
  if (wasPlaying) state.wasPlaying = true;
  setRoomWaitState(app, roomId, state);
}

function clearWasPlaying(app, roomId) {
  const state = getRoomWaitState(app, roomId);
  state.wasPlaying = false;
  // keep stalled as-is? usually empty here
  setRoomWaitState(app, roomId, state);
}

module.exports = {
  parseWaitGuestIds: parseWaitGuestIds,
  saveWaitGuestIds: saveWaitGuestIds,
  isSelected: isSelected,
  getRoomWaitState: getRoomWaitState,
  setRoomWaitState: setRoomWaitState,
  clearRoomWaitState: clearRoomWaitState,
  recordStallCount: recordStallCount,
  stallCountForGuest: stallCountForGuest,
  canAcceptStallReport: canAcceptStallReport,
  addStalledGuest: addStalledGuest,
  removeStalledGuest: removeStalledGuest,
  clearStalledSet: clearStalledSet,
  stalledGuestIds: stalledGuestIds,
  stalledEntries: stalledEntries,
  waitingForGuestPayload: waitingForGuestPayload,
  hasAnyStalled: hasAnyStalled,
  wasPlayingBeforeGuestWait: wasPlayingBeforeGuestWait,
  markWaitingWasPlaying: markWaitingWasPlaying,
  clearWasPlaying: clearWasPlaying,
};
