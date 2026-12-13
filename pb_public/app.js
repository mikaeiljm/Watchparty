const form = document.querySelector('#video-form');
const input = document.querySelector('#video-url');
const button = document.querySelector('#play-button');
const video = document.querySelector('#video');
const videoStage = document.querySelector('#video-stage');
const playerCard = document.querySelector('.player-card');
const fullscreenButton = document.querySelector('#fullscreen-button');
const status = document.querySelector('#status');
let fullscreenControlsTimer;
let fullscreenLayoutFrame = 0;
let fullscreenLayoutStarted = 0;
let fullscreenLayoutPrevious = '';
let fullscreenLayoutStableFrames = 0;
const roomIntro = document.querySelector('#room-intro');
const lobbyControls = document.querySelector('#lobby-controls');
const roomPlayerView = document.querySelector('#room-player-view');
const qualityControl = document.querySelector('#quality-control');
const qualitySelector = document.querySelector('#quality-selector');
const createRoomButton = document.querySelector('#create-room');
const joinRoomButton = document.querySelector('#join-room');
const roomStatus = document.querySelector('#room-status');
const roomNameInput = document.querySelector('#room-name');
const roomListStatus = document.querySelector('#room-list-status');
const roomList = document.querySelector('#room-list');
const refreshRoomsButton = document.querySelector('#refresh-rooms');
const roomShare = document.querySelector('#room-share');
const roomActions = document.querySelector('#room-actions');
const leaveRoomButton = document.querySelector('#leave-room');
const deleteRoomButton = document.querySelector('#delete-room');
const roomLink = document.querySelector('#room-link');
const copyRoomLinkButton = document.querySelector('#copy-room-link');
const guestVolumeControls = document.querySelector('#guest-volume-controls');
const guestVolume = document.querySelector('#guest-volume');
const guestMute = document.querySelector('#guest-mute');

let hls;
let activeMedia = null;
let hlsFailureShown = false;
let videoLoadSequence = 0;
let qualityLoadSequence = 0;
let currentOriginalUrl = '';
let roomId = '';
let roomTopic = '';
let roomHostToken = '';
let isRoomHost = false;
let roomJoined = false;
let roomEntryInProgress = false;
let pendingRoomId = '';
let roomEventSource;
let hostHeartbeat;
let roomPresenceHeartbeat;
let hostCommandQueue = Promise.resolve();
let serverClockOffset = 0;
let latestRoomTimestamp = 0;
let pendingRoomVideoLoadId = 0;
let pendingRoomVideoUrl = '';
let pendingRoomVideoState = null;
let ignoredPlayEvents = 0;
let ignoredPauseEvents = 0;
let ignoredSeekEvents = 0;
let preloadedRoomState;
let latestRoomState = null;
let roomListRequestInProgress = false;
let roomListRefreshTimer;

function updatePlayerPermissions() {
  const inRoom = roomJoined && !roomEntryInProgress;
  const guestInRoom = inRoom && !isRoomHost;
  roomIntro.hidden = !inRoom;
  lobbyControls.hidden = inRoom;
  roomPlayerView.hidden = !inRoom;
  video.controls = !guestInRoom;
  guestVolumeControls.hidden = !guestInRoom;
  form.hidden = guestInRoom;
  roomActions.hidden = !inRoom;
  deleteRoomButton.hidden = !inRoom || !isRoomHost;
}

function showStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function showRoomStatus(message, isError = false) {
  roomStatus.textContent = message;
  roomStatus.classList.toggle('error', isError);
}

function resetQualitySelector() {
  qualitySelector.replaceChildren();
  qualityControl.hidden = true;
}

function clearPlayer() {
  if (hls) {
    hls.destroy();
    hls = undefined;
  }
  activeMedia = null;
  if (!video.paused) {
    ignoredPauseEvents += 1;
    video.pause();
  }
  video.removeAttribute('src');
  video.load();
  hlsFailureShown = false;
  resetQualitySelector();
}

function describeMediaError() {
  const mediaError = video.error;
  if (!mediaError) return 'The browser did not provide a media error detail.';
  const labels = {
    1: 'playback was aborted',
    2: 'a network error occurred while loading the stream',
    3: 'the stream could not be decoded',
    4: 'the stream format or source is unsupported',
  };
  return `MediaError ${mediaError.code}: ${mediaError.message || labels[mediaError.code] || 'unknown media error'}.`;
}

function addQualityOption(value, label) {
  const option = document.createElement('option');
  option.value = String(value);
  option.textContent = label;
  qualitySelector.append(option);
}

