"use strict";

const crypto = require("crypto");

const SOURCE_PLAYLIST_URL = "https://sxcce.dpdns.org/jtv.m3u";
const STREAM_USER_AGENT = "plaYtv/7.1.4 (Linux;Android 10) 1.0";
const SOURCE_TTL_MS = 60 * 1000;
const SOURCE_STALE_MS = 15 * 60 * 1000;
const MPD_TTL_MS = 1500;
const MAX_LIVE_WINDOW_SECONDS = 90;
const CDN_TIMEOUT_MS = 15000;
const MAX_SEGMENT_CACHE = 250;

const SOURCE_NAME_ALIASES = {
  "Sony Entertainment Television HD": "SET HD",
  "Discovery Kids": "Discovery Kids Hindi",
  "Star Sports 1 HD": "Star Sports 1",
  "Sony Sports Ten 1 HD": "Sony Ten 1 HD",
  "Cartoon Network HD+": "Cartoon Network HD+ Hindi",
  "Star Pravah Pictures HD": "Star Pravah Picture HD",
  "&TV HD": "And TV HD",
  "Adhyatam TV": "Adhyatma TV",
};

// Channels whose source Jio MPD is no longer listed in jtv.m3u but are still
// served through the source server's HLS fallback. If the source playlist adds
// a DASH or direct HLS entry later, that takes precedence automatically.
const JPF_FALLBACK_SLUGS = {
  "Sony YAY": "SonyYAYHin_MOB",
};

function decodeBasicEntities(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function normalizeName(value) {
  return decodeBasicEntities(value)
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\+/g, " plus ")
    .replace(/[^a-z0-9]+/g, "");
}

function publicOrigin() {
  const domain = (process.env.APP_DOMAIN || "localhost").replace(/\/+$/, "");
  return `https://${domain}`;
}

function stripTokenQuery(url) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete("__hdnea__");
    return parsed.href;
  } catch (error) {
    return String(url || "").split("?")[0];
  }
}

function cookieFromUrl(url, fallback = null) {
  try {
    const token = new URL(url).searchParams.get("__hdnea__");
    if (token) return `__hdnea__=${token}`;
  } catch (error) {
    // ignore malformed urls
  }
  return fallback || null;
}

function isAllowedCdnUrl(url) {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return (
      parsed.protocol === "https:" &&
      (host.endsWith(".cdn.jio.com") || host.endsWith(".media.jio.com"))
    );
  } catch (error) {
    return false;
  }
}

function isSourceCdnUrl(url) {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === "jiotvbpkmob.cdn.jio.com"
    );
  } catch (error) {
    return false;
  }
}

function toHexFromBase64Url(value) {
  return Buffer.from(String(value || ""), "base64url").toString("hex");
}

function normalizeKid(value) {
  return String(value || "").replace(/-/g, "").toLowerCase();
}

function openSourceIndex(url) {
  try {
    const pathname = new URL(url).pathname;
    const mpd = pathname.match(/\/bpk-tv\/([^/]+)\//);
    return mpd ? mpd[1] : null;
  } catch (error) {
    return null;
  }
}

function curatedUrlSlug(url) {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\/(?:jpf\/m|jtv)\/([^/.]+)(?:\.m3u8)?$/i);
    return match ? match[1] : null;
  } catch (error) {
    return null;
  }
}

function parseSourcePlaylist(text) {
  const byName = new Map();
  const buckets = new Map();
  const byMpdSlug = new Map();
  const byHlsSlug = new Map();
  const byJpfSlug = new Map();
  const byPath = new Map();

  function bucketFor(name) {
    const key = normalizeName(name);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        name,
        mpdUrl: null,
        mpdSlug: null,
        hlsUrl: null,
        hlsSlug: null,
        jpfSlug: null,
        cookie: null,
        keys: new Map(),
      };
      buckets.set(key, bucket);
      byName.set(key, bucket);
    }
    return bucket;
  }

  let pendingKeys = new Map();
  let pendingCookie = null;
  let current = null;
  let channelCount = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#KODIPROP:") && line.includes("license_key=")) {
      try {
        const json = JSON.parse(line.slice(line.indexOf("license_key=") + 12));
        const keys = new Map();
        for (const key of json.keys || []) {
          if (!key || !key.kid || !key.k) continue;
          keys.set(normalizeKid(toHexFromBase64Url(key.kid)), toHexFromBase64Url(key.k));
        }
        if (keys.size) pendingKeys = keys;
      } catch (error) {
        // Ignore malformed license lines.
      }
      continue;
    }

    if (line.startsWith("#EXTHTTP:")) {
      try {
        const json = JSON.parse(line.slice(line.indexOf(":") + 1));
        if (json.cookie) pendingCookie = String(json.cookie);
      } catch (error) {
        // Ignore malformed header tags.
      }
      continue;
    }

    if (line.startsWith("#EXTINF")) {
      const nameMatch = line.match(/tvg-name="([^"]*)"/);
      const tailMatch = line.match(/,(.*)$/);
      const name = nameMatch ? nameMatch[1] : tailMatch ? tailMatch[1].trim() : "";
      current = { name, keys: new Map(pendingKeys), cookie: pendingCookie };
      continue;
    }

    if (!current || !/^https?:\/\//.test(line)) continue;

    const url = line;
    const parsed = new URL(url);
    const pathname = parsed.pathname;
    const bucket = bucketFor(current.name);
    channelCount += 1;

    byPath.set(pathname, bucket);

    if (/\.mpd$/i.test(pathname)) {
      if (!bucket.mpdUrl) {
        bucket.mpdUrl = url;
        bucket.mpdSlug = openSourceIndex(url);
        bucket.cookie = cookieFromUrl(url, current.cookie);
        bucket.keys = current.keys;
        if (bucket.mpdSlug) byMpdSlug.set(bucket.mpdSlug, bucket);
      }
    } else if (/\/jpf\/m\/([^/.]+)\.m3u8$/i.test(pathname)) {
      const match = pathname.match(/\/jpf\/m\/([^/.]+)\.m3u8$/i);
      if (match) {
        bucket.jpfSlug = match[1];
        byJpfSlug.set(match[1], bucket);
        if (!bucket.cookie) bucket.cookie = cookieFromUrl(url, current.cookie);
      }
    } else if (/\.m3u8$/i.test(pathname)) {
      const slug = openSourceIndex(url);
      if (slug && !bucket.hlsUrl) {
        bucket.hlsUrl = url;
        bucket.hlsSlug = slug;
        bucket.cookie = cookieFromUrl(url, current.cookie);
        byHlsSlug.set(slug, bucket);
      }
    }

    current = null;
    pendingKeys = new Map();
    pendingCookie = null;
  }

  return { byName, buckets, byMpdSlug, byHlsSlug, byJpfSlug, byPath, channelCount };
}

