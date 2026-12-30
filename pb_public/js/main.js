import {
  button,
  copyRoomLinkButton,
  createRoomButton,
  deleteRoomButton,
  form,
  guestMute,
  guestVolume,
  identityCancelButton,
  identityEditButton,
  identityEditor,
  identityName,
  identityNameInput,
  identitySaveButton,
  identityStatus,
  input,
  inviteBackButton,
  inviteJoinButton,
  joinRoomButton,
  leaveRoomButton,
  openExistingRoomButton,
  qualitySelector,
  refreshRoomsButton,
  roomLink,
  subtitleEntries,
  subtitleEntrySelect,
  subtitleEntryUse,
  subtitleFile,
  subtitleFileName,
  subtitleForm,
  subtitleInput,
  subtitleSaveButton,
  subtitleUploadButton,
  video,
} from './dom.js';
import { state } from './state.js';
import { showRoomStatus, showStatus } from './ui.js';
import { identity, initIdentity, updateIdentityName } from './identity.js';
import { describeMediaError, loadVideoUrl } from './player.js';
import { applyRoomPlayback, sendRoomCommand, setHostConnectivityController } from './sync.js';
import { initConnectionReporter } from './connection-report.js';
import { initSubtitles, showSubtitleStatus } from './subtitles.js';
import { decodeSubtitleBytes, validateSubtitleUrl, vttFromSubtitle } from './subtitle-format.js';
import { extractSubtitleZip } from './zip.js';

const HOST_WAIT_DELAY_MS = 1500;
const HOST_WAIT_RECOVERY_MS = 30000;

function isHostControllingRoom() {
  return state.roomJoined && state.isRoomHost && !!state.currentOriginalUrl;
}

function rememberHostStablePosition() {
  if (!isHostControllingRoom()) return;
  if (state.hostWaitActive) return;
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  if (video.seeking) return;
  const t = Number(video.currentTime);
  if (Number.isFinite(t) && t >= 0) state.hostLastStablePosition = t;
}

setInterval(rememberHostStablePosition, 500);

window.addEventListener('watchparty:host-stall-detected', (event) => {
  if (!isHostControllingRoom() || state.hostWaitActive) return;
  const reason = event?.detail?.reason || 'stall';
  const wasPlaying = !video.paused && !video.ended;
  if (!wasPlaying) return;
  if (!canEnterStallWait('stall')) return;
  void activateHostWait(reason, true, Number(event?.detail?.position) || (Number(video.currentTime) || 0));
});

function hostBufferedAheadSeconds() {
  const t = Number(video.currentTime);
  if (!Number.isFinite(t)) return 0;
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i++) {
    const start = ranges.start(i);
    const end = ranges.end(i);
    if (t >= start - 0.25 && t <= end + 0.25) {
      return Math.max(0, end - t);
    }
  }
  return 0;
}

function hostHasResumeBuffer() {
  if (video.ended) return true;
  const dur = Number(video.duration);
  const t = Number(video.currentTime) || 0;
  if (Number.isFinite(dur) && dur > 0 && dur - t <= 0.5) return true;
  return hostBufferedAheadSeconds() >= 5;
}

function hostReallyOutOfBuffer() {
  if (video.ended) return false;
  return hostBufferedAheadSeconds() < 0.75 || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
}

function canEnterStallWait(reason) {
  // Entering waiting should be immediate to avoid guests running ahead.
  // Hysteresis is applied on resume, not on pause.
  if (state.hostWaitActive) return true;
  return true;
}

function clearHostWaitTimers() {
  clearTimeout(state.hostWaitTimer);
  clearTimeout(state.hostWaitRecoveryTimer);
  state.hostWaitTimer = undefined;
  state.hostWaitRecoveryTimer = undefined;
}

function stopHostWaitState() {
  clearHostWaitTimers();
  state.hostWaitActive = false;
  state.hostWaitReason = '';
  state.hostWaitSuppressCommands = false;
}

