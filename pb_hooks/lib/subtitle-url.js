// Shared server-side validation for optional subtitle URLs and uploaded WebVTT.
// External subtitle URLs are never fetched by the server; uploaded WebVTT is
// stored on the room and served from a dedicated same-origin route.
const SUBTITLE_URL =
  /^https?:\/\/[^\s\/?#]+(?::\d+)?\/[^\s?#]*\.(?:vtt|srt)(?:[?#].*)?$/i;
const MAX_UPLOADED_VTT_BYTES = 500 * 1024;
const MAX_UPLOADED_VTT_CUES = 5000;
const CUE_TIMING_LINE =
  /^(?:\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(?:\d{2}:)?\d{2}:\d{2}\.\d{3}(?:\s+.*)?$/;

function hostnameFromUrl(url) {
  const match = String(url || "").match(/^https?:\/\/([^\s\/?#]+)/i);
  if (!match) return "";
  let authority = match[1];
  const at = authority.lastIndexOf("@");
  if (at >= 0) authority = authority.slice(at + 1);
  let host = authority;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end >= 0 ? host.slice(1, end) : host.slice(1);
  } else {
    const colon = host.lastIndexOf(":");
    if (colon >= 0) host = host.slice(0, colon);
  }
  return host.toLowerCase().replace(/\.$/, "");
}

function parseNumericPart(part) {
  if (/^0x[0-9a-f]+$/i.test(part)) return parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return parseInt(part.slice(1), 8);
  if (/^\d+$/.test(part)) return parseInt(part, 10);
  return null;
}

function numericIpv4(host) {
  const parts = host.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const values = [];
  for (let i = 0; i < parts.length; i++) {
    const value = parseNumericPart(parts[i]);
    if (value === null) return null;
    const max = i === parts.length - 1 ? Math.pow(256, 5 - parts.length) - 1 : 255;
    if (value > max) return null;
    values.push(value);
  }
  let result = 0;
  for (let i = 0; i < values.length; i++) {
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

function isBlockedSubtitleHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host === "local" || host.endsWith(".local")) {
    return true;
  }
  if (host === "::1" || host === "::" || /^f[cd][0-9a-f]*:/i.test(host) || /^fe[89ab][0-9a-f]*:/i.test(host)) {
    return true;
  }
  if (host.startsWith("::ffff:")) {
    const tail = host.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) {
      const numeric = numericIpv4(tail);
      if (numeric !== null && isPrivateIpv4(numeric)) return true;
    }
  }
  const numeric = numericIpv4(host);
  return numeric !== null && isPrivateIpv4(numeric);
}

function utf8ByteLength(value) {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function validateSubtitleUrl(value) {
  const url = typeof value === "string" ? value.trim() : "";
  if (!url) return { ok: true, url: "" };
  if (url.length > 2000) {
    return { ok: false, error: "Subtitle URLs must be 2000 characters or fewer." };
  }
  if (!SUBTITLE_URL.test(url)) {
    return { ok: false, error: "Use an HTTP(S) subtitle link ending in .vtt or .srt." };
  }
  if (isBlockedSubtitleHost(hostnameFromUrl(url))) {
    return { ok: false, error: "Local network and loopback subtitle URLs are not allowed." };
  }
  return { ok: true, url: url };
}

function validateUploadedVtt(value) {
  if (typeof value !== "string" || !value) {
    return { ok: false, error: "Upload a valid WebVTT subtitle file." };
  }
  if (utf8ByteLength(value) > MAX_UPLOADED_VTT_BYTES) {
    return { ok: false, error: "Uploaded subtitles must be 500 KB or smaller." };
  }
  const normalized = value.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (!/^WEBVTT(?:[ \t]|$)/.test(lines[0] || "")) {
    return { ok: false, error: "Uploaded subtitles must start with WEBVTT." };
  }
  let cues = 0;
  for (const line of lines) {
    if (line.includes("-->")) {
      if (!CUE_TIMING_LINE.test(line)) {
        return { ok: false, error: "Uploaded subtitles contain an invalid cue timing." };
      }
      cues += 1;
      if (cues > MAX_UPLOADED_VTT_CUES) {
        return { ok: false, error: "Uploaded subtitles must have 5000 cues or fewer." };
      }
    }
  }
  if (cues === 0) {
    return { ok: false, error: "Uploaded subtitles must contain at least one cue." };
  }
  return { ok: true, vtt: normalized };
}

module.exports = {
  validateSubtitleUrl: validateSubtitleUrl,
  validateUploadedVtt: validateUploadedVtt,
  isBlockedSubtitleHost: isBlockedSubtitleHost,
  hostnameFromUrl: hostnameFromUrl,
};