function showHlsLevels(levels) {
  if (!Array.isArray(levels) || levels.length === 0) return;
  qualitySelector.replaceChildren();
  addQualityOption(-1, 'Auto');
  levels.forEach((level, index) => {
    const bitrateLabel = Number.isFinite(level.bitrate) ? `${Math.round(level.bitrate / 1000)} kbps` : `Quality ${index + 1}`;
    const label = level.name || (level.height ? `${level.height}p` : bitrateLabel);
    addQualityOption(index, label);
  });
  qualitySelector.value = '-1';
  qualityControl.hidden = false;
}

function showFileQualities(qualities, selectedUrl) {
  if (!Array.isArray(qualities) || qualities.length < 2) return;
  qualitySelector.replaceChildren();
  qualities.forEach((quality, index) => {
    addQualityOption(index, quality.profile || `Quality ${index + 1}`);
  });
  const selectedIndex = qualities.findIndex((quality) => quality.url === selectedUrl);
  qualitySelector.value = String(selectedIndex >= 0 ? selectedIndex : qualities.length - 1);
  qualityControl.hidden = false;
}

function playHls(url, loadId) {
  activeMedia = { kind: 'hls', url, loadId };
  // Prefer hls.js wherever MSE is available: native HLS (common on phones)
  // does not expose levels or a quality-switch API.
  if (!window.Hls || !Hls.isSupported()) {
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
      video.load();
      showStatus('HLS stream loaded. Quality selection is unavailable in this browser. Press play to start.');
      return;
    }
    throw new Error('This browser does not support HLS playback (native HLS and hls.js are both unavailable).');
  }

  const instance = new Hls();
  hls = instance;
  instance.on(Hls.Events.MANIFEST_PARSED, () => {
    if (loadId === videoLoadSequence && hls === instance) showHlsLevels(instance.levels);
  });
  instance.on(Hls.Events.LEVELS_UPDATED, () => {
    if (loadId === videoLoadSequence && hls === instance) showHlsLevels(instance.levels);
  });
  instance.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal || loadId !== videoLoadSequence || hls !== instance) return;
    hlsFailureShown = true;
    const reason = data.reason || data.error?.message || data.details || 'No detailed HLS error was provided by the browser.';
    showStatus(`HLS playback failed (${data.type}, ${data.details || 'unknown detail'}): ${reason}. The stream was not proxied.`, true);
    resetQualitySelector();
    instance.destroy();
    if (hls === instance) hls = undefined;
  });
  instance.loadSource(url);
  instance.attachMedia(video);
  showStatus('Loading HLS stream…');
}

function playFile(url, extension, qualities = null, profile = null, loadId) {
  activeMedia = { kind: 'file', extension, qualities, url, loadId };
  video.src = url;
  video.load();
  showFileQualities(qualities, url);
  const qualityLabel = profile ? ` (${profile})` : '';
  showStatus(`${extension.toUpperCase()} stream loaded${qualityLabel}. Press play to start.`);
}

function directLinkFromInput(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter a valid video URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Video links must use http:// or https://.');
  }
  if (url.username || url.password) throw new Error('Video URLs with embedded usernames or passwords are not accepted.');

  const hostname = url.hostname.toLowerCase();
  const isAparat = hostname === 'aparat.com' || hostname.endsWith('.aparat.com');
  if (isAparat) return { kind: 'aparat', url };

  const match = url.pathname.match(/\.([a-z0-9]+)$/i);
  const extension = match?.[1].toLowerCase();
  if (!['mp4', 'webm', 'mkv', 'm3u8'].includes(extension)) {
    throw new Error('Use a direct link ending in .mp4, .webm, .mkv, or .m3u8 (the URL query string is ignored), or an Aparat page link.');
  }
  if (window.location.protocol === 'https:' && url.protocol === 'http:') {
    throw new Error('This page uses HTTPS, so the browser blocks this HTTP video link as mixed content. Use an HTTPS video link.');
  }
  return { kind: 'direct', url, extension };
}

async function requestJson(path, options = {}) {
  const response = await fetch(path, options);
  let result;
  try {
    result = await response.json();
  } catch {
    result = {};
  }
  if (!response.ok) throw new Error(result.error || `The server returned HTTP ${response.status}.`);
  return result;
}

