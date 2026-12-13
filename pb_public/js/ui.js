import * as dom from './dom.js';
import { state } from './state.js';

export function updatePlayerPermissions() {
  const inRoom = state.roomJoined && !state.roomEntryInProgress;
  const guestInRoom = inRoom && !state.isRoomHost;
  dom.roomIntro.hidden = !inRoom;
  dom.lobbyControls.hidden = inRoom;
  dom.roomPlayerView.hidden = !inRoom;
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
  dom.roomStatus.textContent = message;
  dom.roomStatus.classList.toggle('error', isError);
}