function failHostWait() {
  if (!state.hostWaitActive) return;
  const position = Number(video.currentTime) || 0;
  clearHostWaitTimers();
  state.hostWaitActive = false;
  state.hostWaitReason = '';
  state.hostWaitSuppressCommands = false;
  state.hostWaitWasPlaying = false;
  if (!video.paused) {
    state.ignoredPauseEvents += 1;
    video.pause();
  }
  showStatus('Video could not recover while waiting for the host. Playback stays paused.', true);
  showRoomStatus('Video could not recover while waiting for the host. Playback stays paused.', true);
  // Keep room paused (not a reload-caused command; timeout is a real failure).
  void sendRoomCommand('pause', { position, playing: false, waiting: false });
}

function scheduleHostWaitRecoveryTimeout() {
  clearTimeout(state.hostWaitRecoveryTimer);
  state.hostWaitRecoveryTimer = setTimeout(() => {
    if (!state.hostWaitActive || !isHostControllingRoom()) return;
    // A disconnected host stays in the wait flow until connectivity returns.
    if (state.hostConnectivityLost) {
      scheduleHostWaitRecoveryTimeout();
      return;
    }
    // If still not ready, report error but keep paused/waiting.
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      failHostWait();
    }
  }, HOST_WAIT_RECOVERY_MS);
}

async function activateHostWait(reason, wasPlaying, positionOverride) {
  if (!isHostControllingRoom()) return;
  if (state.hostWaitActive) return;
  const pos = Number.isFinite(positionOverride)
    ? positionOverride
    : (Number.isFinite(state.hostLastStablePosition) ? state.hostLastStablePosition : (Number(video.currentTime) || 0));
  state.hostWaitActive = true;
  state.hostWaitReason = reason;
  state.hostWaitWasPlaying = !!wasPlaying;
  state.hostWaitSuppressCommands = true;
  // Pause local host playback immediately so host does not drift ahead while buffering.
  if (!video.paused) {
    state.ignoredPauseEvents += 1;
    video.pause();
  }
  scheduleHostWaitRecoveryTimeout();
  showRoomStatus('Waiting for the host...');
  await sendRoomCommand('wait', {
    position: Math.max(0, pos),
    waiting: true,
    waitingFor: { kind: 'host' },
  });
}

function scheduleHostWait(reason, wasPlaying) {
  if (!isHostControllingRoom() || state.hostWaitActive || state.hostWaitTimer) return;
  if (!canEnterStallWait(reason)) return;
  const shouldResume = !!wasPlaying;
  // Pause room immediately so guests don't continue for a few seconds.
  // (Still gated by canEnterStallWait() hysteresis to avoid resume loops.)
  void activateHostWait(reason, shouldResume);
}

async function resolveHostWait() {
  if (!state.hostWaitActive || !isHostControllingRoom()) {
    stopHostWaitState();
    return;
  }
  if (state.hostWaitResolving) return;
  state.hostWaitResolving = true;
  try {
    const shouldResume = !!state.hostWaitWasPlaying;
    const position = Number(video.currentTime) || 0;
    stopHostWaitState();

    // Resume only if room was playing before stall and host did not pause manually.
    if (shouldResume) {
      state.ignoredPlayEvents += 1;
      try {
        await video.play();
      } catch (error) {
        state.ignoredPlayEvents = Math.max(0, state.ignoredPlayEvents - 1);
        showStatus(`Playback could not resume automatically after recovery. Press Play. (${error.message})`, true);
        await sendRoomCommand('pause', { position, playing: false, waiting: false });
        return;
      }
      state.hostLastResumeAt = Date.now();
      await sendRoomCommand('play', { position: Number(video.currentTime) || position, playing: true, waiting: false });
    } else {
      if (!video.paused) {
        state.ignoredPauseEvents += 1;
        video.pause();
      }
      await sendRoomCommand('pause', { position, playing: false, waiting: false });
    }
  } finally {
    state.hostWaitResolving = false;
  }
}

