migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  collection.fields.add(new NumberField({
    name: "created_at",
    min: 0,
    max: 9999999999999,
    onlyInt: true,
  }));
  collection.fields.add(new TextField({
    name: "ownerIdHash",
    max: 64,
    hidden: true,
  }));
  collection.fields.add(new TextField({
    name: "clientIpHash",
    max: 64,
    hidden: true,
  }));
  collection.indexes.push("CREATE INDEX idx_watch_rooms_owner_id_hash ON watch_rooms (ownerIdHash)");
  collection.indexes.push("CREATE INDEX idx_watch_rooms_client_ip_hash ON watch_rooms (clientIpHash)");
  collection.indexes.push("CREATE INDEX idx_watch_rooms_created_at ON watch_rooms (created_at)");
  collection.indexes.push("CREATE INDEX idx_watch_rooms_last_activity_at ON watch_rooms (last_activity_at)");
  app.save(collection);

  const records = app.findRecordsByFilter("watch_rooms", "1=1", "", 0, 0);
  for (const record of records) {
    const parsedCreated = Date.parse(record.get("created")) || 0;
    const createdAt = parsedCreated || Number(record.get("stateTimestamp")) || Date.now();
    record.set("created_at", createdAt);
    app.save(record);
  }
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  const removedIndexes = [
    "idx_watch_rooms_owner_id_hash",
    "idx_watch_rooms_client_ip_hash",
    "idx_watch_rooms_created_at",
    "idx_watch_rooms_last_activity_at",
  ];
  collection.indexes = collection.indexes.filter(
    (index) => !removedIndexes.some((name) => String(index).includes(name)),
  );
  collection.fields.removeByName("created_at");
  collection.fields.removeByName("ownerIdHash");
  collection.fields.removeByName("clientIpHash");
  app.save(collection);
});
