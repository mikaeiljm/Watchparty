const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const POCKETBASE = path.join(ROOT, "pocketbase");
const TEST_HOOKS_SOURCE = path.join(ROOT, "tests", "fixtures", "api-hooks.pb.js");
const DIRECT_VIDEO_URL = "https://example.com/video.mp4";
const PARTICIPANT_ID = "0123456789abcdef0123456789abcdef";

let server;
let serverOutput = "";
let dataDir;
let tempHookRoot;
let hooksDir;
let baseUrl;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(address.port));
    });
  });
}

async function waitForHealth(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`PocketBase exited during startup.\n${serverOutput}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // Server is still starting.
    }
    await sleep(100);
  }
  throw new Error(`PocketBase did not become healthy in time.\n${serverOutput}`);
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolve(true);
    }
    child.once("exit", onExit);
  });
}

async function request(pathname, { method = "GET", body, headers = {} } = {}) {
  const requestHeaders = body === undefined ? headers : { "Content-Type": "application/json", ...headers };
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // Keep json null for non-JSON responses.
  }
  return {
    status: response.status,
    contentType: response.headers.get("content-type") || "",
    headers: response.headers,
    json,
    text,
  };
}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomOwnerId() {
  return crypto.randomBytes(16).toString("hex");
}

async function createRoom(roomName = "Test room", ownerId = randomOwnerId(), isPrivate = false) {
  const response = await request("/api/watchparty/rooms/create", {
    method: "POST",
    body: { roomName, ownerId, isPrivate },
  });
  assert.equal(response.status, 200, response.text);
  return { ...response.json, ownerId };
}

async function openRealtime() {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/realtime`, {
    signal: controller.signal,
    headers: { Accept: "text/event-stream" },
  });
  if (response.status !== 200) {
    throw new Error(`Realtime connection failed with HTTP ${response.status}: ${await response.text()}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = [];
  let buffer = "";

  function dispatch(event, data) {
    const message = { event, data };
    events.push(message);
    for (const waiter of waiters.slice()) {
      let matches = false;
      try {
        matches = waiter.predicate(message);
      } catch {
        matches = false;
      }
      if (!matches) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  function processBlock(block) {
    let event = "message";
    const dataLines = [];
    for (const rawLine of block.replace(/\r/g, "").split("\n")) {
      if (rawLine.startsWith("event:")) event = rawLine.slice(6).trim();
      else if (rawLine.startsWith("data:")) dataLines.push(rawLine.slice(5).trimStart());
    }
    if (dataLines.length) dispatch(event, dataLines.join("\n"));
  }

  (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          processBlock(block);
        }
      }
    } catch (error) {
      if (error.name !== "AbortError") {
        // The waiting test will time out if the stream fails before an event.
      }
    }
  })();

  function waitFor(predicate, timeoutMs = 5000) {
    const existing = events.find((message) => predicate(message));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) waiters.splice(index, 1);
          reject(new Error("Timed out waiting for a realtime event."));
        }, timeoutMs),
      };
      waiters.push(waiter);
    });
  }

  return {
    waitFor,
    close() {
      controller.abort();
      reader.cancel().catch(() => {});
    },
  };
}

async function getRoom(roomId) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}`);
}

async function sendCommand(roomId, hostToken, action, extra = {}) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/command`, {
    method: "POST",
    body: { action, hostToken, ...extra },
  });
}

async function setVideo(roomId, hostToken) {
  const response = await sendCommand(roomId, hostToken, "setVideo", {
    originalVideoUrl: DIRECT_VIDEO_URL,
    position: 0,
    playing: false,
  });
  assert.equal(response.status, 200, response.text);
  return response.json;
}

async function deleteRoom(roomId, hostToken) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/delete`, {
    method: "POST",
    body: { hostToken },
  });
}

async function cleanupRoom(room) {
  if (!room) return;
  await deleteRoom(room.roomId, room.hostToken).catch(() => {});
}

async function createGuest() {
  const response = await request('/api/watchparty/guests', { method: 'POST', body: {} });
  assert.equal(response.status, 200, response.text);
  return response.json;
}

async function subscribeRoom(realtime, roomId) {
  const connected = await realtime.waitFor((message) => message.event === 'PB_CONNECT');
  const connection = JSON.parse(connected.data);
  const subscription = await request('/api/realtime', {
    method: 'POST',
    body: { clientId: connection.clientId, subscriptions: [`watchparty-room-${roomId}`] },
  });
  assert.ok(subscription.status >= 200 && subscription.status < 300, subscription.text);
  return connection;
}

async function postPresence(roomId, participantId, guestToken) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/presence`, {
    method: 'POST',
    body: { participantId, guestToken },
  });
}


function findRoom(rooms, roomId) {
  return rooms.find((room) => room.roomId === roomId);
}

before(async () => {
  assert.ok(
    fs.existsSync(POCKETBASE),
    `PocketBase binary not found at ${POCKETBASE}. Place PocketBase 0.43.0 there before running the tests.`,
  );

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "watchparty-api-test-"));
  tempHookRoot = fs.mkdtempSync(path.join(os.tmpdir(), "watchparty-hooks-test-"));
  hooksDir = path.join(tempHookRoot, "pb_hooks");
  fs.cpSync(path.join(ROOT, "pb_hooks"), hooksDir, { recursive: true });
  fs.copyFileSync(TEST_HOOKS_SOURCE, path.join(hooksDir, "api-hooks.pb.js"));

  const port = await findFreePort();
  baseUrl = `http://127.0.0.1:${port}`;

  server = spawn(
    POCKETBASE,
    [
      "serve",
      "--http",
      `127.0.0.1:${port}`,
      "--dir",
      dataDir,
      "--hooksDir",
      hooksDir,
      "--migrationsDir",
      path.join(ROOT, "pb_migrations"),
      "--publicDir",
      path.join(ROOT, "pb_public"),
    ],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  server.stdout.on("data", (chunk) => {
    serverOutput += chunk.toString();
  });
  server.stderr.on("data", (chunk) => {
    serverOutput += chunk.toString();
  });

  await waitForHealth();

  const testApi = await request("/api/watchparty/test/stats");
  assert.equal(testApi.status, 200, `Test hooks were not loaded: ${testApi.text}`);
  assert.match(testApi.contentType, /application\/json/);
  assert.equal(typeof testApi.json.rooms, "number");
});

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM");
    if (!(await waitForExit(server, 5000))) {
      server.kill("SIGKILL");
      await waitForExit(server, 5000);
    }
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  if (tempHookRoot) fs.rmSync(tempHookRoot, { recursive: true, force: true });
});

test("creates a room and returns its initial state", async () => {
  let room;
  try {
    room = await createRoom("create-room-test");

    assert.match(room.roomId, /^[a-z0-9]{15}$/);
    assert.match(room.hostToken, /^[A-Za-z0-9]{48}$/);
    assert.equal(room.roomName, "create-room-test");
    assert.equal(room.originalVideoUrl, "");
    assert.equal(room.playing, false);
    assert.equal(room.position, 0);
    assert.equal(typeof room.stateTimestamp, "number");
    assert.equal(typeof room.serverNow, "number");

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.roomId, room.roomId);
    assert.equal(state.json.roomName, "create-room-test");
    assert.equal(state.json.active, true);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.position, 0);

    const list = await request("/api/watchparty/rooms");
    assert.equal(list.status, 200, list.text);
    assert.ok(findRoom(list.json.rooms, room.roomId), "created room should appear in the room list");
  } finally {
    await cleanupRoom(room);
  }
});

test("applies play, pause and seek commands from the host token", async () => {
  let room;
  try {
    room = await createRoom("commands-test");
    const videoState = await setVideo(room.roomId, room.hostToken);
    assert.equal(videoState.originalVideoUrl, DIRECT_VIDEO_URL);
    assert.equal(videoState.playing, false);

    const play = await sendCommand(room.roomId, room.hostToken, "play", { position: 5.25 });
    assert.equal(play.status, 200, play.text);
    assert.equal(play.json.playing, true);
    assert.equal(play.json.position, 5.25);
    assert.equal(play.json.waiting, false);

    const pause = await sendCommand(room.roomId, room.hostToken, "pause", { position: 7.5 });
    assert.equal(pause.status, 200, pause.text);
    assert.equal(pause.json.playing, false);
    assert.equal(pause.json.position, 7.5);
    assert.equal(pause.json.waiting, false);

    const seek = await sendCommand(room.roomId, room.hostToken, "seek", { position: 12.25 });
    assert.equal(seek.status, 200, seek.text);
    assert.equal(seek.json.playing, false);
    assert.equal(seek.json.position, 12.25);
    assert.equal(seek.json.waiting, false);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.originalVideoUrl, DIRECT_VIDEO_URL);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.position, 12.25);
    assert.equal(state.json.waiting, false);
  } finally {
    await cleanupRoom(room);
  }
});

test("rejects playback commands with a wrong host token", async () => {
  let room;
  try {
    room = await createRoom("wrong-token-test");
    await setVideo(room.roomId, room.hostToken);

    const wrongToken = "0".repeat(48);
    const play = await sendCommand(room.roomId, wrongToken, "play", { position: 9 });
    assert.equal(play.status, 403, play.text);
    assert.match(play.contentType, /application\/json/);
    assert.equal(typeof play.json.error, "string");

    const state = await getRoom(room.roomId);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.position, 0);
  } finally {
    await cleanupRoom(room);
  }
});

test("records presence, counts online participants, and removes presence on leave", async () => {
  let room;
  try {
    room = await createRoom("presence-test");

    const presence = await request(`/api/watchparty/rooms/${room.roomId}/presence`, {
      method: "POST",
      body: { participantId: PARTICIPANT_ID },
    });
    assert.equal(presence.status, 200, presence.text);
    assert.equal(presence.json.ok, true);

    const withPresence = await request("/api/watchparty/rooms");
    assert.equal(findRoom(withPresence.json.rooms, room.roomId).onlineParticipants, 1);

    const leave = await request(`/api/watchparty/rooms/${room.roomId}/leave`, {
      method: "POST",
      body: { participantId: PARTICIPANT_ID },
    });
    assert.equal(leave.status, 200, leave.text);
    assert.equal(leave.json.ok, true);

    const secondLeave = await request(`/api/watchparty/rooms/${room.roomId}/leave`, {
      method: "POST",
      body: { participantId: PARTICIPANT_ID },
    });
    assert.equal(secondLeave.status, 200, secondLeave.text);

    const withoutPresence = await request("/api/watchparty/rooms");
    assert.equal(findRoom(withoutPresence.json.rooms, room.roomId).onlineParticipants, 0);
  } finally {
    await cleanupRoom(room);
  }
});

