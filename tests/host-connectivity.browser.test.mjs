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
        if (globalThis.__offline) throw new TypeError('Failed to fetch');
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
  globalThis.__offline = false;
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => !globalThis.__offline,
  });
  const handlers = {};
  globalThis.__fakeVideo = {
    paused: false, ended: false, currentTime: 100, duration: 200, readyState: 4,
    buffered: { length: 1, start: () => 95, end: () => 110 },
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const list = handlers[type] || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    dispatch(type) { for (const fn of handlers[type] || []) fn({ type }); },
    play() { this.paused = false; this.dispatch('playing'); return Promise.resolve(); },
    pause() { this.paused = true; this.dispatch('pause'); },
  };
</script>
<script type="module" src="/harness.js"></script>
</body></html>`;

const HARNESS_JS = `
import '/js/main.js';
import { state } from '/js/state.js';
import { video } from '/js/dom.js';
import { beginHostHeartbeats } from '/js/sync.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
window.__result = null;

(async () => {
  // Host is mid-playback with about 10 seconds already buffered.
  state.roomJoined = true;
  state.isRoomHost = true;
  state.roomId = 'room000000000000';
  state.roomHostToken = 'test-token';
  state.currentOriginalUrl = 'https://example.com/video.mp4';
  beginHostHeartbeats();
  await delay(50);

  const before = { paused: video.paused, currentTime: video.currentTime };

  // Connectivity drops; the buffered video could otherwise keep playing locally.
  globalThis.__offline = true;
  window.dispatchEvent(new Event('offline'));
  await delay(0); // flush the queued wait command
  const immediate = {
    paused: video.paused,
    currentTime: video.currentTime,
    status: globalThis.__statuses.at(-1),
    commands: globalThis.__commands.slice(),
  };

  await delay(5200); // let one wait-command retry fire
  const whileOffline = {
    paused: video.paused,
    currentTime: video.currentTime,
    waitCount: globalThis.__commands.filter((command) => command.action === 'wait').length,
  };

  globalThis.__offline = false;
  window.dispatchEvent(new Event('online'));
  await delay(50);
  const after = {
    paused: video.paused,
    currentTime: video.currentTime,
    statuses: globalThis.__statuses.slice(),
    commands: globalThis.__commands.slice(),
  };

  window.__result = { before, immediate, whileOffline, after };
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
    } catch {
      // Browser may still be starting.
    }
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

test('browser: host with buffered video pauses on offline, retries wait, and resumes at the same position', async (context) => {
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
    assert.equal(result.immediate.paused, true, 'host video is paused immediately even with buffered data');
    assert.equal(result.immediate.currentTime, 100, 'host does not drift while offline');
    assert.equal(result.immediate.status, 'Connection lost. Waiting to reconnect...');
    assert.equal(result.immediate.commands.at(-1).action, 'wait');
    assert.equal(result.immediate.commands.at(-1).position, 100);
    assert.equal(result.immediate.commands.at(-1).waiting, true);

    assert.equal(result.whileOffline.paused, true);
    assert.equal(result.whileOffline.currentTime, 100);
    assert.ok(result.whileOffline.waitCount >= 2, 'wait command is retried while disconnected');

    const actions = result.after.commands.map((command) => command.action);
    const lastWait = actions.lastIndexOf('wait');
    const lastPlay = actions.lastIndexOf('play');
    assert.ok(lastWait >= 0 && lastPlay > lastWait, 'wait is sent before playback resumes');
    assert.equal(result.after.commands[lastPlay].position, 100, 'guests resume from the paused position');
    assert.equal(result.after.paused, false, 'resumes because it was playing before the loss');
  } finally {
    if (socket) socket.close();
    chrome.kill('SIGTERM');
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});
