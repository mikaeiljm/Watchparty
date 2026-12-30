// Pure subtitle URL/format helpers (no DOM dependency).
const SUBTITLE_URL = /^https?:\/\/[^\s\/?#]+(?::\d+)?\/[^\s?#]*\.(?:vtt|srt)(?:[?#].*)?$/i;
const CUE_TIMING = /(?:^|\n)(?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}\.\d{3}/;

function normalizeText(text) {
  return String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

// Escape WebVTT inline markup so decoded cue text stays plain text.
function escapeCueLine(line) {
  return line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function validateSubtitleUrl(value, pageProtocol = '') {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url) return '';
  if (url.length > 2000) throw new Error('Subtitle URLs must be 2000 characters or fewer.');
  if (!SUBTITLE_URL.test(url)) throw new Error('Use an HTTP(S) subtitle link ending in .vtt or .srt.');
  if (pageProtocol === 'https:' && /^http:/i.test(url)) {
    throw new Error('This page uses HTTPS, so the browser blocks this HTTP subtitle link as mixed content. Use an HTTPS subtitle link.');
  }
  return url;
}

export function srtToVtt(text) {
  const normalized = normalizeText(text);
  const converted = normalized.split('\n').map((line) => {
    if (line.includes('-->')) {
      // SRT uses commas before milliseconds; WebVTT uses dots.
      return line.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    }
    return escapeCueLine(line);
  }).join('\n');
  return 'WEBVTT\n\n' + converted.trim();
}

export function sanitizeVtt(text) {
  const normalized = normalizeText(text);
  const lines = normalized.split('\n');
  if (!/^WEBVTT(?:\s|$)/.test(lines[0] || '')) {
    throw new Error('The subtitle file is not valid WebVTT.');
  }
  return lines.map((line, index) => (
    index === 0 || line.includes('-->') ? line : escapeCueLine(line)
  )).join('\n').trim();
}

export function vttFromSubtitle(text, extension) {
  const normalized = normalizeText(text);
  const isSrt = String(extension || '').toLowerCase() === 'srt';
  const vtt = isSrt && !/^WEBVTT(?:\s|$)/.test(normalized)
    ? srtToVtt(normalized)
    : sanitizeVtt(normalized);
  if (!CUE_TIMING.test(vtt)) {
    throw new Error('The subtitle file does not contain valid cues.');
  }
  return vtt;
}