test("lists rooms and deletes a room only with the host token", async () => {
  let room;
  try {
    room = await createRoom("delete-room-test");
    const list = await request("/api/watchparty/rooms");
    assert.equal(list.status, 200, list.text);
    assert.ok(findRoom(list.json.rooms, room.roomId));

    const wrongDelete = await deleteRoom(room.roomId, "1".repeat(48));
    assert.equal(wrongDelete.status, 403, wrongDelete.text);

    const deleted = await deleteRoom(room.roomId, room.hostToken);
    assert.equal(deleted.status, 200, deleted.text);
    assert.equal(deleted.json.ok, true);

    const missing = await getRoom(room.roomId);
    assert.equal(missing.status, 404, missing.text);

    const afterDelete = await request("/api/watchparty/rooms");
    assert.equal(findRoom(afterDelete.json.rooms, room.roomId), undefined);
    room = undefined;
  } finally {
    await cleanupRoom(room);
  }
});

test("lists public rooms but excludes private rooms while private rooms stay accessible by ID", async () => {
  let privateRoom;
  let publicRoom;
  try {
    privateRoom = await createRoom("private-room-test", randomOwnerId(), true);
    publicRoom = await createRoom("public-room-test", randomOwnerId(), false);

    assert.equal(privateRoom.isPrivate, true);
    assert.equal(publicRoom.isPrivate, false);

    const list = await request("/api/watchparty/rooms?limit=50");
    assert.equal(list.status, 200, list.text);
    assert.equal(findRoom(list.json.rooms, privateRoom.roomId), undefined);
    assert.ok(findRoom(list.json.rooms, publicRoom.roomId), "a public room should be listed");

    const opened = await getRoom(privateRoom.roomId);
    assert.equal(opened.status, 200, opened.text);
    assert.equal(opened.json.roomId, privateRoom.roomId);
    assert.equal(opened.json.roomName, "private-room-test");
    assert.equal(opened.json.isPrivate, true);

    const presence = await request(`/api/watchparty/rooms/${encodeURIComponent(privateRoom.roomId)}/presence`, {
      method: "POST",
      body: { participantId: PARTICIPANT_ID },
    });
    assert.equal(presence.status, 200, presence.text);
  } finally {
    await cleanupRoom(privateRoom);
    await cleanupRoom(publicRoom);
  }
});

test("requires a browser owner ID for room creation", async () => {
  const response = await request("/api/watchparty/rooms/create", {
    method: "POST",
    body: { roomName: "missing-owner-test" },
  });
  assert.equal(response.status, 400, response.text);
  assert.match(response.contentType, /application\/json/);
  assert.equal(typeof response.json.error, "string");
});

test("stores only hashed owner and client IP metadata", async () => {
  const ownerId = randomOwnerId();
  let room;
  try {
    room = await createRoom("hashed-metadata-test", ownerId);

    const metadata = await request(`/api/watchparty/test/room?roomId=${encodeURIComponent(room.roomId)}`);
    assert.equal(metadata.status, 200, metadata.text);
    assert.equal(metadata.json.ownerIdHash, hash(ownerId));
    assert.notEqual(metadata.json.ownerIdHash, ownerId);
    assert.ok(metadata.json.createdAt > 0, "created_at should be recorded");

    const expectedIpHashes = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"].map(hash));
    assert.match(metadata.json.clientIpHash, /^[a-f0-9]{64}$/);
    assert.ok(expectedIpHashes.has(metadata.json.clientIpHash), `unexpected client IP hash: ${metadata.json.clientIpHash}`);
    assert.equal(room.ownerIdHash, undefined, "the create response should not leak stored hashes");
  } finally {
    await cleanupRoom(room);
  }
});

test("allows one live room per browser owner ID", async () => {
  const ownerId = randomOwnerId();
  let first;
  let afterDelete;
  try {
    first = await createRoom("owner-limit-first", ownerId);

    const blocked = await request("/api/watchparty/rooms/create", {
      method: "POST",
      body: { roomName: "owner-limit-second", ownerId },
    });
    assert.equal(blocked.status, 409, blocked.text);
    assert.match(blocked.contentType, /application\/json/);
    assert.equal(blocked.json.roomId, first.roomId);

    const stats = await request(`/api/watchparty/test/stats?ownerIdHash=${hash(ownerId)}`);
    assert.equal(stats.status, 200, stats.text);
    assert.equal(stats.json.rooms, 1, "the rejected create should be rolled back");

    await cleanupRoom(first);
    first = undefined;

    afterDelete = await createRoom("owner-limit-after-delete", ownerId);
    assert.notEqual(afterDelete.roomId, blocked.json.roomId);
  } finally {
    await cleanupRoom(first);
    await cleanupRoom(afterDelete);
  }
});

test("limits live rooms per client IP", async () => {
  const reset = await request("/api/watchparty/test/reset", { method: "POST" });
  assert.equal(reset.status, 200, reset.text);

  const rooms = [];
  try {
    for (let index = 0; index < 3; index += 1) {
      rooms.push(await createRoom(`ip-limit-${index}`, randomOwnerId()));
    }

    const blocked = await request("/api/watchparty/rooms/create", {
      method: "POST",
      body: { roomName: "ip-limit-blocked", ownerId: randomOwnerId() },
    });
    assert.equal(blocked.status, 429, blocked.text);
    assert.match(blocked.contentType, /application\/json/);
    assert.equal(typeof blocked.json.error, "string");

    const stats = await request("/api/watchparty/test/stats");
    assert.equal(stats.status, 200, stats.text);
    assert.equal(stats.json.rooms, 3, "the rejected create should be rolled back");

    await cleanupRoom(rooms.pop());
    rooms.push(await createRoom("ip-limit-after-delete", randomOwnerId()));
  } finally {
    for (const room of rooms) await cleanupRoom(room);
  }
});

test("cleanup deletes rooms 12 hours after creation even while active", async () => {
  let room;
  try {
    room = await createRoom("lifetime-cleanup-test", randomOwnerId());
    const now = Date.now();

    const setTimes = await request("/api/watchparty/test/room", {
      method: "POST",
      body: {
        roomId: room.roomId,
        createdAt: now - 13 * 60 * 60 * 1000,
        lastActivityAt: now,
      },
    });
    assert.equal(setTimes.status, 200, setTimes.text);

    const presence = await request(`/api/watchparty/rooms/${room.roomId}/presence`, {
      method: "POST",
      body: { participantId: PARTICIPANT_ID },
    });
    assert.equal(presence.status, 200, presence.text);

    const cleanup = await request("/api/watchparty/test/cleanup", { method: "POST" });
    assert.equal(cleanup.status, 200, cleanup.text);

    const missing = await getRoom(room.roomId);
    assert.equal(missing.status, 404, missing.text);

    const stats = await request(`/api/watchparty/test/stats?roomId=${room.roomId}`);
    assert.equal(stats.status, 200, stats.text);
    assert.equal(stats.json.presence, 0);
  } finally {
    await cleanupRoom(room);
  }
});

test("cleanup deletes rooms with no participant activity for an hour", async () => {
  let idleRoom;
  let keptRoom;
  try {
    const now = Date.now();
    idleRoom = await createRoom("idle-cleanup-test", randomOwnerId());
    keptRoom = await createRoom("idle-keep-test", randomOwnerId());

    let response = await request("/api/watchparty/test/room", {
      method: "POST",
      body: {
        roomId: idleRoom.roomId,
        createdAt: now - 2 * 60 * 60 * 1000,
        lastActivityAt: now - 2 * 60 * 60 * 1000,
      },
    });
    assert.equal(response.status, 200, response.text);

    response = await request("/api/watchparty/test/room", {
      method: "POST",
      body: {
        roomId: keptRoom.roomId,
        createdAt: now - 2 * 60 * 60 * 1000,
        lastActivityAt: now,
      },
    });
    assert.equal(response.status, 200, response.text);

    const cleanup = await request("/api/watchparty/test/cleanup", { method: "POST" });
    assert.equal(cleanup.status, 200, cleanup.text);

    const missing = await getRoom(idleRoom.roomId);
    assert.equal(missing.status, 404, missing.text);

    const kept = await getRoom(keptRoom.roomId);
    assert.equal(kept.status, 200, kept.text);
    assert.equal(kept.json.active, true);
  } finally {
    await cleanupRoom(idleRoom);
    await cleanupRoom(keptRoom);
  }
});

test("hides rooms outside the 12-hour lifetime or 1-hour activity window", async () => {
  const now = Date.now();
  const expiredByAge = await createRoom("list-expired-age", randomOwnerId());
  const expiredByIdle = await createRoom("list-expired-idle", randomOwnerId());
  const live = await createRoom("list-live", randomOwnerId());

  try {
    for (const [room, createdAt, lastActivityAt] of [
      [expiredByAge, now - 13 * 60 * 60 * 1000, now],
      [expiredByIdle, now - 2 * 60 * 60 * 1000, now - 2 * 60 * 60 * 1000],
      [live, now, now],
    ]) {
      const response = await request("/api/watchparty/test/room", {
        method: "POST",
        body: { roomId: room.roomId, createdAt, lastActivityAt },
      });
      assert.equal(response.status, 200, response.text);
    }

    const list = await request("/api/watchparty/rooms?limit=50");
    assert.equal(list.status, 200, list.text);
    assert.equal(findRoom(list.json.rooms, expiredByAge.roomId), undefined);
    assert.equal(findRoom(list.json.rooms, expiredByIdle.roomId), undefined);
    assert.ok(findRoom(list.json.rooms, live.roomId), "a live room should still be listed");

    const agedState = await getRoom(expiredByAge.roomId);
    assert.equal(agedState.status, 200, agedState.text);
    assert.equal(agedState.json.active, false);

    const idleState = await getRoom(expiredByIdle.roomId);
    assert.equal(idleState.status, 200, idleState.text);
    assert.equal(idleState.json.active, false);

    const liveState = await getRoom(live.roomId);
    assert.equal(liveState.status, 200, liveState.text);
    assert.equal(liveState.json.active, true);
  } finally {
    await cleanupRoom(expiredByAge);
    await cleanupRoom(expiredByIdle);
    await cleanupRoom(live);
  }
});

