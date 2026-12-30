import { state as sharedState } from './state.js';
import { subtitleInput, video } from './dom.js';
import { fetchRoomState, requestJson } from './api.js';
import { loadVideoUrl, waitForVideoMetadata } from './player.js';
import { showRoomStatus } from './ui.js';
import { noteRoomPlaybackState } from './stall-report.js';

let hostConnectivityController = null;

export function setHostConnectivityController(controller) {
  hostConnectivityController = controller;
}

export function resetHostConnectivity() {
  sharedState.hostConnectivityLost = false;
  sharedState.hostConnectivityPendingFailure = false;
  sharedState.hostConnectivityRecovering = false;
}

function hostWaitCommandExtra() {
  return {
    position: Number(video.currentTime) || 0,
    waiting: true,
    waitingFor: { kind: 'host' },
  };
}

function loseHostConnectivity(reason) {
  if (!sharedState.roomJoined || !sharedState.isRoomHost || !hostConnectivityController) return;
  if (sharedState.hostConnectivityLost || sharedState.hostConnectivityRecovering) return;
  sharedState.hostConnectivityLost = true;
  sharedState.hostConnectivityPendingFailure = false;
  hostConnectivityController.enterWait({
    reason,
    wasPlaying: !video.paused && !video.ended,
    position: Number(video.currentTime) || 0,
  });
}

function beginHostConnectivityRecovery() {
  if (!sharedState.hostConnectivityLost || sharedState.hostConnectivityRecovering) return;
  if (!sharedState.roomJoined || !sharedState.isRoomHost) {
    resetHostConnectivity();
    return;
  }
  sharedState.hostConnectivityRecovering = true;
  void (async () => {
    let resumed = false;
    try {
      // The room must be authoritatively waiting before guests are allowed to resume.
      const waitSent = await sendRoomCommand('wait', hostWaitCommandExtra());
      if (waitSent === false) return; // still disconnected; keep retrying from the heartbeat timer
      resumed = true;
      await hostConnectivityController?.resume?.();
    } finally {
      sharedState.hostConnectivityRecovering = false;
      if (resumed) sharedState.hostConnectivityLost = false;
    }
  })();
}

function noteHostNetworkFailure(error) {
  if (!sharedState.roomJoined || !sharedState.isRoomHost) return;
  // HTTP error statuses are server replies, not lost connectivity.
  if (error && typeof error.status === 'number') return;
  if (sharedState.hostConnectivityLost || sharedState.hostConnectivityRecovering) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    loseHostConnectivity('offline');
    return;
  }
  if (sharedState.hostConnectivityPendingFailure) {
    loseHostConnectivity('network');
    return;
  }
  // One rejected request can be transient; ignore it if the next request succeeds.
  sharedState.hostConnectivityPendingFailure = true;
}

function noteHostNetworkSuccess() {
  if (!sharedState.roomJoined || !sharedState.isRoomHost) return;
  if (sharedState.hostConnectivityLost) {
    beginHostConnectivityRecovery();
    return;
  }
  sharedState.hostConnectivityPendingFailure = false;
}

export function observeServerClock(state, requestStarted, receivedAt) {
  if (!Number.isFinite(state.serverNow)) return;
  const localMidpoint = (requestStarted + receivedAt) / 2;
  sharedState.serverClockOffset = state.serverNow - localMidpoint;
}

const HOST_STATE_STALE_MS = 12000;
let staleHostStateTimer;

export function clearStaleHostStateGuard() {
  clearTimeout(staleHostStateTimer);
  staleHostStateTimer = undefined;
  sharedState.hostPlaybackFrozen = false;
  sharedState.hostPlaybackFrozenPosition = 0;
}

function roomStateAgeMs(state) {
  return Date.now() + sharedState.serverClockOffset - (Number(state?.stateTimestamp) || 0);
}

function isStalePlayingState(state) {
  return !!state && !!state.playing && !state.waiting && roomStateAgeMs(state) >= HOST_STATE_STALE_MS;
}

function freezeHostPlayback(state) {
  if (!sharedState.roomJoined || sharedState.isRoomHost) return;
  sharedState.hostPlaybackFrozen = true;
  const t = Number(video.currentTime);
  sharedState.hostPlaybackFrozenPosition = Number.isFinite(t) ? t : (Number(state?.position) || 0);
  if (!video.paused) {
    sharedState.ignoredPauseEvents += 1;
    video.pause();
  }
  showRoomStatus('Waiting for the host...');
}

