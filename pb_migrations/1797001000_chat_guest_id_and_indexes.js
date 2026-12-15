/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_messages");

  if (!collection.fields.getByName("guestId")) {
    collection.fields.addAt(2, new TextField({
      name: "guestId",
      required: false,
      max: 15,
    }));
  }

  collection.indexes = [
    "CREATE INDEX idx_watch_messages_room_created ON watch_messages (roomId, createdAt)",
    "CREATE INDEX idx_watch_messages_room_guest_created ON watch_messages (roomId, guestId, createdAt)",
  ];

  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_messages");
  const field = collection.fields.getByName("guestId");
  if (field) {
    collection.fields.removeByName("guestId");
  }
  collection.indexes = [
    "CREATE INDEX idx_watch_messages_room_created ON watch_messages (roomId, createdAt)",
  ];
  return app.save(collection);
});
