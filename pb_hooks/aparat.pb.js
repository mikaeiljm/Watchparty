/// <reference path="../pb_data/types.d.ts" />

routerAdd("GET", "/api/watchparty/aparat", (e) => {
  // PocketBase serializes each route handler into an isolated JSVM context.
  // Keep the resolver helpers inside this handler so they are available here.
  const input = e.request.url.query().get("url");
  const videoMatch = String(input || "").match(
    /^https:\/\/(?:[a-z0-9-]+\.)*aparat\.com(?::443)?\/v\/([a-z0-9_-]+)\/?(?:[?#].*)?$/i,
  );
  if (!videoMatch) {
    return e.json(400, {
      error: "Only HTTPS Aparat video URLs in /v/HASH format are accepted.",
    });
  }

  const hash = videoMatch[1];
  const endpoints = [
    "https://www.aparat.com/api/fa/v1/video/video/show/videohash/" + hash,
    "https://www.aparat.com/etc/api/video/videohash/" + hash,
  ];
  const errors = [];

  function checkedStreamUrl(value) {
    if (
      typeof value !== "string" ||
      !/^https:\/\/(?:[a-z0-9-]+\.)*aparat\.com(?:[\/:?#]|$)/i.test(value)
    ) {
      throw new Error("Aparat returned a stream URL outside HTTPS aparat.com.");
    }
    return value;
  }

  function parseVideoInfo(payload) {
    const data = payload && payload.data;
    const attributes = data && data.attributes;
    if (!data || data.type !== "VideoShow" || !attributes) {
      throw new Error(
        'Aparat returned an unrecognized response format (expected data.type "VideoShow" and data.attributes).',
      );
    }

    if (attributes.hls && attributes.hls.enable === true && typeof attributes.hls.link === "string") {
      return { type: "hls", url: checkedStreamUrl(attributes.hls.link) };
    }

    const links = Array.isArray(attributes.file_link_all) ? attributes.file_link_all : [];
    const qualities = [];
    links.forEach((quality) => {
      if (!quality || !Array.isArray(quality.urls)) return;
      const url = quality.urls.find(
        (candidate) => typeof candidate === "string" && /\.mp4(?:[?#]|$)/i.test(candidate),
      );
      if (url) {
        qualities.push({ profile: quality.profile || null, url: checkedStreamUrl(url) });
      }
    });

    if (qualities.length) {
      const selected = qualities[qualities.length - 1];
      return {
        type: "mp4",
        url: selected.url,
        profile: selected.profile,
        qualities: qualities,
      };
    }

    throw new Error("Aparat returned no enabled HLS stream or MP4 link in the expected fields.");
  }

  for (let i = 0; i < endpoints.length; i++) {
    try {
      const response = $http.send({
        url: endpoints[i],
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "WatchPartyPOC/1.0",
        },
        timeout: 12,
      });

      if (response.statusCode !== 200) {
        errors.push("Aparat returned HTTP " + response.statusCode + " from endpoint " + (i + 1) + ".");
        continue;
      }

      try {
        const stream = parseVideoInfo(response.json);
        stream.hash = hash;
        return e.json(200, stream);
      } catch (error) {
        errors.push("Endpoint " + (i + 1) + ": " + String(error));
      }
    } catch (error) {
      errors.push("Endpoint " + (i + 1) + " request failed: " + String(error));
    }
  }

  return e.json(502, {
    error: "Could not get a playable stream from Aparat. " + errors.join(" "),
  });
});
