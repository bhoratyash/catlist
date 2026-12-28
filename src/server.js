"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const express = require("express");
const { addonBuilder, getRouter } = require("stremio-addon-sdk");

const { manifestCatalogs, SEARCH_CATALOGS, PLATFORMS } = require("./config/catalogs");
const { buildNuvioCollections } = require("./config/collections");
const { getCatalog, searchCatalog } = require("./services/catalogService");
const { getMeta } = require("./services/metaService");
const {
  generateHeroPoster,
  generateRowPoster,
  openPosterUrl,
  fallbackFor,
  BADGES,
} = require("./services/posterService");
const providerService = require("./services/providerService");
const cacheWorker = require("./services/cacheWorker");
const liveTvService = require("./services/liveTvService");
const dashProxyService = require("./services/dashProxyService");

const PORT = Number(process.env.PORT) || 7000;
const APP_DOMAIN = process.env.APP_DOMAIN || "localhost";
const LOGO_FILE = path.join(__dirname, "../public/logo.png");
const SITE_DIR = path.join(__dirname, "../public/site");
const LIVE_DIR = path.join(__dirname, "../public/live");
const LANDING_TEMPLATE = fs.readFileSync(
  path.join(SITE_DIR, "index.html"),
  "utf8"
);
const TV_TEMPLATE = fs.readFileSync(path.join(SITE_DIR, "tv.html"), "utf8");

function assetVersion(filename) {
  const content = fs.readFileSync(path.join(SITE_DIR, filename));
  return crypto.createHash("sha1").update(content).digest("hex").slice(0, 10);
}

const LANDING_CSS_VERSION = assetVersion("landing.css");
const LANDING_JS_VERSION = assetVersion("landing.js");
const TV_CSS_VERSION = assetVersion("tv.css");
const TV_JS_VERSION = assetVersion("tv.js");
const HLS_JS_VERSION = assetVersion("vendor/hls.min.js");

function renderLanding() {
  return LANDING_TEMPLATE.replace(/\{\{ORIGIN\}\}/g, `https://${APP_DOMAIN}`)
    .replace(/\{\{HUBS\}\}/g, String(PLATFORMS.length))
    .replace(/\{\{ROWS\}\}/g, String(PLATFORMS.length * 2))
    .replace(/\{\{CHANNELS\}\}/g, String(liveTvService.getChannelCount()))
    .replace(/\{\{CSS_VERSION\}\}/g, LANDING_CSS_VERSION)
    .replace(/\{\{JS_VERSION\}\}/g, LANDING_JS_VERSION);
}

function renderTvPage() {
  return TV_TEMPLATE.replace(/\{\{CSS_VERSION\}\}/g, LANDING_CSS_VERSION)
    .replace(/\{\{TV_CSS_VERSION\}\}/g, TV_CSS_VERSION)
    .replace(/\{\{TV_JS_VERSION\}\}/g, TV_JS_VERSION)
    .replace(/\{\{HLS_VERSION\}\}/g, HLS_JS_VERSION);
}

const STREAM_USER_AGENT = "plaYtv/7.1.4 (Linux;Android 10) 1.0";
const STREAM_PROXY_PATH = "/live/stream";
const JTV_STREAM_BASE = "https://sxcce.dpdns.org/jtv/";
const STREAM_SOURCE_PLAYLIST_URL = "https://sxcce.dpdns.org/jtv.m3u";

const streamTokenCache = {
  cookie: null,
  expiresAt: 0,
  pending: null,
};

function needsStreamCookie(targetUrl) {
  const host = String(targetUrl.hostname || "").toLowerCase();
  return host.endsWith(".cdn.jio.com");
}

