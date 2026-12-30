import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

function loadSync() {
  const state = {
    roomJoined: true,
    roomId: 'room000000000000',
    isRoomHost: true,
    roomHostToken: 'token',
    currentOriginalUrl: 'https://example.com/a.mp4',
    serverClockOffset: 0,
    latestRoomTimestamp: 0,
    latestRoomState: null,
    pendingRoomVideoLoadId: 0,
    pendingRoomVideoUrl: '',
    pendingRoomVideoState: null,
    videoLoadSequence: 1,
    ignoredSeekEvents: 0,
    ignoredPauseEvents: 0,
    ignoredPlayEvents: 0,
    hostPlaybackFrozen: false,
    hostPlaybackFrozenPosition: 0,
    hostWaitActive: false,
    hostWaitSuppressCommands: false,
    hostWaitWasPlaying: false,
    hostWaitResolving: false,
    hostConnectivityLost: false,
    hostConnectivityPendingFailure: false,
    hostConnectivityRecovering: false,
    hostConnectivityListenersBound: false,
    hostCommandQueue: Promise.resolve(),
    hostLastHeartbeatTime: undefined,
  };
  const statuses = [];
  const commands = [];
  const listeners = {};
  const controllerEvents = [];
  let failureMode = null;

  const video = {
    paused: false,
    ended: false,
    currentTime: 100, // host has ~10s buffered and is mid-playback
    duration: 200,
    readyState: 4,
    buffered: { length: 1, start: () => 95, end: () => 110 },
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };

  globalThis.window = {
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    dispatchEvent(event) {
      for (const fn of listeners[event.type] || []) fn(event);
      return true;
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: { onLine: true },
  });

  const api = {
    requestJson: async (_url, options) => {
      if (options?.body) commands.push(JSON.parse(options.body));
      if (failureMode === 'network') throw new TypeError('Failed to fetch');
      if (failureMode === 'http') throw Object.assign(new Error('HTTP 500'), { status: 500 });
      return {};
    },
    fetchRoomState: async () => { throw new Error('not used'); },
  };

  globalThis.__hc = {
    state,
    video,
    api,
    ui: { showRoomStatus: (message) => statuses.push(message) },
    player: { loadVideoUrl: async () => 1, waitForVideoMetadata: async () => {} },
    getFailureMode: () => failureMode,
    setFailureMode: (mode) => { failureMode = mode; },
    controllerEvents,
  };

  let src = fs.readFileSync(new URL('../pb_public/js/sync.js', import.meta.url), 'utf8');
  src = src
    .replace("import { state as sharedState } from './state.js';", 'const sharedState = globalThis.__hc.state;')
    .replace("import { subtitleInput, video } from './dom.js';", 'const subtitleInput = globalThis.__hc.subtitleInput;\nconst video = globalThis.__hc.video;')
    .replace("import { fetchRoomState, requestJson } from './api.js';", 'const { fetchRoomState, requestJson } = globalThis.__hc.api;')
    .replace("import { loadVideoUrl, waitForVideoMetadata } from './player.js';", 'const { loadVideoUrl, waitForVideoMetadata } = globalThis.__hc.player;')
    .replace("import { showRoomStatus } from './ui.js';", 'const { showRoomStatus } = globalThis.__hc.ui;')
    .replace("import { noteRoomPlaybackState } from './stall-report.js';", "const noteRoomPlaybackState = globalThis.__hc.noteRoomPlaybackState || (() => {});");

  const unresolved = src.match(/^\s*import\s[^;]*from\s+['"][.][^'"]+['"];?/mg) || [];
  if (unresolved.length) {
    throw new Error(`Unstubbed static local imports in pb_public/js/sync.js (update tests/host-connectivity.test.mjs loader):\n${unresolved.join('\n')}`);
  }

  src = src
    .replace(/export function /g, 'function ')
    .replace(/export async function /g, 'async function ');
  src += '\nexport { sendRoomCommand, beginHostHeartbeats, setHostConnectivityController, resetHostConnectivity };';
  const url = 'data:text/javascript;base64,' + Buffer.from(src + `\n// ${Math.random()}-${Date.now()}`).toString('base64');

  return import(url).then((mod) => {
    const hc = globalThis.__hc;
    mod.setHostConnectivityController({
      enterWait(detail) {
        hc.controllerEvents.push({ type: 'enterWait', detail });
        state.hostWaitActive = true;
        state.hostWaitSuppressCommands = true;
        state.hostWaitWasPlaying = detail.wasPlaying;
        if (!video.paused) video.pause();
        commands.push({ action: 'wait', position: detail.position, waiting: true });
        statuses.push('Connection lost. Waiting to reconnect...');
      },
      resume() {
        hc.controllerEvents.push({ type: 'resume', commandCount: commands.length });
        state.hostWaitActive = false;
        state.hostWaitSuppressCommands = false;
        return Promise.resolve();
      },
    });
    return { mod, state, video, statuses, commands, listeners, controllerEvents, hc };
  });
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a single fetch rejection while online is ignored when the next request succeeds', async () => {
  const { mod, state, statuses, commands, controllerEvents, hc } = await loadSync();
  try {
    hc.setFailureMode('network');
    await mod.sendRoomCommand('heartbeat');
    assert.equal(controllerEvents.length, 0);
    assert.equal(state.hostConnectivityPendingFailure, true);
    assert.equal(state.hostConnectivityLost, false);
    assert.ok(!statuses.includes('Connection lost. Waiting to reconnect...'));

    hc.setFailureMode(null);
    await mod.sendRoomCommand('heartbeat');
    await tick();
    assert.equal(controllerEvents.length, 0);
    assert.equal(state.hostConnectivityPendingFailure, false);
    assert.equal(state.hostConnectivityLost, false);
    assert.equal(commands.filter((command) => command.action === 'wait').length, 0);
  } finally {
    clearInterval(state.hostHeartbeat);
  }
});