async function refreshRoomList() {
  if (roomJoined || document.hidden || roomListRequestInProgress) return;
  roomListRequestInProgress = true;
  refreshRoomsButton.disabled = true;
  roomListStatus.textContent = roomList.children.length ? 'Refreshing active rooms…' : 'Loading active rooms…';
  roomListStatus.classList.remove('error');

  try {
    const result = await requestJson('/api/watchparty/rooms');
    const rooms = Array.isArray(result.rooms) ? result.rooms : [];
    roomList.replaceChildren();

    if (rooms.length === 0) {
      roomListStatus.textContent = 'No active rooms right now. Create a room and invite others.';
      return;
    }

    rooms.forEach((room) => {
      const item = document.createElement('li');
      item.className = 'room-item';
      const details = document.createElement('div');
      details.className = 'room-item-details';
      const title = document.createElement('strong');
      const id = String(room.roomId || '');
      const roomName = String(room.roomName || '').trim();
      title.textContent = roomName || (id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id);
      if (roomName) title.title = id;
      const activity = document.createElement('span');
      const activityDate = new Date(Number(room.lastActivityAt));
      activity.textContent = Number.isFinite(activityDate.getTime())
        ? `Last active ${activityDate.toLocaleString()}`
        : 'Activity time unavailable';
      const participants = document.createElement('span');
      const onlineParticipants = Number.isInteger(room.onlineParticipants) ? room.onlineParticipants : 0;
      participants.textContent = `${onlineParticipants} online`;
      details.append(title, activity, participants);
      if (room.passwordProtected === true) {
        const lock = document.createElement('span');
        lock.className = 'room-lock';
        lock.textContent = '🔒 Password protected';
        lock.setAttribute('aria-label', 'Password protected');
        details.append(lock);
      }

      const join = document.createElement('button');
      join.type = 'button';
      join.textContent = 'Join';
      join.addEventListener('click', () => enterRoom(id));
      item.append(details, join);
      roomList.append(item);
    });
    roomListStatus.textContent = `${rooms.length} active room${rooms.length === 1 ? '' : 's'}.`;
  } catch (error) {
    roomList.replaceChildren();
    roomListStatus.textContent = `Could not load active rooms: ${error.message}`;
    roomListStatus.classList.add('error');
  } finally {
    roomListRequestInProgress = false;
    refreshRoomsButton.disabled = false;
  }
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
  if (!roomJoined || !roomId) return;
  try {
    await requestJson(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/presence`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ participantId: getRoomParticipantId() }),
    });
  } catch {
    // A missed presence heartbeat expires naturally and does not affect room playback.
  }
}

function startRoomPresence() {
  clearInterval(roomPresenceHeartbeat);
  sendRoomPresence();
  roomPresenceHeartbeat = setInterval(sendRoomPresence, 10000);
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

function hasRoomJoinedMarker(id) {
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

function finishRoomExit(id, message) {
  videoLoadSequence += 1;
  qualityLoadSequence += 1;
  clearPlayer();
  currentOriginalUrl = '';
  input.value = '';
  preloadedRoomState = undefined;
  pendingRoomVideoLoadId = 0;
  pendingRoomVideoUrl = '';
  pendingRoomVideoState = null;
  showStatus('Enter a video URL to get started.');

  clearInterval(hostHeartbeat);
  hostHeartbeat = undefined;
  clearInterval(roomPresenceHeartbeat);
  roomPresenceHeartbeat = undefined;
  if (roomEventSource) {
    roomEventSource.close();
    roomEventSource = undefined;
  }

  setRoomJoinedMarker(id, false);
  roomJoined = false;
  roomEntryInProgress = false;
  roomId = '';
  roomTopic = '';
  roomHostToken = '';
  isRoomHost = false;
  latestRoomState = null;
  pendingRoomId = '';
  createRoomButton.hidden = false;
  createRoomButton.disabled = false;
  joinRoomButton.hidden = true;
  joinRoomButton.disabled = true;
  roomShare.hidden = true;
  form.hidden = false;
  updatePlayerPermissions();
  updateRoomUrl();
  showRoomStatus(message);
  refreshRoomList();
}

async function leaveRoom() {
  if (!roomJoined) return;
  const leavingRoomId = roomId;
  const hostLeaving = isRoomHost;
  clearInterval(roomPresenceHeartbeat);
  roomPresenceHeartbeat = undefined;
  let message = 'You left the room.';
  if (hostLeaving && currentOriginalUrl) await sendRoomCommand('pause');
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

async function deleteRoom() {
  if (!roomJoined || !isRoomHost || !window.confirm('Delete this room and remove all participants? This cannot be undone.')) return;
  const deletingRoomId = roomId;
  const deletingHostToken = roomHostToken;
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

async function loadVideoUrl(originalUrl, loadId = ++videoLoadSequence) {
  qualityLoadSequence += 1;
  const isCurrentLoad = () => loadId === videoLoadSequence;
  const source = directLinkFromInput(originalUrl);
  let stream;

  if (source.kind === 'aparat') {
    if (source.url.protocol !== 'https:') throw new Error('Aparat links must use HTTPS.');
    if (isCurrentLoad()) showStatus('Fetching video information…');
    try {
      stream = await requestJson(`/api/watchparty/resolve?url=${encodeURIComponent(source.url.href)}`);
    } catch (error) {
      if (!isCurrentLoad()) return null;
      throw error;
    }
  } else {
    stream = { type: source.extension === 'm3u8' ? 'hls' : source.extension, url: source.url.href };
  }

  if (!isCurrentLoad()) return null;
  clearPlayer();
  currentOriginalUrl = originalUrl;
  input.value = originalUrl;
  if (stream.type === 'hls') {
    playHls(stream.url, loadId);
  } else if (stream.type === 'mp4' || stream.type === 'webm' || stream.type === 'mkv') {
    playFile(stream.url, stream.type, stream.qualities, stream.profile, loadId);
  } else {
    throw new Error('The server returned an unknown stream type.');
  }
  return loadId;
}

function waitForVideoMetadata(timeoutMs = 15000) {
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('error', onError);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(describeMediaError()));
    };
    video.addEventListener('loadedmetadata', onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for video metadata.'));
    }, timeoutMs);
  });
}

function setRoomShareLink(id) {
  roomLink.value = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(id)}`;
  roomShare.hidden = false;
}

function observeServerClock(state, requestStarted, receivedAt) {
  if (!Number.isFinite(state.serverNow)) return;
  const localMidpoint = (requestStarted + receivedAt) / 2;
  serverClockOffset = state.serverNow - localMidpoint;
}

function expectedRoomPosition(state) {
  const elapsed = state.playing
    ? Math.max(0, (Date.now() + serverClockOffset - state.stateTimestamp) / 1000)
    : 0;
  return Math.max(0, state.position + elapsed);
}

function applyRoomPlayback(state) {
  if (!state.originalVideoUrl) return;
  const expected = expectedRoomPosition(state);
  if (Number.isFinite(expected) && Number.isFinite(video.currentTime) && Math.abs(video.currentTime - expected) > 1.5) {
    ignoredSeekEvents += 1;
    const target = Number.isFinite(video.duration) ? Math.min(expected, video.duration) : expected;
    video.currentTime = target;
  }

  if (state.playing && video.paused) {
    ignoredPlayEvents += 1;
    video.play().catch((error) => {
      ignoredPlayEvents = Math.max(0, ignoredPlayEvents - 1);
      showRoomStatus(`Playback could not start automatically. Press Play in the player. (${error.message})`, true);
    });
  } else if (!state.playing && !video.paused) {
    ignoredPauseEvents += 1;
    video.pause();
  }
}

async function fetchRoomState(id) {
  const requestStarted = Date.now();
  const state = await requestJson(`/api/watchparty/rooms/${encodeURIComponent(id)}`);
  return { state, requestStarted, receivedAt: Date.now() };
}

function clearPendingRoomVideoLoad() {
  pendingRoomVideoLoadId = 0;
  pendingRoomVideoUrl = '';
  pendingRoomVideoState = null;
}

async function applyRoomState(state, requestStarted, receivedAt) {
  if (!roomJoined || state.roomId !== roomId) return;
  if (state.stateTimestamp < latestRoomTimestamp) return;
  if (pendingRoomVideoLoadId && pendingRoomVideoLoadId !== videoLoadSequence) {
    clearPendingRoomVideoLoad();
  }
  latestRoomTimestamp = state.stateTimestamp;
  latestRoomState = state;
  observeServerClock(state, requestStarted, receivedAt);

  if (pendingRoomVideoLoadId === videoLoadSequence && state.originalVideoUrl === pendingRoomVideoUrl) {
    pendingRoomVideoState = state;
    return;
  }

  if (state.originalVideoUrl === currentOriginalUrl) {
    if (pendingRoomVideoLoadId === videoLoadSequence && state.stateTimestamp >= pendingRoomVideoState.stateTimestamp) {
      videoLoadSequence += 1;
      clearPendingRoomVideoLoad();
    }
    applyRoomPlayback(state);
    return;
  }

  if (!state.originalVideoUrl && pendingRoomVideoLoadId === videoLoadSequence) {
    videoLoadSequence += 1;
    clearPendingRoomVideoLoad();
    return;
  }

  if (state.originalVideoUrl) {
    let loadId;
    try {
      const loadPromise = loadVideoUrl(state.originalVideoUrl);
      loadId = videoLoadSequence;
      pendingRoomVideoLoadId = loadId;
      pendingRoomVideoUrl = state.originalVideoUrl;
      pendingRoomVideoState = state;
      const loadedId = await loadPromise;
      if (loadedId !== loadId || loadId !== videoLoadSequence || pendingRoomVideoLoadId !== loadId) return;
      await waitForVideoMetadata();
    } catch (error) {
      if (loadId === videoLoadSequence && pendingRoomVideoLoadId === loadId) {
        clearPendingRoomVideoLoad();
        showRoomStatus(`Could not load the room video: ${error.message}`, true);
      }
      return;
    }
    if (loadId !== videoLoadSequence || pendingRoomVideoLoadId !== loadId) return;
    state = pendingRoomVideoState;
    clearPendingRoomVideoLoad();
    if (state.stateTimestamp !== latestRoomTimestamp || state.originalVideoUrl !== currentOriginalUrl) return;
  }
  applyRoomPlayback(state);
}

async function refreshRoomState() {
  const received = await fetchRoomState(roomId);
  await applyRoomState(received.state, received.requestStarted, received.receivedAt);
}

function restoreRoomEntryUi(id, reason, canRetry) {
  roomJoined = false;
  roomId = '';
  roomTopic = '';
  roomHostToken = '';
  isRoomHost = false;
  latestRoomState = null;
  updatePlayerPermissions();
  pendingRoomId = canRetry ? id : '';
  clearInterval(hostHeartbeat);
  hostHeartbeat = undefined;
  clearInterval(roomPresenceHeartbeat);
  roomPresenceHeartbeat = undefined;
  if (roomEventSource) {
    roomEventSource.close();
    roomEventSource = undefined;
  }

  createRoomButton.hidden = false;
  createRoomButton.disabled = false;
  joinRoomButton.hidden = !canRetry;
  joinRoomButton.disabled = false;
  joinRoomButton.textContent = canRetry ? 'تلاش دوباره برای ورود به اتاق' : 'ورود به اتاق';
  form.hidden = false;
  roomShare.hidden = true;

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
    body: JSON.stringify({ clientId, subscriptions: [roomTopic] }),
  });
  if (!response.ok) {
    let error = {};
    try { error = await response.json(); } catch { /* PocketBase may return an empty response. */ }
    throw new Error(error.message || `Realtime subscription failed with HTTP ${response.status}.`);
  }
}

