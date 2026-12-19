migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_room_presence");
  if (!collection.fields.getByName("connectionStatus")) {
    collection.fields.add(new TextField({ name: "connectionStatus", max: 20, hidden: true }));
  }
  app.save(collection);
  // Backfill existing presence rows as active after the field exists.
  app.db().newQuery("UPDATE watch_room_presence SET connectionStatus = 'active' WHERE connectionStatus IS NULL OR connectionStatus = ''").execute();
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_room_presence");
  const field = collection.fields.getByName("connectionStatus");
  if (field) {
    collection.fields.removeByName("connectionStatus");
    app.save(collection);
  }
});