function parseStreamToken(text) {
  const match = String(text || "").match(
    /(__hdnea__=st=\d+~exp=(\d+)~[^"\s\\]+)/
  );
  if (!match) return null;
  return { cookie: match[1], expiresAt: Number(match[2]) * 1000 };
}

async function getStreamToken(forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    streamTokenCache.cookie &&
    streamTokenCache.expiresAt - 60000 > now
  ) {
    return streamTokenCache.cookie;
  }
  if (streamTokenCache.pending) return streamTokenCache.pending;

  streamTokenCache.pending = (async () => {
    try {
      const res = await fetch(STREAM_SOURCE_PLAYLIST_URL, {
        redirect: "follow",
        signal: AbortSignal.timeout(15000),
        headers: { "user-agent": STREAM_USER_AGENT, accept: "*/*" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const token = parseStreamToken(await res.text());
      if (!token) throw new Error("token missing from source playlist");
      if (token.expiresAt <= Date.now() + 60000) {
        throw new Error("source playlist returned an expired token");
      }
      streamTokenCache.cookie = token.cookie;
      streamTokenCache.expiresAt = token.expiresAt;
      return token.cookie;
    } catch (error) {
      console.warn(`[live] stream token unavailable: ${error.message}`);
      if (streamTokenCache.cookie && streamTokenCache.expiresAt > Date.now()) {
        return streamTokenCache.cookie;
      }
      return null;
    } finally {
      streamTokenCache.pending = null;
    }
  })();
  return streamTokenCache.pending;
}

function isAllowedStreamHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return (
    host === "sxcce.dpdns.org" ||
    host === "tv.media.jio.com" ||
    host.endsWith(".media.jio.com") ||
    host.endsWith(".cdn.jio.com")
  );
}

function isAllowedStreamUrl(url) {
  return url.protocol === "https:" && isAllowedStreamHost(url.hostname);
}

function streamProxyUrl(targetUrl) {
  return `${STREAM_PROXY_PATH}?url=${encodeURIComponent(targetUrl)}`;
}

function jioChannelIdFromLogo(logo) {
  const match = String(logo || "").match(/\/(\d{5,7})_[^/]*$/);
  return match ? match[1] : null;
}

function ownLivePath(url) {
  try {
    const parsed = new URL(url, `https://${APP_DOMAIN}`);
    const host = parsed.hostname.toLowerCase();
    const domain = String(APP_DOMAIN || "").toLowerCase();
    if ((host === domain || host === "localhost" || host === "127.0.0.1") && parsed.pathname.startsWith("/live/")) {
      return `${parsed.pathname}${parsed.search}`;
    }
  } catch (error) {
    // Ignore malformed playlist URLs.
  }
  return null;
}

function browserStreamSources(channel) {
  const sources = [];
  const localPath = ownLivePath(channel.url);
  if (localPath) sources.push(localPath);

  const jioId = jioChannelIdFromLogo(channel.logo);
  if (jioId) sources.push(`${JTV_STREAM_BASE}${jioId}.m3u8`);

  try {
    const current = new URL(channel.url);
    if (!localPath && isAllowedStreamUrl(current)) sources.push(current.href);
  } catch (error) {
    // Ignore malformed playlist URLs.
  }

  try {
    const fallbackUrl = liveTvService.getFallbackUrl(channel.name);
    const fallback = fallbackUrl ? new URL(fallbackUrl) : null;
    if (fallback && isAllowedStreamUrl(fallback)) sources.push(fallback.href);
  } catch (error) {
    // Ignore missing or malformed fallback URLs.
  }

  return [...new Set(sources)];
}

function browserSourceUrl(source) {
  if (source.startsWith("/")) return source;
  return streamProxyUrl(source);
}

function rewriteManifestUri(rawUri, baseUrl) {
  const value = String(rawUri || "").trim();
  if (!value || /^(data:|skd:|blob:)/i.test(value)) return value;
  try {
    const target = new URL(value, baseUrl);
    if (!isAllowedStreamUrl(target)) return value;
    return streamProxyUrl(target.href);
  } catch (error) {
    return value;
  }
}

function rewriteHlsManifest(text, baseUrl) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("#")) {
        return line.replace(/URI="([^"]*)"/g, (_, uri) => {
          return `URI="${rewriteManifestUri(uri, baseUrl)}"`;
        });
      }
      const trimmed = line.trim();
      if (!trimmed) return line;
      return rewriteManifestUri(trimmed, baseUrl);
    })
    .join("\n");
}

const manifest = {
  id: "org.catlist.addon",
  version: "1.0.0",
  name: "Catlist",
  description:
    "Curated Indian and global OTT catalogs for Stremio & Nuvio — Trending India, Bollywood, Marathi, platform and genre rows with badged hero posters.",
  logo: `https://${APP_DOMAIN}/logo.png`,
  types: ["movie", "series"],
  resources: ["catalog", "meta"],
  idPrefixes: ["tt", "tmdb:"],
  catalogs: manifestCatalogs(),
  behaviorHints: { configurable: false },
};

