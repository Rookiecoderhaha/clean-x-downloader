const CACHE_TTL_SECONDS = 3600; // 1 hour

const ALLOWED_HOSTS = new Set([
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "x.com",
  "www.x.com",
  "mobile.x.com",
]);

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Handle API endpoint
    if (url.pathname === "/api/media") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "Method not allowed." }, 405, {
          Allow: "GET",
        });
      }
      return handleMediaRequest(request, url, env, ctx);
    }

    // Block unknown /api/* paths cleanly
    if (url.pathname.startsWith("/api/")) {
      return jsonResponse({ error: "Endpoint not found." }, 404);
    }

    // Serve static frontend files from ./public
    return env.ASSETS.fetch(request);
  },
};

async function handleMediaRequest(request, url, env, ctx) {
  const rawInput = url.searchParams.get("url") || "";
  const tweetInfo = extractTweetInfo(rawInput);

  if (!tweetInfo) {
    return jsonResponse(
      {
        error:
          "Please enter a valid public X (Twitter) post URL containing /status/<id>.",
      },
      400
    );
  }

  // Deterministic cache key keyed by tweet ID (ignores tracking params like ?s=20)
  const cache = caches.default;
  const cacheKey = new Request(
    `${url.origin}/__cache/tweet/${tweetInfo.id}`,
    { method: "GET" }
  );

  const cached = await cache.match(cacheKey);
  if (cached) {
    const hit = new Response(cached.body, cached);
    hit.headers.set("X-Cache", "HIT");
    return hit;
  }

  try {
    const data = env.X_BEARER_TOKEN
      ? await fetchFromXApi(tweetInfo.id, env.X_BEARER_TOKEN)
      : await fetchFromFxTwitter(tweetInfo.screenName, tweetInfo.id);

    if (!data.media.length) {
      return jsonResponse(
        { error: "No downloadable video or GIF was found in this post." },
        404
      );
    }

    const response = jsonResponse(data, 200, {
      "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
      "X-Cache": "MISS",
    });

    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  } catch (err) {
    if (err instanceof ApiError) {
      return jsonResponse({ error: err.message }, err.status);
    }
    return jsonResponse(
      { error: "Could not fetch media metadata right now. Please try again." },
      502
    );
  }
}

function extractTweetInfo(rawUrl) {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Accept pasted links with or without https://
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }

  // Matches /user/status/123, /i/status/123, and /i/web/status/123
  const match = parsed.pathname.match(
    /^\/(?:i\/web|([A-Za-z0-9_]{1,15}))\/status\/(\d{1,25})(?:\/|$)/i
  );
  if (!match) return null;

  const maybeUser = match[1];
  return {
    id: match[2],
    screenName:
      maybeUser && maybeUser.toLowerCase() !== "i" ? maybeUser : "i",
  };
}