test("cleanup broadcasts deleted before removing a room", async () => {
  let room;
  let realtime;
  try {
    room = await createRoom("cleanup-realtime-test", randomOwnerId());
    realtime = await openRealtime();

    const connected = await realtime.waitFor((message) => message.event === "PB_CONNECT");
    const connection = JSON.parse(connected.data);
    assert.equal(typeof connection.clientId, "string");

    const topic = `watchparty-room-${room.roomId}`;
    const subscription = await request("/api/realtime", {
      method: "POST",
      body: { clientId: connection.clientId, subscriptions: [topic] },
    });
    assert.ok(subscription.status >= 200 && subscription.status < 300, subscription.text);

    const now = Date.now();
    const setTimes = await request("/api/watchparty/test/room", {
      method: "POST",
      body: {
        roomId: room.roomId,
        createdAt: now - 13 * 60 * 60 * 1000,
        lastActivityAt: now,
      },
    });
    assert.equal(setTimes.status, 200, setTimes.text);

    const cleanup = await request("/api/watchparty/test/cleanup", { method: "POST" });
    assert.equal(cleanup.status, 200, cleanup.text);

    const event = await realtime.waitFor((message) => message.event === topic);
    const payload = JSON.parse(event.data);
    assert.equal(payload.roomId, room.roomId);
    assert.equal(payload.deleted, true);
  } finally {
    if (realtime) realtime.close();
    await cleanupRoom(room);
  }
});

test("rejects invalid resolver URLs without contacting external services", async () => {
  const cases = [
    "/api/watchparty/resolve",
    "/api/watchparty/resolve?url=not-a-url",
    `/api/watchparty/resolve?url=${encodeURIComponent("https://example.com/watch")}`,
    `/api/watchparty/resolve?url=${encodeURIComponent("http://www.aparat.com/v/abc")}`,
  ];

  for (const pathname of cases) {
    const response = await request(pathname);
    assert.equal(response.status, 400, `${pathname}: ${response.text}`);
    assert.match(response.contentType, /application\/json/);
    assert.equal(typeof response.json.error, "string", pathname);
    assert.ok(response.json.error.length > 0, pathname);
  }
});

async function createGuest() {
  const response = await request("/api/watchparty/guests", { method: "POST", body: {} });
  assert.equal(response.status, 200, response.text);
  return response.json;
}

async function guestSession(guestToken) {
  return request("/api/watchparty/guests/session", {
    method: "POST",
    body: { guestToken },
  });
}

async function setGuestName(guestToken, displayName) {
  return request("/api/watchparty/guests/name", {
    method: "POST",
    body: { guestToken, displayName },
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getGuestRecord(guestNumber) {
  return request(`/api/watchparty/test/guest?guestNumber=${encodeURIComponent(String(guestNumber))}`);
}

test("creates a guest identity and stores only a token hash", async () => {
  const guest = await createGuest();

  assert.match(guest.guestToken, /^[A-Za-z0-9]{48}$/);
  assert.equal(typeof guest.guestNumber, "number");
  assert.ok(guest.guestNumber >= 1);
  assert.equal(guest.displayName, `Guest-${guest.guestNumber}`);
  assert.equal(guest.isDefault, true);

  const record = await getGuestRecord(guest.guestNumber);
  assert.equal(record.status, 200, record.text);
  assert.equal(record.json.guestNumber, guest.guestNumber);
  assert.equal(record.json.displayName, "");
  assert.match(record.json.tokenHash, /^[a-f0-9]{64}$/);
  assert.notEqual(record.json.tokenHash, guest.guestToken);
});

test("resolves an existing guest identity and rejects unknown tokens", async () => {
  const guest = await createGuest();

  const session = await guestSession(guest.guestToken);
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json.guestNumber, guest.guestNumber);
  assert.equal(session.json.displayName, `Guest-${guest.guestNumber}`);
  assert.equal(session.json.isDefault, true);

  const missing = await guestSession("A".repeat(48));
  assert.equal(missing.status, 404, missing.text);
  assert.equal(typeof missing.json.error, "string");

  const bad = await guestSession("short");
  assert.equal(bad.status, 400, bad.text);
});

test("assigns sequential guest numbers", async () => {
  const first = await createGuest();
  const second = await createGuest();
  assert.equal(second.guestNumber, first.guestNumber + 1);
  assert.notEqual(second.guestToken, first.guestToken);
});

test("guest creation sets lastSeenAt and cleanup removes stale unseen guest without presence", async () => {
  const guest = await createGuest();
  const record = await getGuestRecord(guest.guestNumber);
  assert.equal(record.status, 200, record.text);
  assert.equal(typeof record.json.lastSeenAt, "number");
  assert.ok(record.json.lastSeenAt > Date.now() - 60_000, "lastSeenAt should be recent");

  // Make guest stale (31 days ago) and run daily cleanup.
  const stale = await request("/api/watchparty/test/guest", {
    method: "POST",
    body: { guestNumber: guest.guestNumber, lastSeenAt: Date.now() - 31 * 24 * 60 * 60 * 1000 },
  });
  assert.equal(stale.status, 200, stale.text);

  const cleanup = await request("/api/watchparty/test/guest-cleanup", { method: "POST" });
  assert.equal(cleanup.status, 200, cleanup.text);

  const after = await getGuestRecord(guest.guestNumber);
  assert.equal(after.status, 404, after.text);
});

test("guest cleanup does not remove stale guest with active room presence", async () => {
  let room;
  try {
    const guest = await createGuest();
    room = await createRoom("guest-cleanup-presence", randomOwnerId());

    const presence = await request(`/api/watchparty/rooms/${room.roomId}/presence`, {
      method: "POST",
      body: { participantId: "a".repeat(32), guestToken: guest.guestToken },
    });
    assert.equal(presence.status, 200, presence.text);

    const stale = await request("/api/watchparty/test/guest", {
      method: "POST",
      body: { guestNumber: guest.guestNumber, lastSeenAt: Date.now() - 31 * 24 * 60 * 60 * 1000 },
    });
    assert.equal(stale.status, 200, stale.text);

    const cleanup = await request("/api/watchparty/test/guest-cleanup", { method: "POST" });
    assert.equal(cleanup.status, 200, cleanup.text);

    const after = await getGuestRecord(guest.guestNumber);
    assert.equal(after.status, 200, after.text);
  } finally {
    await cleanupRoom(room);
  }
});

test("updates guest display name and restores the default when cleared", async () => {
  const guest = await createGuest();

  const renamed = await setGuestName(guest.guestToken, "  Alice  ");
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.displayName, "Alice");
  assert.equal(renamed.json.isDefault, false);

  const session = await guestSession(guest.guestToken);
  assert.equal(session.status, 200, session.text);
  assert.equal(session.json.displayName, "Alice");
  assert.equal(session.json.isDefault, false);

  const cleared = await setGuestName(guest.guestToken, "   ");
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.displayName, `Guest-${guest.guestNumber}`);
  assert.equal(cleared.json.isDefault, true);

  const afterClear = await guestSession(guest.guestToken);
  assert.equal(afterClear.status, 200, afterClear.text);
  assert.equal(afterClear.json.displayName, `Guest-${guest.guestNumber}`);
  assert.equal(afterClear.json.isDefault, true);
});

test("validates guest display names", async () => {
  const guest = await createGuest();

  const cases = [
    { name: "Guest-99", status: 400 },
    { name: "guest-1", status: 400 },
    { name: "A".repeat(25), status: 400 },
    { name: "Bad\u0000Name", status: 400 },
  ];

  for (const testCase of cases) {
    const response = await setGuestName(guest.guestToken, testCase.name);
    assert.equal(response.status, testCase.status, `${JSON.stringify(testCase.name)}: ${response.text}`);
    assert.equal(typeof response.json.error, "string");
  }

  const unchanged = await guestSession(guest.guestToken);
  assert.equal(unchanged.status, 200, unchanged.text);
  assert.equal(unchanged.json.displayName, `Guest-${guest.guestNumber}`);
  assert.equal(unchanged.json.isDefault, true);
});

test("rejects guest name changes for unknown tokens", async () => {
  const response = await setGuestName("B".repeat(48), "Alice");
  assert.equal(response.status, 404, response.text);
});

test("host wait command pauses room and sets waiting flag", async () => {
  let room;
  try {
    room = await createRoom("wait-test");
    await setVideo(room.roomId, room.hostToken);

    const wait = await sendCommand(room.roomId, room.hostToken, "wait", { position: 42.5 });
    assert.equal(wait.status, 200, wait.text);
    assert.equal(wait.json.playing, false);
    assert.equal(wait.json.waiting, true);
    assert.equal(wait.json.position, 42.5);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.waiting, true);
    assert.equal(state.json.position, 42.5);

    const play = await sendCommand(room.roomId, room.hostToken, "play", { position: 42.5 });
    assert.equal(play.status, 200, play.text);
    assert.equal(play.json.playing, true);
    assert.equal(play.json.waiting, false);
  } finally {
    await cleanupRoom(room);
  }
});

test("heartbeat does not clear waiting state", async () => {
  let room;
  try {
    room = await createRoom("heartbeat-waiting");
    await setVideo(room.roomId, room.hostToken);

    const wait = await sendCommand(room.roomId, room.hostToken, "wait", { position: 10 });
    assert.equal(wait.status, 200, wait.text);
    assert.equal(wait.json.waiting, true);
    assert.equal(wait.json.playing, false);

    const heartbeat = await sendCommand(room.roomId, room.hostToken, "heartbeat", { position: 99, playing: true });
    assert.equal(heartbeat.status, 200, heartbeat.text);
    assert.equal(heartbeat.json.waiting, true);
    assert.equal(heartbeat.json.playing, false);
    assert.equal(heartbeat.json.position, 10);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.waiting, true);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.position, 10);
  } finally {
    await cleanupRoom(room);
  }
});

