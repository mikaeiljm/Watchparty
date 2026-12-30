migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  if (!collection.fields.getByName("subtitleUrl")) {
    collection.fields.add(new TextField({
      name: "subtitleUrl",
      max: 2000,
      hidden: true,
    }));
    app.save(collection);
  }
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  const field = collection.fields.getByName("subtitleUrl");
  if (field) {
    collection.fields.removeByName("subtitleUrl");
    app.save(collection);
  }
});
