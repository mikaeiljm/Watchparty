function roomStateForRecord(record, action) {
  const waiting = typeof record.getBool === "function" ? record.getBool("waiting") : !!record.waiting;
  const waitingFor = waiting
    ? ((record.get && record.get("waitingForKind")) ? {
        kind: String(record.get("waitingForKind") || "host"),
        ...(record.get("waitingForGuestId") ? { guestId: String(record.get("waitingForGuestId")) } : {}),
        ...(record.get("waitingForDisplayName") ? { displayName: String(record.get("waitingForDisplayName")) } : {}),
      } : { kind: "host" })
    : null;

  const state = {
    roomId: record.id,
    originalVideoUrl: typeof record.get === "function" ? (record.get("originalVideoUrl") || "") : (record.originalVideoUrl || ""),
    subtitleUrl: typeof record.get === "function" ? (record.get("subtitleUrl") || "") : (record.subtitleUrl || ""),
    playing: typeof record.getBool === "function" ? record.getBool("playing") : !!record.playing,
    waiting: waiting,
    // Generic/extensible: host today, guest readiness in future phases.
    waitingFor: waitingFor,
    position: Number(typeof record.get === "function" ? record.get("position") : record.position) || 0,
    stateTimestamp: Number(typeof record.get === "function" ? record.get("stateTimestamp") : record.stateTimestamp) || 0,
    serverNow: Date.now(),
  };
  if (action) state.action = String(action);
  return state;
}

function broadcastRoomState(app, record, action) {
  const topic = "watchparty-room-" + record.id;
  const state = roomStateForRecord(record, action);
  const message = new SubscriptionMessage({
    name: topic,
    data: JSON.stringify(state),
  });
  const clients = app.subscriptionsBroker().clients();
  for (const clientId in clients) {
    const client = clients[clientId];
    if (client.hasSubscription(topic)) client.send(message);
  }
  return state;
}

module.exports = {
  roomStateForRecord: roomStateForRecord,
  broadcastRoomState: broadcastRoomState,
};
