import {
  createRoomButton,
  deleteRoomButton,
  form,
  input,
  joinRoomButton,
  openExistingRoomButton,
  roomLimitAction,
  roomLink,
  roomNameInput,
  roomShare,
  video,
} from './dom.js';
import { state } from './state.js';
import { requestJson, fetchRoomState } from './api.js';
import { showStatus, showRoomStatus, updatePlayerPermissions } from './ui.js';
import { clearPlayer, loadVideoUrl, waitForVideoMetadata } from './player.js';
import {
  applyRoomState,
  beginHostHeartbeats,
  refreshRoomState,
  sendRoomCommand,
} from './sync.js';
import { refreshRoomList } from './lobby.js';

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

function getRoomParticipantId() {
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

async function sendRoomPresence() {
  if (!state.roomJoined || !state.roomId) return;
  try {
    await requestJson(`/api/watchparty/rooms/${encodeURIComponent(state.roomId)}/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ participantId: getRoomParticipantId() }),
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
  updatePlayerPermissions();
  updateRoomUrl();
  showRoomStatus(message);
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

export function setRoomShareLink(id) {
  roomLink.value = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(id)}`;
  roomShare.hidden = false;
}

export function restoreRoomEntryUi(id, reason, canRetry) {
  state.roomJoined = false;
  state.roomId = '';
  state.roomTopic = '';
  state.roomHostToken = '';
  state.isRoomHost = false;
  state.latestRoomState = null;
  updatePlayerPermissions();
  state.pendingRoomId = canRetry ? id : '';
  clearInterval(state.hostHeartbeat);
  state.hostHeartbeat = undefined;
  clearInterval(state.roomPresenceHeartbeat);
  state.roomPresenceHeartbeat = undefined;
  if (state.roomEventSource) {
    state.roomEventSource.close();
    state.roomEventSource = undefined;
  }

  createRoomButton.hidden = false;
  createRoomButton.disabled = false;
  joinRoomButton.hidden = !canRetry;
  joinRoomButton.disabled = false;
  joinRoomButton.textContent = canRetry ? 'تلاش دوباره برای ورود به اتاق' : 'ورود به اتاق';
  form.hidden = false;
  roomShare.hidden = true;
  hideExistingRoomAction();

  if (canRetry) {
    showRoomStatus(`ورود به اتاق ناموفق بود (${reason}). دوباره تلاش کنید یا از صفحه اصلی اتاق جدید بسازید.`, true);
  } else {
    showRoomStatus('شناسهٔ اتاق معتبر نیست. لینک را بررسی کنید یا از صفحهٔ اصلی اتاق جدید بسازید.', true);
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
      showRoomStatus(state.isRoomHost ? 'You are the host. Share the link to invite guests.' : 'Connected to the room.');
    } catch (error) {
      showRoomStatus(`Room reconnect failed: ${error.message}`, true);
    }
  });
  state.roomEventSource.addEventListener(state.roomTopic, (event) => {
    if (!state.roomJoined) return;
    try {
      const roomState = JSON.parse(event.data);
      if (roomState.deleted && roomState.roomId === state.roomId) {
        if (state.isRoomHost) return;
        finishRoomExit(roomState.roomId, 'The host deleted this room.');
        return;
      }
      if (state.isRoomHost) return;
      applyRoomState(roomState, Date.now(), Date.now()).catch((error) => {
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

export async function enterRoom(id, token = '') {
  if (state.roomEntryInProgress || state.roomJoined) return;
  if (!/^[a-z0-9]{15}$/i.test(id)) {
    restoreRoomEntryUi('', '', false);
    return;
  }

  state.roomEntryInProgress = true;
  hideExistingRoomAction();
  updateRoomUrl(id);
  state.pendingRoomId = id;
  joinRoomButton.disabled = true;
  joinRoomButton.textContent = 'در حال ورود به اتاق…';
  showRoomStatus('در حال دریافت وضعیت اتاق…');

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
  setRoomShareLink(id);

  try {
    await refreshRoomState();
    startRoomRealtime();
    startRoomPresence();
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
    const created = await requestJson('/api/watchparty/rooms/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: roomNameInput.value.trim(), ownerId: getRoomOwnerId() }),
    });
    const storageKey = `watch-party-host:${created.roomId}`;
    state.roomHostToken = created.hostToken;
    try {
      localStorage.setItem(storageKey, state.roomHostToken);
    } catch {
      showRoomStatus('Room created, but localStorage is unavailable. Keep this page open to retain host access.', true);
    }
    setRoomShareLink(created.roomId);
    await enterRoom(created.roomId, state.roomHostToken);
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
      showRoomStatus('شما یک اتاق فعال دارید. برای ورود به آن، دکمهٔ «باز کردن اتاق موجود» را بزنید.', true);
    } else if (error.status === 429) {
      showRoomStatus('تعداد اتاق‌های فعال از این شبکه به سقف مجاز رسیده است. لطفاً بعداً دوباره تلاش کنید.', true);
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
  joinRoomButton.hidden = false;
  joinRoomButton.disabled = true;
  createRoomButton.hidden = true;
  form.hidden = true;
  showRoomStatus('در حال بارگذاری پیش‌نمایش اتاق…');

  let received;
  try {
    received = await fetchRoomState(id);
  } catch (error) {
    restoreRoomEntryUi(id, error.message, true);
    return;
  }

  let previewLoadId = state.videoLoadSequence;
  try {
    state.preloadedRoomState = received.state;
    if (state.preloadedRoomState.originalVideoUrl) {
      const loadPromise = loadVideoUrl(state.preloadedRoomState.originalVideoUrl);
      previewLoadId = state.videoLoadSequence;
      const loadedId = await loadPromise;
      if (loadedId !== previewLoadId || previewLoadId !== state.videoLoadSequence) return;
      await waitForVideoMetadata();
      if (previewLoadId !== state.videoLoadSequence) return;
    }
    showRoomStatus(`اتاق ${id} آماده است. برای ورود و فعال‌کردن پخش صدا، «ورود به اتاق» را بزنید.`);
  } catch (error) {
    if (previewLoadId !== state.videoLoadSequence) return;
    showRoomStatus(`پیش‌نمایش ویدئو بارگذاری نشد (${error.message}). می‌توانید همچنان وارد اتاق شوید.`, true);
  } finally {
    if (previewLoadId === state.videoLoadSequence) joinRoomButton.disabled = false;
  }
}