test('two consecutive fetch rejections enter the host wait flow at the loss position', async () => {
  const { mod, state, video, statuses, commands, controllerEvents, hc } = await loadSync();
  try {
    hc.setFailureMode('network');
    await mod.sendRoomCommand('heartbeat');
    await mod.sendRoomCommand('heartbeat');
    await tick();

    assert.equal(controllerEvents.length, 1);
    assert.equal(controllerEvents[0].type, 'enterWait');
    assert.equal(controllerEvents[0].detail.wasPlaying, true);
    assert.equal(controllerEvents[0].detail.position, 100);
    assert.equal(state.hostConnectivityLost, true);
    assert.equal(state.hostConnectivityPendingFailure, false);
    assert.equal(video.paused, true); // paused even with 10s buffered
    assert.equal(video.currentTime, 100); // no local drift while offline
    assert.ok(statuses.includes('Connection lost. Waiting to reconnect...'));
    assert.equal(commands.at(-1).action, 'wait');
    assert.equal(commands.at(-1).position, 100);
    assert.equal(commands.at(-1).waiting, true);
  } finally {
    clearInterval(state.hostHeartbeat);
  }
});

test('HTTP error statuses are not treated as connectivity loss', async () => {
  const { mod, state, controllerEvents, hc } = await loadSync();
  try {
    hc.setFailureMode('http');
    await mod.sendRoomCommand('heartbeat');
    await mod.sendRoomCommand('heartbeat');
    await tick();
    assert.equal(controllerEvents.length, 0);
    assert.equal(state.hostConnectivityLost, false);
    assert.equal(state.hostConnectivityPendingFailure, false);
  } finally {
    clearInterval(state.hostHeartbeat);
  }
});

test('offline event pauses immediately and online sends wait before resuming', async () => {
  const { mod, state, video, commands, controllerEvents, listeners, hc } = await loadSync();
  try {
    mod.beginHostHeartbeats();
    hc.setFailureMode('network');
    globalThis.navigator.onLine = false;
    for (const fn of listeners.offline || []) fn(new Event('offline'));
    await tick();

    assert.equal(controllerEvents.length, 1);
    assert.equal(video.paused, true);
    assert.equal(video.currentTime, 100);
    assert.equal(commands.at(-1).action, 'wait');

    hc.setFailureMode(null);
    globalThis.navigator.onLine = true;
    for (const fn of listeners.online || []) fn(new Event('online'));
    await tick();
    await tick();

    const resume = controllerEvents.find((event) => event.type === 'resume');
    assert.ok(resume, 'resume was called');
    assert.ok(
      commands.slice(0, resume.commandCount).some((command) => command.action === 'wait' && command.waiting === true),
      'wait is sent before resume',
    );
    assert.equal(state.hostConnectivityLost, false);
    assert.equal(state.hostConnectivityRecovering, false);
  } finally {
    clearInterval(state.hostHeartbeat);
  }
});

test('online event does not resume while the wait command still fails', async () => {
  const { mod, state, commands, controllerEvents, listeners, hc } = await loadSync();
  try {
    mod.beginHostHeartbeats();
    const fire = (type) => { for (const fn of listeners[type] || []) fn(new Event(type)); };

    hc.setFailureMode('network');
    globalThis.navigator.onLine = false;
    fire('offline');
    await tick();
    assert.equal(state.hostConnectivityLost, true);

    // The browser says online, but the request still fails: stay in the wait flow.
    globalThis.navigator.onLine = true;
    fire('online');
    await tick();
    await tick();
    assert.equal(controllerEvents.filter((event) => event.type === 'resume').length, 0);
    assert.equal(state.hostConnectivityLost, true);

    hc.setFailureMode(null);
    await mod.sendRoomCommand('wait', { position: 100, waiting: true });
    await tick();
    await tick();
    assert.equal(controllerEvents.filter((event) => event.type === 'resume').length, 1);
    assert.equal(state.hostConnectivityLost, false);
    assert.ok(commands.some((command) => command.action === 'wait'));
  } finally {
    clearInterval(state.hostHeartbeat);
  }
});

test('first successful request after loss also sends wait before resuming', async () => {
  const { mod, state, commands, controllerEvents, hc } = await loadSync();
  try {
    hc.setFailureMode('network');
    globalThis.navigator.onLine = false;
    // Enter the wait flow through two rejected requests.
    await mod.sendRoomCommand('heartbeat');
    await mod.sendRoomCommand('heartbeat');
    await tick();
    assert.equal(state.hostConnectivityLost, true);

    hc.setFailureMode(null);
    await mod.sendRoomCommand('wait', { position: 100, waiting: true });
    await tick();
    await tick();

    assert.equal(controllerEvents.filter((event) => event.type === 'resume').length, 1);
    assert.ok(commands.some((command) => command.action === 'wait' && command.waiting === true));
    assert.equal(state.hostConnectivityLost, false);
  } finally {
    clearInterval(state.hostHeartbeat);
  }
});