let sourceCache = null;
let sourcePromise = null;

async function getSourceData(force = false) {
  const now = Date.now();
  if (!force && sourceCache && now < sourceCache.expiresAt) {
    return sourceCache.data;
  }
  if (sourcePromise) return sourcePromise;

  sourcePromise = (async () => {
    try {
      const res = await fetch(SOURCE_PLAYLIST_URL, {
        redirect: "follow",
        signal: AbortSignal.timeout(25000),
        headers: {
          "user-agent": STREAM_USER_AGENT,
          accept: "*/*",
          "cache-control": "no-cache",
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const data = parseSourcePlaylist(text);
      sourceCache = { data, expiresAt: Date.now() + SOURCE_TTL_MS };
      return data;
    } catch (error) {
      if (sourceCache && Date.now() - sourceCache.expiresAt < SOURCE_STALE_MS) {
        console.warn(`[dash] source playlist refresh failed, using cached copy: ${error.message}`);
        return sourceCache.data;
      }
      throw error;
    }
  })().finally(() => {
    sourcePromise = null;
  });

  return sourcePromise;
}

function findBucketForCurated(channel, sourceData) {
  const names = [SOURCE_NAME_ALIASES[channel.name], channel.name].filter(Boolean);
  for (const name of names) {
    const bucket = sourceData.byName.get(normalizeName(name));
    if (bucket && (bucket.mpdSlug || bucket.hlsSlug)) return bucket;
  }

  const slug = curatedUrlSlug(channel.url);
  if (slug) {
    const bucket =
      sourceData.byJpfSlug.get(slug) ||
      sourceData.byMpdSlug.get(slug) ||
      sourceData.byHlsSlug.get(slug);
    if (bucket && (bucket.mpdSlug || bucket.hlsSlug)) return bucket;
  }

  for (const name of names) {
    const bucket = sourceData.byName.get(normalizeName(name));
    if (bucket) return bucket;
  }
  return null;
}

function resolveCuratedSource(channel, sourceData) {
  const bucket = findBucketForCurated(channel, sourceData);
  if (bucket && bucket.mpdSlug) {
    return {
      type: "dash",
      slug: bucket.mpdSlug,
      url: `${publicOrigin()}/live/dash/${encodeURIComponent(bucket.mpdSlug)}.m3u8`,
    };
  }

  if (bucket && bucket.hlsSlug && bucket.hlsUrl) {
    const base = stripTokenQuery(bucket.hlsUrl);
    return {
      type: "hls",
      slug: bucket.hlsSlug,
      url: `${publicOrigin()}/live/stream?url=${encodeURIComponent(base)}`,
    };
  }

  const jpfSlug = JPF_FALLBACK_SLUGS[channel.name];
  if (jpfSlug) {
    const jpfUrl = `https://sxcce.dpdns.org/jpf/m/${jpfSlug}.m3u8`;
    return {
      type: "jpf",
      slug: jpfSlug,
      url: `${publicOrigin()}/live/stream?url=${encodeURIComponent(jpfUrl)}`,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// MPD / XML parsing
// ---------------------------------------------------------------------------

function decodeXml(value) {
  return String(value || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function parseXml(xml) {
  const root = { tag: "root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const tokenRe =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/\s*([A-Za-z0-9:_-]+)\s*>|<\s*([A-Za-z0-9:_-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
  let match;

  while ((match = tokenRe.exec(xml))) {
    if (match[1] !== undefined) {
      stack[stack.length - 1].text += match[1];
    } else if (match[2]) {
      const tag = match[2];
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
    } else if (match[3]) {
      const attrs = {};
      const attrRe = /([A-Za-z0-9:._-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
      let attrMatch;
      while ((attrMatch = attrRe.exec(match[4] || ""))) {
        attrs[attrMatch[1]] = decodeXml(
          attrMatch[3] !== undefined ? attrMatch[3] : attrMatch[4]
        );
      }
      const node = { tag: match[3], attrs, children: [], text: "" };
      stack[stack.length - 1].children.push(node);
      if (!match[5]) stack.push(node);
    } else if (match[6] !== undefined) {
      stack[stack.length - 1].text += decodeXml(match[6]);
    }
  }

  return root;
}

function childNodes(node, tag) {
  return (node.children || []).filter((child) => child.tag === tag);
}

function firstChild(node, tag) {
  return (node.children || []).find((child) => child.tag === tag) || null;
}

function findDescendants(node, tag, found = []) {
  for (const child of node.children || []) {
    if (child.tag === tag) found.push(child);
    findDescendants(child, tag, found);
  }
  return found;
}

function parseIsoDuration(value) {
  if (!value) return null;
  const match = String(value).match(
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
  );
  if (!match) return null;
  let seconds = 0;
  if (match[1]) seconds += Number(match[1]) * 86400;
  if (match[2]) seconds += Number(match[2]) * 3600;
  if (match[3]) seconds += Number(match[3]) * 60;
  if (match[4]) seconds += Number(match[4]);
  return seconds > 0 ? seconds : null;
}

function resolveUrl(base, relative) {
  const value = String(relative || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  try {
    return new URL(value, base).href;
  } catch (error) {
    return value;
  }
}

function parseTemplate(node) {
  if (!node) return null;
  const attrs = node.attrs || {};
  const timeline = [];
  for (const timelineNode of childNodes(node, "SegmentTimeline")) {
    for (const s of childNodes(timelineNode, "S")) {
      const d = Number(s.attrs.d);
      if (!Number.isFinite(d) || d <= 0) continue;
      timeline.push({
        t: s.attrs.t !== undefined ? Number(s.attrs.t) : undefined,
        d,
        r: s.attrs.r !== undefined ? Number(s.attrs.r) : undefined,
      });
    }
  }
  return {
    timescale: Number(attrs.timescale) > 0 ? Number(attrs.timescale) : 1,
    initTemplate: attrs.initialization || null,
    mediaTemplate: attrs.media || null,
    duration: attrs.duration ? Number(attrs.duration) : null,
    startNumber:
      attrs.startNumber !== undefined && Number.isFinite(Number(attrs.startNumber))
        ? Number(attrs.startNumber)
        : 1,
    timeline,
  };
}

function parseMpd(xml, mpdUrl) {
  const root = parseXml(xml);
  const mpd = firstChild(root, "MPD") || findDescendants(root, "MPD")[0];
  if (!mpd) throw new Error("MPD root missing");

  const type = mpd.attrs.type || "static";
  const availabilityStartTimeMs = mpd.attrs.availabilityStartTime
    ? Date.parse(mpd.attrs.availabilityStartTime)
    : null;
  const timeShiftBufferDepth =
    parseIsoDuration(mpd.attrs.timeShiftBufferDepth) || 180;

  const mpdBaseEl = firstChild(mpd, "BaseURL");
  let mpdBase = mpdUrl;
  if (mpdBaseEl && mpdBaseEl.text.trim()) {
    mpdBase = resolveUrl(mpdUrl, mpdBaseEl.text.trim());
  }

  const periods = childNodes(mpd, "Period");
  const period =
    periods.length > 0
      ? type === "dynamic" && periods.length > 1
        ? periods[periods.length - 1]
        : periods[0]
      : mpd;

  let periodBase;
  const periodBaseEl = firstChild(period, "BaseURL");
  if (periodBaseEl && periodBaseEl.text.trim()) {
    periodBase = resolveUrl(mpdBase, periodBaseEl.text.trim());
  } else {
    periodBase = mpdBaseEl && mpdBaseEl.text.trim() ? mpdBase : new URL(".", stripTokenQuery(mpdUrl)).href;
  }

  const streams = [];

  for (const adapt of childNodes(period, "AdaptationSet")) {
    const mime = adapt.attrs.mimeType || "";
    const contentTypeRaw =
      adapt.attrs.contentType ||
      (mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "");
    const contentType = String(contentTypeRaw).toLowerCase();
    if (contentType !== "video" && contentType !== "audio") continue;

    const adaptKids = [];
    for (const cp of childNodes(adapt, "ContentProtection")) {
      const kid =
        cp.attrs["cenc:default_KID"] ||
        cp.attrs["default_KID"] ||
        cp.attrs["default_kid"];
      if (kid) adaptKids.push(normalizeKid(kid));
    }

    const adaptTemplate = firstChild(adapt, "SegmentTemplate");
    const representations = childNodes(adapt, "Representation");

    for (const rep of representations) {
      const repId = rep.attrs.id;
      if (!repId) continue;

      const repTemplate = firstChild(rep, "SegmentTemplate") || adaptTemplate;
      const template = parseTemplate(repTemplate);
      if (!template || !template.mediaTemplate) continue;

      const repKIds = [];
      for (const cp of childNodes(rep, "ContentProtection")) {
        const kid =
          cp.attrs["cenc:default_KID"] ||
          cp.attrs["default_KID"] ||
          cp.attrs["default_kid"];
        if (kid) repKIds.push(normalizeKid(kid));
      }
      const kid = repKIds[0] || adaptKids[0] || null;

      const bandwidth =
        Number(rep.attrs.bandwidth) || Number(adapt.attrs.bandwidth) || 0;
      const width =
        Number(rep.attrs.width) || Number(adapt.attrs.width) || null;
      const height =
        Number(rep.attrs.height) || Number(adapt.attrs.height) || null;
      const codecs = rep.attrs.codecs || adapt.attrs.codecs || "";
      const frameRate = rep.attrs.frameRate || adapt.attrs.frameRate || "";
      const lang = adapt.attrs.lang || adapt.attrs.language || "und";

      streams.push({
        repId,
        contentType,
        mime,
        lang,
        kid,
        bandwidth,
        width,
        height,
        codecs,
        frameRate,
        baseUrl: periodBase,
        debugIndex: openSourceIndex(mpdUrl),
        ...template,
      });
    }
  }

  if (!streams.length) throw new Error("No DASH representations found");

  return { type, availabilityStartTimeMs, timeShiftBufferDepth, streams };
}

function substTemplate(template, stream, number, time) {
  return String(template || "")
    .replace(/\$RepresentationID\$/g, stream.repId)
    .replace(/\$Bandwidth\$/g, String(stream.bandwidth || ""))
    .replace(/\$Number%0(\d+)d\$/g, (_, width) =>
      String(number).padStart(Number(width), "0")
    )
    .replace(/\$Number\$/g, String(number))
    .replace(/\$Time\$/g, String(time));
}

function buildSegments(stream, type) {
  const timescale = stream.timescale || 1;
  const segments = [];
  const initUrl = stream.initTemplate
    ? resolveUrl(
        stream.baseUrl,
        substTemplate(stream.initTemplate, stream, stream.startNumber || 1, 0)
      )
    : null;

  if (stream.timeline && stream.timeline.length) {
    let time = 0;
    let number = stream.startNumber || 1;
    for (const s of stream.timeline) {
      if (Number.isFinite(s.t)) time = s.t;
      let repeat = s.r === undefined ? 0 : s.r;
      if (repeat < 0) repeat = type === "dynamic" ? 1000 : 100;
      repeat = Math.min(repeat, 1999);
      for (let j = 0; j <= repeat; j += 1) {
        segments.push({
          url: resolveUrl(
            stream.baseUrl,
            substTemplate(stream.mediaTemplate, stream, number, time)
          ),
          duration: s.d / timescale,
          number,
          time,
          timescale,
          initUrl,
        });
        time += s.d;
        number += 1;
      }
    }
    return segments;
  }

  const duration = stream.duration || 0;
  if (duration > 0) {
    const segDuration = duration / timescale;
    const count = type === "dynamic" ? 600 : 120;
    let time = 0;
    for (let i = 0; i < count; i += 1) {
      const number = (stream.startNumber || 1) + i;
      segments.push({
        url: resolveUrl(
          stream.baseUrl,
          substTemplate(stream.mediaTemplate, stream, number, time)
        ),
        duration: segDuration,
        number,
        time,
        timescale,
        initUrl,
      });
      time += duration;
    }
  }
  return segments;
}

function selectLiveWindow(segments, mpd) {
  if (mpd.type !== "dynamic" || segments.length <= 1) return segments;
  const maxSeconds = Math.min(
    mpd.timeShiftBufferDepth || MAX_LIVE_WINDOW_SECONDS,
    MAX_LIVE_WINDOW_SECONDS
  );
  let total = 0;
  const selected = [];
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    selected.unshift(segments[i]);
    total += segments[i].duration;
    if (total >= maxSeconds) break;
  }
  return selected;
}

function mediaPlaylistUrl(slug, repId) {
  return `${publicOrigin()}/live/dash/${encodeURIComponent(
    slug
  )}/media.m3u8?rep=${encodeURIComponent(repId)}`;
}

function buildMasterPlaylist(mpd, slug) {
  const audioStreams = mpd.streams
    .filter((stream) => stream.contentType === "audio")
    .sort((a, b) => b.bandwidth - a.bandwidth);
  const videoStreams = mpd.streams
    .filter((stream) => stream.contentType === "video")
    .sort((a, b) => a.bandwidth - b.bandwidth);

  const audio = audioStreams[0] || null;
  const videos = videoStreams.length
    ? videoStreams
    : mpd.streams.slice().sort((a, b) => a.bandwidth - b.bandwidth);

  const lines = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-INDEPENDENT-SEGMENTS"];

  if (audio) {
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="${audio.lang}",NAME="${audio.lang.toUpperCase()}",DEFAULT=YES,AUTOSELECT=YES,URI="${mediaPlaylistUrl(
        slug,
        audio.repId
      )}"`
    );
  }
  lines.push("");

  for (const video of videos) {
    const attrs = [`BANDWIDTH=${Math.max(1, video.bandwidth || 0)}`];
    if (video.width && video.height) {
      attrs.push(`RESOLUTION=${video.width}x${video.height}`);
    }
    if (video.codecs) attrs.push(`CODECS="${video.codecs}"`);
    if (video.frameRate) attrs.push(`FRAME-RATE=${video.frameRate}`);
    if (audio) attrs.push('AUDIO="audio"');
    lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`);
    lines.push(mediaPlaylistUrl(slug, video.repId));
  }

  return `${lines.join("\n")}\n`;
}

const sequenceState = new Map();

function nextMediaSequence(sequenceKey, segments, stream) {
  const currentTimes = segments.map((segment) => segment.time);
  const previous = sequenceState.get(sequenceKey);
  let sequence;

  if (!previous) {
    const template = stream.mediaTemplate || "";
    sequence = template.includes("$Number$") ? segments[0].number : 0;
  } else {
    const oldTimes = previous.times;
    const oldSequence = previous.sequence;
    const index = oldTimes.indexOf(currentTimes[0]);
    if (index > 0) {
      sequence = oldSequence + index;
    } else if (index === 0) {
      sequence = oldSequence;
    } else {
      const timeDiff = currentTimes[0] - oldTimes[0];
      if (timeDiff > 0) {
        const step = Math.max(
          1,
          segments[0].number !== undefined && stream.mediaTemplate?.includes("$Number$")
            ? 1
            : Math.max(1, Math.round(timeDiff / (segments[0].duration * segments[0].timescale)))
        );
        sequence = oldSequence + step;
      } else {
        sequence = oldSequence + 1;
      }
    }
  }

  sequenceState.set(sequenceKey, { times: currentTimes, sequence });
  if (sequenceState.size > 400) {
    const oldestKey = sequenceState.keys().next().value;
    sequenceState.delete(oldestKey);
  }
  return sequence;
}

function buildMediaPlaylist(mpd, stream, slug) {
  const allSegments = buildSegments(stream, mpd.type);
  if (!allSegments.length) throw new Error("No segments generated for representation");
  const segments = selectLiveWindow(allSegments, mpd);

  const maxDuration = segments.reduce(
    (max, segment) => Math.max(max, segment.duration),
    0
  );
  const targetDuration = Math.max(6, Math.ceil(maxDuration));
  const sequence = nextMediaSequence(`${slug}|${stream.repId}`, segments, stream);

  const defaultInitUrl = segments[0].initUrl || null;
  const kid = stream.kid || "";
  const base = `${publicOrigin()}/live/dash/${encodeURIComponent(slug)}`;
  const initProxyUrl = (initUrl) =>
    `${base}/init?u=${encodeURIComponent(initUrl)}&kid=${encodeURIComponent(kid)}`;
  const segmentProxyUrl = (segmentUrl, initUrl) =>
    `${base}/seg?u=${encodeURIComponent(
      segmentUrl
    )}&i=${encodeURIComponent(initUrl || "")}&kid=${encodeURIComponent(kid)}`;

  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    `#EXT-X-MEDIA-SEQUENCE:${sequence}`,
  ];

  if (mpd.type === "dynamic") {
    lines.push("#EXT-X-START:TIME-OFFSET=-20.0,PRECISE=NO");
  } else {
    lines.push("#EXT-X-PLAYLIST-TYPE:VOD");
  }

  if (defaultInitUrl) {
    lines.push(`#EXT-X-MAP:URI="${initProxyUrl(defaultInitUrl)}"`);
  }

  for (const segment of segments) {
    if (mpd.type === "dynamic") {
      const timeSeconds = segment.time / Math.max(1, segment.timescale);
      const epochMs =
        mpd.availabilityStartTimeMs !== null &&
        Number.isFinite(mpd.availabilityStartTimeMs)
          ? mpd.availabilityStartTimeMs + timeSeconds * 1000
          : timeSeconds * 1000;
      if (Number.isFinite(epochMs) && epochMs > 0) {
        try {
          lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(epochMs).toISOString()}`);
        } catch (error) {
          // Ignore invalid timestamps.
        }
      }
    }
    lines.push(`#EXTINF:${segment.duration.toFixed(3)},`);
    lines.push(
      segmentProxyUrl(segment.url, segment.initUrl || defaultInitUrl)
    );
  }

  if (mpd.type !== "dynamic") lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// MP4 / CENC decryption
// ---------------------------------------------------------------------------

function parseAtoms(buffer, start = 0, end = buffer.length) {
  const atoms = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buffer.readUInt32BE(pos);
    const type = buffer.toString("latin1", pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      const high = buffer.readUInt32BE(pos + 8);
      const low = buffer.readUInt32BE(pos + 12);
      size = high * 4294967296 + low;
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) break;
    atoms.push({ type, data: buffer.subarray(pos + header, pos + size) });
    pos += size;
  }
  return atoms;
}

function packAtom(type, data) {
  const buffer = Buffer.allocUnsafe(8 + data.length);
  buffer.writeUInt32BE(buffer.length, 0);
  buffer.write(String(type).slice(0, 4).padEnd(4, " "), 4, 4, "latin1");
  data.copy(buffer, 8);
  return buffer;
}

function parseTrun(data) {
  if (data.length < 8) return { flags: 0, sampleCount: 0, sizes: [] };
  const flags = data.readUInt32BE(0) & 0xffffff;
  const sampleCount = data.readUInt32BE(4);
  let offset = 8;
  if (flags & 0x1) offset += 4;
  if (flags & 0x4) offset += 4;

  const durationPresent = Boolean(flags & 0x100);
  const sizePresent = Boolean(flags & 0x200);
  const flagsPresent = Boolean(flags & 0x400);
  const ctoPresent = Boolean(flags & 0x800);
  const sizes = new Array(sampleCount).fill(0);

  for (let i = 0; i < sampleCount; i += 1) {
    if (durationPresent) offset += 4;
    if (sizePresent) {
      if (offset + 4 > data.length) break;
      sizes[i] = data.readUInt32BE(offset);
      offset += 4;
    }
    if (flagsPresent) offset += 4;
    if (ctoPresent) offset += 4;
  }
  return { flags, sampleCount, sizes };
}

function modifyTrun(data, overhead) {
  const copy = Buffer.from(data);
  if (copy.length < 12) return copy;
  const flags = copy.readUInt32BE(0) & 0xffffff;
  if (flags & 0x1) {
    const current = copy.readUInt32BE(8);
    copy.writeUInt32BE((current - overhead) >>> 0, 8);
  }
  return copy;
}

function parseSenc(data, ivSize) {
  if (data.length < 8) return [];
  const flags = data.readUInt32BE(0) & 0xffffff;
  let offset = 4;
  const sampleCount = data.readUInt32BE(offset);
  offset += 4;
  const infos = [];

  for (let i = 0; i < sampleCount; i += 1) {
    if (offset + ivSize > data.length) break;
    const iv = Buffer.from(data.subarray(offset, offset + ivSize));
    offset += ivSize;
    const subSamples = [];
    if (flags & 0x2 && offset + 2 <= data.length) {
      const subCount = data.readUInt16BE(offset);
      offset += 2;
      for (let j = 0; j < subCount && offset + 6 <= data.length; j += 1) {
        const clearBytes = data.readUInt16BE(offset);
        const encryptedBytes = data.readUInt32BE(offset + 2);
        offset += 6;
        subSamples.push({ clearBytes, encryptedBytes });
      }
    }
    infos.push({ iv, subSamples });
  }
  return infos;
}

function decryptSample(sample, info, key) {
  const iv = Buffer.alloc(16);
  info.iv.copy(iv, 0, 0, Math.min(16, info.iv.length));
  const decipher = crypto.createDecipheriv("aes-128-ctr", key, iv);
  decipher.setAutoPadding(false);

  if (!info.subSamples.length) {
    return Buffer.concat([decipher.update(sample), decipher.final()]);
  }

  const parts = [];
  let offset = 0;
  for (const sub of info.subSamples) {
    const clearEnd = Math.min(sample.length, offset + sub.clearBytes);
    if (clearEnd > offset) parts.push(sample.subarray(offset, clearEnd));
    offset = clearEnd;
    const encryptedEnd = Math.min(sample.length, offset + sub.encryptedBytes);
    if (encryptedEnd > offset) {
      parts.push(decipher.update(sample.subarray(offset, encryptedEnd)));
    }
    offset = encryptedEnd;
  }
  if (offset < sample.length) {
    parts.push(decipher.update(sample.subarray(offset)));
  }
  parts.push(decipher.final());
  return Buffer.concat(parts);
}

function decryptMdat(data, sampleInfos, sampleSizes, key) {
  if (!sampleInfos.length) return data;
  const parts = [];
  let offset = 0;
  for (let i = 0; i < sampleInfos.length; i += 1) {
    const size = sampleSizes[i] || data.length - offset;
    if (size <= 0 || offset + size > data.length) break;
    const sample = data.subarray(offset, offset + size);
    offset += size;
    parts.push(decryptSample(sample, sampleInfos[i], key));
  }
  if (offset < data.length) parts.push(data.subarray(offset));
  return Buffer.concat(parts);
}

function moofOverhead(moofData) {
  let overhead = 0;
  for (const atom of parseAtoms(moofData)) {
    if (atom.type === "pssh") {
      overhead += 8 + atom.data.length;
    } else if (atom.type === "traf") {
      for (const trafAtom of parseAtoms(atom.data)) {
        if (["senc", "saiz", "saio", "sbgp", "sgpd"].includes(trafAtom.type)) {
          overhead += 8 + trafAtom.data.length;
        }
      }
    }
  }
  return overhead;
}

function processSidx(data, overhead) {
  const copy = Buffer.from(data);
  if (copy.length < 36) return copy;
  const current = copy.readUInt32BE(32);
  const referenceType = current >>> 31;
  const referencedSize = current & 0x7fffffff;
  const nextSize = Math.max(0, referencedSize - overhead);
  copy.writeUInt32BE(((referenceType << 31) | nextSize) >>> 0, 32);
  return copy;
}

function processMoof(data, ivSize) {
  const atoms = parseAtoms(data);
  const overhead = moofOverhead(data);
  const outputParts = [];
  let sampleInfos = [];
  let sampleSizes = [];

  for (const atom of atoms) {
    if (atom.type === "pssh") continue;
    if (atom.type !== "traf") {
      outputParts.push(packAtom(atom.type, atom.data));
      continue;
    }

    const trafAtoms = parseAtoms(atom.data);
    const trafParts = [];
    for (const trafAtom of trafAtoms) {
      if (trafAtom.type === "trun") {
        const parsed = parseTrun(trafAtom.data);
        sampleSizes = parsed.sizes;
        trafParts.push(packAtom("trun", modifyTrun(trafAtom.data, overhead)));
      } else if (trafAtom.type === "senc") {
        sampleInfos = parseSenc(trafAtom.data, ivSize);
      } else if (["saiz", "saio", "sbgp", "sgpd"].includes(trafAtom.type)) {
        // Strip encryption metadata after decryption.
      } else {
        trafParts.push(packAtom(trafAtom.type, trafAtom.data));
      }
    }
    outputParts.push(packAtom("traf", Buffer.concat(trafParts)));
  }

  return {
    moof: Buffer.concat(outputParts),
    sampleInfos,
    sampleSizes,
    overhead,
  };
}

function decryptCencSegment(segmentBuffer, keyHex, ivSize = 8) {
  const key = Buffer.from(keyHex, "hex");
  if (key.length !== 16) throw new Error("Invalid ClearKey length");
  const atoms = parseAtoms(segmentBuffer);
  const output = [];

  for (let i = 0; i < atoms.length; i += 1) {
    const atom = atoms[i];
    if (["ftyp", "moov", "free", "skip", "pssh"].includes(atom.type)) continue;

    if (atom.type === "sidx") {
      let overhead = 0;
      for (let j = i + 1; j < atoms.length; j += 1) {
        if (atoms[j].type === "moof") {
          overhead = moofOverhead(atoms[j].data);
          break;
        }
      }
      output.push(packAtom("sidx", processSidx(atom.data, overhead)));
      continue;
    }

    if (atom.type === "moof") {
      const processed = processMoof(atom.data, ivSize);
      output.push(packAtom("moof", processed.moof));
      if (i + 1 < atoms.length && atoms[i + 1].type === "mdat") {
        const decrypted = decryptMdat(
          atoms[i + 1].data,
          processed.sampleInfos,
          processed.sampleSizes,
          key
        );
        output.push(packAtom("mdat", decrypted));
        i += 1;
      }
      continue;
    }

    output.push(packAtom(atom.type, atom.data));
  }

  return Buffer.concat(output);
}

function extractOriginalCodec(sinfData, state) {
  let codecFormat = null;
  for (const atom of parseAtoms(sinfData)) {
    if (atom.type === "frma") {
      codecFormat = atom.data.toString("latin1").trim().slice(0, 4) || null;
    } else if (atom.type === "schi") {
      for (const child of parseAtoms(atom.data)) {
        if (child.type === "tenc" && child.data.length > 7) {
          const iv = child.data[7] & 0xff;
          if (iv === 0 || iv === 8 || iv === 16) state.ivSize = iv > 0 ? iv : 16;
        }
      }
    }
  }
  return codecFormat;
}

function cleanSampleEntry(type, data, state) {
  const fixedSize =
    type === "mp4a" || type === "enca"
      ? 28
      : ["mp4v", "encv", "avc1", "hev1", "hvc1"].includes(type)
        ? 78
        : 16;
  if (data.length < fixedSize) return { type, data };

  const fixed = data.subarray(0, fixedSize);
  const children = parseAtoms(data.subarray(fixedSize));
  const parts = [];
  let codecFormat = null;
  for (const child of children) {
    if (child.type === "sinf") {
      codecFormat = extractOriginalCodec(child.data, state) || codecFormat;
    } else if (["schi", "tenc", "schm"].includes(child.type)) {
      // Strip nested DRM metadata.
    } else {
      parts.push(packAtom(child.type, child.data));
    }
  }
  return {
    type: codecFormat || type,
    data: Buffer.concat([fixed, ...parts]),
  };
}

function cleanStsd(data, state) {
  if (data.length < 8) return data;
  const entries = parseAtoms(data.subarray(8));
  const output = [data.subarray(0, 8)];
  for (const entry of entries) {
    const cleaned = cleanSampleEntry(entry.type, entry.data, state);
    output.push(packAtom(cleaned.type, cleaned.data));
  }
  return Buffer.concat(output);
}

function cleanStbl(data, state) {
  const parts = [];
  for (const atom of parseAtoms(data)) {
    if (atom.type === "stsd") parts.push(packAtom("stsd", cleanStsd(atom.data, state)));
    else parts.push(packAtom(atom.type, atom.data));
  }
  return Buffer.concat(parts);
}

function cleanMinf(data, state) {
  const parts = [];
  for (const atom of parseAtoms(data)) {
    if (atom.type === "stbl") parts.push(packAtom("stbl", cleanStbl(atom.data, state)));
    else parts.push(packAtom(atom.type, atom.data));
  }
  return Buffer.concat(parts);
}

function cleanMdia(data, state) {
  const parts = [];
  for (const atom of parseAtoms(data)) {
    if (atom.type === "minf") parts.push(packAtom("minf", cleanMinf(atom.data, state)));
    else parts.push(packAtom(atom.type, atom.data));
  }
  return Buffer.concat(parts);
}

function cleanTrak(data, state) {
  const parts = [];
  for (const atom of parseAtoms(data)) {
    if (atom.type === "mdia") parts.push(packAtom("mdia", cleanMdia(atom.data, state)));
    else parts.push(packAtom(atom.type, atom.data));
  }
  return Buffer.concat(parts);
}

function cleanMoov(data, state) {
  const parts = [];
  for (const atom of parseAtoms(data)) {
    if (atom.type === "pssh") continue;
    if (atom.type === "trak") parts.push(packAtom("trak", cleanTrak(atom.data, state)));
    else parts.push(packAtom(atom.type, atom.data));
  }
  return Buffer.concat(parts);
}

function cleanInitSegment(initBuffer) {
  const state = { ivSize: 8 };
  const parts = [];
  for (const atom of parseAtoms(initBuffer)) {
    if (atom.type === "pssh") continue;
    if (atom.type === "moov") {
      parts.push(packAtom("moov", cleanMoov(atom.data, state)));
    } else {
      parts.push(packAtom(atom.type, atom.data));
    }
  }
  return { cleaned: Buffer.concat(parts), ivSize: state.ivSize };
}

// ---------------------------------------------------------------------------
// Upstream fetching and caching
// ---------------------------------------------------------------------------

const mpdCache = new Map();
const initCache = new Map();
const segmentCache = new Map();

function cacheSet(cache, key, value, maxSize) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxSize) {
    cache.delete(cache.keys().next().value);
  }
}

async function fetchMpdXml(slug, forceSource = false) {
  let sourceData = await getSourceData(forceSource);
  let bucket = sourceData.byMpdSlug.get(slug);
  if (!bucket || !bucket.mpdUrl) throw new Error("Channel not found in source playlist");

  const cacheKey = slug;
  const cached = mpdCache.get(cacheKey);
  if (!forceSource && cached && Date.now() - cached.at < MPD_TTL_MS) {
    return cached;
  }

  const fetchWith = async (bucketValue) => {
    const cookie = cookieFromUrl(bucketValue.mpdUrl, bucketValue.cookie);
    const headers = { "user-agent": STREAM_USER_AGENT, accept: "*/*" };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(bucketValue.mpdUrl, {
      redirect: "follow",
      signal: AbortSignal.timeout(CDN_TIMEOUT_MS),
      headers,
    });
    if (!res.ok) throw new Error(`MPD HTTP ${res.status}`);
    return res.text();
  };

  let xml;
  try {
    xml = await fetchWith(bucket);
  } catch (error) {
    sourceData = await getSourceData(true);
    bucket = sourceData.byMpdSlug.get(slug);
    if (!bucket || !bucket.mpdUrl) throw error;
    xml = await fetchWith(bucket);
  }

  const result = { xml, bucket };
  cacheSet(mpdCache, cacheKey, { at: Date.now(), ...result }, 120);
  return result;
}

async function fetchCdnBuffer(slug, url, { timeoutMs = CDN_TIMEOUT_MS } = {}) {
  if (!isAllowedCdnUrl(url)) throw new Error("Upstream host not allowed");

  const attempt = async (forceSource) => {
    const sourceData = await getSourceData(forceSource);
    const bucket = sourceData.byMpdSlug.get(slug);
    const cookie =
      (bucket && cookieFromUrl(bucket.mpdUrl, bucket.cookie)) ||
      cookieFromUrl(url, null);
    const headers = { "user-agent": STREAM_USER_AGENT, accept: "*/*" };
    if (cookie) headers.cookie = cookie;
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers,
    });
    if (!res.ok) throw new Error(`CDN HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };

  try {
    return await attempt(false);
  } catch (error) {
    return attempt(true);
  }
}

function getClearKey(slug, sourceData, kid) {
  const bucket = sourceData.byMpdSlug.get(slug);
  if (!bucket) return null;
  return bucket.keys.get(normalizeKid(kid)) || null;
}

async function fetchInit(slug, initUrl) {
  const cacheKey = `${slug}|${stripTokenQuery(initUrl)}`;
  const cached = initCache.get(cacheKey);
  if (cached) return cached;

  const initBuf = await fetchCdnBuffer(slug, initUrl);
  const cleaned = cleanInitSegment(initBuf);
  const result = { cleaned: cleaned.cleaned, ivSize: cleaned.ivSize };
  cacheSet(initCache, cacheKey, result, 300);
  return result;
}

// ---------------------------------------------------------------------------
// Express handlers
// ---------------------------------------------------------------------------

function cleanSlug(value) {
  const slug = String(value || "");
  return /^[A-Za-z0-9_.-]+$/.test(slug) ? slug : null;
}

function sendError(res, status, message) {
  if (!res.headersSent) {
    res.status(status).type("text/plain").send(message);
  }
}

async function handleMaster(req, res) {
  const slug = cleanSlug(req.params.slug);
  if (!slug) return sendError(res, 400, "Invalid channel");
  try {
    const { xml, bucket } = await fetchMpdXml(slug);
    const mpd = parseMpd(xml, bucket.mpdUrl);
    const body = buildMasterPlaylist(mpd, slug);
    res.setHeader("Cache-Control", "no-store");
    res.type("application/vnd.apple.mpegurl");
    return res.send(body);
  } catch (error) {
    console.error(`[dash] master ${slug} failed: ${error.message}`);
    return sendError(res, 502, "Stream unavailable");
  }
}

async function handleMedia(req, res) {
  const slug = cleanSlug(req.params.slug);
  const repId = String(req.query.rep || "");
  if (!slug || !repId) return sendError(res, 400, "Invalid request");
  try {
    const { xml, bucket } = await fetchMpdXml(slug);
    const mpd = parseMpd(xml, bucket.mpdUrl);
    const stream = mpd.streams.find((candidate) => candidate.repId === repId);
    if (!stream) return sendError(res, 404, "Representation not found");
    const body = buildMediaPlaylist(mpd, stream, slug);
    res.setHeader("Cache-Control", "no-store");
    res.type("application/vnd.apple.mpegurl");
    return res.send(body);
  } catch (error) {
    console.error(`[dash] media ${slug}/${repId} failed: ${error.message}`);
    return sendError(res, 502, "Stream unavailable");
  }
}

async function handleInit(req, res) {
  const slug = cleanSlug(req.params.slug);
  let initUrl;
  try {
    initUrl = String(req.query.u || "");
    if (!slug || !isAllowedCdnUrl(initUrl)) {
      return sendError(res, 400, "Invalid init URL");
    }
    const init = await fetchInit(slug, initUrl);
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.send(init.cleaned);
  } catch (error) {
    console.error(`[dash] init ${slug} failed: ${error.message}`);
    return sendError(res, 502, "Init segment unavailable");
  }
}

async function handleSegment(req, res) {
  const slug = cleanSlug(req.params.slug);
  try {
    const segmentUrl = String(req.query.u || "");
    const initUrl = String(req.query.i || "");
    const kid = String(req.query.kid || "");
    if (
      !slug ||
      !isAllowedCdnUrl(segmentUrl) ||
      !initUrl ||
      !isAllowedCdnUrl(initUrl)
    ) {
      return sendError(res, 400, "Invalid segment URL");
    }

    const cacheKey = `${slug}|${kid}|${stripTokenQuery(segmentUrl)}`;
    const cached = segmentCache.get(cacheKey);
    if (cached) {
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Cache-Control", "private, max-age=30");
      return res.send(cached);
    }

    let sourceData = await getSourceData();
    let keyHex = getClearKey(slug, sourceData, kid);
    if (!keyHex) {
      sourceData = await getSourceData(true);
      keyHex = getClearKey(slug, sourceData, kid);
    }
    if (!keyHex) {
      console.error(`[dash] key missing for ${slug} kid=${kid}`);
      return sendError(res, 502, "Decryption key unavailable");
    }

    const [init, encrypted] = await Promise.all([
      fetchInit(slug, initUrl),
      fetchCdnBuffer(slug, segmentUrl),
    ]);
    const decrypted = decryptCencSegment(encrypted, keyHex, init.ivSize);
    cacheSet(segmentCache, cacheKey, decrypted, MAX_SEGMENT_CACHE);

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Cache-Control", "private, max-age=30");
    return res.send(decrypted);
  } catch (error) {
    console.error(`[dash] segment ${slug} failed: ${error.message}`);
    return sendError(res, 502, "Segment unavailable");
  }
}

module.exports = {
  SOURCE_PLAYLIST_URL,
  SOURCE_NAME_ALIASES,
  normalizeName,
  parseSourcePlaylist,
  getSourceData,
  findBucketForCurated,
  resolveCuratedSource,
  parseMpd,
  buildMasterPlaylist,
  buildMediaPlaylist,
  cleanInitSegment,
  decryptCencSegment,
  handleMaster,
  handleMedia,
  handleInit,
  handleSegment,
};