function startRoomRealtime() {
  if (roomEventSource) roomEventSource.close();
  roomEventSource = new EventSource('/api/realtime');
  roomEventSource.addEventListener('PB_CONNECT', async (event) => {
    try {
      const connection = JSON.parse(event.data);
      await updateRealtimeSubscriptions(connection.clientId);
      await refreshRoomState();
      showRoomStatus(isRoomHost ? 'You are the host. Share the link to invite guests.' : 'Connected to the room.');
    } catch (error) {
      showRoomStatus(`Room reconnect failed: ${error.message}`, true);
    }
  });
  roomEventSource.addEventListener(roomTopic, (event) => {
    if (!roomJoined) return;
    try {
      const state = JSON.parse(event.data);
      if (state.deleted && state.roomId === roomId) {
        if (isRoomHost) return;
        finishRoomExit(state.roomId, 'The host deleted this room.');
        return;
      }
      if (isRoomHost) return;
      applyRoomState(state, Date.now(), Date.now()).catch((error) => {
        showRoomStatus(`Could not apply a room update: ${error.message}`, true);
      });
    } catch (error) {
      showRoomStatus(`Invalid room update: ${error.message}`, true);
    }
  });
  roomEventSource.onerror = () => {
    showRoomStatus('Room connection interrupted. Reconnecting…');
  };
}