setHostConnectivityController({
  enterWait({ position, wasPlaying }) {
    if (!isHostControllingRoom()) return;
    if (state.hostWaitActive) {
      state.hostWaitReason = 'connectivity';
      void sendRoomCommand('wait', { position, waiting: true, waitingFor: { kind: 'host' } });
    } else {
      void activateHostWait('connectivity', !!wasPlaying, position);
    }
    showRoomStatus('Connection lost. Waiting to reconnect...');
  },
  resume() {
    // Reuse the existing resume path, including buffer hysteresis.
    if (state.hostWaitActive && state.hostWaitWasPlaying && !hostHasResumeBuffer()) return Promise.resolve();
    return resolveHostWait();
  },
});
import {
  cancelRoomPreview,
  createRoom,
  deleteRoom,
  enterRoom,
  hasRoomJoinedMarker,
  leaveRoom,
  openExistingRoom,
  prepareRoomLink,
  restoreRoomEntryUi,
  sendRoomPresence,
} from './room.js';
import { refreshRoomList, setJoinHandler } from './lobby.js';
import { initFullscreen } from './fullscreen.js';
import { initChat } from './chat.js';
import { initPeoplePanel, updateOwnDisplayName, refreshPeople } from './people.js';
import { initStallReporter } from './stall-report.js';

video.addEventListener('loadedmetadata', () => {
  if (!state.preloadedRoomState || state.roomJoined) return;
  joinRoomButton.disabled = false;
});

video.addEventListener('error', () => {
  if (state.hlsFailureShown || !state.activeMedia || state.activeMedia.loadId !== state.videoLoadSequence) return;
  if (state.activeMedia.extension === 'mkv') {
    showStatus(`MKV playback failed. Your browser or operating system may not support this format or codec. Media error: ${describeMediaError()}`, true);
    return;
  }
  showStatus(`Playback failed. ${describeMediaError()} The browser may block this stream because of CORS or referrer restrictions; no proxy is used.`, true);
});

qualitySelector.addEventListener('change', () => {
  if (state.hls) {
    if (isHostControllingRoom()) {
      const wasPlaying = !video.paused && !video.ended;
      // Host quality switch: pause room and wait for recovery; suppress reload-caused commands.
      state.hostWaitSuppressCommands = true;
      if (!state.hostWaitActive) {
        void activateHostWait('quality', wasPlaying, Number(video.currentTime) || 0);
      } else {
        state.hostWaitReason = 'quality';
      }
    }
    state.hls.currentLevel = Number(qualitySelector.value);
    return;
  }

  if (state.activeMedia?.kind !== 'file') return;
  const selected = state.activeMedia.qualities?.[Number(qualitySelector.value)];
  if (!selected) return;

  const currentTime = video.currentTime;
  const wasPlaying = !video.paused && !video.ended;
  const extension = state.activeMedia.extension;
  const qualities = state.activeMedia.qualities;
  const loadId = state.activeMedia.loadId;
  const qualityId = ++state.qualityLoadSequence;

  if (isHostControllingRoom()) {
    state.hostWaitSuppressCommands = true;
    if (!state.hostWaitActive) {
      void activateHostWait('quality', wasPlaying, Number(video.currentTime) || 0);
    } else {
      state.hostWaitReason = 'quality';
      // keep original wasPlaying decision
    }
  }

  if (!video.paused) state.ignoredPauseEvents += 1;
  state.hlsFailureShown = false;
  video.addEventListener('loadedmetadata', () => {
    if (loadId !== state.videoLoadSequence || qualityId !== state.qualityLoadSequence) return;
    if (Number.isFinite(currentTime)) {
      state.ignoredSeekEvents += 1;
      video.currentTime = Math.min(currentTime, video.duration || currentTime);
    }
    const resumeAfterQuality = () => {
      if (isHostControllingRoom() && state.hostWaitActive) {
        void resolveHostWait();
        return;
      }
      if (wasPlaying) {
        state.ignoredPlayEvents += 1;
        video.play().catch(() => { state.ignoredPlayEvents = Math.max(0, state.ignoredPlayEvents - 1); });
      }
    };
    if (isHostControllingRoom() && state.hostWaitActive) {
      // Wait for actual readiness before resuming room.
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) resumeAfterQuality();
      else video.addEventListener('canplay', resumeAfterQuality, { once: true });
    } else {
      resumeAfterQuality();
    }
  }, { once: true });
  video.src = selected.url;
  video.load();
  state.activeMedia = { kind: 'file', extension, qualities, url: selected.url, loadId };
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  button.disabled = true;
  const originalUrl = input.value.trim();
  const loadPromise = loadVideoUrl(originalUrl);
  const loadId = state.videoLoadSequence;
  try {
    const loadedId = await loadPromise;
    if (loadedId !== loadId || loadId !== state.videoLoadSequence) return;
    if (state.isRoomHost) {
      await sendRoomCommand('setVideo', {
        originalVideoUrl: originalUrl,
        position: Number(video.currentTime) || 0,
        playing: !video.paused && !video.ended,
      });
    }
  } catch (error) {
    if (loadId === state.videoLoadSequence) showStatus(error.message || 'Unable to load this video.', true);
  } finally {
    if (loadId === state.videoLoadSequence) button.disabled = false;
  }
});

subtitleForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  let subtitleUrl;
  try {
    subtitleUrl = validateSubtitleUrl(subtitleInput.value, window.location.protocol);
  } catch (error) {
    showSubtitleStatus(error.message);
    return;
  }
  subtitleSaveButton.disabled = true;
  try {
    const ok = await sendRoomCommand('setSubtitle', { subtitleUrl });
    if (ok !== true) return;
    showSubtitleStatus(subtitleUrl ? 'Subtitle URL updated.' : 'Subtitles cleared.', false);
  } finally {
    subtitleSaveButton.disabled = false;
  }
});

let pendingZipEntries = [];

function clearSubtitleUploadUi() {
  pendingZipEntries = [];
  subtitleFile.value = '';
  subtitleFileName.textContent = '';
  subtitleEntries.hidden = true;
  subtitleEntrySelect.replaceChildren();
}

function subtitleExtension(name) {
  return String(name || '').toLowerCase().match(/\.(srt|vtt)$/)?.[1] || '';
}

async function uploadSubtitleEntry(name, bytes) {
  const extension = subtitleExtension(name);
  if (!extension) {
    showSubtitleStatus('Choose an .srt or .vtt file.');
    return;
  }
  if (bytes.byteLength > 2 * 1024 * 1024) {
    showSubtitleStatus('Subtitle files must be 2 MB or smaller.');
    return;
  }
  const { text } = decodeSubtitleBytes(bytes);
  let vtt;
  try {
    vtt = vttFromSubtitle(text, extension);
  } catch (error) {
    showSubtitleStatus(error.message);
    return;
  }
  subtitleUploadButton.disabled = true;
  try {
    const ok = await sendRoomCommand('setUploadedSubtitle', { subtitleVtt: vtt });
    if (ok !== true) return;
    showSubtitleStatus('Subtitles uploaded.', false);
  } finally {
    subtitleUploadButton.disabled = false;
  }
}

subtitleUploadButton.addEventListener('click', () => subtitleFile.click());

subtitleFile.addEventListener('change', async () => {
  const file = subtitleFile.files?.[0];
  if (!file) return;
  clearSubtitleUploadUi();
  const name = file.name || '';
  const lower = name.toLowerCase();
  if (lower.endsWith('.rar')) {
    showSubtitleStatus('RAR archives are not supported. Upload an .srt, .vtt, or .zip file.');
    return;
  }
  if (lower.endsWith('.zip')) {
    if (file.size > 5 * 1024 * 1024) {
      showSubtitleStatus('ZIP files must be 5 MB or smaller.');
      return;
    }
    try {
      const entries = await extractSubtitleZip(new Uint8Array(await file.arrayBuffer()));
      pendingZipEntries = entries;
      subtitleFileName.textContent = `${name} (${entries.length} subtitle file${entries.length === 1 ? '' : 's'})`;
      subtitleEntrySelect.replaceChildren();
      for (const entry of entries) {
        const option = document.createElement('option');
        option.value = entry.name;
        option.textContent = entry.name;
        subtitleEntrySelect.append(option);
      }
      subtitleEntries.hidden = false;
      showSubtitleStatus('', false);
    } catch (error) {
      showSubtitleStatus(error.message || 'Could not read this ZIP archive.');
    }
    return;
  }
  if (!/\.(srt|vtt)$/i.test(name)) {
    showSubtitleStatus('Choose an .srt, .vtt, or .zip file (RAR is not supported).');
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    showSubtitleStatus('Subtitle files must be 2 MB or smaller.');
    return;
  }
  await uploadSubtitleEntry(name, new Uint8Array(await file.arrayBuffer()));
});

