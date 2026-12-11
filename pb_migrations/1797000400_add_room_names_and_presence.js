migrate((app) => {
  const rooms = app.findCollectionByNameOrId("watch_rooms");
  rooms.fields.add(new TextField({ name: "roomName", max: 80 }));
  app.save(rooms);

  const presence = new Collection({
    type: "base",
    name: "watch_room_presence",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    indexes: [
      "CREATE UNIQUE INDEX idx_watch_room_presence_identity ON watch_room_presence (roomId, participantId)",
    ],
    fields: [
      { type: "text", name: "roomId", required: true, max: 15, hidden: true },
      { type: "text", name: "participantId", required: true, max: 32, hidden: true },
      { type: "number", name: "lastSeenAt", required: true, min: 0, max: 9999999999999, onlyInt: true },
    ],
  });
  app.save(presence);
}, (app) => {
  app.delete(app.findCollectionByNameOrId("watch_room_presence"));

  const rooms = app.findCollectionByNameOrId("watch_rooms");
  rooms.fields.removeByName("roomName");
  app.save(rooms);
});
