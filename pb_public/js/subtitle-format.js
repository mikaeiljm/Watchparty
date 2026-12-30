// Pure subtitle URL/format helpers (no DOM dependency).
const SUBTITLE_URL = /^https?:\/\/[^\s\/?#]+(?::\d+)?\/[^\s?#]*\.(?:vtt|srt)(?:[?#].*)?$/i;
const CUE_TIMING = /(?:^|\n)(?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}\.\d{3}/;

function normalizeText(text) {
  return String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
}

export function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

// Try strict UTF-8 first; fall back to windows-1256 for Persian subtitles.
export function decodeSubtitleBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  try {
    return { text: stripBom(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(u8)), encoding: 'utf-8' };
  } catch {
    return { text: stripBom(new TextDecoder('windows-1256').decode(u8)), encoding: 'windows-1256' };
  }
}

// Escape WebVTT inline markup so decoded cue text stays plain text.
function escapeCueLine(line) {
  return line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function hostnameFromUrl(url) {
  const match = String(url || '').match(/^https?:\/\/([^\s\/?#]+)/i);
  if (!match) return '';
  let authority = match[1];
  const at = authority.lastIndexOf('@');
  if (at >= 0) authority = authority.slice(at + 1);
  let host = authority;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    host = end >= 0 ? host.slice(1, end) : host.slice(1);
  } else {
    const colon = host.lastIndexOf(':');
    if (colon >= 0) host = host.slice(0, colon);
  }
  return host.toLowerCase().replace(/\.$/, '');
}

function parseNumericPart(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return parseInt(part.slice(1), 8);
  if (/^\d+$/.test(part)) return parseInt(part, 10);
  return null;
}

function numericIpv4(host) {
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const values = [];
  for (let i = 0; i < parts.length; i += 1) {
    const value = parseNumericPart(parts[i]);
    if (value === null) return null;
    const max = i === parts.length - 1 ? Math.pow(256, 5 - parts.length) - 1 : 255;
    if (value > max) return null;
    values.push(value);
  }
  let result = 0;
  for (let i = 0; i < values.length; i += 1) {
    const multiplier = i === values.length - 1 ? Math.pow(256, 4 - i) : 256;
    result = result * multiplier + values[i];
  }
  return result >>> 0;
}

function isPrivateIpv4(value) {
  const a = (value >>> 24) & 255;
  const b = (value >>> 16) & 255;
  return a === 0 || a === 10 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168);
}

export function isBlockedSubtitleHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'local' || host.endsWith('.local')) {
    return true;
  }
  if (host === '::1' || host === '::' || /^f[cd][0-9a-f]*:/i.test(host) || /^fe[89ab][0-9a-f]*:/i.test(host)) {
    return true;
  }
  if (host.startsWith('::ffff:')) {
    const tail = host.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) {
      const numeric = numericIpv4(tail);
      if (numeric !== null && isPrivateIpv4(numeric)) return true;
    }
  }
  const numeric = numericIpv4(host);
  return numeric !== null && isPrivateIpv4(numeric);
}

export function validateSubtitleUrl(value, pageProtocol = '') {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url) return '';
  if (url.length > 2000) throw new Error('Subtitle URLs must be 2000 characters or fewer.');
  if (!SUBTITLE_URL.test(url)) throw new Error('Use an HTTP(S) subtitle link ending in .vtt or .srt.');
  if (isBlockedSubtitleHost(hostnameFromUrl(url))) {
    throw new Error('Local network and loopback subtitle URLs are not allowed.');
  }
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
  const vtt = isSrt && !/^WEBVTT(?:[ \t]|$)/.test(normalized)
    ? srtToVtt(normalized)
    : sanitizeVtt(normalized);
  if (!CUE_TIMING.test(vtt)) {
    throw new Error('The subtitle file does not contain valid cues.');
  }
  return vtt;
}
