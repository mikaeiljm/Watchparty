import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

function loadSync() {
  const state = {
    roomJoined: true,
    roomId: 'room1',
    isRoomHost: false,
    roomHostToken: '',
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
    currentOriginalUrl: 'https://example.com/a.mp4',
    hostCommandQueue: Promise.resolve(),
  };
  const statuses = [];
  const commands = [];
  const video = {
    paused: false,
    ended: false,
    currentTime: 10,
    duration: 100,
    readyState: 4,
    playCalls: 0,
    pauseCalls: 0,
    play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); },
    pause() { this.pauseCalls += 1; this.paused = true; },
  };
  globalThis.__m = {
    state,
    video,
    api: {
      fetchRoomState: async () => { throw new Error('not used'); },
      requestJson: async (_url, options) => {
        if (options?.body) commands.push(JSON.parse(options.body));
        return {};
      },
    },
    player: { loadVideoUrl: async () => 1, waitForVideoMetadata: async () => {} },
    ui: { showRoomStatus: (msg) => statuses.push(msg) },
  };

  let src = fs.readFileSync(new URL('../pb_public/js/sync.js', import.meta.url), 'utf8');
  src = src
    .replace("import { state as sharedState } from './state.js';", "const sharedState = globalThis.__m.state;")
    .replace("import { subtitleInput, video } from './dom.js';", "const subtitleInput = globalThis.__m.subtitleInput;\nconst video = globalThis.__m.video;")
    .replace("import { fetchRoomState, requestJson } from './api.js';", "const { fetchRoomState, requestJson } = globalThis.__m.api;")
    .replace("import { loadVideoUrl, waitForVideoMetadata } from './player.js';", "const { loadVideoUrl, waitForVideoMetadata } = globalThis.__m.player;")
    .replace("import { showRoomStatus } from './ui.js';", "const { showRoomStatus } = globalThis.__m.ui;")
    .replace("import { noteRoomPlaybackState } from './stall-report.js';", "const noteRoomPlaybackState = globalThis.__m.noteRoomPlaybackState || (() => {});");

  const unresolved = src.match(/^\s*import\s[^;]*from\s+['"][.][^'"]+['"];?/mg) || [];
  if (unresolved.length) {
    throw new Error(`Unstubbed static local imports in pb_public/js/sync.js (update tests/sync.test.mjs loader):\n${unresolved.join('\n')}`);
  }

  src = src
    .replace(/export function /g, 'function ')
    .replace(/export async function /g, 'async function ');
  src += `\nexport { observeServerClock, clearStaleHostStateGuard, expectedRoomPosition, applyRoomPlayback, applyRoomState, refreshRoomState, sendRoomCommand, beginHostHeartbeats };`;
  const url = 'data:text/javascript;base64,' + Buffer.from(src + `\n// ${Math.random()}-${Date.now()}`).toString('base64');
  return import(url).then((mod) => ({ mod, state, video, statuses, commands }));
}

function freshPlayingState(tsAgeMs, { position = 10, playing = true, waiting = false, stateTimestamp } = {}) {
  return {
    roomId: 'room1',
    originalVideoUrl: 'https://example.com/a.mp4',
    playing,
    waiting,
    position,
    stateTimestamp: stateTimestamp ?? (Date.now() - tsAgeMs),
    serverNow: Date.now(),
  };
}

test('stale playing state pauses guest playback and freezes expected position', async () => {
  const { mod, state, video, statuses } = await loadSync();
  const stale = freshPlayingState(15000, { position: 20, playing: true });
  video.currentTime = 35;
  video.paused = false;

  await mod.applyRoomState(stale, Date.now(), Date.now());

  assert.equal(video.paused, true);
  assert.equal(video.pauseCalls, 1);
  assert.equal(state.hostPlaybackFrozen, true);
  assert.equal(state.hostPlaybackFrozenPosition, 35);
  assert.equal(mod.expectedRoomPosition(state.latestRoomState), 35);
  assert.ok(statuses.includes('Waiting for the host...'));

  // time passes, but frozen position must not advance
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mod.expectedRoomPosition(state.latestRoomState), 35);
});

test('delayed/duplicate stale playing states cannot resume playback while frozen', async () => {
  const { mod, state, video } = await loadSync();
  const stale = freshPlayingState(15000, { position: 20, playing: true, stateTimestamp: 1000 });
  video.currentTime = 35;
  video.paused = false;
  const now = Date.now();
  await mod.applyRoomState(stale, now, now);
  assert.equal(video.paused, true);

  // duplicate same timestamp
  await mod.applyRoomState({ ...stale }, 0, 0);
  assert.equal(video.paused, true);
  assert.equal(video.playCalls, 0);
  assert.equal(state.hostPlaybackFrozen, true);

  // delayed/older stale playing state (older timestamp) must be ignored
  const older = { ...stale, stateTimestamp: 900, position: 5 };
  await mod.applyRoomState(older, 0, 0);
  assert.equal(video.paused, true);
  assert.equal(video.playCalls, 0);
  assert.equal(state.hostPlaybackFrozen, true);

  // newer but still stale playing state must not resume
  const newerButStale = { ...stale, stateTimestamp: 2000, serverNow: Date.now() };
  await mod.applyRoomState(newerButStale, 0, 0);
  assert.equal(video.paused, true);
  assert.equal(video.playCalls, 0);
  assert.equal(state.hostPlaybackFrozen, true);
});