function beginHostHeartbeats() {
  clearInterval(hostHeartbeat);
  hostHeartbeat = setInterval(() => {
    if (!roomJoined || !isRoomHost || !currentOriginalUrl) return;
    sendRoomCommand('heartbeat', {
      position: Number(video.currentTime) || 0,
      playing: !video.paused && !video.ended,
    });
  }, 5000);
}

async function enterRoom(id, token = '') {
  if (roomEntryInProgress || roomJoined) return;
  if (!/^[a-z0-9]{15}$/i.test(id)) {
    restoreRoomEntryUi('', '', false);
    return;
  }

  roomEntryInProgress = true;
  updateRoomUrl(id);
  pendingRoomId = id;
  joinRoomButton.disabled = true;
  joinRoomButton.textContent = 'در حال ورود به اتاق…';
  showRoomStatus('در حال دریافت وضعیت اتاق…');

  roomId = id;
  roomTopic = `watchparty-room-${id}`;
  try {
    roomHostToken = token || localStorage.getItem(`watch-party-host:${id}`) || '';
  } catch {
    roomHostToken = token;
  }
  isRoomHost = Boolean(roomHostToken);
  roomJoined = true;
  updatePlayerPermissions();
  latestRoomTimestamp = 0;
  createRoomButton.hidden = true;
  joinRoomButton.hidden = true;
  setRoomShareLink(id);

  try {
    await refreshRoomState();
    startRoomRealtime();
    startRoomPresence();
    setRoomJoinedMarker(id, true);
    if (isRoomHost) beginHostHeartbeats();
    else showRoomStatus('Connected as a guest. Playback is controlled by the host.');
  } catch (error) {
    restoreRoomEntryUi(id, error.message, true);
  } finally {
    roomEntryInProgress = false;
    updatePlayerPermissions();
  }
}