function armStaleHostStateGuard(state) {
  clearTimeout(staleHostStateTimer);
  staleHostStateTimer = undefined;
  if (!state || !state.playing || state.waiting || !sharedState.roomJoined) {
    // Non-playing/waiting states are authoritative; frozen state is released by caller.
    return;
  }
  if (sharedState.isRoomHost) {
    sharedState.hostPlaybackFrozen = false;
    sharedState.hostPlaybackFrozenPosition = 0;
    return;
  }
  const age = roomStateAgeMs(state);
  if (age >= HOST_STATE_STALE_MS) {
    freezeHostPlayback(state);
    return;
  }
  sharedState.hostPlaybackFrozen = false;
  sharedState.hostPlaybackFrozenPosition = 0;
  const delay = Math.max(0, HOST_STATE_STALE_MS - age);
  staleHostStateTimer = setTimeout(() => {
    staleHostStateTimer = undefined;
    if (!sharedState.roomJoined || sharedState.isRoomHost) return;
    const latest = sharedState.latestRoomState;
    if (!latest || !latest.playing || latest.waiting) return;
    if (roomStateAgeMs(latest) < HOST_STATE_STALE_MS) {
      armStaleHostStateGuard(latest);
      return;
    }
    // Host stopped sending updates (buffering/disconnect). Pause locally to prevent drift/loops.
    // Only act as a safety net for non-hosts; guest-local buffering should not force this.
    freezeHostPlayback(latest);
  }, delay);
}

export function expectedRoomPosition(state) {
  // When local stale-freeze is active, never extrapolate from stale playing state.
  if (sharedState.hostPlaybackFrozen) {
    const t = Number(sharedState.hostPlaybackFrozenPosition);
    if (Number.isFinite(t) && t >= 0) return t;
  }
  // Authoritative waiting freezes at host-reported position.
  if (state.waiting) return Math.max(0, Number(state.position) || 0);
  const elapsed = (state.playing && !state.waiting)
    ? Math.max(0, (Date.now() + sharedState.serverClockOffset - state.stateTimestamp) / 1000)
    : 0;
  return Math.max(0, state.position + elapsed);
}

