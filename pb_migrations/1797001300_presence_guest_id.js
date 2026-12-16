migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_room_presence");
  if (!collection.fields.getByName("guestId")) {
    collection.fields.add(new TextField({ name: "guestId", max: 15, hidden: true }));
  }
  // Keep presence identity keyed by room+participant; guestId is metadata for system chat.
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_room_presence");
  const field = collection.fields.getByName("guestId");
  if (field) {
    collection.fields.removeByName("guestId");
    app.save(collection);
  }
});