const builder = new addonBuilder(manifest);

builder.defineCatalogHandler(async ({ type, id, extra }) => {
  const skip = Number.parseInt(extra && extra.skip, 10);
  const normalizedSkip = Number.isFinite(skip) && skip > 0 ? skip : 0;
  const searchDef = SEARCH_CATALOGS.find(
    (catalog) => catalog.id === id && catalog.type === type
  );

  try {
    if (searchDef) {
      const query =
        extra && typeof extra.search === "string" ? extra.search.trim() : "";
      if (!query) {
        console.log(`[search] ${type}/${id} empty query -> 0 items`);
        return { metas: [] };
      }
      const metas = await searchCatalog(type, query, normalizedSkip);
      console.log(
        `[search] ${type}/${id} "${query}" skip=${normalizedSkip} -> ${metas.length} items`
      );
      return { metas };
    }

    const metas = await getCatalog(type, id, normalizedSkip);
    if (!metas) {
      console.warn(`[catalog] unknown catalog ${type}/${id}`);
      return { metas: [] };
    }
    console.log(
      `[catalog] ${type}/${id} skip=${normalizedSkip} -> ${metas.length} items`
    );
    return { metas };
  } catch (error) {
    console.error(`[catalog] ${type}/${id} failed: ${error.message}`);
    return { metas: [] };
  }
});

builder.defineMetaHandler(async ({ type, id }) => {
  try {
    const meta = await getMeta(type, id);
    if (!meta) {
      console.warn(`[meta] unsupported id ${type}/${id}`);
      return { meta: null };
    }
    console.log(
      `[meta] ${type}/${id} -> ${meta.videos ? meta.videos.length : 0} videos`
    );
    return { meta };
  } catch (error) {
    console.error(`[meta] ${type}/${id} failed: ${error.message}`);
    return { meta: null };
  }
});

const addonInterface = builder.getInterface();
const app = express();

app.disable("x-powered-by");
app.set("trust proxy", 1);

// CORS on every route (manifest, catalogs and hero posters).
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,HEAD,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use((req, res, next) => {
  if (req.path.startsWith("/catalog/")) {
    res.setHeader("Cache-Control", "public, max-age=300");
  } else if (req.path.startsWith("/meta/")) {
    res.setHeader("Cache-Control", "public, max-age=3600");
  }
  next();
});

app.get("/logo.png", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=604800");
  res.type("image/png");
  return res.sendFile(LOGO_FILE);
});

app.use(
  "/site",
  express.static(SITE_DIR, { maxAge: "1d", index: false })
);

app.get("/live/jiotv.m3u", (req, res) => {
  try {
    const playlist = liveTvService.readPlaylist(`https://${APP_DOMAIN}`);
    res.setHeader("Cache-Control", "no-cache");
    res.type("application/x-mpegURL");
    return res.send(playlist);
  } catch (error) {
    console.error(`[live] playlist read failed: ${error.message}`);
    return res.status(503).type("text/plain").send("Playlist temporarily unavailable");
  }
});

app.get("/live/status.json", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.type("application/json");
  return res.send(JSON.stringify(liveTvService.getStatus(), null, 2));
});

app.get("/live/channels.json", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.type("application/json");

  const channels = liveTvService.readChannels().map((channel, index) => ({
    key: `${channel.id || "channel"}-${index}`,
    id: channel.id,
    name: channel.name,
    group: channel.group || "Live TV",
    logo: channel.logo,
    sources: browserStreamSources(channel).map(browserSourceUrl),
  }));

  return res.send(
    JSON.stringify(
      {
        updatedAt: (liveTvService.getStatus().playlist || {}).updatedAt || null,
        channels,
      },
      null,
      2
    )
  );
});

app.get("/live/dash/:slug.m3u8", dashProxyService.handleMaster);
app.get("/live/dash/:slug/media.m3u8", dashProxyService.handleMedia);
app.get("/live/dash/:slug/init", dashProxyService.handleInit);
app.get("/live/dash/:slug/seg", dashProxyService.handleSegment);

