migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  collection.fields.add(new BoolField({
    name: "isPrivate",
  }));
  app.save(collection);

  // Existing rooms keep the previous behavior and stay public.
  const records = app.findRecordsByFilter("watch_rooms", "1=1", "", 0, 0);
  for (const record of records) {
    record.set("isPrivate", false);
    app.save(record);
  }
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  collection.fields.removeByName("isPrivate");
  app.save(collection);
});
