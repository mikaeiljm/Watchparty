import { state as sharedState } from './state.js';
import { video } from './dom.js';
import { fetchRoomState, requestJson } from './api.js';
import { loadVideoUrl, waitForVideoMetadata } from './player.js';
import { showRoomStatus } from './ui.js';

export function observeServerClock(state, requestStarted, receivedAt) {
  if (!Number.isFinite(state.serverNow)) return;
  const localMidpoint = (requestStarted + receivedAt) / 2;
  sharedState.serverClockOffset = state.serverNow - localMidpoint;
}

export function expectedRoomPosition(state) {
  // When waiting for the host, freeze at the host's reported position.
  const elapsed = (state.playing && !state.waiting)
    ? Math.max(0, (Date.now() + sharedState.serverClockOffset - state.stateTimestamp) / 1000)
    : 0;
  return Math.max(0, state.position + elapsed);
}

export function applyRoomPlayback(state) {
  if (!state.originalVideoUrl) return;
  const expected = expectedRoomPosition(state);
  if (Number.isFinite(expected) && Number.isFinite(video.currentTime) && Math.abs(video.currentTime - expected) > 1.5) {
    sharedState.ignoredSeekEvents += 1;
    const target = Number.isFinite(video.duration) ? Math.min(expected, video.duration) : expected;
    video.currentTime = target;
  }

  if (state.waiting) {
    if (!video.paused) {
      sharedState.ignoredPauseEvents += 1;
      video.pause();
    }
    // Keep guests pinned to host position while waiting (no extrapolation).
    showRoomStatus('Waiting for the host...');
    return;
  }

  if (state.playing && video.paused) {
    sharedState.ignoredPlayEvents += 1;
    video.play().catch((error) => {
      sharedState.ignoredPlayEvents = Math.max(0, sharedState.ignoredPlayEvents - 1);
      showRoomStatus(`Playback could not start automatically. Press Play in the player. (${error.message})`, true);
    });
  } else if (!state.playing && !video.paused) {
    sharedState.ignoredPauseEvents += 1;
    video.pause();
  }
}

function clearPendingRoomVideoLoad() {
  sharedState.pendingRoomVideoLoadId = 0;
  sharedState.pendingRoomVideoUrl = '';
  sharedState.pendingRoomVideoState = null;
}

export async function applyRoomState(state, requestStarted, receivedAt) {
  if (!sharedState.roomJoined || state.roomId !== sharedState.roomId) return;
  if (state.stateTimestamp < sharedState.latestRoomTimestamp) return;
  if (sharedState.pendingRoomVideoLoadId && sharedState.pendingRoomVideoLoadId !== sharedState.videoLoadSequence) {
    clearPendingRoomVideoLoad();
  }
  sharedState.latestRoomTimestamp = state.stateTimestamp;
  sharedState.latestRoomState = state;
  observeServerClock(state, requestStarted, receivedAt);

  if (sharedState.pendingRoomVideoLoadId === sharedState.videoLoadSequence && state.originalVideoUrl === sharedState.pendingRoomVideoUrl) {
    sharedState.pendingRoomVideoState = state;
    return;
  }

  if (state.originalVideoUrl === sharedState.currentOriginalUrl) {
    if (sharedState.pendingRoomVideoLoadId === sharedState.videoLoadSequence && state.stateTimestamp >= sharedState.pendingRoomVideoState.stateTimestamp) {
      sharedState.videoLoadSequence += 1;
      clearPendingRoomVideoLoad();
    }
    applyRoomPlayback(state);
    return;
  }

  if (!state.originalVideoUrl && sharedState.pendingRoomVideoLoadId === sharedState.videoLoadSequence) {
    sharedState.videoLoadSequence += 1;
    clearPendingRoomVideoLoad();
    return;
  }

  if (state.originalVideoUrl) {
    let loadId;
    try {
      const loadPromise = loadVideoUrl(state.originalVideoUrl);
      loadId = sharedState.videoLoadSequence;
      sharedState.pendingRoomVideoLoadId = loadId;
      sharedState.pendingRoomVideoUrl = state.originalVideoUrl;
      sharedState.pendingRoomVideoState = state;
      const loadedId = await loadPromise;
      if (loadedId !== loadId || loadId !== sharedState.videoLoadSequence || sharedState.pendingRoomVideoLoadId !== loadId) return;
      await waitForVideoMetadata();
    } catch (error) {
      if (loadId === sharedState.videoLoadSequence && sharedState.pendingRoomVideoLoadId === loadId) {
        clearPendingRoomVideoLoad();
        showRoomStatus(`Could not load the room video: ${error.message}`, true);
      }
      return;
    }
    if (loadId !== sharedState.videoLoadSequence || sharedState.pendingRoomVideoLoadId !== loadId) return;
    state = sharedState.pendingRoomVideoState;
    clearPendingRoomVideoLoad();
    if (state.stateTimestamp !== sharedState.latestRoomTimestamp || state.originalVideoUrl !== sharedState.currentOriginalUrl) return;
  }
  applyRoomPlayback(state);
}

export async function refreshRoomState() {
  const received = await fetchRoomState(sharedState.roomId);
  await applyRoomState(received.state, received.requestStarted, received.receivedAt);
}

export async function sendRoomCommand(action, extra = {}) {
  if (!sharedState.roomJoined || !sharedState.isRoomHost || !sharedState.roomHostToken) return;
  // During host stall/quality reload, suppress playback commands caused by the reload itself.
  if (sharedState.hostWaitSuppressCommands && ['play', 'pause', 'seek', 'heartbeat'].includes(action)) return;
  const command = {
    action,
    hostToken: sharedState.roomHostToken,
    position: Number(video.currentTime) || 0,
    ...extra,
  };

  const send = async () => {
    try {
      await requestJson(`/api/watchparty/rooms/${encodeURIComponent(sharedState.roomId)}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
      });
    } catch (error) {
      showRoomStatus(`Host command failed: ${error.message}`, true);
    }
  };

  sharedState.hostCommandQueue = sharedState.hostCommandQueue.then(send, send);
  return sharedState.hostCommandQueue;
}

export function beginHostHeartbeats() {
  clearInterval(sharedState.hostHeartbeat);
  sharedState.hostHeartbeat = setInterval(() => {
    if (!sharedState.roomJoined || !sharedState.isRoomHost || !sharedState.currentOriginalUrl) return;
    if (sharedState.hostWaitActive || sharedState.hostWaitSuppressCommands) return;
    sendRoomCommand('heartbeat', {
      position: Number(video.currentTime) || 0,
      playing: !video.paused && !video.ended,
      waiting: false,
    });
  }, 5000);
}
