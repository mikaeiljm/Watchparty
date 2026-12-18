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
    });
  }
  return normalized;
}

function buildPersonItem(person) {
  const li = document.createElement('li');
  li.className = 'people-item';

  const name = document.createElement('span');
  name.className = 'people-name';
  name.textContent = person.displayName;
  li.append(name);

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

  if (badges.childNodes.length) li.append(badges);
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
