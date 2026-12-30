// Shared server-side validation for optional subtitle URLs.
// The server only validates and stores the URL; browsers fetch the file directly.
const SUBTITLE_URL =
  /^https?:\/\/[^\s\/?#]+(?::\d+)?\/[^\s?#]*\.(?:vtt|srt)(?:[?#].*)?$/i;

function validateSubtitleUrl(value) {
  const url = typeof value === "string" ? value.trim() : "";
  if (!url) return { ok: true, url: "" };
  if (url.length > 2000) {
    return { ok: false, error: "Subtitle URLs must be 2000 characters or fewer." };
  }
  if (!SUBTITLE_URL.test(url)) {
    return { ok: false, error: "Use an HTTP(S) subtitle link ending in .vtt or .srt." };
  }
  return { ok: true, url: url };
}

module.exports = {
  validateSubtitleUrl: validateSubtitleUrl,
};