subtitleEntryUse.addEventListener('click', async () => {
  const entry = pendingZipEntries.find((item) => item.name === subtitleEntrySelect.value);
  if (!entry) {
    showSubtitleStatus('Choose a subtitle file from the ZIP.');
    return;
  }
  await uploadSubtitleEntry(entry.name, entry.bytes);
});

createRoomButton.addEventListener('click', createRoom);
openExistingRoomButton.addEventListener('click', openExistingRoom);
refreshRoomsButton.addEventListener('click', refreshRoomList);
leaveRoomButton.addEventListener('click', leaveRoom);

const fullscreenResizeObserver = initFullscreen();
initChat();
initPeoplePanel();
initStallReporter();
initConnectionReporter();
initSubtitles();

deleteRoomButton.addEventListener('click', deleteRoom);
function joinPendingRoom() {
  const id = state.pendingRoomId;
  if (!id) return;
  // Start playback in the click gesture when the preview is already playing.
  // This gives browsers the user activation needed for audible playback.
  if (state.preloadedRoomState?.playing && video.readyState >= HTMLMediaElement.HAVE_METADATA) {
    video.play().catch(() => {});
  }
  enterRoom(id);
}
joinRoomButton.addEventListener('click', joinPendingRoom);
inviteJoinButton.addEventListener('click', joinPendingRoom);
inviteBackButton.addEventListener('click', cancelRoomPreview);

async function copyRoomLink() {
  const link = roomLink.value.trim();
  if (!link) {
    showRoomStatus('There is no room link to copy.', true);
    return;
  }

  // 1) Modern clipboard (HTTPS/secure contexts)
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(link);
      showRoomStatus('Link copied');
      return;
    }
  } catch {
    // fall through
  }

  // 2) Legacy execCommand fallback (works on plain HTTP in many browsers)
  try {
    roomLink.focus({ preventScroll: true });
    roomLink.select();
    roomLink.setSelectionRange?.(0, link.length);
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
    if (ok) {
      showRoomStatus('Link copied');
      return;
    }
  } catch {
    // fall through
  }

  // 3) Mobile share sheet fallback
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Watch Party', url: link });
      showRoomStatus('Link shared.');
      return;
    }
  } catch (error) {
    // User cancel/unsupported share is not a copy success; show manual hint below.
    if (error?.name === 'AbortError') {
      roomLink.focus({ preventScroll: true });
      roomLink.select();
      roomLink.setSelectionRange?.(0, link.length);
      showRoomStatus('Press and hold to copy the link');
      return;
    }
  }

  roomLink.focus({ preventScroll: true });
  roomLink.select();
  roomLink.setSelectionRange?.(0, link.length);
  showRoomStatus('Press and hold to copy the link');
}

copyRoomLinkButton.addEventListener('click', copyRoomLink);

function maybeResolveHostWait() {
  if (!state.hostWaitActive || !isHostControllingRoom()) return;
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  // Hysteresis: after a stall, only resume when enough buffer is available (or end reached).
  if (!hostHasResumeBuffer()) return;
  // If we need to resume but playback hasn't restarted yet, resolveHostWait() will call play().
  void resolveHostWait();
}

video.addEventListener('playing', () => {
  maybeResolveHostWait();
});

video.addEventListener('canplay', () => {
  maybeResolveHostWait();
});

video.addEventListener('canplaythrough', () => {
  maybeResolveHostWait();
});

video.addEventListener('waiting', () => {
  if (!isHostControllingRoom()) return; // guest stall must not affect others
  const wasPlaying = state.hostWaitActive ? state.hostWaitWasPlaying : (!video.paused && !video.ended) || state.hostSeeking;
  scheduleHostWait(state.hostSeeking ? 'seek-buffer' : 'stall', wasPlaying);
});

