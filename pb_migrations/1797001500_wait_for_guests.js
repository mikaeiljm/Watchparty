/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");

  collection.fields.add(new TextField({
    name: "waitForGuestIds",
    required: false,
    hidden: true,
    max: 5000,
  }));
  collection.fields.add(new TextField({
    name: "waitingForKind",
    required: false,
    hidden: true,
    max: 20,
  }));
  collection.fields.add(new TextField({
    name: "waitingForGuestId",
    required: false,
    hidden: true,
    max: 15,
  }));
  collection.fields.add(new TextField({
    name: "waitingForDisplayName",
    required: false,
    hidden: true,
    max: 80,
  }));

  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  collection.fields.removeByName("waitForGuestIds");
  collection.fields.removeByName("waitingForKind");
  collection.fields.removeByName("waitingForGuestId");
  collection.fields.removeByName("waitingForDisplayName");
  return app.save(collection);
});