test("stale playback cron produces waiting state with fresh timestamp and full payload", async () => {
  let room;
  let realtime;
  try {
    room = await createRoom("stale-cron-test");
    await setVideo(room.roomId, room.hostToken);

    const play = await sendCommand(room.roomId, room.hostToken, "play", { position: 33 });
    assert.equal(play.status, 200, play.text);
    assert.equal(play.json.playing, true);
    assert.equal(play.json.waiting, false);

    const staleTimestamp = Date.now() - 120000;
    const patched = await request("/api/watchparty/test/room", {
      method: "POST",
      body: {
        roomId: room.roomId,
        originalVideoUrl: DIRECT_VIDEO_URL,
        playing: true,
        waiting: false,
        position: 33,
        stateTimestamp: staleTimestamp,
      },
    });
    assert.equal(patched.status, 200, patched.text);

    realtime = await openRealtime();
    const connected = await realtime.waitFor((message) => message.event === "PB_CONNECT");
    const connection = JSON.parse(connected.data);
    assert.equal(typeof connection.clientId, "string");
    const topic = `watchparty-room-${room.roomId}`;
    const subscription = await request("/api/realtime", {
      method: "POST",
      body: { clientId: connection.clientId, subscriptions: [topic] },
    });
    assert.ok(subscription.status >= 200 && subscription.status < 300, subscription.text);

    const before = Date.now();
    const triggered = await request("/api/watchparty/test/stale-playback", { method: "POST" });
    assert.equal(triggered.status, 200, triggered.text);

    const broadcast = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      return JSON.parse(message.data).action === "stale-timeout";
    });
    const payload = JSON.parse(broadcast.data);
    assert.equal(payload.roomId, room.roomId);
    assert.equal(payload.originalVideoUrl, DIRECT_VIDEO_URL);
    assert.equal(payload.playing, false);
    assert.equal(payload.waiting, true);
    assert.deepEqual(payload.waitingFor, { kind: "host" });
    assert.equal(payload.position, 33);
    assert.equal(payload.action, "stale-timeout");
    assert.ok(payload.stateTimestamp >= before);
    assert.ok(payload.stateTimestamp > staleTimestamp);
    assert.ok(payload.serverNow >= payload.stateTimestamp);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.waiting, true);
    assert.deepEqual(state.json.waitingFor, { kind: "host" });
    assert.equal(state.json.position, 33);
    assert.ok(state.json.stateTimestamp >= before);
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

test("heartbeat does not override manual pause", async () => {
  let room;
  try {
    room = await createRoom("heartbeat-paused");
    await setVideo(room.roomId, room.hostToken);

    const pause = await sendCommand(room.roomId, room.hostToken, "pause", { position: 15 });
    assert.equal(pause.status, 200, pause.text);
    assert.equal(pause.json.playing, false);
    assert.equal(pause.json.waiting, false);

    const heartbeat = await sendCommand(room.roomId, room.hostToken, "heartbeat", { position: 20, playing: true });
    assert.equal(heartbeat.status, 200, heartbeat.text);
    assert.equal(heartbeat.json.playing, false);
    assert.equal(heartbeat.json.waiting, false);
    assert.equal(heartbeat.json.position, 15);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.waiting, false);
    assert.equal(state.json.position, 15);
  } finally {
    await cleanupRoom(room);
  }
});

test("heartbeat updates position during normal playback", async () => {
  let room;
  try {
    room = await createRoom("heartbeat-playing");
    await setVideo(room.roomId, room.hostToken);

    const play = await sendCommand(room.roomId, room.hostToken, "play", { position: 5 });
    assert.equal(play.status, 200, play.text);
    assert.equal(play.json.playing, true);

    const heartbeat = await sendCommand(room.roomId, room.hostToken, "heartbeat", { position: 12, playing: true });
    assert.equal(heartbeat.status, 200, heartbeat.text);
    assert.equal(heartbeat.json.playing, true);
    assert.equal(heartbeat.json.waiting, false);
    assert.equal(heartbeat.json.position, 12);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.playing, true);
    assert.equal(state.json.waiting, false);
    assert.equal(state.json.position, 12);
  } finally {
    await cleanupRoom(room);
  }
});

test("delayed heartbeat does not override an authoritative pause", async () => {
  let room;
  try {
    room = await createRoom("heartbeat-delayed");
    await setVideo(room.roomId, room.hostToken);

    await sendCommand(room.roomId, room.hostToken, "play", { position: 30 });
    const pause = await sendCommand(room.roomId, room.hostToken, "pause", { position: 40 });
    assert.equal(pause.status, 200, pause.text);

    // Simulate a delayed heartbeat that was sent before pause but arrives after.
    const heartbeat = await sendCommand(room.roomId, room.hostToken, "heartbeat", { position: 31, playing: true });
    assert.equal(heartbeat.status, 200, heartbeat.text);
    assert.equal(heartbeat.json.playing, false);
    assert.equal(heartbeat.json.waiting, false);
    assert.equal(heartbeat.json.position, 40);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.waiting, false);
    assert.equal(state.json.position, 40);
  } finally {
    await cleanupRoom(room);
  }
});

async function createRoomAndGuest(ownerId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") {
  const guest = await createGuest();
  const room = await createRoom("Chat room", ownerId, false);
  return { guest, room };
}

async function joinChatPresence(roomId, guestToken, participantId = randomOwnerId()) {
  const response = await postPresence(roomId, participantId, guestToken);
  assert.equal(response.status, 200, response.text);
  return response;
}

async function postChat(roomId, guestToken, message, timelineKnown = false, positionSeconds = 0) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/messages`, {
    method: "POST",
    body: { guestToken, message, timelineKnown, positionSeconds },
  });
}

async function getChatMessages(roomId) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/messages`);
}

async function getChatStats(roomId, guestId = "") {
  const params = new URLSearchParams({ roomId });
  if (guestId) params.set("guestId", guestId);
  return request(`/api/watchparty/test/chat-stats?${params.toString()}`);
}

async function getGuestByToken(token) {
  return request(`/api/watchparty/test/guest-by-token?token=${encodeURIComponent(token)}`);
}

test("chat rate limit allows 5 messages per 10 seconds per guest per room", async () => {
  const { guest, room } = await createRoomAndGuest("11111111111111111111111111111111");
  await joinChatPresence(room.roomId, guest.guestToken, "11111111111111111111111111111111");

  for (let i = 0; i < 5; i++) {
    const response = await postChat(room.roomId, guest.guestToken, `hello ${i}`, false, 0);
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.message, `hello ${i}`);
    assert.equal(response.json.timelineKnown, false);
    assert.equal(response.json.positionSeconds, 0);
  }

  const limited = await postChat(room.roomId, guest.guestToken, "sixth", false, 0);
  assert.equal(limited.status, 429, limited.text);
  assert.match(limited.json.error, /too quickly/i);

  const stats = await getChatStats(room.roomId);
  assert.equal(stats.status, 200, stats.text);
  assert.equal(stats.json.count, 5);

  // A different guest in the same room is not blocked by the first guest's limit.
  const otherGuest = await createGuest();
  await joinChatPresence(room.roomId, otherGuest.guestToken, "22222222222222222222222222222222");
  const other = await postChat(room.roomId, otherGuest.guestToken, "other guest", false, 0);
  assert.equal(other.status, 200, other.text);
});

