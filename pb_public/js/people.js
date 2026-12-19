import { requestJson } from './api.js';
import { state } from './state.js';
import { identity } from './identity.js';
import {
  peopleBody,
  peopleCount,
  peopleFsClose,
  peopleFsCount,
  peopleFsList,
  peopleFsPanel,
  peopleFsStatus,
  peopleFsToggle,
  peopleList,
  peoplePanel,
  peopleStatus,
  peopleToggle,
} from './dom.js';

function setPeopleStatus(message) {
  if (peopleStatus) peopleStatus.textContent = message;
  if (peopleFsStatus) peopleFsStatus.textContent = message;
}

function normalizePeople(items) {
  const list = Array.isArray(items) ? items : [];
  const seen = new Set();
  const normalized = [];
  for (const item of list) {
    const guestId = typeof item?.guestId === 'string' ? item.guestId : '';
    if (guestId && seen.has(guestId)) continue;
    if (guestId) seen.add(guestId);
    normalized.push({
      guestId,
      displayName: typeof item?.displayName === 'string' && item.displayName.trim() ? item.displayName : 'Guest',
      connectionStatus: item?.connectionStatus === 'reconnecting' ? 'reconnecting' : 'active',
      waitForGuest: item?.waitForGuest === true,
      stallCount10m: Number.isFinite(Number(item?.stallCount10m)) ? Math.max(0, Number(item.stallCount10m)) : 0,
      stalled: item?.stalled === true,
    });
  }
  return normalized;
}

