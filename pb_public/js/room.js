import {
  createRoomButton,
  deleteRoomButton,
  form,
  identityEditor,
  input,
  inviteJoinButton,
  invitePanel,
  inviteRoomName,
  joinRoomButton,
  lobbyHome,
  openExistingRoomButton,
  privateRoomRadio,
  roomLimitAction,
  roomLink,
  roomNameInput,
  roomShare,
  roomTypeBadge,
  video,
} from './dom.js';
import { state } from './state.js';
import { requestJson, fetchRoomState } from './api.js';
import { showStatus, showRoomStatus, updatePlayerPermissions } from './ui.js';
import { clearPlayer, loadVideoUrl, waitForVideoMetadata } from './player.js';
import { identity } from './identity.js';
import {
  applyRoomState,
  beginHostHeartbeats,
  clearStaleHostStateGuard,
  refreshRoomState,
  resetHostConnectivity,
  sendRoomCommand,
} from './sync.js';
import { refreshRoomList } from './lobby.js';
import { handleChatRealtimeEvent, loadChatHistory, resetChatUi } from './chat.js';
import { handlePeopleSystemEvent, refreshPeople, resetPeopleUi } from './people.js';
import { resetStallReporter } from './stall-report.js';
import { resetSubtitles } from './subtitles.js';

let fallbackRoomOwnerId = '';

function getRoomOwnerId() {
  if (fallbackRoomOwnerId) return fallbackRoomOwnerId;

  let ownerId = '';
  try {
    ownerId = localStorage.getItem('watch-party-owner-id') || '';
  } catch {
    // Generate an in-memory identifier when storage is unavailable.
  }
  if (/^[a-f0-9]{32}$/i.test(ownerId)) {
    fallbackRoomOwnerId = ownerId;
    return ownerId;
  }

  const bytes = new Uint8Array(16);
  if (window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  ownerId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  fallbackRoomOwnerId = ownerId;
  try {
    localStorage.setItem('watch-party-owner-id', ownerId);
  } catch {
    // The identifier remains valid for this page session.
  }
  return ownerId;
}

function hideExistingRoomAction() {
  roomLimitAction.hidden = true;
  delete openExistingRoomButton.dataset.roomId;
}

function showExistingRoomAction(roomId) {
  openExistingRoomButton.dataset.roomId = roomId;
  roomLimitAction.hidden = false;
}

export function getRoomParticipantId() {
  let participantId = '';
  try {
    participantId = sessionStorage.getItem('watch-party-participant-id') || '';
  } catch {
    // Generate an in-memory identifier when storage is unavailable.
  }
  if (/^[a-f0-9]{32}$/i.test(participantId)) return participantId;

  const bytes = new Uint8Array(16);
  if (window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  participantId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  try {
    sessionStorage.setItem('watch-party-participant-id', participantId);
  } catch {
    // The identifier remains valid for this page session.
  }
  return participantId;
}

export async function sendRoomPresence() {
  if (!state.roomJoined || !state.roomId) return;
  try {
    const body = { participantId: getRoomParticipantId() };
    if (identity.guestToken) body.guestToken = identity.guestToken;
    await requestJson(`/api/watchparty/rooms/${encodeURIComponent(state.roomId)}/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    // A missed presence heartbeat expires naturally and does not affect room playback.
  }
}

function startRoomPresence() {
  clearInterval(state.roomPresenceHeartbeat);
  sendRoomPresence();
  state.roomPresenceHeartbeat = setInterval(sendRoomPresence, 10000);
}

function roomJoinedStorageKey(id) {
  return `watch-party-joined:${id}`;
}

function setRoomJoinedMarker(id, joined) {
  try {
    if (joined) sessionStorage.setItem(roomJoinedStorageKey(id), '1');
    else sessionStorage.removeItem(roomJoinedStorageKey(id));
  } catch {
    // The room URL still works when sessionStorage is unavailable.
  }
}

export function hasRoomJoinedMarker(id) {
  try {
    return sessionStorage.getItem(roomJoinedStorageKey(id)) === '1';
  } catch {
    return false;
  }
}

function updateRoomUrl(id = '') {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set('room', id);
  else url.searchParams.delete('room');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

function showInviteScreen(roomState) {
  if (identityEditor) identityEditor.hidden = true;
  lobbyHome.hidden = true;
  invitePanel.hidden = false;
  const roomName = typeof roomState?.roomName === 'string' ? roomState.roomName.trim() : '';
  inviteRoomName.textContent = roomName;
  inviteRoomName.hidden = !roomName;
}

function hideInviteScreen() {
  invitePanel.hidden = true;
  inviteJoinButton.disabled = true;
  inviteJoinButton.textContent = 'Join room';
  inviteRoomName.textContent = '';
  inviteRoomName.hidden = true;
}

function showLobbyHome() {
  hideInviteScreen();
  lobbyHome.hidden = false;
}

export function finishRoomExit(id, message) {
  state.videoLoadSequence += 1;
  state.qualityLoadSequence += 1;
  clearPlayer();
  state.currentOriginalUrl = '';
  input.value = '';
  state.preloadedRoomState = undefined;
  state.pendingRoomVideoLoadId = 0;
  state.pendingRoomVideoUrl = '';
  state.pendingRoomVideoState = null;
  showStatus('Enter a video URL to get started.');

  clearInterval(state.hostHeartbeat);
  state.hostHeartbeat = undefined;
  clearInterval(state.roomPresenceHeartbeat);
  state.roomPresenceHeartbeat = undefined;
  clearStaleHostStateGuard();
  resetHostConnectivity();
  if (state.roomEventSource) {
    state.roomEventSource.close();
    state.roomEventSource = undefined;
  }

  setRoomJoinedMarker(id, false);
  state.roomJoined = false;
  state.roomEntryInProgress = false;
  state.roomId = '';
  state.roomTopic = '';
  state.roomHostToken = '';
  state.isRoomHost = false;
  state.latestRoomState = null;
  state.pendingRoomId = '';
  createRoomButton.hidden = false;
  createRoomButton.disabled = false;
  joinRoomButton.hidden = true;
  joinRoomButton.disabled = true;
  roomShare.hidden = true;
  hideExistingRoomAction();
  form.hidden = false;
  showLobbyHome();
  updatePlayerPermissions();
  updateRoomUrl();
  showRoomStatus(message);
  resetChatUi();
  resetPeopleUi();
  resetSubtitles();
  refreshRoomList();
}

export async function leaveRoom() {
  if (!state.roomJoined) return;
  const leavingRoomId = state.roomId;
  const hostLeaving = state.isRoomHost;
  clearInterval(state.roomPresenceHeartbeat);
  state.roomPresenceHeartbeat = undefined;
  let message = 'You left the room.';
  if (hostLeaving && state.currentOriginalUrl) await sendRoomCommand('pause');
  try {
    await requestJson(`/api/watchparty/rooms/${encodeURIComponent(leavingRoomId)}/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ participantId: getRoomParticipantId() }),
    });
  } catch {
    message = 'You left the room. Your presence will expire shortly.';
  }
  finishRoomExit(leavingRoomId, message);
}