async function fetchFromXApi(tweetId, bearerToken) {
  const endpoint = new URL(`https://api.x.com/2/tweets/${tweetId}`);
  endpoint.searchParams.set("expansions", "attachments.media_keys,author_id");
  endpoint.searchParams.set(
    "media.fields",
    "type,url,preview_image_url,duration_ms,width,height,variants"
  );
  endpoint.searchParams.set("tweet.fields", "text,created_at");
  endpoint.searchParams.set("user.fields", "name,username");

  const res = await fetch(endpoint.toString(), {
    headers: {
      Authorization: `Bearer ${bearerToken}`,
      Accept: "application/json",
    },
  });

  if (res.status === 429) {
    throw new ApiError(
      429,
      "X API rate limit reached. Please wait a few moments and try again."
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new ApiError(
      502,
      "Upstream API credentials were rejected. Check your X_BEARER_TOKEN secret."
    );
  }
  if (!res.ok) {
    throw new ApiError(502, "Failed to read post details from the X API.");
  }

  const payload = await res.json();

  if (!payload.data) {
    const errList = Array.isArray(payload.errors) ? payload.errors : [];
    const firstErr = errList[0]?.type || "";
    const detail = (errList[0]?.detail || "").toLowerCase();

    if (
      firstErr.includes("not-authorized") ||
      detail.includes("protected") ||
      detail.includes("not authorized")
    ) {
      throw new ApiError(401, "This post is private or protected.");
    }
    throw new ApiError(404, "Post not found or it may have been deleted.");
  }

  const mediaMap = new Map(
    (payload.includes?.media || []).map((item) => [item.media_key, item])
  );
  const author = (payload.includes?.users || []).find(
    (u) => u.id === payload.data.author_id
  );

  const orderedKeys =
    payload.data.attachments?.media_keys || Array.from(mediaMap.keys());

  const media = [];
  for (const key of orderedKeys) {
    const item = mediaMap.get(key);
    if (!item || (item.type !== "video" && item.type !== "animated_gif")) {
      continue;
    }

    const type = item.type === "animated_gif" ? "gif" : "video";
    const variants = normaliseVariants(
      item.variants || [],
      type,
      item.width,
      item.height
    );
    if (!variants.length) continue;

    media.push({
      type,
      thumbnail: isSafeHttpsUrl(item.preview_image_url),
      durationSec:
        typeof item.duration_ms === "number" ? item.duration_ms / 1000 : null,
      width: item.width || variants[0].width || null,
      height: item.height || variants[0].height || null,
      variants,
    });
  }

  return {
    id: tweetId,
    source: "x-api",
    author: {
      name: author?.name || "X User",
      handle: author?.username || "",
    },
    text: payload.data.text || "",
    media,
  };
}

async function fetchFromFxTwitter(screenName, tweetId) {
  const endpoint = `https://api.fxtwitter.com/${encodeURIComponent(
    screenName
  )}/status/${tweetId}`;

  const res = await fetch(endpoint, {
    headers: {
      Accept: "application/json",
      // Update with your actual site domain once deployed
      "User-Agent": "CleanXDownloader/1.0 (+https://example.com)",
    },
  });

  if (res.status === 429) {
    throw new ApiError(
      429,
      "Upstream rate limit reached. Please wait a moment and try again."
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new ApiError(401, "This post is private or protected.");
  }
  if (res.status === 404) {
    throw new ApiError(404, "Post not found or it may have been deleted.");
  }
  if (!res.ok) {
    throw new ApiError(502, "Upstream metadata service returned an error.");
  }

  const payload = await res.json();
  const code = Number(payload.code);

  if (code === 401 || code === 403) {
    throw new ApiError(401, "This post is private or protected.");
  }
  if (code === 404 || !payload.tweet) {
    throw new ApiError(404, "Post not found or it may have been deleted.");
  }
  if (code && code !== 200) {
    throw new ApiError(502, "Could not read post metadata from upstream.");
  }

  const tweet = payload.tweet;
  const rawItems = Array.isArray(tweet.media?.all)
    ? tweet.media.all.filter((m) => m.type === "video" || m.type === "gif")
    : Array.isArray(tweet.media?.videos)
      ? tweet.media.videos
      : [];

  const media = [];
  for (const item of rawItems) {
    const type = item.type === "gif" ? "gif" : "video";
    const candidates = [
      ...(Array.isArray(item.variants) ? item.variants : []),
      ...(Array.isArray(item.formats) ? item.formats : []),
    ];

    if (item.url) {
      candidates.push({
        url: item.url,
        content_type: "video/mp4",
        bitrate: item.bitrate ?? item.bit_rate ?? 0,
      });
    }

    const variants = normaliseVariants(
      candidates,
      type,
      item.width,
      item.height
    );
    if (!variants.length) continue;

    media.push({
      type,
      thumbnail: isSafeHttpsUrl(item.thumbnail_url || item.thumbnail),
      durationSec: typeof item.duration === "number" ? item.duration : null,
      width: item.width || variants[0].width || null,
      height: item.height || variants[0].height || null,
      variants,
    });
  }

  return {
    id: tweetId,
    source: "fxtwitter",
    author: {
      name: tweet.author?.name || "X User",
      handle: tweet.author?.screen_name || "",
    },
    text: tweet.text || "",
    media,
  };
}

function normaliseVariants(rawVariants, type, fallbackWidth, fallbackHeight) {
  const seen = new Set();
  const output = [];

  for (const v of rawVariants) {
    const contentType = (v.content_type || v.container || "").toLowerCase();
    const safeUrl = isSafeHttpsUrl(v.url);
    if (!safeUrl || seen.has(safeUrl)) continue;

    const looksMp4 =
      contentType === "video/mp4" ||
      contentType === "mp4" ||
      /\.mp4(?:$|\?)/i.test(safeUrl);
    if (!looksMp4) continue;

    seen.add(safeUrl);

    const parsedDims = parseResolutionFromUrl(safeUrl);
    const width = parsedDims.width || v.width || null;
    const height = parsedDims.height || v.height || null;
    const bitrate = Number(v.bit_rate ?? v.bitrate ?? 0) || 0;

    output.push({
      url: safeUrl,
      bitrate,
      width,
      height,
      label: buildVariantLabel(width, height, bitrate, type),
    });
  }

  output.sort((a, b) => {
    if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    return (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0);
  });

  // Apply post-level dimensions when there is a single MP4 (common for GIFs)
  if (output.length === 1 && !output[0].width && fallbackWidth && fallbackHeight) {
    output[0].width = fallbackWidth;
    output[0].height = fallbackHeight;
    output[0].label = buildVariantLabel(
      fallbackWidth,
      fallbackHeight,
      output[0].bitrate,
      type
    );
  }

  return output;
}

function parseResolutionFromUrl(mp4Url) {
  const match = mp4Url.match(/\/(\d{2,5})x(\d{2,5})\//);
  if (!match) return { width: null, height: null };
  return { width: Number(match[1]), height: Number(match[2]) };
}

function buildVariantLabel(width, height, bitrate, type) {
  if (width && height) {
    return type === "gif" ? `${width}×${height} (GIF MP4)` : `${width}×${height}`;
  }
  if (bitrate > 0) {
    return `${Math.round(bitrate / 1000)} kbps`;
  }
  return type === "gif" ? "MP4 (GIF)" : "MP4";
}

function isSafeHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:") return null;
    // Production hardening: optionally restrict host to *.twimg.com
    return parsed.toString();
  } catch {
    return null;
  }
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...extraHeaders,
    },
  });
}
