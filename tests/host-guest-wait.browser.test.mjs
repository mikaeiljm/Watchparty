import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CHROME = process.env.CHROMIUM_BIN || 'chromium';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function realModule(name) {
  return fs.readFileSync(path.join(ROOT, 'pb_public', 'js', name), 'utf8');
}

function makeStubs() {
  const domNames = [...realModule('dom.js').matchAll(/export const (\w+)/g)].map((match) => match[1]);
  const domExports = domNames.filter((name) => name !== 'video')
    .map((name) => `export const ${name} = makeElement();`).join('\n');

  return {
    '/js/dom.js': `
      const makeElement = () => ({
        addEventListener() {}, removeEventListener() {}, append() {}, replaceChildren() {},
        focus() {}, select() {}, setSelectionRange() {}, hidden: false, disabled: false,
        value: '', textContent: '', dataset: {}, classList: { toggle() {}, add() {}, remove() {} },
      });
      export const video = globalThis.__fakeVideo;
      ${domExports}
    `,
    '/js/api.js': `
      export async function requestJson(_url, options) {
        if (options?.body) globalThis.__commands.push(JSON.parse(options.body));
        return {};
      }
      export async function fetchRoomState() {
        return { state: {}, requestStarted: Date.now(), receivedAt: Date.now() };
      }
      export function setConnectionReporter() {}
    `,
    '/js/ui.js': `
      export function showRoomStatus(message) { globalThis.__statuses.push(String(message)); }
      export function showStatus() {}
      export function updatePlayerPermissions() {}
    `,
    '/js/player.js': `
      export async function loadVideoUrl() { return 1; }
      export async function waitForVideoMetadata() {}
      export function describeMediaError() { return 'test error'; }
    `,
    '/js/identity.js': `
      export const identity = { displayName: 'Host', isDefault: false };
      export async function initIdentity() {}
      export async function updateIdentityName() {}
    `,
    '/js/room.js': `
      export const cancelRoomPreview = () => {};
      export const createRoom = () => {};
      export const deleteRoom = () => {};
      export const enterRoom = () => {};
      export const hasRoomJoinedMarker = () => false;
      export const leaveRoom = () => {};
      export const openExistingRoom = () => {};
      export const prepareRoomLink = () => {};
      export const restoreRoomEntryUi = () => {};
      export const sendRoomPresence = async () => {};
      export const getRoomParticipantId = () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    `,
    '/js/lobby.js': `
      export const refreshRoomList = () => {};
      export const setJoinHandler = () => {};
    `,
    '/js/fullscreen.js': 'export const initFullscreen = () => ({});',
    '/js/chat.js': `
      export const initChat = () => {};
      export const handleChatRealtimeEvent = () => {};
      export const loadChatHistory = async () => {};
      export const resetChatUi = () => {};
    `,
    '/js/people.js': `
      export const initPeoplePanel = () => {};
      export const refreshPeople = async () => {};
      export const resetPeopleUi = () => {};
      export const handlePeopleSystemEvent = () => {};
      export const updateOwnDisplayName = () => {};
    `,
    '/js/stall-report.js': `
      export const initStallReporter = () => {};
      export const resetStallReporter = () => {};
      export const noteRoomPlaybackState = () => {};
    `,
    '/js/connection-report.js': `
      export const initConnectionReporter = () => {};
    `,
    '/js/subtitles.js': `
      export const initSubtitles = () => {};
      export const applySubtitleUrl = () => {};
      export const resetSubtitles = () => {};
      export const showSubtitleStatus = () => {};
    `,
    '/js/subtitle-format.js': `
      export const validateSubtitleUrl = (value) => String(value || '').trim();
      export const decodeSubtitleBytes = (bytes) => ({ text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8' });
      export const vttFromSubtitle = (text) => String(text || '');
    `,
    '/js/zip.js': `
      export const extractSubtitleZip = async () => [];
    `,
  };
}

const HARNESS_HTML = `<!doctype html>
<html><body>
<script>
  globalThis.__statuses = [];
  globalThis.__commands = [];
  const handlers = {};
  globalThis.__fakeVideo = {
    paused: false, ended: false, currentTime: 120, duration: 300, readyState: 4,
    buffered: { length: 1, start: () => 0, end: () => 200 },
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const list = handlers[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type) { for (const fn of handlers[type] || []) fn({ type }); },
    play() { this.paused = false; this.dispatch('play'); this.dispatch('playing'); return Promise.resolve(); },
    pause() { this.paused = true; this.dispatch('pause'); },
  };
</script>
<script type="module" src="/harness.js"></script>
</body></html>`;