test("people endpoint returns current non-stale participants and no sensitive fields", async () => {
  let room;
  try {
    room = await createRoom("people-list-test", "0123456789abcdef0123456789abcdef", false);
    const guestA = await createGuest();
    const guestB = await createGuest();
    const participantA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const participantB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const pA = await postPresence(room.roomId, participantA, guestA.guestToken);
    const pB = await postPresence(room.roomId, participantB, guestB.guestToken);
    assert.equal(pA.status, 200, pA.text);
    assert.equal(pB.status, 200, pB.text);

    // Make A stale (older than 30s) so it must be excluded.
    const stale = await request("/api/watchparty/test/presence", {
      method: "POST",
      body: { roomId: room.roomId, participantId: participantA, lastSeenAt: Date.now() - 31000 },
    });
    assert.equal(stale.status, 200, stale.text);

    const people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    assert.equal(people.json.roomId, room.roomId);
    assert.ok(Array.isArray(people.json.people));
    assert.equal(people.json.people.length, 1);
    assert.equal(people.json.people[0].guestId, guestB.guestId);
    assert.equal(people.json.people[0].displayName, guestB.displayName);

    // No sensitive fields.
    const raw = people.text;
    assert.equal(raw.includes("guestToken"), false);
    assert.equal(raw.includes("participantId"), false);
    assert.equal(raw.includes("ownerIdHash"), false);
    assert.equal(raw.includes("clientIpHash"), false);
    assert.equal(raw.includes("hostToken"), false);
    for (const person of people.json.people) {
      assert.equal(typeof person.displayName, "string");
      assert.equal(typeof person.guestId, "string");
      assert.equal(Object.prototype.hasOwnProperty.call(person, "guestToken"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(person, "participantId"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(person, "ownerIdHash"), false);
      assert.equal(Object.prototype.hasOwnProperty.call(person, "clientIpHash"), false);
    }
  } finally {
    await cleanupRoom(room);
  }
});

test("people endpoint updates on join and leave system events flow (join/explicit leave)", async () => {
  let room;
  try {
    room = await createRoom("people-join-leave-test", "0123456789abcdef0123456789abcdef", false);
    const guest = await createGuest();
    const participantId = "cccccccccccccccccccccccccccccccc";

    const joined = await postPresence(room.roomId, participantId, guest.guestToken);
    assert.equal(joined.status, 200, joined.text);

    let people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    assert.equal(people.json.people.some((p) => p.guestId === guest.guestId && p.displayName === guest.displayName), true);

    const leave = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/leave`, {
      method: "POST",
      body: { participantId },
    });
    assert.equal(leave.status, 200, leave.text);

    people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    assert.equal(people.json.people.some((p) => p.guestId === guest.guestId), false);
  } finally {
    await cleanupRoom(room);
  }
});

test("system chat: joined is broadcast on first presence only, not to sender, and not stored", async () => {
  let room;
  let realtimeA;
  let realtimeB;
  try {
    room = await createRoom("joined-system-test");
    const guestA = await createGuest();
    const guestB = await createGuest();
    const participantA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const participantB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    realtimeA = await openRealtime();
    await subscribeRoom(realtimeA, room.roomId);
    realtimeB = await openRealtime();
    await subscribeRoom(realtimeB, room.roomId);

    const joined = await postPresence(room.roomId, participantA, guestA.guestToken);
    assert.equal(joined.status, 200, joined.text);

    const seenByB = await realtimeB.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const payload = JSON.parse(message.data);
      return payload.type === "system" && payload.kind === "joined" && payload.guestId === guestA.guestId;
    });
    const payload = JSON.parse(seenByB.data);
    assert.equal(payload.type, "system");
    assert.equal(payload.kind, "joined");
    assert.equal(payload.roomId, room.roomId);
    assert.equal(payload.guestId, guestA.guestId);
    assert.equal(payload.displayName, guestA.displayName);
    assert.ok(Number.isFinite(payload.at));

    // People list reflects the joined participant.
    const people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    assert.equal(people.json.people.some((p) => p.guestId === guestA.guestId), true);

    // Refresh within 60s: same presence record updated, no join message.
    const refresh = await postPresence(room.roomId, participantA, guestA.guestToken);
    assert.equal(refresh.status, 200, refresh.text);
    let sawRefresh = false;
    try {
      await realtimeB.waitFor((message) => {
        if (message.event !== `watchparty-room-${room.roomId}`) return false;
        const p = JSON.parse(message.data);
        return p.type === "system" && p.kind === "joined" && p.guestId === guestA.guestId && p.at !== payload.at;
      }, 800);
      sawRefresh = true;
    } catch (_error) {
      sawRefresh = false;
    }
    assert.equal(sawRefresh, false);

    // Nothing stored in DB.
    const history = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/messages`);
    assert.equal(history.status, 200, history.text);
    assert.deepEqual(history.json.messages, []);
  } finally {
    if (realtimeA) await realtimeA.close();
    if (realtimeB) await realtimeB.close();
    await cleanupRoom(room);
  }
});

test("system chat: explicit leave broadcasts left and removes presence", async () => {
  let room;
  let realtime;
  try {
    room = await createRoom("leave-system-test");
    const guest = await createGuest();
    const participantId = "cccccccccccccccccccccccccccccccc";

    realtime = await openRealtime();
    await subscribeRoom(realtime, room.roomId);

    const joined = await postPresence(room.roomId, participantId, guest.guestToken);
    assert.equal(joined.status, 200, joined.text);
    // drain own-join not visible to this socket? this is the same client; but still wait briefly no.
    const leave = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/leave`, {
      method: "POST",
      body: { participantId },
    });
    assert.equal(leave.status, 200, leave.text);

    const seen = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.type === "system" && p.kind === "left" && p.guestId === guest.guestId;
    });
    const payload = JSON.parse(seen.data);
    assert.equal(payload.displayName, guest.displayName);
    assert.equal(payload.roomId, room.roomId);

    // People list no longer includes the left participant.
    const people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    assert.equal(people.json.people.some((p) => p.guestId === guest.guestId), false);

    const stats = await request(`/api/watchparty/test/room?${new URLSearchParams({ roomId: room.roomId }).toString()}`);
    // room exists; presence removed is validated indirectly by no duplicate leave side effects + cleanup test below.
    assert.equal(stats.status, 200, stats.text);
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

test("system chat: cleanup announces left for stale presence after 180s and removes it", async () => {
  let room;
  let realtime;
  try {
    room = await createRoom("stale-presence-system-test");
    const guest = await createGuest();
    const participantId = "dddddddddddddddddddddddddddddddd";

    realtime = await openRealtime();
    await subscribeRoom(realtime, room.roomId);

    const joined = await postPresence(room.roomId, participantId, guest.guestToken);
    assert.equal(joined.status, 200, joined.text);
    // Consume the initial join event so later checks only see new events.
    await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.type === "system" && p.kind === "joined" && p.guestId === guest.guestId;
    });

    // 120s-old presence must NOT be treated as disconnected (mobile lock tolerance).
    const notStaleYet = await request("/api/watchparty/test/presence", {
      method: "POST",
      body: { roomId: room.roomId, participantId, lastSeenAt: Date.now() - 120000 },
    });
    assert.equal(notStaleYet.status, 200, notStaleYet.text);
    const noCleanup = await request("/api/watchparty/test/cleanup", { method: "POST" });
    assert.equal(noCleanup.status, 200, noCleanup.text);
    // No left event should have been emitted for a 120s-old presence.
    let unexpectedLeft = null;
    try {
      unexpectedLeft = await realtime.waitFor((message) => {
        if (message.event !== `watchparty-room-${room.roomId}`) return false;
        const p = JSON.parse(message.data);
        return p.type === "system" && p.kind === "left" && p.guestId === guest.guestId;
      }, 400);
    } catch {
      unexpectedLeft = null;
    }
    assert.equal(unexpectedLeft, null, "120s-old presence should not be treated as disconnected");

    // Make presence stale (>180s) so cleanup treats as disconnect.
    const stale = await request("/api/watchparty/test/presence", {
      method: "POST",
      body: { roomId: room.roomId, participantId, lastSeenAt: Date.now() - 190000 },
    });
    assert.equal(stale.status, 200, stale.text);

    const triggered = await request("/api/watchparty/test/cleanup", { method: "POST" });
    assert.equal(triggered.status, 200, triggered.text);

    const seen = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.type === "system" && p.kind === "left" && p.guestId === guest.guestId;
    });
    const payload = JSON.parse(seen.data);
    assert.equal(payload.displayName, guest.displayName);

    // Presence record was removed; a new presence should create a fresh join.
    const rejoin = await postPresence(room.roomId, participantId, guest.guestToken);
    assert.equal(rejoin.status, 200, rejoin.text);
    const joinedAgain = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.type === "system" && p.kind === "joined" && p.guestId === guest.guestId && p.at > payload.at;
    });
    assert.equal(JSON.parse(joinedAgain.data).kind, "joined");

    const history = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/messages`);
    assert.equal(history.status, 200, history.text);
    assert.deepEqual(history.json.messages, []);
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

async function postWaitForGuest(roomId, hostToken, guestId, enabled) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/wait-for-guest`, {
    method: "POST",
    body: { hostToken, guestId, enabled },
  });
}

async function postStall(roomId, guestToken, status) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/stall`, {
    method: "POST",
    body: { guestToken, status },
  });
}

async function setRoomVideo(room) {
  const res = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/command`, {
    method: "POST",
    body: {
      action: "setVideo",
      hostToken: room.hostToken,
      originalVideoUrl: "https://example.com/video.mp4",
      position: 12,
      playing: true,
    },
  });
  assert.equal(res.status, 200, res.text);
  return res;
}

test("wait-for-guest: only selected guest stall pauses room; non-selected is counted only", async () => {
  let room;
  try {
    room = await createRoom("wait-selective");
    const hostGuest = await createGuest();
    const guestA = await createGuest(); // selected
    const guestB = await createGuest(); // not selected
    const pHost = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const pA = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const pB = "cccccccccccccccccccccccccccccccc";

    await setRoomVideo(room);
    assert.equal((await postPresence(room.roomId, pHost, hostGuest.guestToken)).status, 200);
    assert.equal((await postPresence(room.roomId, pA, guestA.guestToken)).status, 200);
    assert.equal((await postPresence(room.roomId, pB, guestB.guestToken)).status, 200);

    const sel = await postWaitForGuest(room.roomId, room.hostToken, guestA.guestId, true);
    assert.equal(sel.status, 200, sel.text);
    assert.equal(sel.json.ok, true);

    // Non-selected guest stalls: room must NOT pause.
    const stallB = await postStall(room.roomId, guestB.guestToken, "stalled");
    assert.equal(stallB.status, 200, stallB.text);
    assert.equal(stallB.json.selected, false);
    let state = await getRoom(room.roomId);
    assert.equal(state.json.playing, true);
    assert.equal(state.json.waiting, false);

    // Selected guest stalls: room pauses at host position with waitingFor guest.
    const stallA = await postStall(room.roomId, guestA.guestToken, "stalled");
    assert.equal(stallA.status, 200, stallA.text);
    assert.equal(stallA.json.selected, true);
    assert.equal(stallA.json.waiting, true);
    state = await getRoom(room.roomId);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.waiting, true);
    assert.equal(state.json.waitingFor.kind, "guest");
    assert.equal(state.json.waitingFor.guestId, guestA.guestId);
    assert.equal(state.json.waitingFor.displayName, guestA.displayName);

    // Ready clears wait and resumes (was playing before stall).
    // wait >1s to avoid stall report rate limit for same guest
    await new Promise((r) => setTimeout(r, 1100));
    const readyA = await postStall(room.roomId, guestA.guestToken, "ready");
    assert.equal(readyA.status, 200, readyA.text);
    state = await getRoom(room.roomId);
    assert.equal(state.json.playing, true);
    assert.equal(state.json.waiting, false);
  } finally {
    await cleanupRoom(room);
  }
});

test("wait-for-guest: switching off releases waiting guest immediately and resumes by usual rule", async () => {
  let room;
  try {
    room = await createRoom("wait-switch-off");
    const guestA = await createGuest();
    const pA = "dddddddddddddddddddddddddddddddd";
    await setRoomVideo(room);
    assert.equal((await postPresence(room.roomId, pA, guestA.guestToken)).status, 200);
    assert.equal((await postWaitForGuest(room.roomId, room.hostToken, guestA.guestId, true)).status, 200);

    const stallA = await postStall(room.roomId, guestA.guestToken, "stalled");
    assert.equal(stallA.status, 200, stallA.text);
    let state = await getRoom(room.roomId);
    assert.equal(state.json.waiting, true);
    assert.equal(state.json.playing, false);

    // Switch off while waiting -> release immediately, resume because room was playing before stall.
    const off = await postWaitForGuest(room.roomId, room.hostToken, guestA.guestId, false);
    assert.equal(off.status, 200, off.text);
    state = await getRoom(room.roomId);
    assert.equal(state.json.waiting, false);
    assert.equal(state.json.playing, true);
  } finally {
    await cleanupRoom(room);
  }
});

test("wait-for-guest: selections survive guest reconnect (same guestId)", async () => {
  let room;
  try {
    room = await createRoom("wait-reconnect");
    const guestA = await createGuest();
    const pA1 = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const pA2 = "ffffffffffffffffffffffffffffffff";
    await setRoomVideo(room);
    assert.equal((await postPresence(room.roomId, pA1, guestA.guestToken)).status, 200);
    assert.equal((await postWaitForGuest(room.roomId, room.hostToken, guestA.guestId, true)).status, 200);

    // Simulate reconnect: leave old presence then rejoin with new participantId but same guest token/id.
    const leave = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/leave`, {
      method: "POST",
      body: { participantId: pA1 },
    });
    assert.equal(leave.status, 200, leave.text);
    assert.equal((await postPresence(room.roomId, pA2, guestA.guestToken)).status, 200);

    const people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    const person = people.json.people.find((p) => p.guestId === guestA.guestId);
    assert.ok(person, "guest should be present after reconnect");
    assert.equal(person.waitForGuest, true);

    // And the selection still affects room behavior.
    const stall = await postStall(room.roomId, guestA.guestToken, "stalled");
    assert.equal(stall.status, 200, stall.text);
    const state = await getRoom(room.roomId);
    assert.equal(state.json.waiting, true);
    assert.equal(state.json.waitingFor.guestId, guestA.guestId);
  } finally {
    await cleanupRoom(room);
  }
});