export async function deleteRoom() {
  if (!state.roomJoined || !state.isRoomHost || !window.confirm('Delete this room and remove all participants? This cannot be undone.')) return;
  const deletingRoomId = state.roomId;
  const deletingHostToken = state.roomHostToken;
  deleteRoomButton.disabled = true;
  try {
    await requestJson(`/api/watchparty/rooms/${encodeURIComponent(deletingRoomId)}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostToken: deletingHostToken }),
    });
    try { localStorage.removeItem(`watch-party-host:${deletingRoomId}`); } catch { /* The in-memory host session is cleared below. */ }
    finishRoomExit(deletingRoomId, 'The room was deleted.');
  } catch (error) {
    showRoomStatus(`Could not delete the room: ${error.message}`, true);
  } finally {
    deleteRoomButton.disabled = false;
  }
}

function updateRoomTypeBadge(isPrivate) {
  if (typeof isPrivate !== 'boolean') {
    roomTypeBadge.hidden = true;
    roomTypeBadge.textContent = '';
    roomTypeBadge.classList.remove('private');
    return;
  }
  roomTypeBadge.textContent = isPrivate ? 'Private room' : 'Public room';
  roomTypeBadge.classList.toggle('private', isPrivate);
  roomTypeBadge.hidden = false;
}

export function setRoomShareLink(id, isPrivate) {
  roomLink.value = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(id)}`;
  roomShare.hidden = false;
  updateRoomTypeBadge(isPrivate);
}

export function restoreRoomEntryUi(id, reason, canRetry) {
  resetSubtitles();
  state.roomJoined = false;
  state.roomId = '';
  state.roomTopic = '';
  state.roomHostToken = '';
  state.isRoomHost = false;
  state.latestRoomState = null;
  clearTimeout(state.hostWaitTimer);
  clearTimeout(state.hostWaitRecoveryTimer);
  state.hostWaitTimer = undefined;
  state.hostWaitRecoveryTimer = undefined;
  state.hostWaitActive = false;
  state.hostWaitReason = '';
  state.hostWaitSuppressCommands = false;
  state.hostWaitWasPlaying = false;
  state.hostSeeking = false;
  updatePlayerPermissions();
  state.pendingRoomId = canRetry ? id : '';
  clearInterval(state.hostHeartbeat);
  state.hostHeartbeat = undefined;
  clearInterval(state.roomPresenceHeartbeat);
  state.roomPresenceHeartbeat = undefined;
  clearStaleHostStateGuard();
  resetHostConnectivity();
  if (state.roomEventSource) {
    state.roomEventSource.close();
    state.roomEventSource = undefined;
  }

  createRoomButton.hidden = false;
  createRoomButton.disabled = false;
  joinRoomButton.hidden = !canRetry;
  joinRoomButton.disabled = false;
  joinRoomButton.textContent = canRetry ? 'Retry joining room' : 'Join room';
  form.hidden = false;
  roomShare.hidden = true;
  hideExistingRoomAction();
  showLobbyHome();
  if (!canRetry) updateRoomUrl();
  refreshRoomList();

  if (canRetry) {
    showRoomStatus(`Could not join the room (${reason}). Try again or create a new room from the lobby.`, true);
  } else {
    showRoomStatus('This room link is not valid. Check the link or create a new room from the lobby.', true);
  }
}

async function updateRealtimeSubscriptions(clientId) {
  const response = await fetch('/api/realtime', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId, subscriptions: [state.roomTopic] }),
  });
  if (!response.ok) {
    let error = {};
    try { error = await response.json(); } catch { /* PocketBase may return an empty response. */ }
    throw new Error(error.message || `Realtime subscription failed with HTTP ${response.status}.`);
  }
}

