import * as dom from './dom.js';
import { state } from './state.js';

function activeRoomStatusElement() {
  const inRoom = state.roomJoined && !state.roomEntryInProgress;
  return inRoom ? dom.roomStatusLive : dom.roomStatusLobby;
}

export function updatePlayerPermissions() {
  const inRoom = state.roomJoined && !state.roomEntryInProgress;
  const guestInRoom = inRoom && !state.isRoomHost;
  dom.lobbyControls.hidden = inRoom;
  dom.roomPlayerView.hidden = !inRoom;
  dom.roomInfoCard.hidden = !inRoom;
  dom.video.controls = !guestInRoom;
  dom.guestVolumeControls.hidden = !guestInRoom;
  dom.form.hidden = guestInRoom;
  dom.roomActions.hidden = !inRoom;
  dom.deleteRoomButton.hidden = !inRoom || !state.isRoomHost;
}

export function showStatus(message, isError = false) {
  dom.status.textContent = message;
  dom.status.classList.toggle('error', isError);
}

export function showRoomStatus(message, isError = false) {
  for (const el of [dom.roomStatusLobby, dom.roomStatusLive, dom.inviteStatus]) {
    if (!el) continue;
    el.textContent = message;
    el.classList.toggle('error', isError);
  }
}
