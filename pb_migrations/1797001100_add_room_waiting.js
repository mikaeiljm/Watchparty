/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");

  collection.fields.addAt(10, new BoolField({
    name: "waiting",
    required: false,
  }));

  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  collection.fields.removeByName("waiting");
  return app.save(collection);
});
