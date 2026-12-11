const express = require('express');
const path = require('node:path');

const app = express();
const port = Number(process.env.PORT) || 3000;
const apiEndpoints = [
  (hash) => `https://www.aparat.com/api/fa/v1/video/video/show/videohash/${hash}`,
  (hash) => `https://www.aparat.com/etc/api/video/videohash/${hash}`,
];

app.use(express.static(path.join(__dirname, 'public')));

function extractAparatHash(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Enter a valid Aparat video URL, such as https://www.aparat.com/v/psypuuy.');
  }

  const hostname = url.hostname.toLowerCase();
  const isAparatHost = hostname === 'aparat.com' || hostname.endsWith('.aparat.com');
  if (url.protocol !== 'https:' || !isAparatHost || url.username || url.password || (url.port && url.port !== '443')) {
    throw new Error('Only HTTPS URLs hosted on aparat.com are accepted.');
  }

  const match = url.pathname.match(/^\/v\/([a-zA-Z0-9_-]+)\/?$/);
  if (!match) {
    throw new Error('That Aparat URL does not contain a video hash in the expected /v/HASH format.');
  }
  return match[1];
}

function streamFromSampleShape(payload) {
  const attributes = payload?.data?.attributes;
  if (payload?.data?.type !== 'VideoShow' || !attributes || typeof attributes !== 'object') {
    throw new Error('Aparat returned an unrecognized response format (expected data.type "VideoShow" and data.attributes).');
  }

  if (attributes.hls?.enable === true && typeof attributes.hls.link === 'string') {
    return { type: 'hls', url: checkedStreamUrl(attributes.hls.link) };
  }

  const mp4Links = Array.isArray(attributes.file_link_all) ? attributes.file_link_all : [];
  const qualities = mp4Links.flatMap((quality) => {
    if (!Array.isArray(quality?.urls)) return [];
    const url = quality.urls.find((candidate) => typeof candidate === 'string' && /\.mp4(?:[?#]|$)/i.test(candidate));
    if (!url) return [];
    return [{ profile: quality.profile || null, url: checkedStreamUrl(url) }];
  });
  if (qualities.length) {
    const selected = qualities[qualities.length - 1];
    return { type: 'mp4', ...selected, qualities };
  }

  throw new Error('Aparat returned no enabled HLS stream or MP4 link in the expected fields.');
}

function checkedStreamUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Aparat returned an invalid stream URL.');
  }
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || !(hostname === 'aparat.com' || hostname.endsWith('.aparat.com'))) {
    throw new Error('Aparat returned a stream URL outside aparat.com.');
  }
  return url.href;
}

async function fetchVideoInfo(hash) {
  const errors = [];
  for (const endpoint of apiEndpoints) {
    const apiUrl = endpoint(encodeURIComponent(hash));
    try {
      const response = await fetch(apiUrl, {
        headers: { Accept: 'application/json', 'User-Agent': 'WatchPartyPOC/1.0' },
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) {
        errors.push(`${new URL(apiUrl).pathname}: Aparat returned HTTP ${response.status}.`);
        continue;
      }

      let payload;
      try {
        payload = await response.json();
      } catch {
        errors.push(`${new URL(apiUrl).pathname}: Aparat did not return valid JSON.`);
        continue;
      }

      try {
        return streamFromSampleShape(payload);
      } catch (error) {
        errors.push(`${new URL(apiUrl).pathname}: ${error.message}`);
      }
    } catch (error) {
      errors.push(`${new URL(apiUrl).pathname}: ${error.name === 'TimeoutError' ? 'request timed out' : 'request failed'} (${error.message}).`);
    }
  }

  const error = new Error(`Could not get a playable stream from Aparat. ${errors.join(' ')}`);
  error.status = 502;
  throw error;
}

app.get('/api/video', async (req, res) => {
  let hash;
  try {
    hash = extractAparatHash(String(req.query.url || ''));
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  try {
    const stream = await fetchVideoInfo(hash);
    return res.json({ hash, ...stream });
  } catch (error) {
    console.error(`Aparat lookup failed for ${hash}: ${error.message}`);
    return res.status(error.status || 502).json({ error: error.message });
  }
});

app.listen(port, () => {
  console.log(`Watch-party proof of concept listening at http://localhost:${port}`);
});