video.addEventListener('stalled', () => {
  if (!isHostControllingRoom()) return;
  const wasPlaying = state.hostWaitActive ? state.hostWaitWasPlaying : (!video.paused && !video.ended) || state.hostSeeking;
  scheduleHostWait(state.hostSeeking ? 'seek-buffer' : 'stall', wasPlaying);
});

video.addEventListener('seeking', () => {
  if (!isHostControllingRoom()) return;
  if (state.ignoredSeekEvents > 0) return; // programmatic sync seek, not user action
  if (state.hostGuestWaitActive) {
    // Block host seek while waiting for a guest; sync will snap back.
    state.hostSeeking = false;
    return;
  }
  const seekFrom = Number.isFinite(state.hostLastStablePosition) ? state.hostLastStablePosition : (Number(video.currentTime) || 0);
  state.hostSeeking = true;
  clearTimeout(state.hostWaitTimer);
  state.hostWaitTimer = undefined;
  // Pause room immediately at the host's last stable position so guests don't jump ahead.
  if (!state.hostWaitActive && !video.paused && !video.ended) {
    void activateHostWait('seek', true, seekFrom);
  }
});

video.addEventListener('play', () => {
  if (state.ignoredPlayEvents > 0) {
    state.ignoredPlayEvents -= 1;
    return;
  }
  if (state.roomJoined && !state.isRoomHost) {
    state.ignoredPauseEvents += 1;
    video.pause();
    if (state.latestRoomState) applyRoomPlayback(state.latestRoomState);
    return;
  }
  if (state.isRoomHost && state.currentOriginalUrl) {
    if (state.hostWaitActive) {
      // Manual play during wait means host wants to resume after recovery attempt.
      state.hostWaitWasPlaying = true;
      return;
    }
    if (state.hostGuestWaitActive) {
      // Server is waiting for a guest; keep host paused locally.
      state.hostManualPausedDuringGuestWait = false;
      state.ignoredPauseEvents += 1;
      video.pause();
      return;
    }
    sendRoomCommand('play');
  }
});

video.addEventListener('pause', () => {
  if (state.ignoredPauseEvents > 0) {
    state.ignoredPauseEvents -= 1;
    return;
  }
  if (state.roomJoined && !state.isRoomHost && !video.ended) {
    if (state.latestRoomState) applyRoomPlayback(state.latestRoomState);
    return;
  }
  if (state.isRoomHost && state.currentOriginalUrl && !video.ended) {
    if (state.hostWaitActive) {
      // Manual pause during wait: remember to stay paused after recovery.
      // Ignore browser/buffering pauses when media is actually starved.
      if (hostReallyOutOfBuffer()) return;
      state.hostWaitWasPlaying = false;
      return;
    }
    if (state.hostGuestWaitActive) {
      // Manual pause while room is waiting for a guest: stay paused after release.
      if (hostReallyOutOfBuffer()) return;
      state.hostManualPausedDuringGuestWait = true;
      // Do not send pause command (would clear guest wait on server).
      return;
    }
    sendRoomCommand('pause');
  }
});

video.addEventListener('seeked', () => {
  const wasSeeking = state.hostSeeking;
  state.hostSeeking = false;
  if (state.ignoredSeekEvents > 0) {
    state.ignoredSeekEvents -= 1;
    if (!isHostControllingRoom()) {
      if (state.latestRoomState) applyRoomPlayback(state.latestRoomState);
    }
    return;
  }
  if (state.roomJoined && !state.isRoomHost) {
    if (state.latestRoomState) applyRoomPlayback(state.latestRoomState);
    return;
  }
  if (state.isRoomHost && state.currentOriginalUrl) {
    const position = Number(video.currentTime) || 0;
    if (state.hostWaitActive) {
      // Keep room waiting at the new seek position. Do not resume until media is ready.
      sendRoomCommand('wait', { position, waiting: true, waitingFor: { kind: 'host' } });
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        maybeResolveHostWait();
      }
      return;
    }
    if (state.hostGuestWaitActive) {
      // Block host seeks while room is waiting for a guest; snap back to room position.
      if (state.latestRoomState) applyRoomPlayback(state.latestRoomState);
      return;
    }
    // Seek completed but media may still be buffering on slow connection.
    const ready = video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
    if (!ready) {
      void activateHostWait('seek-buffer', true);
      return;
    }
    sendRoomCommand('seek', { position });
  }
});