test('fresh authoritative playing state releases freeze and resumes playback', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const stale = freshPlayingState(15000, { position: 20, playing: true, stateTimestamp: now - 15000 });
  stale.serverNow = now;
  video.currentTime = 35;
  video.paused = false;
  await mod.applyRoomState(stale, now, now);
  assert.equal(state.hostPlaybackFrozen, true);

  const now2 = Date.now();
  const fresh = freshPlayingState(1000, { position: 21, playing: true, stateTimestamp: now2 - 1000 });
  fresh.serverNow = now2;
  await mod.applyRoomState(fresh, now2, now2);

  assert.equal(state.hostPlaybackFrozen, false);
  assert.equal(video.playCalls, 1);
  assert.equal(video.paused, false);
});

test('normal fresh playback continues to work (no false freeze)', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const fresh = freshPlayingState(1000, { position: 10, playing: true, stateTimestamp: now - 1000 });
  fresh.serverNow = now;
  video.currentTime = 10.2;
  video.paused = true;
  await mod.applyRoomState(fresh, now, now);

  assert.equal(state.hostPlaybackFrozen, false);
  assert.equal(video.playCalls, 1);
  assert.equal(video.paused, false);
});

test('manual pause (fresh) is not interpreted as host disconnection', async () => {
  const { mod, state, video, statuses } = await loadSync();
  const paused = freshPlayingState(1000, { position: 30, playing: false, waiting: false, stateTimestamp: 7000 });
  state.serverClockOffset = paused.serverNow - Date.now();
  video.currentTime = 31;
  video.paused = false;
  const now = Date.now();
  await mod.applyRoomState(paused, now, now);

  assert.equal(state.hostPlaybackFrozen, false);
  assert.equal(video.paused, true);
  assert.equal(video.playCalls, 0);
  assert.ok(!statuses.includes('Waiting for the host...'));
});


test('heartbeat drift of 5s does not seek or pause', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const s = freshPlayingState(0, { position: 20, playing: true, stateTimestamp: now });
  s.serverNow = now;
  s.action = 'heartbeat';
  video.currentTime = 25; // 5s ahead
  video.paused = false;

  await mod.applyRoomState(s, now, now);

  assert.equal(state.hostPlaybackFrozen, false);
  assert.equal(video.currentTime, 25);
  assert.equal(video.paused, false);
  assert.equal(state.ignoredSeekEvents, 0);
  assert.equal(state.ignoredPauseEvents, 0);
});

test('heartbeat drift of exactly 10s does not seek', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const s = freshPlayingState(0, { position: 20, playing: true, stateTimestamp: now });
  s.serverNow = now;
  s.action = 'heartbeat';
  video.currentTime = 30; // exactly 10s ahead

  await mod.applyRoomState(s, now, now);

  assert.equal(video.currentTime, 30);
  assert.equal(state.ignoredSeekEvents, 0);
  assert.equal(video.paused, false);
});

test('heartbeat drift of 6s is not corrected (10s heartbeat tolerance)', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const s = freshPlayingState(0, { position: 20, playing: true, stateTimestamp: now });
  s.serverNow = now;
  s.action = 'heartbeat';
  video.currentTime = 26; // 6s drift

  await mod.applyRoomState(s, now, now);

  assert.equal(state.ignoredSeekEvents, 0);
  assert.equal(video.currentTime, 26);
  assert.equal(video.paused, false);
});

test('explicit host seek of 6s is followed (1.5s command threshold)', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const s = freshPlayingState(0, { position: 20, playing: true, stateTimestamp: now });
  s.serverNow = now;
  s.action = 'seek';
  video.currentTime = 26; // 6s drift

  await mod.applyRoomState(s, now, now);

  assert.equal(state.ignoredSeekEvents, 1);
  assert.ok(Math.abs(video.currentTime - 20) < 0.1);
  assert.equal(video.paused, false);
});

test('heartbeat drift greater than 10s is corrected', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const s = freshPlayingState(0, { position: 20, playing: true, stateTimestamp: now });
  s.serverNow = now;
  s.action = 'heartbeat';
  video.currentTime = 31; // 11s ahead

  await mod.applyRoomState(s, now, now);

  assert.equal(state.ignoredSeekEvents, 1);
  assert.ok(Math.abs(video.currentTime - 20) < 0.1);
  assert.equal(video.paused, false);
});

