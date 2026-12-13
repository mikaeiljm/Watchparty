import { input, qualityControl, qualitySelector, video } from './dom.js';
import { state } from './state.js';
import { requestJson } from './api.js';
import { showStatus } from './ui.js';

export function resetQualitySelector() {
  qualitySelector.replaceChildren();
  qualityControl.hidden = true;
}

export function clearPlayer() {
  if (state.hls) {
    state.hls.destroy();
    state.hls = undefined;
  }
  state.activeMedia = null;
  if (!video.paused) {
    state.ignoredPauseEvents += 1;
    video.pause();
  }
  video.removeAttribute('src');
  video.load();
  state.hlsFailureShown = false;
  resetQualitySelector();
}

export function describeMediaError() {
  const mediaError = video.error;
  if (!mediaError) return 'The browser did not provide a media error detail.';
  const labels = {
    1: 'playback was aborted',
    2: 'a network error occurred while loading the stream',
    3: 'the stream could not be decoded',
    4: 'the stream format or source is unsupported',
  };
  return `MediaError ${mediaError.code}: ${mediaError.message || labels[mediaError.code] || 'unknown media error'}.`;
}

function addQualityOption(value, label) {
  const option = document.createElement('option');
  option.value = String(value);
  option.textContent = label;
  qualitySelector.append(option);
}

function showHlsLevels(levels) {
  if (!Array.isArray(levels) || levels.length === 0) return;
  qualitySelector.replaceChildren();
  addQualityOption(-1, 'Auto');
  levels.forEach((level, index) => {
    const bitrateLabel = Number.isFinite(level.bitrate) ? `${Math.round(level.bitrate / 1000)} kbps` : `Quality ${index + 1}`;
    const label = level.name || (level.height ? `${level.height}p` : bitrateLabel);
    addQualityOption(index, label);
  });
  qualitySelector.value = '-1';
  qualityControl.hidden = false;
}

function showFileQualities(qualities, selectedUrl) {
  if (!Array.isArray(qualities) || qualities.length < 2) return;
  qualitySelector.replaceChildren();
  qualities.forEach((quality, index) => {
    addQualityOption(index, quality.profile || `Quality ${index + 1}`);
  });
  const selectedIndex = qualities.findIndex((quality) => quality.url === selectedUrl);
  qualitySelector.value = String(selectedIndex >= 0 ? selectedIndex : qualities.length - 1);
  qualityControl.hidden = false;
}

function playHls(url, loadId) {
  state.activeMedia = { kind: 'hls', url, loadId };
  // Prefer hls.js wherever MSE is available: native HLS (common on phones)
  // does not expose levels or a quality-switch API.
  if (!window.Hls || !Hls.isSupported()) {
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;
      video.load();
      showStatus('HLS stream loaded. Quality selection is unavailable in this browser. Press play to start.');
      return;
    }
    throw new Error('This browser does not support HLS playback (native HLS and hls.js are both unavailable).');
  }

  const instance = new Hls();
  state.hls = instance;
  instance.on(Hls.Events.MANIFEST_PARSED, () => {
    if (loadId === state.videoLoadSequence && state.hls === instance) showHlsLevels(instance.levels);
  });
  instance.on(Hls.Events.LEVELS_UPDATED, () => {
    if (loadId === state.videoLoadSequence && state.hls === instance) showHlsLevels(instance.levels);
  });
  instance.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal || loadId !== state.videoLoadSequence || state.hls !== instance) return;
    state.hlsFailureShown = true;
    const reason = data.reason || data.error?.message || data.details || 'No detailed HLS error was provided by the browser.';
    showStatus(`HLS playback failed (${data.type}, ${data.details || 'unknown detail'}): ${reason}. The stream was not proxied.`, true);
    resetQualitySelector();
    instance.destroy();
    if (state.hls === instance) state.hls = undefined;
  });
  instance.loadSource(url);
  instance.attachMedia(video);
  showStatus('Loading HLS stream…');
}

function playFile(url, extension, qualities = null, profile = null, loadId) {
  state.activeMedia = { kind: 'file', extension, qualities, url, loadId };
  video.src = url;
  video.load();
  showFileQualities(qualities, url);
  const qualityLabel = profile ? ` (${profile})` : '';
  showStatus(`${extension.toUpperCase()} stream loaded${qualityLabel}. Press play to start.`);
}

function directLinkFromInput(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter a valid video URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Video links must use http:// or https://.');
  }
  if (url.username || url.password) throw new Error('Video URLs with embedded usernames or passwords are not accepted.');

  const hostname = url.hostname.toLowerCase();
  const isAparat = hostname === 'aparat.com' || hostname.endsWith('.aparat.com');
  if (isAparat) return { kind: 'aparat', url };

  const match = url.pathname.match(/\.([a-z0-9]+)$/i);
  const extension = match?.[1].toLowerCase();
  if (!['mp4', 'webm', 'mkv', 'm3u8'].includes(extension)) {
    throw new Error('Use a direct link ending in .mp4, .webm, .mkv, or .m3u8 (the URL query string is ignored), or an Aparat page link.');
  }
  if (window.location.protocol === 'https:' && url.protocol === 'http:') {
    throw new Error('This page uses HTTPS, so the browser blocks this HTTP video link as mixed content. Use an HTTPS video link.');
  }
  return { kind: 'direct', url, extension };
}

export async function loadVideoUrl(originalUrl, loadId = ++state.videoLoadSequence) {
  state.qualityLoadSequence += 1;
  const isCurrentLoad = () => loadId === state.videoLoadSequence;
  const source = directLinkFromInput(originalUrl);
  let stream;

  if (source.kind === 'aparat') {
    if (source.url.protocol !== 'https:') throw new Error('Aparat links must use HTTPS.');
    if (isCurrentLoad()) showStatus('Fetching video information…');
    try {
      stream = await requestJson(`/api/watchparty/resolve?url=${encodeURIComponent(source.url.href)}`);
    } catch (error) {
      if (!isCurrentLoad()) return null;
      throw error;
    }
  } else {
    stream = { type: source.extension === 'm3u8' ? 'hls' : source.extension, url: source.url.href };
  }

  if (!isCurrentLoad()) return null;
  clearPlayer();
  state.currentOriginalUrl = originalUrl;
  input.value = originalUrl;
  if (stream.type === 'hls') {
    playHls(stream.url, loadId);
  } else if (stream.type === 'mp4' || stream.type === 'webm' || stream.type === 'mkv') {
    playFile(stream.url, stream.type, stream.qualities, stream.profile, loadId);
  } else {
    throw new Error('The server returned an unknown stream type.');
  }
  return loadId;
}

export function waitForVideoMetadata(timeoutMs = 15000) {
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('error', onError);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(describeMediaError()));
    };
    video.addEventListener('loadedmetadata', onReady, { once: true });
    video.addEventListener('error', onError, { once: true });
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for video metadata.'));
    }, timeoutMs);
  });
}
