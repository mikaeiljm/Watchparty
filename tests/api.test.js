const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const POCKETBASE = path.join(ROOT, "pocketbase");
const DIRECT_VIDEO_URL = "https://example.com/video.mp4";
const PARTICIPANT_ID = "0123456789abcdef0123456789abcdef";

let server;
let serverOutput = "";
let dataDir;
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

async function request(pathname, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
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
    json,
    text,
  };
}

async function createRoom(roomName = "Test room") {
  const response = await request("/api/watchparty/rooms/create", {
    method: "POST",
    body: { roomName },
  });
  assert.equal(response.status, 200, response.text);
  return response.json;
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

function findRoom(rooms, roomId) {
  return rooms.find((room) => room.roomId === roomId);
}

before(async () => {
  assert.ok(
    fs.existsSync(POCKETBASE),
    `PocketBase binary not found at ${POCKETBASE}. Place PocketBase 0.43.0 there before running the tests.`,
  );

  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "watchparty-api-test-"));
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
      path.join(ROOT, "pb_hooks"),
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

    const pause = await sendCommand(room.roomId, room.hostToken, "pause", { position: 7.5 });
    assert.equal(pause.status, 200, pause.text);
    assert.equal(pause.json.playing, false);
    assert.equal(pause.json.position, 7.5);

    const seek = await sendCommand(room.roomId, room.hostToken, "seek", { position: 12.25 });
    assert.equal(seek.status, 200, seek.text);
    assert.equal(seek.json.playing, false);
    assert.equal(seek.json.position, 12.25);

    const state = await getRoom(room.roomId);
    assert.equal(state.status, 200, state.text);
    assert.equal(state.json.originalVideoUrl, DIRECT_VIDEO_URL);
    assert.equal(state.json.playing, false);
    assert.equal(state.json.position, 12.25);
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
