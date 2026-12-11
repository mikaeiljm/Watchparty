migrate((app) => {
  const collection = new Collection({
    type: "base",
    name: "watch_rooms",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      {
        type: "text",
        name: "hostTokenHash",
        required: true,
        max: 64,
        hidden: true,
      },
      {
        type: "text",
        name: "originalVideoUrl",
        max: 4096,
      },
      {
        type: "bool",
        name: "playing",
      },
      {
        type: "number",
        name: "position",
        min: 0,
        max: 31536000,
      },
      {
        type: "number",
        name: "stateTimestamp",
        min: 0,
        max: 9999999999999,
        onlyInt: true,
      },
    ],
  });

  app.save(collection);
}, (app) => {
  app.delete(app.findCollectionByNameOrId("watch_rooms"));
});