const HARNESS_JS = `
import { state } from '/js/state.js';
import { video } from '/js/dom.js';
import { applyRoomState, sendRoomCommand } from '/js/sync.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
window.__result = null;

(async () => {
  state.roomJoined = true;
  state.isRoomHost = true;
  state.roomId = 'room000000000000';
  state.roomHostToken = 'test-token';
  state.currentOriginalUrl = 'https://example.com/video.mp4';
  state.latestRoomTimestamp = 1;

  // Host is playing ahead at 120s.
  video.paused = false;
  video.currentTime = 120;

  const before = { paused: video.paused, currentTime: video.currentTime };

  const now = Date.now();
  // Server says: waiting for a selected guest at host position 100.
  await applyRoomState({
    roomId: state.roomId,
    originalVideoUrl: state.currentOriginalUrl,
    playing: false,
    waiting: true,
    waitingFor: { kind: 'guest', guestId: 'g1', displayName: 'Guest-2' },
    position: 100,
    stateTimestamp: now,
    serverNow: now,
  }, now, now);
  await delay(0);

  const duringWait = {
    paused: video.paused,
    currentTime: video.currentTime,
    status: globalThis.__statuses.at(-1),
    hostGuestWaitActive: state.hostGuestWaitActive,
  };

  // Host tries to play/seek/heartbeat while guest-wait is active: should be blocked.
  globalThis.__commands.length = 0;
  await sendRoomCommand('play');
  await sendRoomCommand('seek', { position: 130 });
  await sendRoomCommand('heartbeat', { position: 130, playing: true });
  await delay(0);
  const blockedCommands = globalThis.__commands.slice();

  // Guest becomes ready; server resumes at position 100.
  const resumeNow = Date.now();
  await applyRoomState({
    roomId: state.roomId,
    originalVideoUrl: state.currentOriginalUrl,
    playing: true,
    waiting: false,
    waitingFor: null,
    position: 100,
    stateTimestamp: resumeNow,
    serverNow: resumeNow,
  }, resumeNow, resumeNow);
  await delay(0);

  const afterResume = {
    paused: video.paused,
    currentTime: video.currentTime,
    hostGuestWaitActive: state.hostGuestWaitActive,
  };

  window.__result = { before, duringWait, blockedCommands, afterResume };
})().catch((error) => {
  window.__result = { error: String(error && error.stack ? error.stack : error) };
});
`;

async function startServer() {
  const stubs = makeStubs();
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(HARNESS_HTML);
      return;
    }
    if (url.pathname === '/harness.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(HARNESS_JS);
      return;
    }
    if (url.pathname.startsWith('/js/')) {
      const name = url.pathname.slice(4);
      let body = stubs[url.pathname];
      if (!body && ['sync.js', 'state.js', 'main.js'].includes(name)) body = realModule(name);
      if (body) {
        response.writeHead(200, { 'Content-Type': 'text/javascript' });
        response.end(body);
        return;
      }
    }
    response.writeHead(404);
    response.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function waitForDevToolsPort(dir) {
  const file = path.join(dir, 'DevToolsActivePort');
  for (let attempt = 0; attempt < 200; attempt++) {
    if (fs.existsSync(file)) {
      const [port, wsPath] = fs.readFileSync(file, 'utf8').trim().split('\n');
      return { port: Number(port), wsPath };
    }
    await delay(50);
  }
  throw new Error('Chromium did not open a debugging port.');
}

async function connectToPage(port, expectedUrl) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await response.json();
      const page = targets.find((target) => target.type === 'page' && target.url.includes(expectedUrl));
      if (page) {
        const socket = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          socket.addEventListener('open', resolve, { once: true });
          socket.addEventListener('error', reject, { once: true });
        });
        return socket;
      }
    } catch {}
    await delay(50);
  }
  throw new Error('Could not attach to the harness page.');
}

function evaluate(socket, expression) {
  return new Promise((resolve, reject) => {
    const id = evaluate.nextId = (evaluate.nextId || 0) + 1;
    const onMessage = (event) => {
      const message = JSON.parse(event.data.toString());
      if (message.id !== id) return;
      socket.removeEventListener('message', onMessage);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else if (message.result?.exceptionDetails) reject(new Error(message.result.exceptionDetails.text));
      else resolve(message.result?.result?.value);
    };
    socket.addEventListener('message', onMessage);
    socket.send(JSON.stringify({
      id,
      method: 'Runtime.evaluate',
      params: { expression, returnByValue: true, awaitPromise: true },
    }));
  });
}

test('browser: host pauses for guest-wait state and resumes from room position', async (context) => {
  if (!fs.existsSync(CHROME) && !['chromium', 'chromium-browser', 'google-chrome'].includes(CHROME)) {
    context.skip('Chromium is not installed.');
    return;
  }

  const server = await startServer();
  const port = server.address().port;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchparty-browser-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
    `http://127.0.0.1:${port}/`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  chrome.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  let socket;

  try {
    const devtools = await waitForDevToolsPort(userDataDir);
    socket = await connectToPage(devtools.port, `127.0.0.1:${port}/`);
    let result = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      const raw = await evaluate(socket, 'window.__result ? JSON.stringify(window.__result) : null');
      if (raw) {
        result = JSON.parse(raw);
        break;
      }
      await delay(100);
    }
    assert.ok(result, `harness did not finish${stderr ? `: ${stderr}` : ''}`);
    assert.equal(result.error, undefined, result.error);

    assert.equal(result.before.paused, false);
    assert.equal(result.before.currentTime, 120);

    assert.equal(result.duringWait.paused, true, 'host pauses locally during guest-wait');
    assert.equal(result.duringWait.currentTime, 100, 'host snaps to room position');
    assert.match(result.duringWait.status, /Waiting for Guest-2/);
    assert.equal(result.duringWait.hostGuestWaitActive, true);

    assert.deepEqual(result.blockedCommands, [], 'play/seek/heartbeat blocked during guest-wait');

    assert.equal(result.afterResume.paused, false, 'host resumes when room resumes');
    assert.equal(result.afterResume.currentTime, 100, 'host resumes at room position');
    assert.equal(result.afterResume.hostGuestWaitActive, false);
  } finally {
    if (socket) socket.close();
    chrome.kill('SIGTERM');
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