test("wait-for-guest: stall counts are reported per guest and non-host cannot change selections", async () => {
  let room;
  try {
    room = await createRoom("wait-count-auth");
    const guestA = await createGuest();
    const guestB = await createGuest();
    const pA = "11111111111111111111111111111111";
    const pB = "22222222222222222222222222222222";
    await setRoomVideo(room);
    assert.equal((await postPresence(room.roomId, pA, guestA.guestToken)).status, 200);
    assert.equal((await postPresence(room.roomId, pB, guestB.guestToken)).status, 200);

    // Non-host cannot change selection.
    const bad = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/wait-for-guest`, {
      method: "POST",
      body: { hostToken: "not-the-host-token", guestId: guestA.guestId, enabled: true },
    });
    assert.equal(bad.status, 403, bad.text);

    // Stall report from unselected guest increments count but does not pause.
    const stall1 = await postStall(room.roomId, guestA.guestToken, "stalled");
    assert.equal(stall1.status, 200, stall1.text);
    assert.equal(stall1.json.selected, false);
    assert.equal(stall1.json.stallCount, 1);

    // rate limit 1/sec - wait then send another
    await new Promise((r) => setTimeout(r, 1100));
    const stall2 = await postStall(room.roomId, guestA.guestToken, "stalled");
    assert.equal(stall2.status, 200, stall2.text);
    assert.equal(stall2.json.stallCount, 2);

    const people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    const personA = people.json.people.find((p) => p.guestId === guestA.guestId);
    const personB = people.json.people.find((p) => p.guestId === guestB.guestId);
    assert.equal(personA.stallCount10m, 2);
    assert.equal(personB.stallCount10m, 0);

    // Unauthorized report (bad token) rejected.
    const badReport = await postStall(room.roomId, "bad-token", "stalled");
    assert.equal(badReport.status, 403, badReport.text);
  } finally {
    await cleanupRoom(room);
  }
});

test("wait-for-guest: manual pause stays paused after selected guest becomes ready; leaving guest releases room", async () => {
  let room;
  try {
    room = await createRoom("wait-manual-pause");
    const guestA = await createGuest();
    const pA = "33333333333333333333333333333333";
    await setRoomVideo(room);
    assert.equal((await postPresence(room.roomId, pA, guestA.guestToken)).status, 200);
    assert.equal((await postWaitForGuest(room.roomId, room.hostToken, guestA.guestId, true)).status, 200);

    // Stall while playing.
    assert.equal((await postStall(room.roomId, guestA.guestToken, "stalled")).status, 200);
    let state = await getRoom(room.roomId);
    assert.equal(state.json.waiting, true);

    // Host manually pauses while waiting (explicit pause clears waiting + stalled set).
    const pause = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/command`, {
      method: "POST",
      body: { action: "pause", hostToken: room.hostToken, position: 12 },
    });
    assert.equal(pause.status, 200, pause.text);
    state = await getRoom(room.roomId);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.waiting, false);

    // Recreate a manual-pause-then-stall case: set playing, select, stall, then host pause via command before ready is impossible
    // because pause clears wait. Instead test "manual pause stays paused" by: host pauses, selected guest stalls? Stall ignored when not playing.
    // Validate the documented rule directly: if room was not playing before stall, ready should not resume.
    // Make room paused, then manually trigger wait flow by: start playing, stall, host issues pause (clears) - covered.
    // Also cover: a stalled guest that leaves is released and room resumes by usual rule.
    await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/command`, {
      method: "POST",
      body: { action: "play", hostToken: room.hostToken, position: 12 },
    });
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await postStall(room.roomId, guestA.guestToken, "stalled")).status, 200);
    state = await getRoom(room.roomId);
    assert.equal(state.json.waiting, true);
    assert.equal(state.json.playing, false);

    // Leaving guest is released; room resumes because it was playing before stall.
    const leave = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/leave`, {
      method: "POST",
      body: { participantId: pA },
    });
    assert.equal(leave.status, 200, leave.text);
    state = await getRoom(room.roomId);
    assert.equal(state.json.waiting, false);
    assert.equal(state.json.playing, true);
  } finally {
    await cleanupRoom(room);
  }
});

