import { video } from './dom.js';
import { state } from './state.js';
import { identity } from './identity.js';
import { requestJson } from './api.js';
import { refreshPeople } from './people.js';

let stallTimer = undefined;
let stalledReported = false;
let readyReported = true;
let lastRoomWasPlaying = false;
let readyCheckTimer = undefined;
let initialLoadArmed = false;

function clearStallTimer() {
  if (stallTimer) {
    clearTimeout(stallTimer);
    stallTimer = undefined;
  }
}

function bufferedAheadSeconds() {
  try {
    const t = Number(video.currentTime) || 0;
    for (let i = 0; i < video.buffered.length; i++) {
      const start = video.buffered.start(i);
      const end = video.buffered.end(i);
      if (t >= start - 0.25 && t <= end + 0.25) {
        return Math.max(0, end - t);
      }
    }
  } catch (_error) {}
  return 0;
}

async function postStallStatus(status) {
  if (!state.roomJoined || !state.roomId || state.isRoomHost) return;
  if (!identity.guestToken) return;
  try {
    await requestJson(`/api/watchparty/rooms/${encodeURIComponent(state.roomId)}/stall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestToken: identity.guestToken, status }),
    });
    // People list may change (stalled marker/count) after a report; refresh.
    void refreshPeople(state.roomId);
  } catch (_error) {
    // Best effort; next local events may retry.
  }
}

function reportStalled() {
  if (stalledReported) return;
  stalledReported = true;
  readyReported = false;
  void postStallStatus('stalled');
}

function reportReady() {
  if (readyReported) return;
  // Only report ready if we had reported stalled (or were in stalled state).
  readyReported = true;
  stalledReported = false;
  void postStallStatus('ready');
}

function maybeReportReady() {
  if (!stalledReported) return;
  if (video.ended) {
    reportReady();
    return;
  }
  const ahead = bufferedAheadSeconds();
  if (ahead >= 5) {
    reportReady();
  }
}

function scheduleReadyChecks() {
  if (readyCheckTimer) clearInterval(readyCheckTimer);
  readyCheckTimer = setInterval(() => {
    if (!state.roomJoined || state.isRoomHost) return;
    maybeReportReady();
  }, 1000);
}

export function noteRoomPlaybackState(roomState) {
  if (!roomState) return;
  const playing = roomState.playing === true && roomState.waiting !== true;
  // Arm stall reporting only after we've seen the initial room state/load context.
  // First load after joining: don't report until a playing state has been applied once and video is progressing.
  if (!initialLoadArmed && state.roomJoined) {
    // arm when first non-null state arrives after join; but still suppress until playback actually started
    initialLoadArmed = true;
  }
  lastRoomWasPlaying = playing;
  if (!playing) {
    clearStallTimer();
  }
}

export function resetStallReporter() {
  clearStallTimer();
  if (readyCheckTimer) {
    clearInterval(readyCheckTimer);
    readyCheckTimer = undefined;
  }
  stalledReported = false;
  readyReported = true;
  lastRoomWasPlaying = false;
  initialLoadArmed = false;
}

export function initStallReporter() {
  scheduleReadyChecks();

  const onStallLike = () => {
    if (!state.roomJoined || state.isRoomHost) return;
    if (!identity.guestToken) return;
    // Only while room is playing (not during first load after joining).
    const roomPlaying = state.latestRoomState && state.latestRoomState.playing === true && state.latestRoomState.waiting !== true;
    if (!roomPlaying) return;
    if (!initialLoadArmed) return;
    // "not during its first load after joining": require that we have played at least once since join.
    if (video.readyState < 2) {
      // still in initial load / not enough data yet
      // allow only if we've already been playing before (not first load)
    }
    if (!state._stallReportingReady) return;

    clearStallTimer();
    stallTimer = setTimeout(() => {
      stallTimer = undefined;
      const stillRoomPlaying = state.latestRoomState && state.latestRoomState.playing === true && state.latestRoomState.waiting !== true;
      if (!state.roomJoined || state.isRoomHost || !stillRoomPlaying) return;
      // stalled for >2s: if still not enough buffered ahead / waiting
      const ahead = bufferedAheadSeconds();
      const actuallyStalled = (video.readyState < 3) || (ahead < 0.5);
      if (actuallyStalled && !video.paused) {
        reportStalled();
      }
    }, 2100);
  };

  video.addEventListener('waiting', onStallLike);
  video.addEventListener('stalled', onStallLike);
  video.addEventListener('error', onStallLike);

  const onProgress = () => {
    if (!state.roomJoined || state.isRoomHost) return;
    // Once we have some progress after join, allow stall reporting.
    if (state.latestRoomState && state.latestRoomState.playing === true) {
      state._stallReportingReady = true;
    }
    maybeReportReady();
    // If we were stalled and now have enough buffer, timer/progress will report ready.
  };
  video.addEventListener('playing', () => {
    state._stallReportingReady = true;
    clearStallTimer();
    maybeReportReady();
  });
  video.addEventListener('canplay', () => { maybeReportReady(); });
  video.addEventListener('canplaythrough', () => { maybeReportReady(); });
  video.addEventListener('progress', onProgress);
  video.addEventListener('timeupdate', () => { maybeReportReady(); });
  video.addEventListener('ended', () => { maybeReportReady(); });
  video.addEventListener('pause', () => {
    // Local pause from sync/wait should not be reported as stall.
    clearStallTimer();
  });
}
