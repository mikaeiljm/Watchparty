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
  video,
} from './dom.js';
import { state } from './state.js';
import { showRoomStatus, showStatus } from './ui.js';
import { identity, initIdentity, updateIdentityName } from './identity.js';
import { describeMediaError, loadVideoUrl } from './player.js';
import { applyRoomPlayback, sendRoomCommand } from './sync.js';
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
} from './room.js';
import { refreshRoomList, setJoinHandler } from './lobby.js';
import { initFullscreen } from './fullscreen.js';
import { initChat } from './chat.js';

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
  if (!video.paused) state.ignoredPauseEvents += 1;
  state.hlsFailureShown = false;
  video.addEventListener('loadedmetadata', () => {
    if (loadId !== state.videoLoadSequence || qualityId !== state.qualityLoadSequence) return;
    if (Number.isFinite(currentTime)) {
      state.ignoredSeekEvents += 1;
      video.currentTime = Math.min(currentTime, video.duration || currentTime);
    }
    if (wasPlaying) {
      state.ignoredPlayEvents += 1;
      video.play().catch(() => { state.ignoredPlayEvents = Math.max(0, state.ignoredPlayEvents - 1); });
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

createRoomButton.addEventListener('click', createRoom);
openExistingRoomButton.addEventListener('click', openExistingRoom);
refreshRoomsButton.addEventListener('click', refreshRoomList);
leaveRoomButton.addEventListener('click', leaveRoom);

const fullscreenResizeObserver = initFullscreen();
initChat();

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

copyRoomLinkButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(roomLink.value);
    showRoomStatus('Room link copied.');
  } catch {
    roomLink.focus();
    roomLink.select();
    showRoomStatus('Select and copy the room link.');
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
  if (state.isRoomHost && state.currentOriginalUrl) sendRoomCommand('play');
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
  if (state.isRoomHost && state.currentOriginalUrl && !video.ended) sendRoomCommand('pause');
});

video.addEventListener('seeked', () => {
  if (state.ignoredSeekEvents > 0) {
    state.ignoredSeekEvents -= 1;
    return;
  }
  if (state.roomJoined && !state.isRoomHost) {
    if (state.latestRoomState) applyRoomPlayback(state.latestRoomState);
    return;
  }
  if (state.isRoomHost && state.currentOriginalUrl) sendRoomCommand('seek');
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
  if (!document.hidden) refreshRoomList();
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
