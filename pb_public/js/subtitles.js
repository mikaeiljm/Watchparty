import {
  subtitleFsToggle,
  subtitleOffsetMinus,
  subtitleOffsetPlus,
  subtitleOffsetValue,
  subtitleOverlay,
  subtitleStatus,
  subtitleToggle,
  video,
} from './dom.js';
import { state } from './state.js';
import { decodeSubtitleBytes, vttFromSubtitle } from './subtitle-format.js';

const PREF_KEY = 'watch-party-subtitles-enabled';
const OFFSET_KEY = 'watch-party-subtitle-offset';
const OFFSET_STEP = 0.5;
const MAX_OFFSET = 60;

function loadPreference() {
  try {
    return localStorage.getItem(PREF_KEY) === '1';
  } catch {
    return false;
  }
}

function savePreference(enabled) {
  try {
    localStorage.setItem(PREF_KEY, enabled ? '1' : '0');
  } catch {
    // The preference still applies for this page session.
  }
}

function loadOffset() {
  try {
    const value = Number(localStorage.getItem(OFFSET_KEY));
    return isFinite(value) ? Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, value)) : 0;
  } catch {
    return 0;
  }
}

function saveOffset(value) {
  try {
    localStorage.setItem(OFFSET_KEY, String(value));
  } catch {
    // The offset still applies for this page session.
  }
}

export function showSubtitleStatus(message, isError = true) {
  subtitleStatus.textContent = message || '';
  subtitleStatus.classList.toggle('error', isError && !!message);
  subtitleStatus.hidden = !message;
}

function updateToggleUi() {
  const label = state.subtitleEnabled ? 'Subtitles: On' : 'Subtitles: Off';
  for (const button of [subtitleToggle, subtitleFsToggle]) {
    button.textContent = label;
    button.setAttribute('aria-pressed', String(state.subtitleEnabled));
  }
}

function updateOffsetUi() {
  const offset = state.subtitleOffset;
  subtitleOffsetValue.textContent = offset ? `Cue offset: ${offset > 0 ? '+' : ''}${offset}s` : '';
}

function setOffset(offset) {
  const next = Math.round(Math.max(-MAX_OFFSET, Math.min(MAX_OFFSET, offset)) * 10) / 10;
  if (next === state.subtitleOffset) return;
  state.subtitleOffset = next;
  saveOffset(next);
  updateOffsetUi();
  renderActiveCues();
}

function hideOverlay() {
  subtitleOverlay.replaceChildren();
  subtitleOverlay.hidden = true;
}

function removeTrack() {
  if (state.subtitleTrack) {
    state.subtitleTrack.remove();
    state.subtitleTrack = null;
  }
  if (state.subtitleBlobUrl) {
    URL.revokeObjectURL(state.subtitleBlobUrl);
    state.subtitleBlobUrl = '';
  }
}

// TextTrack cue text is escaped plain text; decode our escapes and drop any
// residual tag-like markup before rendering with textContent (no innerHTML).
function cueDisplayText(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/<\/?[a-z][^>]*>/gi, '');
}

function renderActiveCues() {
  if (!state.subtitleEnabled || !state.subtitleUrl) {
    hideOverlay();
    return;
  }
  const cues = state.subtitleTrack?.track?.cues;
  if (!cues || cues.length === 0) {
    hideOverlay();
    return;
  }
  // Offset shifts cue timing for this browser only, without changing playback sync.
  const t = (Number(video.currentTime) || 0) - state.subtitleOffset;
  const active = [];
  for (let i = 0; i < cues.length; i += 1) {
    const cue = cues[i];
    if (cue.startTime > t) break;
    if (t < cue.endTime) active.push(cue);
  }
  if (active.length === 0) {
    hideOverlay();
    return;
  }
  subtitleOverlay.replaceChildren();
  for (const cue of active) {
    const line = document.createElement('span');
    line.className = 'subtitle-cue';
    line.dir = 'auto';
    // Cue text only: never innerHTML, so untrusted subtitle files cannot inject markup.
    line.textContent = cueDisplayText(cue.text);
    subtitleOverlay.append(line);
  }
  subtitleOverlay.hidden = false;
}

