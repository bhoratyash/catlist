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

const TTL_MS = 6 * 60 * 60 * 1000; // catalogs refresh every 6 hours
const memory = new Map();
const inFlight = new Map();
let schedulerStarted = false;

async function ensureDirs() {
  await Promise.all(
    [CATALOGS_DIR, POSTERS_DIR, BADGES_DIR, META_DIR, SEARCH_DIR, FALLBACKS_DIR].map(
      (dir) =>
      fsp.mkdir(dir, { recursive: true })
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
    if (parsed && parsed.savedAt && parsed.data) return parsed;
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

/**
 * Memory + disk cached fetch with in-flight de-duplication.
 */
async function getOrFetch(
  key,
  fetcher,
  { force = false, ttlMs = TTL_MS, dir = CATALOGS_DIR } = {}
) {
  if (!force) {
    const cached = memory.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.data;

    const disk = readDisk(key, dir);
    if (disk && Date.now() - disk.savedAt < ttlMs) {
      memory.set(key, { data: disk.data, expiresAt: disk.savedAt + ttlMs });
      return disk.data;
    }
  }

  if (inFlight.has(key)) return inFlight.get(key);

  const job = (async () => {
    const data = await fetcher();
    memory.set(key, { data, expiresAt: Date.now() + ttlMs });
    await writeDisk(key, data, dir);
    return data;
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, job);
  return job;
}

async function warmCatalogs({ force = false } = {}) {
  const { CATALOGS } = require("../config/catalogs");
  const { getCatalog } = require("./catalogService");

  let warmed = 0;
  let failed = 0;
  const queue = [...CATALOGS];

  async function worker() {
    while (queue.length) {
      const catalog = queue.shift();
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
    }
  }

  await Promise.all([worker(), worker(), worker()]);
  console.log(`[warm] done: ${warmed} ok, ${failed} failed`);
  return { warmed, failed };
}

async function warmAll() {
  await ensureDirs();
  await warmCatalogs();
  const { warmHeroPosters } = require("./catalogService");
  await warmHeroPosters();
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
        await warmCatalogs({ force: true });
        const { warmHeroPosters } = require("./catalogService");
        await warmHeroPosters();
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
  warmAll,
  warmCatalogs,
  startScheduler,
  TTL_MS,
};
