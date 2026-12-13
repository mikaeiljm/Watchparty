/// <reference path="../pb_data/types.d.ts" />

routerAdd("GET", "/api/watchparty/resolve", (e) => {
  // PocketBase serializes each route handler into an isolated JSVM context, so
  // load the provider module inside the handler.
  const provider = require(`${__hooks}/providers/aparat.js`);
  const input = e.request.url.query().get("url");
  const result = provider.resolveAparat(input);
  return e.json(result.status, result.body);
});
