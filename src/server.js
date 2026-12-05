"use strict";

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });

const express = require("express");
const { addonBuilder, getRouter } = require("stremio-addon-sdk");

const { manifestCatalogs, SEARCH_CATALOGS } = require("./config/catalogs");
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

const PORT = Number(process.env.PORT) || 7000;
const APP_DOMAIN = process.env.APP_DOMAIN || "localhost";
const LOGO_FILE = path.join(__dirname, "../public/logo.png");

const manifest = {
  id: "org.catlist.addon",
  version: "1.0.0",
  name: "Catlist",
  description:
    "Curated Indian and global OTT catalogs for Stremio & Nuvio — Top 10 India, Bollywood, Marathi, platform and genre rows with badged hero posters.",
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

app.get("/", (req, res) => {
  res.json({
    name: "Catlist",
    id: manifest.id,
    version: manifest.version,
    manifest: "/manifest.json",
    manifestUrl: `https://${APP_DOMAIN}/manifest.json`,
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