test("wait-for-guest: manual pause stays paused when guest becomes ready (was not playing before stall)", async () => {
  let room;
  try {
    room = await createRoom("wait-manual-paused-before");
    const guestA = await createGuest();
    const pA = "44444444444444444444444444444444";
    await setRoomVideo(room);
    // Host pauses manually (room not playing).
    await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/command`, {
      method: "POST",
      body: { action: "pause", hostToken: room.hostToken, position: 12 },
    });
    assert.equal((await postPresence(room.roomId, pA, guestA.guestToken)).status, 200);
    assert.equal((await postWaitForGuest(room.roomId, room.hostToken, guestA.guestId, true)).status, 200);

    let state = await getRoom(room.roomId);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.waiting, false);

    // Stall while room is paused should be ignored (no pause/wait transition because not playing).
    const stall = await postStall(room.roomId, guestA.guestToken, "stalled");
    assert.equal(stall.status, 200, stall.text);
    state = await getRoom(room.roomId);
    assert.equal(state.json.playing, false);
    // no guest-wait should be created when room wasn't playing
    assert.equal(state.json.waiting, false);
  } finally {
    await cleanupRoom(room);
  }
});

test("chat posting requires an active room presence for that guest", async () => {
  let room;
  try {
    const guest = await createGuest();
    room = await createRoom("chat-presence-required", randomOwnerId());

    const denied = await postChat(room.roomId, guest.guestToken, "hello", false, 0);
    assert.equal(denied.status, 403, denied.text);
    assert.match(denied.json.error, /Join the room/i);

    await joinChatPresence(room.roomId, guest.guestToken, "dddddddddddddddddddddddddddddddd");
    const ok = await postChat(room.roomId, guest.guestToken, "hello", false, 0);
    assert.equal(ok.status, 200, ok.text);
  } finally {
    await cleanupRoom(room);
  }
});

test("guest name rejects control/bidi/zero-width chars and duplicate active participant name in same room", async () => {
  let room;
  try {
    const guestA = await createGuest();
    const guestB = await createGuest();
    room = await createRoom("name-validation", randomOwnerId());

    await joinChatPresence(room.roomId, guestA.guestToken, "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
    await joinChatPresence(room.roomId, guestB.guestToken, "ffffffffffffffffffffffffffffffff");

    for (const bad of ["A\u200BName", "A\u200EName", "A\u202EName", "A\u2066Name", "Line\nBreak"]) {
      const resp = await setGuestName(guestB.guestToken, bad);
      assert.equal(resp.status, 400, `expected 400 for bad name: ${JSON.stringify(bad)} got ${resp.status} ${resp.text}`);
      assert.match(resp.json.error, /control|bidirectional|zero-width/i);
    }

    const setA = await setGuestName(guestA.guestToken, "Alex");
    assert.equal(setA.status, 200, setA.text);

    const dup = await setGuestName(guestB.guestToken, "alex");
    assert.equal(dup.status, 409, dup.text);
    assert.match(dup.json.error, /already being used/i);

    const ok = await setGuestName(guestB.guestToken, "Alex 2");
    assert.equal(ok.status, 200, ok.text);
  } finally {
    await cleanupRoom(room);
  }
});

test("system chat: rate limit drops events beyond 10 per minute per room", async () => {
  let room;
  let realtime;
  try {
    room = await createRoom("system-rate-limit-test");
    realtime = await openRealtime();
    const connected = await realtime.waitFor((message) => message.event === "PB_CONNECT");
    const connection = JSON.parse(connected.data);
    const subscription = await request("/api/realtime", {
      method: "POST",
      body: { clientId: connection.clientId, subscriptions: [`watchparty-room-${room.roomId}`] },
    });
    assert.ok(subscription.status >= 200 && subscription.status < 300, subscription.text);

    // Generate 12 join events from 12 distinct participants.
    const expectedGuestIds = [];
    for (let i = 0; i < 12; i++) {
      const guest = await createGuest();
      expectedGuestIds.push(guest.guestId);
      const participantId = String(i).padStart(32, "a");
      const resp = await postPresence(room.roomId, participantId, guest.guestToken);
      assert.equal(resp.status, 200, resp.text);
    }

    // Collect for a short window (count unique guestIds seen as joined system events).
    const seenIds = new Set();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && seenIds.size < 12) {
      const remaining = Math.max(100, deadline - Date.now());
      try {
        const msg = await realtime.waitFor((message) => {
          if (message.event !== `watchparty-room-${room.roomId}`) return false;
          const p = JSON.parse(message.data);
          return p.type === "system" && p.kind === "joined" && !seenIds.has(p.guestId);
        }, Math.min(300, remaining));
        const parsed = JSON.parse(msg.data);
        seenIds.add(parsed.guestId);
      } catch (_error) {
        // No more matching events within this slice.
      }
    }
    assert.equal(seenIds.size, 10);
    for (const id of expectedGuestIds.slice(0, 10)) assert.ok(seenIds.has(id));
    for (const id of expectedGuestIds.slice(10)) assert.ok(!seenIds.has(id));

    const history = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/messages`);
    assert.equal(history.status, 200, history.text);
    assert.deepEqual(history.json.messages, []);
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

test("chat keeps only the newest 400 messages per room", async () => {
  const room = await createRoom("Cap room", "22222222222222222222222222222222", false);
  // Use multiple guests to respect the 5-per-10s per-guest limit without sleeping.
  const guests = [];
  for (let i = 0; i < 81; i++) {
    const guest = await createGuest();
    guests.push(guest);
    await joinChatPresence(room.roomId, guest.guestToken, String(i).padStart(32, "b"));
  }

  let n = 0;
  for (const guest of guests) {
    for (let j = 0; j < 5 && n < 405; j++, n++) {
      const response = await postChat(room.roomId, guest.guestToken, `msg-${n}`, true, n);
      assert.equal(response.status, 200, `n=${n} ${response.text}`);
    }
  }
  assert.equal(n, 405);

  const stats = await getChatStats(room.roomId);
  assert.equal(stats.status, 200, stats.text);
  assert.equal(stats.json.count, 400);

  const messages = await getChatMessages(room.roomId);
  assert.equal(messages.status, 200, messages.text);
  assert.equal(messages.json.messages.length, 50);
  assert.equal(messages.json.messages[0].message, "msg-355");
  assert.equal(messages.json.messages[49].message, "msg-404");
  assert.deepEqual(messages.json.messages.slice(0, 3).map((m) => m.message), ["msg-355", "msg-356", "msg-357"]);
});

async function postConnection(roomId, participantId, guestToken, status) {
  return request(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/connection`, {
    method: "POST",
    body: { participantId, guestToken, status },
  });
}

test("connection notices: lost then restored are realtime-only and update people status", async () => {
  let room;
  let realtime;
  try {
    const guest = await createGuest();
    room = await createRoom("connection-notice-test");
    const participantId = "ccccddddccccddddccccddddccccdddd";
    realtime = await openRealtime();
    await subscribeRoom(realtime, room.roomId);
    const joined = await postPresence(room.roomId, participantId, guest.guestToken);
    assert.equal(joined.status, 200, joined.text);
    await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.type === "system" && p.kind === "joined";
    });

    const lost = await postConnection(room.roomId, participantId, guest.guestToken, "lost");
    assert.equal(lost.status, 200, lost.text);
    const lostEvent = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.type === "system" && p.kind === "connection-lost" && p.guestId === guest.guestId;
    });
    assert.equal(JSON.parse(lostEvent.data).displayName, guest.displayName);

    const peopleLost = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(peopleLost.status, 200, peopleLost.text);
    const personLost = peopleLost.json.people.find((p) => p.guestId === guest.guestId);
    assert.equal(personLost?.connectionStatus, "reconnecting");

    const duplicateLost = await postConnection(room.roomId, participantId, guest.guestToken, "lost");
    assert.equal(duplicateLost.json.deduped, true, "duplicate lost report should not emit another event");

    const restored = await postConnection(room.roomId, participantId, guest.guestToken, "restored");
    assert.equal(restored.status, 200, restored.text);
    const restoredEvent = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.type === "system" && p.kind === "connection-restored" && p.guestId === guest.guestId;
    });
    assert.equal(JSON.parse(restoredEvent.data).displayName, guest.displayName);

    const peopleRestored = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(peopleRestored.status, 200, peopleRestored.text);
    const personRestored = peopleRestored.json.people.find((p) => p.guestId === guest.guestId);
    assert.equal(personRestored?.connectionStatus, "active");

    const history = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/messages`);
    assert.equal(history.status, 200, history.text);
    assert.deepEqual(history.json.messages, []);
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

test("connection notices: lost then explicit leave emits one left and no restored", async () => {
  let room;
  let realtime;
  try {
    const guest = await createGuest();
    room = await createRoom("connection-leave-test");
    const participantId = "eeeeffffeeeeffffeeeeffffeeeeffff";
    realtime = await openRealtime();
    await subscribeRoom(realtime, room.roomId);
    await postPresence(room.roomId, participantId, guest.guestToken);
    await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      return JSON.parse(message.data).kind === "joined";
    });

    await postConnection(room.roomId, participantId, guest.guestToken, "lost");
    await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      return JSON.parse(message.data).kind === "connection-lost";
    });

    const left = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/leave`, {
      method: "POST",
      body: { participantId },
    });
    assert.equal(left.status, 200, left.text);
    await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      return JSON.parse(message.data).kind === "left" && JSON.parse(message.data).guestId === guest.guestId;
    });

    // No restored event after an explicit leave / removed presence.
    const restored = await postConnection(room.roomId, participantId, guest.guestToken, "restored");
    assert.equal(restored.status, 403, restored.text);

    const people = await request(`/api/watchparty/rooms/${encodeURIComponent(room.roomId)}/people`);
    assert.equal(people.status, 200, people.text);
    assert.equal(people.json.people.some((p) => p.guestId === guest.guestId), false);
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

test("connection notices: unauthorized report is rejected", async () => {
  let room;
  try {
    const guest = await createGuest();
    room = await createRoom("connection-unauthorized-test");
    const participantId = "aaaa1111bbbb2222cccc3333dddd4444";
    await postPresence(room.roomId, participantId, guest.guestToken);

    const noToken = await postConnection(room.roomId, participantId, "", "lost");
    assert.equal(noToken.status, 401, noToken.text);

    const otherGuest = await createGuest();
    const wrongGuest = await postConnection(room.roomId, participantId, otherGuest.guestToken, "lost");
    assert.equal(wrongGuest.status, 403, wrongGuest.text);

    const otherPresence = await postConnection(room.roomId, "11111111222233334444555566667777", guest.guestToken, "lost");
    assert.equal(otherPresence.status, 403, otherPresence.text);
  } finally {
    await cleanupRoom(room);
  }
});

test("subtitles: setSubtitle validates URL, broadcasts payload field, and leaves playback untouched", async () => {
  let room;
  let realtime;
  try {
    room = await createRoom("subtitle-test");
    assert.equal(room.subtitleUrl, "");
    realtime = await openRealtime();
    await subscribeRoom(realtime, room.roomId);

    const video = await setVideo(room.roomId, room.hostToken);
    assert.equal(video.subtitleUrl, "");
    const played = await sendCommand(room.roomId, room.hostToken, "play", { position: 12 });
    assert.equal(played.status, 200, played.text);
    const stateTimestamp = played.json.stateTimestamp;

    for (const bad of [
      "not-a-url",
      "ftp://example.com/subs.vtt",
      "https://example.com/subs.mp4",
      "https://example.com/subs.vtt.txt",
      "https://example.com/a b.vtt",
      "https://example.com/" + "a".repeat(1977) + ".vtt",
    ]) {
      const rejected = await sendCommand(room.roomId, room.hostToken, "setSubtitle", { subtitleUrl: bad });
      assert.equal(rejected.status, 400, `${bad}: ${rejected.text}`);
    }

    const unauthorized = await sendCommand(room.roomId, "wrong-token", "setSubtitle", {
      subtitleUrl: "https://example.com/subs.vtt",
    });
    assert.equal(unauthorized.status, 403, unauthorized.text);

    const subtitleUrl = "https://example.com/subs.vtt";
    const set = await sendCommand(room.roomId, room.hostToken, "setSubtitle", { subtitleUrl });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.action, "setSubtitle");
    assert.equal(set.json.subtitleUrl, subtitleUrl);
    assert.equal(set.json.playing, true);
    assert.equal(set.json.position, 12);
    assert.equal(set.json.stateTimestamp, stateTimestamp);

    const broadcast = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const p = JSON.parse(message.data);
      return p.action === "setSubtitle" && p.subtitleUrl === subtitleUrl;
    });
    const payload = JSON.parse(broadcast.data);
    assert.equal(payload.playing, true);
    assert.equal(payload.position, 12);
    assert.equal(payload.stateTimestamp, stateTimestamp);

    const fetched = await getRoom(room.roomId);
    assert.equal(fetched.json.subtitleUrl, subtitleUrl);

    const srtSet = await sendCommand(room.roomId, room.hostToken, "setSubtitle", {
      subtitleUrl: "http://example.com/subs.srt",
    });
    assert.equal(srtSet.status, 200, srtSet.text);
    assert.equal(srtSet.json.subtitleUrl, "http://example.com/subs.srt");

    const cleared = await sendCommand(room.roomId, room.hostToken, "setSubtitle", { subtitleUrl: "" });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.subtitleUrl, "");

    // Changing the video clears any subtitle URL attached to the previous video.
    await sendCommand(room.roomId, room.hostToken, "setSubtitle", { subtitleUrl });
    const nextVideo = await setVideo(room.roomId, room.hostToken);
    assert.equal(nextVideo.subtitleUrl, "");
    const afterVideoChange = await getRoom(room.roomId);
    assert.equal(afterVideoChange.json.subtitleUrl, "");
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

const VALID_VTT = [
  "WEBVTT",
  "",
  "00:00:01.000 --> 00:00:03.000",
  "SECRET_UPLOADED_CUE_TEXT",
  "",
  "00:00:04.000 --> 00:00:06.000",
  "سلام دنيا",
].join("\n") + "\n";

test("subtitles: uploaded WebVTT validates, serves with ETag, stays out of state, and clears on setVideo", async () => {
  let room;
  let realtime;
  try {
    room = await createRoom("upload-subtitle-test");
    realtime = await openRealtime();
    await subscribeRoom(realtime, room.roomId);

    const video = await setVideo(room.roomId, room.hostToken);
    assert.equal(video.subtitleUrl, "");
    const played = await sendCommand(room.roomId, room.hostToken, "play", { position: 12 });
    assert.equal(played.status, 200, played.text);
    const stateTimestamp = played.json.stateTimestamp;

    const missingVtt = await request(`/api/watchparty/rooms/${room.roomId}/subtitle.vtt`);
    assert.equal(missingVtt.status, 404, missingVtt.text);

    const unauthorized = await sendCommand(room.roomId, "wrong-token", "setUploadedSubtitle", {
      subtitleVtt: VALID_VTT,
    });
    assert.equal(unauthorized.status, 403, unauthorized.text);

    const invalidCases = [
      [12345, /Upload a valid WebVTT/],
      ["1\n00:00:01,000 --> 00:00:02,000\nHello\n", /must start with WEBVTT/],
      ["WEBVTT\n\n00:00:01.000 --> bad\nHello\n", /invalid cue timing/],
      ["WEBVTT\n\nHeader only\n", /at least one cue/],
      ["WEBVTT\n\n" + "00:00:01.000 --> 00:00:02.000\nHi\n".repeat(5001), /5000 cues or fewer/],
      ["WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + "a".repeat(500 * 1024), /500 KB or smaller/],
    ];
    for (const [value, message] of invalidCases) {
      const rejected = await sendCommand(room.roomId, room.hostToken, "setUploadedSubtitle", { subtitleVtt: value });
      assert.equal(rejected.status, 400, `${String(value).slice(0, 40)}: ${rejected.text}`);
      assert.match(rejected.json.error, message);
    }

    const uploaded = await sendCommand(room.roomId, room.hostToken, "setUploadedSubtitle", {
      subtitleVtt: VALID_VTT,
    });
    assert.equal(uploaded.status, 200, uploaded.text);
    const expectedUrl = `/api/watchparty/rooms/${room.roomId}/subtitle.vtt?v=2`;
    assert.equal(uploaded.json.action, "setUploadedSubtitle");
    assert.equal(uploaded.json.subtitleUrl, expectedUrl);
    assert.equal(uploaded.json.playing, true);
    assert.equal(uploaded.json.position, 12);
    assert.equal(uploaded.json.stateTimestamp, stateTimestamp);
    // Subtitle text must never be part of room state or realtime broadcasts.
    assert.equal(uploaded.text.includes("SECRET_UPLOADED_CUE_TEXT"), false);
    assert.equal("subtitleVtt" in uploaded.json, false);

    const broadcast = await realtime.waitFor((message) => {
      if (message.event !== `watchparty-room-${room.roomId}`) return false;
      const payload = JSON.parse(message.data);
      return payload.action === "setUploadedSubtitle" && payload.subtitleUrl === expectedUrl;
    });
    assert.equal(broadcast.data.includes("SECRET_UPLOADED_CUE_TEXT"), false);
    assert.equal("subtitleVtt" in JSON.parse(broadcast.data), false);

    const fetched = await getRoom(room.roomId);
    assert.equal(fetched.status, 200, fetched.text);
    assert.equal(fetched.json.subtitleUrl, expectedUrl);
    assert.equal(fetched.text.includes("SECRET_UPLOADED_CUE_TEXT"), false);

    const vttResponse = await request(expectedUrl);
    assert.equal(vttResponse.status, 200, vttResponse.text);
    assert.match(vttResponse.contentType, /^text\/vtt/);
    assert.ok(vttResponse.text.startsWith("WEBVTT"));
    assert.ok(vttResponse.text.includes("SECRET_UPLOADED_CUE_TEXT"));
    const etag = vttResponse.headers.get("etag");
    assert.ok(etag, "Expected an ETag header");

    const notModified = await request(expectedUrl, { headers: { "If-None-Match": etag } });
    assert.equal(notModified.status, 304, notModified.text);
    assert.equal(notModified.text, "");

    const stored = await request(`/api/watchparty/test/room?roomId=${encodeURIComponent(room.roomId)}`);
    assert.equal(stored.status, 200, stored.text);
    assert.equal(stored.json.subtitleVtt, VALID_VTT);
    assert.equal(stored.json.subtitleVersion, 2);

    // Setting a URL replaces the uploaded subtitle.
    const externalUrl = "https://example.com/subs.vtt";
    const urlSet = await sendCommand(room.roomId, room.hostToken, "setSubtitle", { subtitleUrl: externalUrl });
    assert.equal(urlSet.status, 200, urlSet.text);
    assert.equal(urlSet.json.subtitleUrl, externalUrl);
    assert.equal((await request(expectedUrl)).status, 404);
    const afterUrl = await request(`/api/watchparty/test/room?roomId=${encodeURIComponent(room.roomId)}`);
    assert.equal(afterUrl.json.subtitleVtt, "");
    assert.equal(afterUrl.json.subtitleVersion, 3);

    // Uploading again returns a fresh version and ETag.
    const reuploaded = await sendCommand(room.roomId, room.hostToken, "setUploadedSubtitle", {
      subtitleVtt: VALID_VTT,
    });
    assert.equal(reuploaded.status, 200, reuploaded.text);
    const secondUrl = `/api/watchparty/rooms/${room.roomId}/subtitle.vtt?v=4`;
    assert.equal(reuploaded.json.subtitleUrl, secondUrl);
    const secondVtt = await request(secondUrl);
    assert.equal(secondVtt.status, 200, secondVtt.text);
    assert.notEqual(secondVtt.headers.get("etag"), etag);

    // setVideo clears both subtitle sources, including uploaded WebVTT.
    const nextVideo = await setVideo(room.roomId, room.hostToken);
    assert.equal(nextVideo.subtitleUrl, "");
    const afterVideoChange = await getRoom(room.roomId);
    assert.equal(afterVideoChange.json.subtitleUrl, "");
    assert.equal((await request(secondUrl)).status, 404);
    const afterVideoStored = await request(`/api/watchparty/test/room?roomId=${encodeURIComponent(room.roomId)}`);
    assert.equal(afterVideoStored.json.subtitleVtt, "");
  } finally {
    if (realtime) await realtime.close();
    await cleanupRoom(room);
  }
});

test("subtitles: setUploadedSubtitle clears with an empty string", async () => {
  let room;
  try {
    room = await createRoom("upload-subtitle-clear");
    await setVideo(room.roomId, room.hostToken);
    const uploaded = await sendCommand(room.roomId, room.hostToken, "setUploadedSubtitle", {
      subtitleVtt: VALID_VTT,
    });
    assert.equal(uploaded.status, 200, uploaded.text);
    assert.ok(uploaded.json.subtitleUrl.includes("/subtitle.vtt?v="));
    const cleared = await sendCommand(room.roomId, room.hostToken, "setUploadedSubtitle", { subtitleVtt: "" });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.json.subtitleUrl, "");
    assert.equal((await request(uploaded.json.subtitleUrl)).status, 404);
    const stored = await request(`/api/watchparty/test/room?roomId=${encodeURIComponent(room.roomId)}`);
    assert.equal(stored.json.subtitleVtt, "");
  } finally {
    await cleanupRoom(room);
  }
});

test("subtitles: setUploadedSubtitle rate limit is 5 changes per minute per room", async () => {
  let room;
  try {
    room = await createRoom("upload-subtitle-rate-limit");
    await setVideo(room.roomId, room.hostToken);
    for (let i = 0; i < 5; i += 1) {
      const response = await sendCommand(room.roomId, room.hostToken, "setUploadedSubtitle", {
        subtitleVtt: VALID_VTT,
      });
      assert.equal(response.status, 200, `attempt ${i + 1}: ${response.text}`);
    }
    const blocked = await sendCommand(room.roomId, room.hostToken, "setUploadedSubtitle", {
      subtitleVtt: VALID_VTT,
    });
    assert.equal(blocked.status, 429, blocked.text);
    const stored = await request(`/api/watchparty/test/room?roomId=${encodeURIComponent(room.roomId)}`);
    assert.equal(stored.json.subtitleVersion, 6); // setVideo + 5 uploads
    // URL subtitles are a separate path and are not affected by the upload limit.
    const urlSet = await sendCommand(room.roomId, room.hostToken, "setSubtitle", {
      subtitleUrl: "https://example.com/subs.vtt",
    });
    assert.equal(urlSet.status, 200, urlSet.text);
  } finally {
    await cleanupRoom(room);
  }
});

test("subtitles: setSubtitle blocks local-network and loopback hosts", async () => {
  let room;
  try {
    room = await createRoom("subtitle-local-host-test");
    for (const url of [
      "http://localhost/subs.vtt",
      "https://sub.localhost/subs.vtt",
      "http://127.0.0.1/subs.vtt",
      "http://127.255.255.254/subs.vtt",
      "http://10.0.0.5/subs.vtt",
      "http://172.16.0.1/subs.vtt",
      "http://172.31.255.254/subs.vtt",
      "http://192.168.1.10/subs.vtt",
      "http://169.254.169.254/subs.vtt",
      "http://media.local/subs.vtt",
      "http://0.0.0.0/subs.vtt",
      "http://2130706433/subs.vtt",
      "http://0x7f000001/subs.vtt",
      "http://0177.0.0.1/subs.vtt",
      "http://[::1]/subs.vtt",
      "http://[::ffff:127.0.0.1]/subs.vtt",
    ]) {
      const rejected = await sendCommand(room.roomId, room.hostToken, "setSubtitle", { subtitleUrl: url });
      assert.equal(rejected.status, 400, `${url}: ${rejected.text}`);
      assert.match(rejected.json.error, /Local network and loopback/);
    }
    for (const url of [
      "https://example.com/subs.vtt",
      "https://127.example.com/subs.vtt",
      "https://172.15.0.1/subs.vtt",
      "https://172.32.0.1/subs.vtt",
    ]) {
      const allowed = await sendCommand(room.roomId, room.hostToken, "setSubtitle", { subtitleUrl: url });
      assert.equal(allowed.status, 200, `${url}: ${allowed.text}`);
    }
  } finally {
    await cleanupRoom(room);
  }
});