test('negative heartbeat drift uses same 10s tolerance', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const s = freshPlayingState(0, { position: 20, playing: true, stateTimestamp: now });
  s.serverNow = now;
  s.action = 'heartbeat';
  video.currentTime = 10.5; // ~9.5s behind (within 10s even with small elapsed)
  await mod.applyRoomState(s, now, now);
  assert.equal(video.currentTime, 10.5);
  assert.equal(state.ignoredSeekEvents, 0);

  const now2 = Date.now();
  const s2 = freshPlayingState(0, { position: 20, playing: true, stateTimestamp: now2 });
  s2.serverNow = now2;
  s2.action = 'heartbeat';
  video.currentTime = 9; // ~11s behind
  await mod.applyRoomState(s2, now2, now2);
  assert.ok(Math.abs(video.currentTime - 20) < 0.1);
  assert.equal(state.ignoredSeekEvents, 1);
});

test('authoritative waiting keeps guest paused regardless of drift', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const waiting = freshPlayingState(0, { position: 20, playing: false, waiting: true, stateTimestamp: now });
  waiting.serverNow = now;
  video.currentTime = 80; // large drift
  video.paused = false;

  await mod.applyRoomState(waiting, now, now);

  assert.equal(state.hostPlaybackFrozen, false);
  assert.equal(video.paused, true);
  assert.equal(video.pauseCalls, 1);
  // waiting uses >5s seek threshold for large drift to pin to host position
  assert.equal(video.currentTime, 20);
  assert.equal(state.ignoredSeekEvents, 1);
});

test('stale host freeze still works with larger drift tolerance', async () => {
  const { mod, state, video, statuses } = await loadSync();
  const now = Date.now();
  const stale = freshPlayingState(15000, { position: 0, playing: true, stateTimestamp: now - 15000 });
  stale.serverNow = now;
  video.currentTime = 8; // within 10s drift, but state is stale
  video.paused = false;

  await mod.applyRoomState(stale, now, now);

  assert.equal(state.hostPlaybackFrozen, true);
  assert.equal(video.paused, true);
  assert.equal(video.currentTime, 8); // preserves last valid position
  assert.ok(statuses.includes('Waiting for the host...'));
});

test('waitingFor guest renders generic waiting message (no host assumption)', async () => {
  const { mod, state, video, statuses } = await loadSync();
  const now = Date.now();
  const s = freshPlayingState(0, { position: 20, playing: false, waiting: true, stateTimestamp: now });
  s.serverNow = now;
  s.action = 'wait';
  s.waitingFor = { kind: 'guest', guestId: 'g1', displayName: 'Guest-2' };
  video.currentTime = 20;
  video.paused = false;

  await mod.applyRoomState(s, now, now);

  assert.equal(video.paused, true);
  assert.ok(statuses.includes('Waiting for Guest-2...'));
});

test('manual pause remains paused even when state would drift-correct on resume', async () => {
  const { mod, state, video } = await loadSync();
  const now = Date.now();
  const paused = freshPlayingState(0, { position: 50, playing: false, waiting: false, stateTimestamp: now });
  paused.serverNow = now;
  video.currentTime = 10; // large drift but state is paused
  video.paused = false;

  await mod.applyRoomState(paused, now, now);

  assert.equal(video.paused, true);
  assert.equal(video.playCalls, 0);
  assert.equal(state.hostPlaybackFrozen, false);
  // paused state still corrects oversized drift position to authoritative paused position
  assert.equal(video.currentTime, 50);
});

test('host manual pause during guest-wait stays paused on release resume and sends pause command', async () => {
  const { mod, state, video, statuses, commands } = await loadSync();
  state.isRoomHost = true;
  state.roomHostToken = 'tok';
  state.roomId = 'room1';
  video.paused = false;
  video.currentTime = 120;

  const now = Date.now();
  const guestWait = freshPlayingState(0, { position: 100, playing: false, waiting: true, stateTimestamp: now });
  guestWait.waitingFor = { kind: 'guest', guestId: 'g1', displayName: 'Guest-2' };
  guestWait.serverNow = now;
  await mod.applyRoomState(guestWait, now, now);
  assert.equal(video.paused, true);
  assert.equal(state.hostGuestWaitActive, true);

  // Host manually pauses while guest-wait is active.
  state.hostManualPausedDuringGuestWait = true;
  video.paused = true;

  // Server releases guest-wait by resuming playback.
  commands.length = 0;
  const resumeNow = Date.now();
  const resume = freshPlayingState(0, { position: 100, playing: true, waiting: false, stateTimestamp: resumeNow });
  resume.serverNow = resumeNow;
  await mod.applyRoomState(resume, resumeNow, resumeNow);
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(video.paused, true, 'host stays locally paused');
  assert.equal(statuses.at(-1), 'Room resumed. You are still paused.');
  assert.deepEqual(commands, [
    { action: 'pause', hostToken: 'tok', position: 100, waiting: false },
  ], 'host sends authoritative pause so server/guests agree');
  assert.equal(state.hostManualPausedDuringGuestWait, false);
});
