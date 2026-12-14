migrate((app) => {
  const collection = new Collection({
    type: "base",
    name: "watch_guests",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
  });

  collection.fields.addAt(1, new NumberField({
    name: "guestNumber",
    required: true,
    onlyInt: true,
  }));
  collection.fields.addAt(2, new TextField({
    name: "tokenHash",
    required: true,
    max: 64,
  }));
  collection.fields.addAt(3, new TextField({
    name: "displayName",
    required: false,
    max: 24,
  }));

  collection.indexes = [
    "CREATE UNIQUE INDEX idx_watch_guests_number ON watch_guests (guestNumber)",
    "CREATE UNIQUE INDEX idx_watch_guests_token_hash ON watch_guests (tokenHash)",
  ];

  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_guests");
  app.delete(collection);
});
