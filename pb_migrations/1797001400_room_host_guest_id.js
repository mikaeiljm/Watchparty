migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  if (!collection.fields.getByName("hostGuestId")) {
    collection.fields.add(new TextField({ name: "hostGuestId", max: 15, hidden: true }));
  }
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  const field = collection.fields.getByName("hostGuestId");
  if (field) {
    collection.fields.removeByName("hostGuestId");
    app.save(collection);
  }
});