async function loadSubtitle(url) {
  const seq = ++state.subtitleLoadSequence;
  if (state.subtitleAbortController) state.subtitleAbortController.abort();
  const controller = new AbortController();
  state.subtitleAbortController = controller;
  showSubtitleStatus('');
  hideOverlay();
  try {
    // Same-origin uploaded subtitles are served as a relative path; make it absolute
    // with location.origin before using URL API so new URL() always gets a full URL.
    const absoluteUrl = url.startsWith('/') ? location.origin + url : url;
    // Every browser fetches the file itself. CORS is enforced by the subtitle host.
    const response = await fetch(absoluteUrl, { mode: 'cors', credentials: 'omit', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const { text } = decodeSubtitleBytes(bytes);
    const extension = new URL(absoluteUrl).pathname.toLowerCase().match(/\.(vtt|srt)$/)?.[1] || '';
    const vtt = vttFromSubtitle(text, extension);
    if (seq !== state.subtitleLoadSequence || !state.subtitleEnabled || state.subtitleUrl !== url) return;

    removeTrack();
    const blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt;charset=utf-8' }));
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = 'Subtitles';
    track.dataset.url = url;
    track.src = blobUrl;
    track.addEventListener('load', () => {
      if (seq !== state.subtitleLoadSequence) return;
      showSubtitleStatus('');
      renderActiveCues();
    });
    track.addEventListener('error', () => {
      if (seq !== state.subtitleLoadSequence) return;
      showSubtitleStatus('Could not load subtitles (invalid subtitle file).');
    });
    state.subtitleBlobUrl = blobUrl;
    state.subtitleTrack = track;
    // Cues are parsed by the browser into the TextTrack; our overlay renders them
    // as plain text so layout/RTL work consistently on desktop, Android and fullscreen.
    video.append(track);
    track.track.mode = 'hidden';
    renderActiveCues();
  } catch (error) {
    if (seq !== state.subtitleLoadSequence || controller.signal.aborted) return;
    removeTrack();
    hideOverlay();
    const message = error?.message?.startsWith('HTTP ')
      ? `Could not load subtitles (${error.message}).`
      : 'Could not load subtitles (check the link, CORS, or file format).';
    showSubtitleStatus(message);
  }
}

function syncTrack() {
  if (!state.subtitleEnabled || !state.subtitleUrl) {
    removeTrack();
    hideOverlay();
    return;
  }
  if (state.subtitleTrack?.dataset?.url !== state.subtitleUrl) {
    void loadSubtitle(state.subtitleUrl);
  }
}

export function applySubtitleUrl(url) {
  const next = typeof url === 'string' ? url.trim() : '';
  if (next === state.subtitleUrl) return;
  if (state.subtitleAbortController) state.subtitleAbortController.abort();
  state.subtitleLoadSequence += 1;
  removeTrack();
  hideOverlay();
  showSubtitleStatus('');
  state.subtitleUrl = next;
  // Per-browser cue offset resets whenever the subtitle changes.
  state.subtitleOffset = 0;
  saveOffset(0);
  updateOffsetUi();
  syncTrack();
}

export function resetSubtitles() {
  if (state.subtitleAbortController) state.subtitleAbortController.abort();
  state.subtitleLoadSequence += 1;
  state.subtitleUrl = '';
  state.subtitleOffset = 0;
  saveOffset(0);
  updateOffsetUi();
  removeTrack();
  hideOverlay();
  showSubtitleStatus('');
}

export function toggleSubtitles() {
  state.subtitleEnabled = !state.subtitleEnabled;
  savePreference(state.subtitleEnabled);
  updateToggleUi();
  if (!state.subtitleEnabled) showSubtitleStatus('');
  syncTrack();
}

export function initSubtitles() {
  state.subtitleEnabled = loadPreference();
  state.subtitleOffset = loadOffset();
  updateToggleUi();
  updateOffsetUi();

  subtitleToggle.addEventListener('click', toggleSubtitles);
  subtitleFsToggle.addEventListener('click', toggleSubtitles);
  subtitleOffsetMinus.addEventListener('click', () => setOffset(state.subtitleOffset - OFFSET_STEP));
  subtitleOffsetPlus.addEventListener('click', () => setOffset(state.subtitleOffset + OFFSET_STEP));
  video.addEventListener('timeupdate', renderActiveCues);
  video.addEventListener('seeked', renderActiveCues);
}