guestVolume.addEventListener('input', () => {
  video.volume = Number(guestVolume.value);
  video.muted = video.volume === 0;
  guestMute.textContent = video.muted ? 'Unmute' : 'Mute';
});

guestMute.addEventListener('click', () => {
  video.muted = !video.muted;
  guestMute.textContent = video.muted ? 'Unmute' : 'Mute';
});

window.addEventListener('pagehide', () => {
  if (!state.roomJoined || !state.isRoomHost || !state.roomHostToken || !state.currentOriginalUrl) return;
  const command = {
    action: 'pause',
    hostToken: state.roomHostToken,
    position: Number(video.currentTime) || 0,
  };
  try {
    fetch(`/api/watchparty/rooms/${encodeURIComponent(state.roomId)}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // The page is unloading; there is nothing else to do if the request cannot start.
  }
});

window.addEventListener('beforeunload', () => {
  if (state.roomEventSource) state.roomEventSource.close();
  clearInterval(state.hostHeartbeat);
  clearInterval(state.roomPresenceHeartbeat);
  clearInterval(state.roomListRefreshTimer);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  refreshRoomList();
  // Phone lock/app-switch: send presence immediately so chat/people recover at once.
  if (state.roomJoined && state.roomId && !state.isRoomHost) {
    sendRoomPresence();
  }
});

function renderIdentity() {
  identityName.textContent = identity.displayName || 'Guest';
}

function showIdentityStatus(message, isError = false) {
  identityStatus.textContent = message;
  identityStatus.classList.toggle('error', isError);
}

function openIdentityEditor() {
  identityEditor.hidden = false;
  identityNameInput.value = identity.isDefault ? '' : identity.displayName;
  showIdentityStatus('');
  identityNameInput.focus();
}

function closeIdentityEditor() {
  identityEditor.hidden = true;
  showIdentityStatus('');
}

identityEditButton.addEventListener('click', () => {
  if (identityEditor.hidden) openIdentityEditor();
  else closeIdentityEditor();
});

identityCancelButton.addEventListener('click', closeIdentityEditor);

identitySaveButton.addEventListener('click', async () => {
  identitySaveButton.disabled = true;
  showIdentityStatus('Saving...');
  try {
    await updateIdentityName(identityNameInput.value);
    renderIdentity();
    updateOwnDisplayName(identity.displayName);
    if (state.roomJoined && state.roomId) void refreshPeople(state.roomId);
    showIdentityStatus('Name saved.');
    closeIdentityEditor();
  } catch (error) {
    showIdentityStatus(error.message || 'Could not save your name.', true);
  } finally {
    identitySaveButton.disabled = false;
  }
});

identityNameInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    identitySaveButton.click();
  } else if (event.key === 'Escape') {
    closeIdentityEditor();
  }
});

async function bootIdentity() {
  try {
    await initIdentity();
    renderIdentity();
  } catch (error) {
    identityName.textContent = 'Guest';
    showIdentityStatus('Could not load your guest identity. Refresh to try again.', true);
    identityEditor.hidden = false;
  }
}

setJoinHandler(enterRoom);
refreshRoomList();
state.roomListRefreshTimer = setInterval(refreshRoomList, 15000);
bootIdentity();

const requestedRoomId = new URLSearchParams(window.location.search).get('room');
if (requestedRoomId) {
  if (/^[a-z0-9]{15}$/i.test(requestedRoomId)) {
    if (hasRoomJoinedMarker(requestedRoomId)) enterRoom(requestedRoomId);
    else prepareRoomLink(requestedRoomId);
  } else {
    restoreRoomEntryUi('', '', false);
  }
}
