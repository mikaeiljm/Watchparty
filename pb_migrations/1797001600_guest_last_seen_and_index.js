/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_guests");

  collection.fields.add(new NumberField({
    name: "lastSeenAt",
    required: false,
    onlyInt: true,
  }));

  // Index guestNumber for MAX(guestNumber) lookups.
  collection.indexes = Array.from(new Set([
    ...(collection.indexes || []),
    "CREATE INDEX IF NOT EXISTS idx_watch_guests_guestNumber ON watch_guests (guestNumber)",
    "CREATE INDEX IF NOT EXISTS idx_watch_guests_lastSeenAt ON watch_guests (lastSeenAt)",
  ]));

  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_guests");
  collection.indexes = (collection.indexes || []).filter((idx) =>
    !idx.includes("idx_watch_guests_guestNumber") && !idx.includes("idx_watch_guests_lastSeenAt")
  );
  collection.fields.removeByName("lastSeenAt");
  return app.save(collection);
});
