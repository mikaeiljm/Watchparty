export async function requestJson(path, options = {}) {
  let response;
  try {
    response = await fetch(path, options);
  } catch (error) {
    // Network failure (not an HTTP error status): the room connection is likely lost.
    reportNetworkFailure();
    throw error;
  }
  let result;
  try {
    result = await response.json();
  } catch {
    result = {};
  }
  if (!response.ok) {
    const error = new Error(result.error || `The server returned HTTP ${response.status}.`);
    error.status = response.status;
    error.data = result;
    throw error;
  }
  reportNetworkSuccess();
  return result;
}

// Set by connection-report.js. HTTP error statuses intentionally do not toggle
// the connection state; only transport failures / offline events do.
export let reportNetworkFailure = () => {};
export let reportNetworkSuccess = () => {};
export function setConnectionReporter({ onFailure, onSuccess }) {
  reportNetworkFailure = typeof onFailure === 'function' ? onFailure : () => {};
  reportNetworkSuccess = typeof onSuccess === 'function' ? onSuccess : () => {};
}

export async function fetchRoomState(id) {
  const requestStarted = Date.now();
  const state = await requestJson(`/api/watchparty/rooms/${encodeURIComponent(id)}`);
  return { state, requestStarted, receivedAt: Date.now() };
}