function startRoomRealtime() {
  if (state.roomEventSource) state.roomEventSource.close();
  state.roomEventSource = new EventSource('/api/realtime');
  state.roomEventSource.addEventListener('PB_CONNECT', async (event) => {
    try {
      const connection = JSON.parse(event.data);
      await updateRealtimeSubscriptions(connection.clientId);
      await refreshRoomState();
      await refreshPeople(state.roomId);
      showRoomStatus(state.isRoomHost ? 'You are the host. Share the link to invite guests.' : 'Connected to the room.');
    } catch (error) {
      showRoomStatus(`Room reconnect failed: ${error.message}`, true);
    }
  });
  state.roomEventSource.addEventListener(state.roomTopic, (event) => {
    if (!state.roomJoined) return;
    try {
      const payload = JSON.parse(event.data);
      if (payload.type === 'chat' || payload.type === 'system') {
        if (payload.roomId !== state.roomId) return;
        handleChatRealtimeEvent(payload);
        if (payload.type === 'system') handlePeopleSystemEvent(payload);
        return;
      }
      if (payload.deleted && payload.roomId === state.roomId) {
        if (state.isRoomHost) return;
        finishRoomExit(payload.roomId, 'The host deleted this room.');
        return;
      }
      const isGuestWaitState = payload && payload.waiting === true && payload.waitingFor && payload.waitingFor.kind === 'guest';
      const hostWasGuestWaiting = state.hostGuestWaitActive === true;
      if (state.isRoomHost && !isGuestWaitState && !hostWasGuestWaiting) return;
      applyRoomState(payload, Date.now(), Date.now()).catch((error) => {
        showRoomStatus(`Could not apply a room update: ${error.message}`, true);
      });
    } catch (error) {
      showRoomStatus(`Invalid room update: ${error.message}`, true);
    }
  });
  state.roomEventSource.onerror = () => {
    showRoomStatus('Room connection interrupted. Reconnecting…');
  };
}

export async function enterRoom(id, token = '', isPrivate) {
  if (state.roomEntryInProgress || state.roomJoined) return;
  if (!/^[a-z0-9]{15}$/i.test(id)) {
    restoreRoomEntryUi('', '', false);
    return;
  }

  hideInviteScreen();
  state.roomEntryInProgress = true;
  hideExistingRoomAction();
  updateRoomUrl(id);
  state.pendingRoomId = id;
  joinRoomButton.disabled = true;
  joinRoomButton.textContent = 'Joining the room…';
  showRoomStatus('Loading room state…');

  state.roomId = id;
  state.roomTopic = `watchparty-room-${id}`;
  try {
    state.roomHostToken = token || localStorage.getItem(`watch-party-host:${id}`) || '';
  } catch {
    state.roomHostToken = token;
  }
  state.isRoomHost = Boolean(state.roomHostToken);
  state.roomJoined = true;
  updatePlayerPermissions();
  state.latestRoomTimestamp = 0;
  createRoomButton.hidden = true;
  joinRoomButton.hidden = true;
  setRoomShareLink(id, isPrivate);

  try {
    await refreshRoomState();
    if (state.latestRoomState && typeof state.latestRoomState.isPrivate === 'boolean') {
      setRoomShareLink(id, state.latestRoomState.isPrivate);
    }
    startRoomRealtime();
    startRoomPresence();
    await Promise.all([loadChatHistory(id), refreshPeople(id)]);
    setRoomJoinedMarker(id, true);
    if (state.isRoomHost) beginHostHeartbeats();
    else showRoomStatus('Connected as a guest. Playback is controlled by the host.');
  } catch (error) {
    restoreRoomEntryUi(id, error.message, true);
  } finally {
    state.roomEntryInProgress = false;
    updatePlayerPermissions();
  }
}