async function sendRoomCommand(action, extra = {}) {
  if (!roomJoined || !isRoomHost || !roomHostToken) return;
  const command = {
    action,
    hostToken: roomHostToken,
    position: Number(video.currentTime) || 0,
    ...extra,
  };

  const send = async () => {
    try {
      await requestJson(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
      });
    } catch (error) {
      showRoomStatus(`Host command failed: ${error.message}`, true);
    }
  };

  hostCommandQueue = hostCommandQueue.then(send, send);
  return hostCommandQueue;
}

async function createRoom() {
  createRoomButton.disabled = true;
  showRoomStatus('Creating a room…');
  try {
    const created = await requestJson('/api/watchparty/rooms/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName: roomNameInput.value.trim() }),
    });
    const storageKey = `watch-party-host:${created.roomId}`;
    roomHostToken = created.hostToken;
    try {
      localStorage.setItem(storageKey, roomHostToken);
    } catch {
      showRoomStatus('Room created, but localStorage is unavailable. Keep this page open to retain host access.', true);
    }
    setRoomShareLink(created.roomId);
    await enterRoom(created.roomId, roomHostToken);
    if (currentOriginalUrl) {
      await sendRoomCommand('setVideo', {
        originalVideoUrl: currentOriginalUrl,
        position: Number(video.currentTime) || 0,
        playing: !video.paused && !video.ended,
      });
    }
    refreshRoomList();
  } catch (error) {
    showRoomStatus(`Could not create a room: ${error.message}`, true);
  } finally {
    createRoomButton.disabled = false;
  }
}

async function prepareRoomLink(id) {
  pendingRoomId = id;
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

  let previewLoadId = videoLoadSequence;
  try {
    preloadedRoomState = received.state;
    if (preloadedRoomState.originalVideoUrl) {
      const loadPromise = loadVideoUrl(preloadedRoomState.originalVideoUrl);
      previewLoadId = videoLoadSequence;
      const loadedId = await loadPromise;
      if (loadedId !== previewLoadId || previewLoadId !== videoLoadSequence) return;
      await waitForVideoMetadata();
      if (previewLoadId !== videoLoadSequence) return;
    }
    showRoomStatus(`اتاق ${id} آماده است. برای ورود و فعال‌کردن پخش صدا، «ورود به اتاق» را بزنید.`);
  } catch (error) {
    if (previewLoadId !== videoLoadSequence) return;
    showRoomStatus(`پیش‌نمایش ویدئو بارگذاری نشد (${error.message}). می‌توانید همچنان وارد اتاق شوید.`, true);
  } finally {
    if (previewLoadId === videoLoadSequence) joinRoomButton.disabled = false;
  }
}

video.addEventListener('loadedmetadata', () => {
  if (!preloadedRoomState || roomJoined) return;
  joinRoomButton.disabled = false;
});

video.addEventListener('error', () => {
  if (hlsFailureShown || !activeMedia || activeMedia.loadId !== videoLoadSequence) return;
  if (activeMedia.extension === 'mkv') {
    showStatus(`پخش فایل MKV ناموفق بود. ممکن است مرورگر یا سیستم‌عامل از فرمت یا کُدک این فایل پشتیبانی نکند. خطای رسانه: ${describeMediaError()}`, true);
    return;
  }
  showStatus(`Playback failed. ${describeMediaError()} The browser may block this stream because of CORS or referrer restrictions; no proxy is used.`, true);
});

