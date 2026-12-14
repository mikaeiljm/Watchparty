migrate((app) => {
  const collection = new Collection({
    type: "base",
    name: "watch_messages",
    listRule: null,
    viewRule: null,
    createRule: null,
    updateRule: null,
    deleteRule: null,
  });

  collection.fields.addAt(1, new TextField({
    name: "roomId",
    required: true,
    max: 15,
  }));
  collection.fields.addAt(2, new TextField({
    name: "senderName",
    required: true,
    max: 24,
  }));
  collection.fields.addAt(3, new TextField({
    name: "message",
    required: true,
    max: 500,
  }));
  collection.fields.addAt(4, new NumberField({
    name: "positionSeconds",
    required: false,
    onlyInt: true,
    min: 0,
    max: 31536000,
  }));
  collection.fields.addAt(5, new NumberField({
    name: "createdAt",
    required: true,
    onlyInt: true,
  }));

  collection.indexes = [
    "CREATE INDEX idx_watch_messages_room_created ON watch_messages (roomId, createdAt)",
  ];

  app.save(collection);
}, (app) => {
  const collection = app.findCollectionByNameOrId("watch_messages");
  app.delete(collection);
});
