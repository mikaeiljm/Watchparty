import { requestJson } from './api.js';

const TOKEN_STORAGE_KEY = 'watch-party-guest-token';

function readToken() {
  try {
    const token = localStorage.getItem(TOKEN_STORAGE_KEY);
    return typeof token === 'string' && /^[A-Za-z0-9]{48}$/.test(token) ? token : '';
  } catch {
    return '';
  }
}

function writeToken(token) {
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Identity still works for this page load when localStorage is unavailable.
  }
}

function clearToken() {
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Nothing else to clear.
  }
}

export const identity = {
  guestToken: '',
  guestId: '',
  guestNumber: 0,
  displayName: '',
  isDefault: true,
  ready: false,
};

function applyIdentity(data, token) {
  identity.guestToken = token;
  identity.guestId = typeof data.guestId === 'string' ? data.guestId : identity.guestId;
  identity.guestNumber = Number(data.guestNumber) || 0;
  identity.displayName = typeof data.displayName === 'string' ? data.displayName : '';
  identity.isDefault = data.isDefault === true;
  identity.ready = identity.guestNumber > 0 && identity.displayName.length > 0;
  return identity;
}

async function createIdentity() {
  const created = await requestJson('/api/watchparty/guests', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (typeof created.guestToken !== 'string' || !/^[A-Za-z0-9]{48}$/.test(created.guestToken)) {
    throw new Error('The server returned an invalid guest identity.');
  }
  writeToken(created.guestToken);
  return applyIdentity(created, created.guestToken);
}

export async function initIdentity() {
  const token = readToken();
  if (token) {
    try {
      const session = await requestJson('/api/watchparty/guests/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ guestToken: token }),
      });
      return applyIdentity(session, token);
    } catch (error) {
      if (error && (error.status === 404 || error.status === 400)) {
        clearToken();
      } else {
        // Transient failures keep the local token; retry on the next load.
        throw error;
      }
    }
  }
  return createIdentity();
}

export async function updateIdentityName(displayName) {
  if (!identity.guestToken) throw new Error('Guest identity is not ready yet.');
  const result = await requestJson('/api/watchparty/guests/name', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guestToken: identity.guestToken, displayName }),
  });
  return applyIdentity(result, identity.guestToken);
}
