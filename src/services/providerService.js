"use strict";

/**
 * Live TMDB watch-provider discovery.
 *
 * At startup we fetch the provider lists for IN and US (movie + tv), cache the
 * result on disk for a week, and merge the discovered provider ids with a set
 * of known ids. Catalogs therefore resolve provider ids from TMDB's own data
 * while still working if a provider is temporarily missing from a region list.
 */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const { CACHE_ROOT } = require("../config/paths");
const { tmdb } = require("./tmdbService");

const CACHE_FILE = path.join(CACHE_ROOT, "providers.json");
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REGIONS = ["IN", "US"];

// Provider ids verified against TMDB; discovered ids are merged on top.
const KNOWN_IDS = {
  netflix: [8],
  prime: [9, 119],
  jiohotstar: [122, 220],
  sonyliv: [237],
  zee5: [232],
  disneyplus: [337],
  appletv: [350],
  crunchyroll: [283],
  hbomax: [384, 1899],
  paramount: [531],
};

const NAME_MATCHERS = {
  netflix: /^netflix$/i,
  prime: /amazon\s*prime|prime\s*video/i,
  jiohotstar: /jio\s*hotstar|hotstar|jio\s*cinema/i,
  sonyliv: /sony\s*liv|sonyliv/i,
  zee5: /zee\s*5/i,
  disneyplus: /disney\s*\+|disney\s*plus|disneyplus/i,
  appletv: /apple\s*tv\s*\+|apple\s*tv\s*plus/i,
  crunchyroll: /crunchyroll/i,
  hbomax: /hbo\s*max|^max$/i,
  paramount: /paramount\s*\+|paramount\s*plus/i,
};

// Badge preference used when a title is on several platforms.
const PRIORITY = [
  "netflix",
  "prime",
  "jiohotstar",
  "disneyplus",
  "sonyliv",
  "zee5",
  "appletv",
  "crunchyroll",
  "hbomax",
  "paramount",
];

let state = null;
let loading = null;

function emptyIdMap() {
  const out = {};
  for (const [key, ids] of Object.entries(KNOWN_IDS)) out[key] = new Set(ids);
  return out;
}

function readCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    if (parsed && parsed.savedAt && parsed.ids) return parsed;
  } catch {
    /* ignore */
  }
  return null;
}

function serialize(ids, discovered) {
  const out = {};
  for (const [key, set] of Object.entries(ids)) {
    out[key] = [...set].sort((a, b) => a - b);
  }
  return { savedAt: Date.now(), ids: out, discovered };
}

async function writeCache(payload) {
  try {
    await fsp.mkdir(CACHE_ROOT, { recursive: true });
    await fsp.writeFile(CACHE_FILE, JSON.stringify(payload, null, 2));
  } catch (error) {
    console.error(`[providers] cache write failed: ${error.message}`);
  }
}

function applyDiscovered(ids, discovered) {
  for (const entry of discovered) {
    const key = Object.keys(NAME_MATCHERS).find((candidate) =>
      NAME_MATCHERS[candidate].test(entry.name || "")
    );
    if (key) ids[key].add(entry.provider_id);
  }
}

async function discoverProviders() {
  const calls = [];
  for (const region of REGIONS) {
    for (const media of ["movie", "tv"]) {
      calls.push(
        tmdb(`/watch/providers/${media}`, { watch_region: region }).then(
          (data) => ({ region, media, results: data.results || [] })
        )
      );
    }
  }

  const settled = await Promise.allSettled(calls);
  const lists = [];
  const discovered = [];
  const seen = new Set();

  for (const result of settled) {
    if (result.status !== "fulfilled") {
      console.error(
        `[providers] discovery call failed: ${result.reason?.message || result.reason}`
      );
      continue;
    }
    lists.push(result.value);
    for (const provider of result.value.results) {
      const id = Number(provider.provider_id);
      if (!id) continue;
      const dedupeKey = `${result.value.region}-${result.value.media}-${id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      discovered.push({
        provider_id: id,
        name: provider.provider_name,
        region: result.value.region,
        media: result.value.media,
      });
    }
  }

  if (!lists.length) throw new Error("all provider discovery calls failed");
  return discovered;
}

function publish(ids, discovered) {
  state = { ids, discovered, loadedAt: Date.now() };
  for (const key of PRIORITY) {
    console.log(`[providers] ${key}: ${[...ids[key]].join(",")}`);
  }
}

async function load({ force = false } = {}) {
  if (state && !force) return state;
  if (loading) return loading;

  loading = (async () => {
    const cached = readCache();
    if (!force && cached && Date.now() - cached.savedAt < TTL_MS) {
      const ids = emptyIdMap();
      for (const [key, values] of Object.entries(cached.ids)) {
        ids[key] = new Set(values);
      }
      publish(ids, cached.discovered || []);
      return state;
    }

    try {
      const discovered = await discoverProviders();
      const ids = emptyIdMap();
      applyDiscovered(ids, discovered);
      const payload = serialize(ids, discovered);
      publish(ids, discovered);
      await writeCache(payload);
      console.log(
        `[providers] discovered ${discovered.length} region/provider entries (IN, US)`
      );
      return state;
    } catch (error) {
      if (cached) {
        const ids = emptyIdMap();
        for (const [key, values] of Object.entries(cached.ids)) {
          ids[key] = new Set(values);
        }
        publish(ids, cached.discovered || []);
        console.error(
          `[providers] discovery failed (${error.message}); using stale cache`
        );
        return state;
      }
      console.error(
        `[providers] discovery failed (${error.message}); using known ids`
      );
      publish(emptyIdMap(), []);
      return state;
    } finally {
      loading = null;
    }
  })();

  return loading;
}

function ensure() {
  if (!state) publish(emptyIdMap(), []);
  return state;
}

function idsFor(key) {
  const current = ensure();
  return [...(current.ids[key] || new Set(KNOWN_IDS[key] || []))];
}

function providerString(key) {
  return idsFor(key).join("|");
}

function heroProviderString() {
  const all = new Set();
  for (const key of PRIORITY) {
    for (const id of idsFor(key)) all.add(id);
  }
  return [...all].join("|");
}

function resolveKey(providerName) {
  if (!providerName) return null;
  for (const key of PRIORITY) {
    if (NAME_MATCHERS[key].test(providerName)) return key;
  }
  return null;
}

function resolveProvider(detail) {
  const results = detail?.["watch/providers"]?.results || {};
  const region = results.IN || results.US;
  if (!region) return null;

  const offers = [
    ...(region.flatrate || []),
    ...(region.free || []),
    ...(region.ads || []),
  ];
  const keys = new Set();
  for (const offer of offers) {
    const key = resolveKey(offer.provider_name);
    if (key) keys.add(key);
  }
  for (const key of PRIORITY) {
    if (keys.has(key)) return key;
  }
  return null;
}

function snapshot() {
  const current = ensure();
  const out = {};
  for (const key of PRIORITY) out[key] = [...current.ids[key]];
  return out;
}

module.exports = {
  KNOWN_IDS,
  PRIORITY,
  load,
  idsFor,
  providerString,
  heroProviderString,
  resolveKey,
  resolveProvider,
  snapshot,
};
