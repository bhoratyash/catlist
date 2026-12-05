"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const cron = require("node-cron");

const {
  CATALOGS_DIR,
  POSTERS_DIR,
  BADGES_DIR,
  META_DIR,
  SEARCH_DIR,
  FALLBACKS_DIR,
} = require("../config/paths");
const { LruCache } = require("../utils/lruCache");
const { runWithConcurrency } = require("../utils/concurrency");

const TTL_MS = 6 * 60 * 60 * 1000; // catalogs refresh every 6 hours
const META_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 10 * 60 * 1000;

const MEMORY_LIMITS = {
  catalog: 100,
  meta: 300,
  search: 150,
};
const memoryCaches = {
  catalog: new LruCache(MEMORY_LIMITS.catalog),
  meta: new LruCache(MEMORY_LIMITS.meta),
  search: new LruCache(MEMORY_LIMITS.search),
};
const inFlight = new Map();
let schedulerStarted = false;

const MB = 1024 * 1024;
const POSTER_MAX_BYTES = 500 * MB;
const META_SEARCH_MAX_BYTES = 150 * MB;
const POSTER_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

async function ensureDirs() {
  await Promise.all(
    [CATALOGS_DIR, POSTERS_DIR, BADGES_DIR, META_DIR, SEARCH_DIR, FALLBACKS_DIR].map(
      (dir) => fsp.mkdir(dir, { recursive: true })
    )
  );
}

function cacheFile(key, dir = CATALOGS_DIR) {
  return path.join(dir, `${key}.json`);
}

function readDisk(key, dir = CATALOGS_DIR) {
  try {
    const raw = fs.readFileSync(cacheFile(key, dir), "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.savedAt === "number" &&
      Object.prototype.hasOwnProperty.call(parsed, "data")
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeDisk(key, data, dir = CATALOGS_DIR) {
  const file = cacheFile(key, dir);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    await fsp.writeFile(temp, JSON.stringify({ savedAt: Date.now(), data }));
    await fsp.rename(temp, file);
  } catch (error) {
    console.error(`[cache] write failed for ${key}: ${error.message}`);
    try {
      await fsp.unlink(temp);
    } catch {
      /* ignore */
    }
  }
}

function cacheGroupFor(key, group) {
  if (group && memoryCaches[group]) return group;
  if (key.startsWith("meta-")) return "meta";
  if (key.startsWith("search_")) return "search";
  return "catalog";
}

function isNegative(data, negativeIfEmpty) {
  if (data === null || data === undefined) return true;
  if (
    negativeIfEmpty &&
    data &&
    Array.isArray(data.metas) &&
    data.metas.length === 0
  ) {
    return true;
  }
  return false;
}

/**
 * Memory + disk cached fetch with in-flight de-duplication, bounded LRU
 * memory buckets, short negative caching, and stale fallback on upstream
 * failure.
 */
async function getOrFetch(
  key,
  fetcher,
  {
    force = false,
    ttlMs = TTL_MS,
    dir = CATALOGS_DIR,
    cacheGroup,
    negativeTtlMs = NEGATIVE_TTL_MS,
    negativeIfEmpty = false,
  } = {}
) {
  const bucket = memoryCaches[cacheGroupFor(key, cacheGroup)];
  let stale;
  let hasStale = false;

  const cached = bucket.get(key);
  if (cached) {
    hasStale = true;
    stale = cached.data;
    if (!force && cached.expiresAt > Date.now()) return cached.data;
  }

  const disk = readDisk(key, dir);
  if (disk) {
    hasStale = true;
    stale = disk.data;
    if (!force) {
      const effectiveTtl = isNegative(disk.data, negativeIfEmpty)
        ? negativeTtlMs
        : ttlMs;
      if (Date.now() - disk.savedAt < effectiveTtl) {
        bucket.set(key, {
          data: disk.data,
          expiresAt: disk.savedAt + effectiveTtl,
        });
        return disk.data;
      }
    }
  }

  if (inFlight.has(key)) return inFlight.get(key);

  const job = (async () => {
    try {
      const data = await fetcher();
      const effectiveTtl = isNegative(data, negativeIfEmpty)
        ? negativeTtlMs
        : ttlMs;
      bucket.set(key, { data, expiresAt: Date.now() + effectiveTtl });
      await writeDisk(key, data, dir);
      return data;
    } catch (error) {
      if (hasStale) {
        console.warn(
          `[cache] ${key} upstream failed, serving stale: ${error.message}`
        );
        return stale;
      }
      throw error;
    }
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, job);
  return job;
}

async function warmCatalogs({ force = false } = {}) {
  const { CATALOGS } = require("../config/catalogs");
  const { getCatalog } = require("./catalogService");

  let warmed = 0;
  let failed = 0;

  await runWithConcurrency(CATALOGS, 4, async (catalog) => {
    try {
      await getCatalog(catalog.type, catalog.id, 0, { force });
      warmed += 1;
      console.log(
        `[warm] ${warmed}/${CATALOGS.length} ${catalog.type}/${catalog.id}`
      );
    } catch (error) {
      failed += 1;
      console.error(
        `[warm] ${catalog.type}/${catalog.id} failed: ${error.message}`
      );
    }
  });

  console.log(`[warm] done: ${warmed} ok, ${failed} failed`);
  return { warmed, failed };
}

async function listFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFiles(full)));
    } else if (entry.isFile()) {
      try {
        const stat = await fsp.stat(full);
        out.push({ file: full, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* file disappeared during scan */
      }
    }
  }
  return out;
}

