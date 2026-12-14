export async function requestJson(path, options = {}) {
  const response = await fetch(path, options);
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
  return result;
}

export async function fetchRoomState(id) {
  const requestStarted = Date.now();
  const state = await requestJson(`/api/watchparty/rooms/${encodeURIComponent(id)}`);
  return { state, requestStarted, receivedAt: Date.now() };
}
