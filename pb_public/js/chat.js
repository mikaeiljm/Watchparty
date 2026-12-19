import { requestJson } from './api.js';
import { state } from './state.js';
import { identity } from './identity.js';
import { expectedRoomPosition } from './sync.js';
import {
  chatCloseButton,
  chatForm,
  chatFullscreenOpenButton,
  chatInput,
  chatMessages,
  chatOpenButton,
  chatPanel,
  chatStatus,
  playerCard,
  video,
} from './dom.js';

function formatTime(totalSeconds) {
  const total = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function showChatStatus(message, isError = false) {
  chatStatus.textContent = message;
  chatStatus.classList.toggle('error', isError);
}

const MAX_CHAT_DOM_MESSAGES = 200;

function clearChatMessages() {
  chatMessages.replaceChildren();
}

function trimChatMessages() {
  while (chatMessages.children.length > MAX_CHAT_DOM_MESSAGES) {
    chatMessages.removeChild(chatMessages.firstElementChild);
  }
}

function appendChatItem(item) {
  chatMessages.append(item);
  trimChatMessages();
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function renderMessage(payload) {
  if (!payload || payload.type !== 'chat') return;
  const item = document.createElement('div');
  item.className = 'chat-message';

  const meta = document.createElement('div');
  meta.className = 'chat-meta';

  const name = document.createElement('span');
  name.className = 'chat-name';
  name.textContent = String(payload.senderName || 'Guest');
  meta.append(name);

  const time = document.createElement('span');
  time.className = 'chat-time';
  // Always show a timestamp: [00:00:00] before playback starts, current video time after.
  time.textContent = `[${formatTime(payload.positionSeconds)}]`;
  meta.append(time);

  const body = document.createElement('p');
  body.className = 'chat-body';
  body.textContent = String(payload.message || '');

  item.append(meta, body);
  appendChatItem(item);
}

function renderSystemMessage(payload) {
  if (!payload || payload.type !== 'system') return;
  // Name changes are used to refresh the people panel; no chat line needed.
  if (payload.kind === 'name-changed') return;
  // Do not show a participant's own join/leave event back to them.
  if (payload.guestId && identity.guestId && payload.guestId === identity.guestId) return;

  const item = document.createElement('div');
  item.className = 'chat-message chat-system-message';

  const body = document.createElement('p');
  body.className = 'chat-body chat-system-body';
  const displayName = String(payload.displayName || 'Guest');
  let text = `${displayName} updated their status`;
  if (payload.kind === 'joined') text = `${displayName} joined`;
  else if (payload.kind === 'left') text = `${displayName} left`;
  else if (payload.kind === 'connection-lost') text = `${displayName} lost connection`;
  else if (payload.kind === 'connection-restored') text = `${displayName} reconnected`;
  body.textContent = text;

  item.append(body);
  appendChatItem(item);
}

function isFullscreen() {
  return document.fullscreenElement === playerCard;
}

function syncChatButtons() {
  const fullscreen = isFullscreen();
  const open = !chatPanel.hidden;

  // Outside fullscreen chat must always remain open.
  if (!fullscreen) chatPanel.hidden = false;

  const isOpen = !chatPanel.hidden;
  // Header "Open chat" button is only useful in fullscreen (header is not visible there),
  // keep it hidden to avoid confusion/duplication.
  chatOpenButton.hidden = true;
  if (chatFullscreenOpenButton) {
    chatFullscreenOpenButton.hidden = !fullscreen || isOpen;
  }
  // X is only for fullscreen mode.
  chatCloseButton.hidden = !fullscreen;
  chatCloseButton.disabled = !fullscreen;
  playerCard.classList.toggle('chat-open', fullscreen && isOpen);
}

export function setChatOpen(open) {
  const fullscreen = isFullscreen();
  chatPanel.hidden = fullscreen ? !open : false;
  if (!chatPanel.hidden) {
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
  syncChatButtons();
}

export function handleChatRealtimeEvent(data) {
  if (!data || data.roomId !== state.roomId) return;
  if (data.type === 'chat') {
    renderMessage(data);
    return;
  }
  if (data.type === 'system') {
    renderSystemMessage(data);
  }
}

export async function loadChatHistory(roomId) {
  clearChatMessages();
  showChatStatus('Loading messages...');
  try {
    const result = await requestJson(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/messages`);
    if (state.roomId !== roomId) return;
    clearChatMessages();
    const messages = Array.isArray(result.messages) ? result.messages : [];
    for (const message of messages) {
      renderMessage({ type: 'chat', ...message });
    }
    showChatStatus(messages.length ? '' : 'No messages yet. Say something!');
  } catch (error) {
    if (state.roomId !== roomId) return;
    showChatStatus(error.message || 'Could not load chat messages.', true);
  }
}

export function resetChatUi() {
  clearChatMessages();
  chatInput.value = '';
  showChatStatus('');
  chatPanel.hidden = false;
  playerCard.classList.remove('chat-open');
  syncChatButtons();
}

export function initChat() {
  chatCloseButton.addEventListener('click', () => {
    setChatOpen(false);
  });

  chatOpenButton.addEventListener('click', () => {
    setChatOpen(true);
    chatInput.focus();
  });

  if (chatFullscreenOpenButton) {
    chatFullscreenOpenButton.addEventListener('click', () => {
      setChatOpen(true);
      chatInput.focus();
    });
  }

  document.addEventListener('fullscreenchange', () => {
    // Exiting fullscreen must always restore the chat (outside fullscreen it stays open).
    if (!isFullscreen()) {
      chatPanel.hidden = false;
    }
    syncChatButtons();
  });

  chatForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.roomJoined || !state.roomId) {
      showChatStatus('Join a room to chat.', true);
      return;
    }
    if (!identity.guestToken) {
      showChatStatus('Guest identity is not ready yet.', true);
      return;
    }
    const message = chatInput.value.trim();
    if (!message) return;

    // Only attach a real timeline once playback has started/been known.
    // Before playback starts, display [00:00:00] (timelineKnown false, position 0).
    let positionSeconds = 0;
    let timelineKnown = false;
    const localTime = Number(video?.currentTime);
    const hasLocalTimeline = Number.isFinite(localTime) && (localTime > 0 || (!video.paused && !!state.currentOriginalUrl));
    if (hasLocalTimeline) {
      // Prefer the local player time (fixes host stale room-state causing [00:00]).
      positionSeconds = Math.max(0, localTime || 0);
      timelineKnown = true;
    } else if (state.latestRoomState) {
      const hasStartedPlayback = !!state.latestRoomState.playing || Number(state.latestRoomState.position) > 0;
      if (hasStartedPlayback) {
        positionSeconds = expectedRoomPosition(state.latestRoomState);
        timelineKnown = true;
      }
    }

    const submitButton = chatForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
      await requestJson(`/api/watchparty/rooms/${encodeURIComponent(state.roomId)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          guestToken: identity.guestToken,
          message,
          positionSeconds,
          timelineKnown,
        }),
      });
      chatInput.value = '';
      showChatStatus('');
      chatInput.focus();
    } catch (error) {
      showChatStatus(error.message || 'Could not send message.', true);
    } finally {
      submitButton.disabled = false;
    }
  });

  syncChatButtons();
}