async function removeFile(entry) {
  try {
    await fsp.unlink(entry.file);
    return entry.size;
  } catch {
    return 0;
  }
}

async function trimOldest(files, maxBytes) {
  let total = files.reduce((sum, entry) => sum + entry.size, 0);
  if (total <= maxBytes) return { total, removed: 0, removedBytes: 0 };

  const oldestFirst = [...files].sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  let removedBytes = 0;
  for (const entry of oldestFirst) {
    if (total <= maxBytes) break;
    const bytes = await removeFile(entry);
    if (bytes) {
      total -= bytes;
      removed += 1;
      removedBytes += bytes;
    }
  }
  return { total, removed, removedBytes };
}

async function prunePosters() {
  let files = await listFiles(POSTERS_DIR);
  const cutoff = Date.now() - POSTER_MAX_AGE_MS;
  const kept = [];
  let removed = 0;
  let removedBytes = 0;

  for (const entry of files) {
    if (entry.mtimeMs < cutoff) {
      const bytes = await removeFile(entry);
      if (bytes) {
        removed += 1;
        removedBytes += bytes;
      }
    } else {
      kept.push(entry);
    }
  }

  const capped = await trimOldest(kept, POSTER_MAX_BYTES);
  removed += capped.removed;
  removedBytes += capped.removedBytes;
  files = capped.total;

  console.log(
    `[prune] posters ${(files / MB).toFixed(1)}MB, removed ${removed} files (${(
      removedBytes / MB
    ).toFixed(1)}MB)`
  );
}

async function pruneMetaAndSearch() {
  const metaFiles = await listFiles(META_DIR);
  const searchFiles = await listFiles(SEARCH_DIR);
  const cutoffMeta = Date.now() - META_TTL_MS;
  const cutoffSearch = Date.now() - SEARCH_TTL_MS;
  const kept = [];
  let removed = 0;
  let removedBytes = 0;

  for (const entry of metaFiles) {
    if (entry.mtimeMs < cutoffMeta) {
      const bytes = await removeFile(entry);
      if (bytes) {
        removed += 1;
        removedBytes += bytes;
      }
    } else {
      kept.push(entry);
    }
  }
  for (const entry of searchFiles) {
    if (entry.mtimeMs < cutoffSearch) {
      const bytes = await removeFile(entry);
      if (bytes) {
        removed += 1;
        removedBytes += bytes;
      }
    } else {
      kept.push(entry);
    }
  }

  const capped = await trimOldest(kept, META_SEARCH_MAX_BYTES);
  removed += capped.removed;
  removedBytes += capped.removedBytes;

  console.log(
    `[prune] meta+search ${(capped.total / MB).toFixed(
      1
    )}MB, removed ${removed} files (${(removedBytes / MB).toFixed(1)}MB)`
  );
}

async function pruneCaches() {
  try {
    await prunePosters();
    await pruneMetaAndSearch();
  } catch (error) {
    console.error(`[prune] failed: ${error.message}`);
  }
}

async function warmAll() {
  await ensureDirs();
  await warmCatalogs();
  const { warmHeroPosters, warmPosterCache } = require("./catalogService");
  await warmHeroPosters();
  await warmPosterCache();
}

function startScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;

  // Daily refresh at 04:00 IST.
  cron.schedule(
    "0 4 * * *",
    async () => {
      console.log("[cron] daily catalog refresh starting");
      try {
        await pruneCaches();
        await warmCatalogs({ force: true });
        const { warmHeroPosters, warmPosterCache } = require("./catalogService");
        await warmHeroPosters();
        await warmPosterCache();
        console.log("[cron] daily catalog refresh complete");
      } catch (error) {
        console.error(`[cron] refresh failed: ${error.message}`);
      }
    },
    { timezone: "Asia/Kolkata" }
  );

  console.log("[cron] scheduled daily refresh at 04:00 Asia/Kolkata");
}

module.exports = {
  ensureDirs,
  getOrFetch,
  pruneCaches,
  warmAll,
  warmCatalogs,
  startScheduler,
  TTL_MS,
  NEGATIVE_TTL_MS,
  MEMORY_LIMITS,
  CACHE_LIMITS: {
    posterMaxBytes: POSTER_MAX_BYTES,
    metaSearchMaxBytes: META_SEARCH_MAX_BYTES,
    posterMaxAgeMs: POSTER_MAX_AGE_MS,
  },
};