qualitySelector.addEventListener('change', () => {
  if (hls) {
    hls.currentLevel = Number(qualitySelector.value);
    return;
  }

  if (activeMedia?.kind !== 'file') return;
  const selected = activeMedia.qualities?.[Number(qualitySelector.value)];
  if (!selected) return;

  const currentTime = video.currentTime;
  const wasPlaying = !video.paused && !video.ended;
  const extension = activeMedia.extension;
  const qualities = activeMedia.qualities;
  const loadId = activeMedia.loadId;
  const qualityId = ++qualityLoadSequence;
  if (!video.paused) ignoredPauseEvents += 1;
  hlsFailureShown = false;
  video.addEventListener('loadedmetadata', () => {
    if (loadId !== videoLoadSequence || qualityId !== qualityLoadSequence) return;
    if (Number.isFinite(currentTime)) {
      ignoredSeekEvents += 1;
      video.currentTime = Math.min(currentTime, video.duration || currentTime);
    }
    if (wasPlaying) {
      ignoredPlayEvents += 1;
      video.play().catch(() => { ignoredPlayEvents = Math.max(0, ignoredPlayEvents - 1); });
    }
  }, { once: true });
  video.src = selected.url;
  video.load();
  activeMedia = { kind: 'file', extension, qualities, url: selected.url, loadId };
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  button.disabled = true;
  const originalUrl = input.value.trim();
  const loadPromise = loadVideoUrl(originalUrl);
  const loadId = videoLoadSequence;
  try {
    const loadedId = await loadPromise;
    if (loadedId !== loadId || loadId !== videoLoadSequence) return;
    if (isRoomHost) {
      await sendRoomCommand('setVideo', {
        originalVideoUrl: originalUrl,
        position: Number(video.currentTime) || 0,
        playing: !video.paused && !video.ended,
      });
    }
  } catch (error) {
    if (loadId === videoLoadSequence) showStatus(error.message || 'Unable to load this video.', true);
  } finally {
    if (loadId === videoLoadSequence) button.disabled = false;
  }
});

createRoomButton.addEventListener('click', createRoom);
refreshRoomsButton.addEventListener('click', refreshRoomList);
leaveRoomButton.addEventListener('click', leaveRoom);

function updateFullscreenButton() {
  const fullscreen = document.fullscreenElement === playerCard;
  fullscreenButton.textContent = fullscreen ? 'Exit fullscreen' : 'Fullscreen';
  fullscreenButton.setAttribute('aria-label', fullscreen ? 'Exit fullscreen' : 'Enter fullscreen');
  playerCard.classList.remove('controls-hidden');
  clearTimeout(fullscreenControlsTimer);
  if (fullscreen) scheduleFullscreenControlsHide();
}

function showFullscreenControls() {
  playerCard.classList.remove('controls-hidden');
  scheduleFullscreenControlsHide();
}

function scheduleFullscreenControlsHide() {
  clearTimeout(fullscreenControlsTimer);
  if (document.fullscreenElement !== playerCard || playerCard.querySelector('.fullscreen-controls :focus')) return;
  fullscreenControlsTimer = setTimeout(() => playerCard.classList.add('controls-hidden'), 3000);
}

['pointermove', 'pointerdown', 'touchstart', 'keydown'].forEach((eventName) => {
  playerCard.addEventListener(eventName, showFullscreenControls, { passive: eventName === 'touchstart' });
});
playerCard.querySelector('.fullscreen-controls').addEventListener('focusin', () => {
  clearTimeout(fullscreenControlsTimer);
  playerCard.classList.remove('controls-hidden');
});
playerCard.querySelector('.fullscreen-controls').addEventListener('focusout', scheduleFullscreenControlsHide);
window.addEventListener('resize', () => {
  scheduleFullscreenLayout();
});
window.addEventListener('orientationchange', () => {
  scheduleFullscreenLayout();
});
window.visualViewport?.addEventListener('resize', scheduleFullscreenLayout);
video.addEventListener('loadedmetadata', scheduleFullscreenLayout);
const fullscreenResizeObserver = new ResizeObserver(() => scheduleFullscreenLayout());
fullscreenResizeObserver.observe(playerCard);
fullscreenResizeObserver.observe(videoStage);

function updateFullscreenVideoFit() {
  if (document.fullscreenElement !== playerCard || !video.videoWidth || !video.videoHeight) return;
  const { width, height } = videoStage.getBoundingClientRect();
  if (!width || !height) return;
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  video.style.width = `${Math.floor(video.videoWidth * scale)}px`;
  video.style.height = `${Math.floor(video.videoHeight * scale)}px`;
}

function scheduleFullscreenLayout() {
  if (document.fullscreenElement !== playerCard) return;
  if (!fullscreenLayoutFrame) {
    fullscreenLayoutStarted = performance.now();
    fullscreenLayoutPrevious = '';
    fullscreenLayoutStableFrames = 0;
    fullscreenLayoutFrame = requestAnimationFrame(checkFullscreenLayoutStability);
  }
}

