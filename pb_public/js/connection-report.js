import { requestJson, setConnectionReporter } from './api.js';
import { state } from './state.js';
import { identity } from './identity.js';
import { getRoomParticipantId } from './room.js';

let reportPending = null;
let lostReported = false;

function canReport() {
  return state.roomJoined && !!state.roomId && !state.isRoomHost && !!identity.guestToken;
}

async function postConnectionStatus(status) {
  if (!canReport()) return;
  const body = {
    guestToken: identity.guestToken,
    participantId: getRoomParticipantId(),
    status,
  };
  await requestJson(`/api/watchparty/rooms/${encodeURIComponent(state.roomId)}/connection`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function send(status) {
  if (!canReport()) return;
  if (reportPending) {
    reportPending.then(() => send(status)).catch(() => {});
    return;
  }
  if (status === 'lost' && lostReported) return;
  if (status === 'restored' && !lostReported) return;
  reportPending = postConnectionStatus(status).then(() => {
    if (status === 'lost') lostReported = true;
    else lostReported = false;
  }).catch(() => {}).finally(() => {
    reportPending = null;
  });
}

function handleFailure() {
  if (!canReport()) return;
  // Only mark lost when the browser says offline; otherwise a single failed
  // request can be transient. Retry on the next successful request.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) send('lost');
}

function handleSuccess() {
  if (lostReported) send('restored');
}

export function initConnectionReporter() {
  setConnectionReporter({ onFailure: handleFailure, onSuccess: handleSuccess });
  if (typeof window !== 'undefined') {
    window.addEventListener('offline', () => send('lost'));
    window.addEventListener('online', () => send('restored'));
  }
}
