const form = document.querySelector('#video-form');
const input = document.querySelector('#video-url');
const button = document.querySelector('#play-button');
const video = document.querySelector('#video');
const status = document.querySelector('#status');
const qualityControl = document.querySelector('#quality-control');
const qualitySelector = document.querySelector('#quality-selector');
let hls;
let activeMedia = null;
let hlsFailureShown = false;

function showStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle('error', isError);
}

function resetQualitySelector() {
  qualitySelector.replaceChildren();
  qualityControl.hidden = true;
}

function clearPlayer() {
  if (hls) {
    hls.destroy();
    hls = undefined;
  }
  video.pause();
  video.removeAttribute('src');
  video.load();
  activeMedia = null;
  hlsFailureShown = false;
  resetQualitySelector();
}

function describeMediaError() {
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
    const label = level.name || (level.height ? `${level.height}p` : `${Math.round(level.bitrate / 1000)} kbps`);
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

function playHls(url) {
  activeMedia = { kind: 'hls' };
  if (video.canPlayType('application/vnd.apple.mpegurl')) {
    // Native HLS does not expose a portable quality switch API.
    video.src = url;
    video.load();
    showStatus('HLS stream loaded. Press play to start.');
    return;
  }
  if (!window.Hls || !Hls.isSupported()) {
    throw new Error('This browser does not support HLS playback (native HLS and hls.js are both unavailable).');
  }

  const instance = new Hls();
  hls = instance;
  instance.on(Hls.Events.MANIFEST_PARSED, () => {
    if (hls === instance) showHlsLevels(instance.levels);
  });
  instance.on(Hls.Events.ERROR, (_event, data) => {
    if (!data.fatal) return;
    hlsFailureShown = true;
    const reason = data.reason || data.error?.message || data.details || 'No detailed HLS error was provided by the browser.';
    showStatus(`HLS playback failed (${data.type}, ${data.details || 'unknown detail'}): ${reason}. The stream was not proxied.`, true);
    resetQualitySelector();
    instance.destroy();
    if (hls === instance) hls = undefined;
  });
  instance.loadSource(url);
  instance.attachMedia(video);
  showStatus('Loading HLS stream…');
}

function playFile(url, extension, qualities = null, profile = null) {
  activeMedia = { kind: 'file', extension };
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
    throw new Error('Direct links must end in .mp4, .webm, .mkv, or .m3u8 (the URL query string is ignored).');
  }
  if (window.location.protocol === 'https:' && url.protocol === 'http:') {
    throw new Error('This page uses HTTPS, so the browser blocks this HTTP video link as mixed content. Use an HTTPS video link.');
  }
  return { kind: 'direct', url, extension };
}

video.addEventListener('error', () => {
  if (hlsFailureShown) return;
  if (activeMedia?.extension === 'mkv') {
    showStatus(`پخش فایل MKV ناموفق بود. ممکن است مرورگر یا سیستم‌عامل از فرمت یا کُدک این فایل پشتیبانی نکند. خطای رسانه: ${describeMediaError()}`, true);
    return;
  }
  showStatus(`Playback failed. ${describeMediaError()} The browser may block this stream because of CORS or referrer restrictions; no proxy is used.`, true);
});

qualitySelector.addEventListener('change', () => {
  if (hls) {
    hls.currentLevel = Number(qualitySelector.value);
    return;
  }

  if (activeMedia?.kind !== 'file') return;
  const qualities = activeMedia.qualities;
  const selected = qualities?.[Number(qualitySelector.value)];
  if (!selected) return;

  const currentTime = video.currentTime;
  const wasPlaying = !video.paused && !video.ended;
  const extension = activeMedia.extension;
  const switchToken = (activeMedia.switchToken || 0) + 1;
  activeMedia = { ...activeMedia, switchToken };
  video.addEventListener('loadedmetadata', () => {
    if (activeMedia?.switchToken !== switchToken) return;
    if (Number.isFinite(currentTime)) video.currentTime = Math.min(currentTime, video.duration || currentTime);
    if (wasPlaying) video.play().catch((error) => showStatus(`Quality changed, but playback did not resume: ${error.message}`, true));
  }, { once: true });
  video.src = selected.url;
  video.load();
  activeMedia = { kind: 'file', extension, qualities, switchToken };
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearPlayer();
  button.disabled = true;
  showStatus('Checking video link…');

  try {
    const source = directLinkFromInput(input.value.trim());
    if (source.kind === 'direct') {
      if (source.extension === 'm3u8') playHls(source.url.href);
      else playFile(source.url.href, source.extension);
      return;
    }

    if (source.url.protocol !== 'https:') {
      throw new Error('Aparat links must use HTTPS.');
    }
    showStatus('Fetching fresh video information from Aparat…');
    const response = await fetch(`/api/video?url=${encodeURIComponent(source.url.href)}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `The server returned HTTP ${response.status}.`);

    if (result.type === 'hls') {
      playHls(result.url);
    } else if (result.type === 'mp4') {
      activeMedia = { kind: 'file', extension: 'mp4', qualities: result.qualities };
      playFile(result.url, 'mp4', result.qualities, result.profile);
      activeMedia = { kind: 'file', extension: 'mp4', qualities: result.qualities };
    } else {
      throw new Error('The server returned an unknown stream type.');
    }
  } catch (error) {
    showStatus(error.message || 'Unable to load this video.', true);
  } finally {
    button.disabled = false;
  }
});
