migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  collection.fields.add(new NumberField({
    name: "last_activity_at",
    min: 0,
    max: 9999999999999,
    onlyInt: true,
  }));
  app.save(collection);

  const records = app.findRecordsByFilter("watch_rooms", "1=1", "", 0, 0);
  for (const record of records) {
    const stateTimestamp = Number(record.get("stateTimestamp")) || 0;
    const createdAt = Date.parse(record.get("created")) || 0;
    record.set("last_activity_at", stateTimestamp || createdAt || Date.now());
    app.save(record);
  }
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  collection.fields.removeByName("last_activity_at");
  app.save(collection);
});
