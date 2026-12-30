import * as dom from './dom.js';
import { state } from './state.js';

export function updatePlayerPermissions() {
  const inRoom = state.roomJoined && !state.roomEntryInProgress;
  const guestInRoom = inRoom && !state.isRoomHost;
  dom.lobbyControls.hidden = inRoom;
  dom.roomPlayerView.hidden = !inRoom;
  dom.roomInfoCard.hidden = !inRoom;
  dom.video.controls = !guestInRoom;
  dom.guestVolumeControls.hidden = !guestInRoom;
  dom.form.hidden = guestInRoom;
  dom.subtitleForm.hidden = guestInRoom;
  dom.subtitleControls.hidden = !inRoom;
  dom.subtitleFsToggle.hidden = !inRoom;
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