export async function createRoom() {
  createRoomButton.disabled = true;
  hideExistingRoomAction();
  showRoomStatus('Creating a room…');
  try {
    const createBody = {
      roomName: roomNameInput.value.trim(),
      ownerId: getRoomOwnerId(),
      isPrivate: privateRoomRadio.checked,
    };
    if (identity.guestToken) createBody.guestToken = identity.guestToken;
    const created = await requestJson('/api/watchparty/rooms/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody),
    });
    const storageKey = `watch-party-host:${created.roomId}`;
    state.roomHostToken = created.hostToken;
    try {
      localStorage.setItem(storageKey, state.roomHostToken);
    } catch {
      showRoomStatus('Room created, but localStorage is unavailable. Keep this page open to retain host access.', true);
    }
    setRoomShareLink(created.roomId, created.isPrivate === true);
    await enterRoom(created.roomId, state.roomHostToken, created.isPrivate === true);
    if (state.currentOriginalUrl) {
      await sendRoomCommand('setVideo', {
        originalVideoUrl: state.currentOriginalUrl,
        position: Number(video.currentTime) || 0,
        playing: !video.paused && !video.ended,
      });
    }
    refreshRoomList();
  } catch (error) {
    if (error.status === 409 && error.data?.roomId) {
      showExistingRoomAction(error.data.roomId);
      showRoomStatus('You already have an active room. Select "Open existing room" to join it.', true);
    } else if (error.status === 429) {
      showRoomStatus('Too many active rooms from this network. Try again later.', true);
    } else {
      showRoomStatus(`Could not create a room: ${error.message}`, true);
    }
  } finally {
    createRoomButton.disabled = false;
  }
}

export function openExistingRoom() {
  const roomId = openExistingRoomButton.dataset.roomId || '';
  if (!/^[a-z0-9]{15}$/i.test(roomId)) return;
  hideExistingRoomAction();
  enterRoom(roomId);
}

export async function prepareRoomLink(id) {
  state.pendingRoomId = id;
  state.preloadedRoomState = undefined;
  hideExistingRoomAction();
  showInviteScreen();
  inviteJoinButton.disabled = true;
  form.hidden = true;
  roomShare.hidden = true;
  showRoomStatus('Loading room…');

  let received;
  try {
    received = await fetchRoomState(id);
  } catch (error) {
    if (state.pendingRoomId !== id || state.roomJoined) return;
    if (error.status === 404) {
      restoreRoomEntryUi(id, error.message, false);
    } else {
      showRoomStatus(`Could not load the room: ${error.message}`, true);
      inviteJoinButton.disabled = false;
    }
    return;
  }

  if (state.pendingRoomId !== id || state.roomJoined) return;
  state.preloadedRoomState = received.state;
  showInviteScreen(received.state);
  // An invite link must work even when the preview media is slow or unavailable.
  // Enable joining as soon as the room state is known and warm up the player in
  // the background, rather than waiting for video metadata before allowing entry.
  inviteJoinButton.disabled = false;
  showRoomStatus('');

  const previewUrl = state.preloadedRoomState.originalVideoUrl;
  if (previewUrl) warmUpRoomPreview(id, previewUrl);
}

export function cancelRoomPreview() {
  finishRoomExit(state.pendingRoomId, 'Select a room or create a new one.');
}

function warmUpRoomPreview(id, originalVideoUrl) {
  const loadPromise = loadVideoUrl(originalVideoUrl);
  loadPromise.then(async (loadId) => {
    if (loadId === null || state.roomJoined || state.pendingRoomId !== id) return;
    try {
      await waitForVideoMetadata();
    } catch (error) {
      if (state.roomJoined || state.pendingRoomId !== id || loadId !== state.videoLoadSequence) return;
      showRoomStatus(`The video preview could not be loaded (${error.message}). You can still join the room.`, true);
    }
  }).catch((error) => {
    if (state.roomJoined || state.pendingRoomId !== id) return;
    showRoomStatus(`The video preview could not be loaded (${error.message}). You can still join the room.`, true);
  });
}