async function toggleWaitForGuest(person, enabled) {
  if (!state.isRoomHost || !state.roomHostToken || !state.roomId || !person.guestId) return;
  try {
    await requestJson(`/api/watchparty/rooms/${encodeURIComponent(state.roomId)}/wait-for-guest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostToken: state.roomHostToken, guestId: person.guestId, enabled }),
    });
    person.waitForGuest = enabled;
    // If turned off, stalled marker may clear on next state refresh; refresh people for accuracy.
    await refreshPeople(state.roomId);
  } catch (_error) {
    // Re-render to restore toggle state.
    renderPeople();
  }
}

function buildPersonItem(person) {
  const li = document.createElement('li');
  li.className = 'people-item';

  const left = document.createElement('div');
  left.className = 'people-left';

  const name = document.createElement('span');
  name.className = 'people-name';
  name.textContent = person.displayName;
  left.append(name);

  const meta = document.createElement('div');
  meta.className = 'people-meta';

  const badges = document.createElement('span');
  badges.className = 'people-badges';

  if (person.guestId && state.roomHostGuestId && person.guestId === state.roomHostGuestId) {
    const host = document.createElement('span');
    host.className = 'people-badge people-badge-host';
    host.textContent = 'Host';
    badges.append(host);
  }

  if (person.guestId && identity.guestId && person.guestId === identity.guestId) {
    const you = document.createElement('span');
    you.className = 'people-badge people-badge-you';
    you.textContent = 'You';
    badges.append(you);
  }

  if (person.connectionStatus === 'reconnecting') {
    const reconnecting = document.createElement('span');
    reconnecting.className = 'people-badge people-badge-reconnecting';
    reconnecting.textContent = 'Reconnecting';
    badges.append(reconnecting);
  }

  if (person.stalled) {
    const buffering = document.createElement('span');
    buffering.className = 'people-badge people-badge-buffering';
    buffering.textContent = 'Buffering';
    badges.append(buffering);
  }

  if (person.waitForGuest) {
    const waiting = document.createElement('span');
    waiting.className = 'people-badge people-badge-waiting';
    waiting.textContent = 'Wait on';
    badges.append(waiting);
  }

  if (badges.childNodes.length) meta.append(badges);

  const stallCount = Number(person.stallCount10m) || 0;
  const stall = document.createElement('span');
  stall.className = 'people-stalls';
  stall.textContent = `${stallCount} stall${stallCount === 1 ? '' : 's'} (10 min)`;
  meta.append(stall);

  left.append(meta);
  li.append(left);

  const isHostPerson = person.guestId && state.roomHostGuestId && person.guestId === state.roomHostGuestId;
  if (state.isRoomHost && person.guestId && !isHostPerson) {
    const label = document.createElement('label');
    label.className = 'people-wait-toggle';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = person.waitForGuest === true;
    input.setAttribute('aria-label', `Wait for ${person.displayName}`);
    input.addEventListener('change', () => {
      void toggleWaitForGuest(person, input.checked);
    });
    const text = document.createElement('span');
    text.className = 'people-wait-toggle-text';
    text.textContent = 'Wait for this guest';
    label.append(input, text);
    li.append(label);
  }

  return li;
}

function renderPeople() {
  const people = normalizePeople(state.roomPeople);
  if (peopleCount) peopleCount.textContent = String(people.length);
  if (peopleFsCount) peopleFsCount.textContent = String(people.length);

  if (peopleList) peopleList.replaceChildren();
  if (peopleFsList) peopleFsList.replaceChildren();

  if (!people.length) {
    setPeopleStatus('No one is here yet.');
    return;
  }

  setPeopleStatus('');
  for (const person of people) {
    if (peopleList) peopleList.append(buildPersonItem(person));
    if (peopleFsList) peopleFsList.append(buildPersonItem(person));
  }
}

export function resetPeopleUi() {
  state.roomPeople = [];
  state.roomHostGuestId = '';
  if (peopleBody) peopleBody.hidden = true;
  if (peopleToggle) peopleToggle.setAttribute('aria-expanded', 'false');
  if (peoplePanel) peoplePanel.hidden = false;
  renderPeople();
}

export function updateOwnDisplayName(displayName) {
  const name = typeof displayName === 'string' && displayName.trim() ? displayName : '';
  if (!name || !identity.guestId) return;
  const existing = state.roomPeople.find((p) => p.guestId === identity.guestId);
  if (existing) {
    existing.displayName = name;
    renderPeople();
  }
}

export async function refreshPeople(roomId = state.roomId) {
  if (!roomId) return;
  try {
    const result = await requestJson(`/api/watchparty/rooms/${encodeURIComponent(roomId)}/people`);
    if (state.roomId !== roomId) return;
    state.roomHostGuestId = typeof result.hostGuestId === 'string' ? result.hostGuestId : '';
    state.roomPeople = normalizePeople(result.people);
    renderPeople();
  } catch (_error) {
    // Keep the last known list; it will refresh on reconnect or next event.
    if (!state.roomPeople.length) setPeopleStatus('Could not load people right now.');
  }
}

export function handlePeopleSystemEvent(payload) {
  if (!payload || payload.type !== 'system' || payload.roomId !== state.roomId) return;
  const guestId = typeof payload.guestId === 'string' ? payload.guestId : '';
  const displayName = typeof payload.displayName === 'string' && payload.displayName.trim() ? payload.displayName : 'Guest';

  if (payload.kind === 'joined') {
    if (!guestId) {
      // Unknown identity - refresh to get accurate server-resolved list.
      void refreshPeople(state.roomId);
      return;
    }
    const existing = state.roomPeople.find((p) => p.guestId === guestId);
    if (existing) {
      existing.displayName = displayName;
    } else {
      state.roomPeople.push({ guestId, displayName });
    }
    renderPeople();
    return;
  }

  if (payload.kind === 'left') {
    if (!guestId) {
      void refreshPeople(state.roomId);
      return;
    }
    state.roomPeople = state.roomPeople.filter((p) => p.guestId !== guestId);
    renderPeople();
    return;
  }

  if (payload.kind === 'name-changed') {
    if (!guestId) {
      void refreshPeople(state.roomId);
      return;
    }
    const existing = state.roomPeople.find((p) => p.guestId === guestId);
    if (existing) {
      existing.displayName = displayName;
      renderPeople();
    } else {
      // If we somehow missed the join, refresh for consistency.
      void refreshPeople(state.roomId);
    }
    return;
  }

  if ((payload.kind === 'connection-lost' || payload.kind === 'connection-restored') && guestId) {
    const existing = state.roomPeople.find((p) => p.guestId === guestId);
    if (existing) {
      existing.connectionStatus = payload.kind === 'connection-lost' ? 'reconnecting' : 'active';
      renderPeople();
    } else {
      void refreshPeople(state.roomId);
    }
    return;
  }

  // Unknown kinds: safe no-op (do not break list).
}

export function initPeoplePanel() {
  if (peopleToggle && peopleBody) {
    // Default closed (especially important on phones).
    peopleBody.hidden = true;
    peopleToggle.setAttribute('aria-expanded', 'false');
    peopleToggle.addEventListener('click', () => {
      const expanded = peopleToggle.getAttribute('aria-expanded') === 'true';
      peopleToggle.setAttribute('aria-expanded', String(!expanded));
      peopleBody.hidden = expanded;
    });
  }

  if (peopleFsToggle && peopleFsPanel) {
    peopleFsPanel.hidden = true;
    peopleFsToggle.setAttribute('aria-expanded', 'false');
    peopleFsToggle.addEventListener('click', () => {
      const expanded = peopleFsToggle.getAttribute('aria-expanded') === 'true';
      peopleFsToggle.setAttribute('aria-expanded', String(!expanded));
      peopleFsPanel.hidden = expanded;
    });
  }
  if (peopleFsClose && peopleFsPanel && peopleFsToggle) {
    peopleFsClose.addEventListener('click', () => {
      peopleFsPanel.hidden = true;
      peopleFsToggle.setAttribute('aria-expanded', 'false');
    });
  }

  document.addEventListener('fullscreenchange', () => {
    // Reset fullscreen people popover when leaving fullscreen.
    if (!document.fullscreenElement && peopleFsPanel && peopleFsToggle) {
      peopleFsPanel.hidden = true;
      peopleFsToggle.setAttribute('aria-expanded', 'false');
    }
  });

  renderPeople();
}