function checkFullscreenLayoutStability() {
  fullscreenLayoutFrame = 0;
  if (document.fullscreenElement !== playerCard) return;
  const fullscreenRect = playerCard.getBoundingClientRect();
  const stageRect = videoStage.getBoundingClientRect();
  const viewport = window.visualViewport;
  const current = [
    fullscreenRect.width, fullscreenRect.height, stageRect.width, stageRect.height,
    viewport?.width || innerWidth, viewport?.height || innerHeight,
  ].map(Math.round).join(':');
  fullscreenLayoutStableFrames = current === fullscreenLayoutPrevious ? fullscreenLayoutStableFrames + 1 : 0;
  fullscreenLayoutPrevious = current;
  if (fullscreenLayoutStableFrames >= 3 || performance.now() - fullscreenLayoutStarted >= 2500) {
    updateFullscreenVideoFit();
    return;
  }
  fullscreenLayoutFrame = requestAnimationFrame(checkFullscreenLayoutStability);
}

fullscreenButton.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement === playerCard) await document.exitFullscreen();
    else if (playerCard.requestFullscreen) {
      await playerCard.requestFullscreen();
      await lockLandscapeIfFullscreen();
    }
    else if (video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    else showRoomStatus('Fullscreen is not supported by this browser.');
  } catch (error) {
    showRoomStatus(`Could not change fullscreen mode: ${error.message}`, true);
  }
});
document.addEventListener('fullscreenchange', updateFullscreenButton);
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement === playerCard) scheduleFullscreenLayout();
  else {
    cancelAnimationFrame(fullscreenLayoutFrame);
    fullscreenLayoutFrame = 0;
    video.style.removeProperty('width');
    video.style.removeProperty('height');
  }
});
async function lockLandscapeIfFullscreen() {
  if (document.fullscreenElement !== playerCard) return;
  const orientation = screen.orientation;
  if (!orientation?.lock) {
    showRoomStatus('Fullscreen started. Automatic landscape rotation is not supported by this browser.');
    return;
  }
  try {
    await orientation.lock('landscape');
    scheduleFullscreenLayout();
  } catch (error) {
    showRoomStatus(`Fullscreen started, but automatic landscape rotation was blocked: ${error.message}`);
  }
}
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement !== playerCard) screen.orientation?.unlock?.();
});
deleteRoomButton.addEventListener('click', deleteRoom);
joinRoomButton.addEventListener('click', () => {
  const id = pendingRoomId;
  // Start playback in the click gesture when the preview is already playing.
  // This gives browsers the user activation needed for audible playback.
  if (preloadedRoomState?.playing && video.readyState >= HTMLMediaElement.HAVE_METADATA) {
    video.play().catch(() => {});
  }
  enterRoom(id);
});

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
  if (ignoredPlayEvents > 0) {
    ignoredPlayEvents -= 1;
    return;
  }
  if (roomJoined && !isRoomHost) {
    ignoredPauseEvents += 1;
    video.pause();
    if (latestRoomState) applyRoomPlayback(latestRoomState);
    return;
  }
  if (isRoomHost && currentOriginalUrl) sendRoomCommand('play');
});

video.addEventListener('pause', () => {
  if (ignoredPauseEvents > 0) {
    ignoredPauseEvents -= 1;
    return;
  }
  if (roomJoined && !isRoomHost && !video.ended) {
    if (latestRoomState) applyRoomPlayback(latestRoomState);
    return;
  }
  if (isRoomHost && currentOriginalUrl && !video.ended) sendRoomCommand('pause');
});

video.addEventListener('seeked', () => {
  if (ignoredSeekEvents > 0) {
    ignoredSeekEvents -= 1;
    return;
  }
  if (roomJoined && !isRoomHost) {
    if (latestRoomState) applyRoomPlayback(latestRoomState);
    return;
  }
  if (isRoomHost && currentOriginalUrl) sendRoomCommand('seek');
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
  if (!roomJoined || !isRoomHost || !roomHostToken || !currentOriginalUrl) return;
  const command = {
    action: 'pause',
    hostToken: roomHostToken,
    position: Number(video.currentTime) || 0,
  };
  try {
    fetch(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/command`, {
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
  if (roomEventSource) roomEventSource.close();
  clearInterval(hostHeartbeat);
  clearInterval(roomPresenceHeartbeat);
  clearInterval(roomListRefreshTimer);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshRoomList();
});

refreshRoomList();
roomListRefreshTimer = setInterval(refreshRoomList, 15000);

const requestedRoomId = new URLSearchParams(window.location.search).get('room');
if (requestedRoomId) {
  if (/^[a-z0-9]{15}$/i.test(requestedRoomId)) {
    if (hasRoomJoinedMarker(requestedRoomId)) enterRoom(requestedRoomId);
    else prepareRoomLink(requestedRoomId);
  } else {
    restoreRoomEntryUi('', '', false);
  }
}
