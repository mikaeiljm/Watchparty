import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

function loadSync() {
  const state = {
    roomJoined: true,
    roomId: 'room1',
    isRoomHost: false,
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
  };
  const statuses = [];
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
    api: { fetchRoomState: async () => { throw new Error('not used'); }, requestJson: async () => ({}) },
    player: { loadVideoUrl: async () => 1, waitForVideoMetadata: async () => {} },
    ui: { showRoomStatus: (msg) => statuses.push(msg) },
  };

  let src = fs.readFileSync(new URL('../pb_public/js/sync.js', import.meta.url), 'utf8');
  src = src
    .replace("import { state as sharedState } from './state.js';", "const sharedState = globalThis.__m.state;")
    .replace("import { video } from './dom.js';", "const video = globalThis.__m.video;")
    .replace("import { fetchRoomState, requestJson } from './api.js';", "const { fetchRoomState, requestJson } = globalThis.__m.api;")
    .replace("import { loadVideoUrl, waitForVideoMetadata } from './player.js';", "const { loadVideoUrl, waitForVideoMetadata } = globalThis.__m.player;")
    .replace("import { showRoomStatus } from './ui.js';", "const { showRoomStatus } = globalThis.__m.ui;")
    .replace(/export function /g, 'function ')
    .replace(/export async function /g, 'async function ');
  src += `\nexport { observeServerClock, clearStaleHostStateGuard, expectedRoomPosition, applyRoomPlayback, applyRoomState, refreshRoomState, sendRoomCommand, beginHostHeartbeats };`;
  const url = 'data:text/javascript;base64,' + Buffer.from(src + `\n// ${Math.random()}-${Date.now()}`).toString('base64');
  return import(url).then((mod) => ({ mod, state, video, statuses }));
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
