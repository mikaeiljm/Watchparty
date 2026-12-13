import { refreshRoomsButton, roomList, roomListStatus } from './dom.js';
import { state } from './state.js';
import { requestJson } from './api.js';

let joinHandler = () => {};

export function setJoinHandler(handler) {
  joinHandler = handler;
}

export async function refreshRoomList() {
  if (state.roomJoined || document.hidden || state.roomListRequestInProgress) return;
  state.roomListRequestInProgress = true;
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
      join.addEventListener('click', () => joinHandler(id));
      item.append(details, join);
      roomList.append(item);
    });
    roomListStatus.textContent = `${rooms.length} active room${rooms.length === 1 ? '' : 's'}.`;
  } catch (error) {
    roomList.replaceChildren();
    roomListStatus.textContent = `Could not load active rooms: ${error.message}`;
    roomListStatus.classList.add('error');
  } finally {
    state.roomListRequestInProgress = false;
    refreshRoomsButton.disabled = false;
  }
}