app.get("/live/stream", async (req, res) => {
  let target;
  try {
    target = new URL(String(req.query.url || ""));
  } catch (error) {
    return res.status(400).type("text/plain").send("Invalid stream URL");
  }
  if (!isAllowedStreamUrl(target)) {
    return res.status(403).type("text/plain").send("Stream host not allowed");
  }
  if (target.hostname.toLowerCase().endsWith(".cdn.jio.com")) {
    target.searchParams.delete("__hdnea__");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  const onClose = () => controller.abort();
  res.on("close", onClose);

  try {
    const withCookie = needsStreamCookie(target);
    let streamCookie = withCookie ? await getStreamToken() : null;
    const buildHeaders = (cookie) => {
      const headers = {
        "user-agent": STREAM_USER_AGENT,
        accept: "*/*",
      };
      if (req.headers.range) headers.range = req.headers.range;
      if (cookie) headers.cookie = cookie;
      return headers;
    };

    let upstream = await fetch(target, {
      redirect: "follow",
      signal: controller.signal,
      headers: buildHeaders(streamCookie),
    });

    if (upstream.status === 403 && withCookie) {
      const freshCookie = await getStreamToken(true);
      if (freshCookie && freshCookie !== streamCookie) {
        try {
          if (upstream.body) await upstream.body.cancel();
        } catch (error) {
          // Ignore cancellation errors on the rejected upstream response.
        }
        streamCookie = freshCookie;
        upstream = await fetch(target, {
          redirect: "follow",
          signal: controller.signal,
          headers: buildHeaders(streamCookie),
        });
      }
    }

    let finalUrl;
    try {
      finalUrl = new URL(upstream.url || target.href);
    } catch (error) {
      finalUrl = target;
    }
    if (!isAllowedStreamUrl(finalUrl)) {
      controller.abort();
      return res.status(502).type("text/plain").send("Unexpected stream redirect");
    }
    if (!upstream.ok) {
      return res
        .status(upstream.status === 404 ? 404 : 502)
        .type("text/plain")
        .send(`Stream unavailable (${upstream.status})`);
    }

    const contentType = upstream.headers.get("content-type") || "";
    const urlLooksLikeManifest = (url) => /\.m3u8($|\?)/i.test(url.pathname + url.search);
    const isManifest =
      /mpegurl/i.test(contentType) ||
      urlLooksLikeManifest(finalUrl) ||
      urlLooksLikeManifest(target);

    if (isManifest) {
      const body = await upstream.text();
      clearTimeout(timeout);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      return res.send(rewriteHlsManifest(body, finalUrl.href));
    }

    clearTimeout(timeout);
    res.status(upstream.status);
    res.setHeader("Content-Type", contentType || "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    for (const header of ["content-length", "content-range", "accept-ranges"]) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    if (!upstream.body) return res.end();
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (error) {
    clearTimeout(timeout);
    if (error && error.name === "AbortError") {
      if (!res.headersSent) {
        return res.status(504).type("text/plain").send("Stream timed out");
      }
      return res.end();
    }
    if (!res.headersSent) {
      return res.status(502).type("text/plain").send("Stream unavailable");
    }
    res.end();
  } finally {
    clearTimeout(timeout);
    res.off("close", onClose);
  }
});

app.use(
  "/live",
  express.static(LIVE_DIR, {
    maxAge: "5m",
    setHeaders(res, filePath) {
      if (filePath.endsWith(".xml")) {
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
      } else if (filePath.endsWith(".xml.gz")) {
        res.setHeader("Content-Type", "application/gzip");
      }
    },
  })
);

app.use(
  "/collections",
  express.static(path.join(__dirname, "../public/collections"), {
    maxAge: "7d",
    immutable: true,
  })
);

app.get("/nuvio-collections.json", (req, res) => {
  const collections = buildNuvioCollections({
    addonId: manifest.id,
    baseUrl: `https://${APP_DOMAIN}`,
  });
  res.setHeader("Cache-Control", "public, max-age=300");
  res.type("application/json");
  return res.send(JSON.stringify(collections, null, 2));
});

app.get("/healthz", (req, res) => {
  res.json({
    status: "ok",
    name: "Catlist",
    domain: APP_DOMAIN,
    catalogs: manifest.catalogs.length,
    providers: providerService.snapshot(),
    uptime: Math.round(process.uptime()),
  });
});

app.get(["/tv", "/tv/"], (req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.type("html");
  return res.send(renderTvPage());
});

app.get("/", (req, res) => {
  const acceptsHtml = String(req.headers.accept || "").includes("text/html");
  if (acceptsHtml) {
    res.setHeader("Cache-Control", "no-cache");
    res.type("html");
    return res.send(renderLanding());
  }

  res.json({
    name: "Catlist",
    id: manifest.id,
    version: manifest.version,
    landing: `https://${APP_DOMAIN}/`,
    manifest: "/manifest.json",
    manifestUrl: `https://${APP_DOMAIN}/manifest.json`,
    logo: "/logo.png",
    logoUrl: `https://${APP_DOMAIN}/logo.png`,
    nuvioCollectionsUrl: `https://${APP_DOMAIN}/nuvio-collections.json`,
    jiotvPlaylistUrl: `https://${APP_DOMAIN}/live/jiotv.m3u`,
    jiotvEpgUrl: `https://${APP_DOMAIN}/live/epg.xml.gz`,
    liveStatusUrl: `https://${APP_DOMAIN}/live/status.json`,
    tvPlayerUrl: `https://${APP_DOMAIN}/tv`,
    tvChannelsUrl: `https://${APP_DOMAIN}/live/channels.json`,
    catalogs: manifest.catalogs.length,
  });
});

app.get("/hero-poster", async (req, res) => {
  const { id, type = "movie", provider } = req.query;

  if (!id || !/^\d+$/.test(String(id))) {
    return res.status(400).json({ error: "id must be a numeric TMDB id" });
  }
  if (!["movie", "series"].includes(type)) {
    return res.status(400).json({ error: "type must be movie or series" });
  }

  const safeProvider = BADGES[provider] ? provider : undefined;

  try {
    const file = await generateHeroPoster({
      id: String(id),
      type,
      provider: safeProvider,
    });
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.type("image/jpeg");
    return res.sendFile(file);
  } catch (error) {
    console.error(
      `[hero-poster] ${type}/${id}/${provider || "none"}: ${error.message}`
    );
    const fallback = fallbackFor(type, String(id));
    const fallbackUrl = fallback && (fallback.poster || fallback.background);
    if (fallbackUrl) {
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.redirect(302, fallbackUrl);
    }
    return res.status(502).json({ error: "poster generation failed" });
  }
});

app.get("/poster", async (req, res) => {
  const { id, type = "movie" } = req.query;

  if (!id || !/^\d+$/.test(String(id))) {
    return res.status(400).json({ error: "id must be a numeric TMDB id" });
  }
  if (!["movie", "series"].includes(type)) {
    return res.status(400).json({ error: "type must be movie or series" });
  }

  try {
    const file = await generateRowPoster({ id: String(id), type });
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.type("image/jpeg");
    return res.sendFile(file);
  } catch (error) {
    console.error(`[poster] ${type}/${id}: ${error.message}`);
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.redirect(302, openPosterUrl(type, String(id)));
  }
});

app.use(getRouter(addonInterface));

app.use((error, req, res, next) => {
  console.error(`[server] ${error.message}`);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: "internal error" });
});

async function start() {
  await cacheWorker.ensureDirs();
  await cacheWorker.pruneCaches();
  cacheWorker.startScheduler();
  liveTvService.startScheduler();

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[catlist] listening on :${PORT} (${APP_DOMAIN})`);
    console.log(`[catlist] manifest: http://localhost:${PORT}/manifest.json`);
    if (process.env.WARM_ON_START !== "false") {
      setTimeout(async () => {
        try {
          await providerService.load();
        } catch (error) {
          console.error(`[providers] load failed: ${error.message}`);
        }
        cacheWorker
          .warmAll()
          .catch((error) => console.error(`[warm] ${error.message}`));
      }, 500);
    }
  });
}

process.on("SIGTERM", () => {
  console.log("[catlist] SIGTERM received, shutting down");
  process.exit(0);
});

start().catch((error) => {
  console.error(`[catlist] failed to start: ${error.stack || error.message}`);
  process.exit(1);
});

module.exports = app;
