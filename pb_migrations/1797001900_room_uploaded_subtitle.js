/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  if (!collection.fields.getByName("subtitleVtt")) {
    collection.fields.add(new TextField({
      name: "subtitleVtt",
      max: 512000,
      hidden: true,
    }));
  }
  if (!collection.fields.getByName("subtitleVersion")) {
    collection.fields.add(new NumberField({
      name: "subtitleVersion",
      required: false,
      min: 0,
      onlyInt: true,
    }));
  }
  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_rooms");
  if (collection.fields.getByName("subtitleVtt")) collection.fields.removeByName("subtitleVtt");
  if (collection.fields.getByName("subtitleVersion")) collection.fields.removeByName("subtitleVersion");
  app.save(collection);
});
