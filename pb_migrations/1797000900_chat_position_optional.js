/// <reference path="../pb_data/types.d.ts" />

migrate((app) => {
  const collection = app.findCollectionByNameOrId("watch_messages");
  const field = collection.fields.getByName("positionSeconds");
  if (!field) {
    throw new Error("watch_messages.positionSeconds field not found");
  }
  field.required = false;
  field.onlyInt = true;
  if (typeof field.min === "undefined" || field.min === null) field.min = 0;
  if (typeof field.max === "undefined" || field.max === null) field.max = 31536000;
  return app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_messages");
  const field = collection.fields.getByName("positionSeconds");
  if (!field) return;
  field.required = true;
  field.onlyInt = false;
  return app.save(collection);
});