export function applyRoomPlayback(state) {
  if (!state.originalVideoUrl) return;

  if (state.waiting) {
    sharedState.hostPlaybackFrozen = false;
    sharedState.hostPlaybackFrozenPosition = 0;
    clearStaleHostStateGuard();
    if (!video.paused) {
      sharedState.ignoredPauseEvents += 1;
      video.pause();
    }
    // Keep guests pinned to host position while waiting (no extrapolation).
    // waitingFor is generic for future guest-wait; render from it, don't assume host.
    const waitingFor = state.waitingFor && typeof state.waitingFor === 'object' ? state.waitingFor : { kind: 'host' };
    const whoName = waitingFor.displayName || waitingFor.name || (waitingFor.guestId ? String(waitingFor.guestId) : '');
    let waitingMessage = 'Waiting for the host...';
    if (waitingFor.kind === 'guest') {
      waitingMessage = whoName ? `Waiting for ${whoName}...` : 'Waiting for a guest...';
    } else if (whoName) {
      waitingMessage = `Waiting for ${whoName}...`;
    }
    showRoomStatus(waitingMessage);
    // Seek only if very far from host waiting position.
    const expectedWaiting = Number(state.position) || 0;
    const current = Number(video.currentTime);
    const diffWaiting = Number.isFinite(current) ? Math.abs(current - expectedWaiting) : 0;
    if (diffWaiting > 5) {
      // Guest-wait: guests who are not stalled just pause in place and never seek backward.
      // Stalled guest is catching up; do not yank anyone around during guest-wait.
      if (waitingFor.kind === 'guest' && !sharedState.isRoomHost) {
        return;
      }
      sharedState.ignoredSeekEvents += 1;
      const target = Number.isFinite(video.duration) ? Math.min(expectedWaiting, video.duration) : expectedWaiting;
      video.currentTime = target;
    }
    return;
  }

  if (!sharedState.isRoomHost && isStalePlayingState(state)) {
    freezeHostPlayback(state);
    return;
  }

  if (state.playing) {
    sharedState.hostPlaybackFrozen = false;
    sharedState.hostPlaybackFrozenPosition = 0;
  }

  const expected = expectedRoomPosition(state);
  const diff = Number.isFinite(expected) && Number.isFinite(video.currentTime)
    ? Math.abs(video.currentTime - expected)
    : 0;
  // Periodic heartbeats tolerate drift (smooth playback). Explicit host commands
  // (seek/play/pause/setVideo/wait recovery) should be followed promptly.
  const seekThreshold = state.action === 'heartbeat' ? 10 : 1.5;
  if (diff > seekThreshold) {
    sharedState.ignoredSeekEvents += 1;
    const target = Number.isFinite(video.duration) ? Math.min(expected, video.duration) : expected;
    video.currentTime = target;
  }

  if (state.playing && video.paused) {
    // If host had manually paused before/during guest-wait, stay paused on resume.
    // Send a normal pause command so server/guests agree the room is paused.
    if (sharedState.isRoomHost && sharedState.hostManualPausedDuringGuestWait) {
      sharedState.hostManualPausedDuringGuestWait = false;
      showRoomStatus('Room resumed. You are still paused.');
      void sendRoomCommand('pause', { position: Number(video.currentTime) || 0, waiting: false });
      return;
    }
    sharedState.ignoredPlayEvents += 1;
    video.play().catch((error) => {
      sharedState.ignoredPlayEvents = Math.max(0, sharedState.ignoredPlayEvents - 1);
      showRoomStatus(`Playback could not start automatically. Press Play in the player. (${error.message})`, true);
    });
  } else if (!state.playing && !video.paused) {
    sharedState.ignoredPauseEvents += 1;
    video.pause();
  } else if (state.playing && sharedState.isRoomHost) {
    // Resume path when host was already paused: flag consumed.
    sharedState.hostManualPausedDuringGuestWait = false;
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
  const prevWaitingKind = sharedState.latestRoomState?.waitingFor?.kind || '';
  const prevWaiting = sharedState.latestRoomState?.waiting === true;
  const prevHostGuestWaitActive = sharedState.hostGuestWaitActive === true;
  sharedState.latestRoomTimestamp = state.stateTimestamp;
  sharedState.latestRoomState = state;
  noteRoomPlaybackState(state);
  // Subtitles are independent of playback sync; only reload when the URL changes.
  void import('./subtitles.js').then(({ applySubtitleUrl }) => applySubtitleUrl(state.subtitleUrl || '')).catch(() => {});
  observeServerClock(state, requestStarted, receivedAt);

  const nextWaitingKind = state?.waitingFor?.kind || '';
  const nextWaiting = state?.waiting === true;
  const isGuestWait = nextWaiting && nextWaitingKind === 'guest';

  if (sharedState.isRoomHost) {
    if (isGuestWait && !prevHostGuestWaitActive) {
      sharedState.hostGuestWaitActive = true;
      sharedState.hostGuestWaitWasPlaying = !video.paused && !video.ended;
      sharedState.hostManualPausedDuringGuestWait = !sharedState.hostGuestWaitWasPlaying;
    } else if (!isGuestWait && prevHostGuestWaitActive) {
      const keepManualPause = sharedState.hostManualPausedDuringGuestWait === true
        && state.playing === true && state.waiting === false;
      sharedState.hostGuestWaitActive = false;
      sharedState.hostGuestWaitWasPlaying = false;
      // Keep hostManualPausedDuringGuestWait as a one-shot so applyRoomPlayback
      // can honor "manual pause stays paused" on the resume state.
      if (!keepManualPause) {
        sharedState.hostManualPausedDuringGuestWait = false;
      }
    } else if (isGuestWait) {
      sharedState.hostGuestWaitActive = true;
    }
  } else {
    sharedState.hostGuestWaitActive = false;
    sharedState.hostManualPausedDuringGuestWait = false;
  }

  if (state.waiting || !state.playing) {
    sharedState.hostPlaybackFrozen = false;
    sharedState.hostPlaybackFrozenPosition = 0;
    clearStaleHostStateGuard();
  } else {
    armStaleHostStateGuard(state);
  }
  // Refresh people panel when guest-wait state changes (buffering markers / counts).
  if (prevWaiting !== nextWaiting || prevWaitingKind !== nextWaitingKind || (nextWaiting && nextWaitingKind === 'guest')) {
    import('./people.js').then(({ refreshPeople }) => refreshPeople(sharedState.roomId)).catch(() => {});
  }

  if (sharedState.pendingRoomVideoLoadId === sharedState.videoLoadSequence && state.originalVideoUrl === sharedState.pendingRoomVideoUrl) {
    sharedState.pendingRoomVideoState = state;
    return;
  }

  if (state.originalVideoUrl === sharedState.currentOriginalUrl) {
    if (sharedState.pendingRoomVideoLoadId === sharedState.videoLoadSequence && sharedState.pendingRoomVideoState && state.stateTimestamp >= sharedState.pendingRoomVideoState.stateTimestamp) {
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
  // While server is waiting for a guest, block host play/seek/heartbeat commands (manual pause is allowed).
  if (sharedState.hostGuestWaitActive && ['play', 'seek', 'heartbeat'].includes(action)) return;
  const command = {
    action,
    hostToken: sharedState.roomHostToken,
    position: Number(video.currentTime) || 0,
    ...extra,
  };

  const send = async () => {
    try {
      const response = await requestJson(`/api/watchparty/rooms/${encodeURIComponent(sharedState.roomId)}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
      });
      // Hosts ignore their own realtime broadcasts, so apply subtitle metadata
      // from command responses (including clearing on setVideo).
      if (action === 'setVideo' || action === 'setSubtitle' || action === 'setUploadedSubtitle') {
        const subtitleUrl = typeof response?.subtitleUrl === 'string' ? response.subtitleUrl : '';
        // Uploaded subtitles use a same-origin path; keep the external URL field
        // clear so it stays valid for direct URL submission.
        subtitleInput.value = subtitleUrl.startsWith('/') ? '' : subtitleUrl;
        await import('./subtitles.js').then(({ applySubtitleUrl }) => applySubtitleUrl(subtitleUrl)).catch(() => {});
      }
      noteHostNetworkSuccess();
      return true;
    } catch (error) {
      noteHostNetworkFailure(error);
      const httpError = typeof error?.status === 'number';
      if (httpError || (!sharedState.hostConnectivityLost && !sharedState.hostConnectivityPendingFailure)) {
        showRoomStatus(`Host command failed: ${error.message}`, true);
      }
      return false;
    }
  };

  sharedState.hostCommandQueue = sharedState.hostCommandQueue.then(send, send);
  return sharedState.hostCommandQueue;
}

export function beginHostHeartbeats() {
  clearInterval(sharedState.hostHeartbeat);
  if (typeof window !== 'undefined' && !sharedState.hostConnectivityListenersBound) {
    sharedState.hostConnectivityListenersBound = true;
    window.addEventListener('offline', () => {
      if (!sharedState.roomJoined || !sharedState.isRoomHost) return;
      loseHostConnectivity('offline');
    });
    window.addEventListener('online', () => {
      if (!sharedState.roomJoined || !sharedState.isRoomHost) return;
      beginHostConnectivityRecovery();
    });
  }
  sharedState.hostHeartbeat = setInterval(() => {
    if (!sharedState.roomJoined || !sharedState.isRoomHost || !sharedState.currentOriginalUrl) return;
    if (sharedState.hostConnectivityLost) {
      if (!sharedState.hostConnectivityRecovering) {
        // Keep retrying the wait command while the room is disconnected.
        void sendRoomCommand('wait', hostWaitCommandExtra());
      }
      return;
    }
    if (sharedState.hostWaitActive || sharedState.hostWaitSuppressCommands) return;
    const playing = !video.paused && !video.ended;
    const stalled = video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
    if (playing && stalled) {
      // Host is playing but buffer-starved; pause room immediately (missed waiting event / weak net).
      window.dispatchEvent(new CustomEvent('watchparty:host-stall-detected', {
        detail: { reason: 'buffer-starved', position: Number(video.currentTime) || 0 },
      }));
      return;
    }
    // If time is not advancing while "playing", treat as stall.
    const t = Number(video.currentTime) || 0;
    if (playing && sharedState.hostLastHeartbeatTime !== undefined && Math.abs(t - sharedState.hostLastHeartbeatTime) < 0.01) {
      window.dispatchEvent(new CustomEvent('watchparty:host-stall-detected', {
        detail: { reason: 'stuck', position: t },
      }));
      return;
    }
    sharedState.hostLastHeartbeatTime = t;
    sendRoomCommand('heartbeat', {
      position: t,
      playing,
      waiting: false,
    });
  }, 5000);
}
