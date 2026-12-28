"use strict";

const crypto = require("crypto");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const {
  findCatalog,
  HERO_QUERY,
  HERO_SERIES_QUERY,
} = require("../config/catalogs");
const { CURATED } = require("../config/ottOriginals");
const {
  tmdb,
  discover,
  details,
  images,
  trending,
  search,
  todayISO,
} = require("./tmdbService");
const { CACHE_ROOT, SEARCH_DIR } = require("../config/paths");
const { externalClient } = require("./httpClient");
const { runWithConcurrency } = require("../utils/concurrency");
const { LruCache } = require("../utils/lruCache");
const providerService = require("./providerService");
const {
  tmdbImage,
  posterUrl,
  heroPosterUrl,
  pickBackdrop,
  pickLogo,
  generateHeroPoster,
  generateRowPoster,
  rememberFallback,
} = require("./posterService");

const MDBLIST_BASE = "https://api.mdblist.com";
const PAGE_SIZE = 20;
const HERO_SIZE = 50;
const HERO_CACHE_VERSION = "v3";
const HERO_INDIA_QUOTA = Math.ceil(HERO_SIZE / 2);
const HERO_GLOBAL_QUOTA = HERO_SIZE - HERO_INDIA_QUOTA;
const SPARSE_THRESHOLD = 12;
const HERO_ENRICH_LIMIT = 120;
const HERO_ENRICH_STOP = 100;
const HERO_ENRICH_BUFFER = 10;
const HERO_SOURCE_PAGES = 3;
const HERO_BUZZ_PAGES = 2;
const HERO_BUZZ_PER_GROUP = 12;
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;

// Rolling fresh window for OTT rows: the last 12 months lead each region.
const RECENT_FROM = monthsAgoISO(365);
const RECENT_UNTIL = monthsAgoISO(366);

// Per-platform page recipe: Indian titles first (fresh -> popular -> most liked),
// then global titles (fresh -> popular -> most liked). Sums to PAGE_SIZE.
const PLATFORM_SEGMENTS = [
  { key: "in_new", weight: 8, params: { with_origin_country: "IN" } },
  { key: "in_popular", weight: 3, params: { with_origin_country: "IN" } },
  {
    key: "in_liked",
    weight: 1,
    params: {
      with_origin_country: "IN",
      sort_by: "vote_average.desc",
      vote_count_gte: 100,
    },
  },
  { key: "global_new", weight: 5, params: {} },
  { key: "global_popular", weight: 2, params: {} },
  {
    key: "global_liked",
    weight: 1,
    params: {
      sort_by: "vote_average.desc",
      vote_count_gte: 1000,
    },
  },
];

// Non-Indian services (HBO Max, Paramount+) rank their own catalogue only:
// fresh first, then popular, then most liked. No India-first block.
const PLATFORM_SEGMENTS_GLOBAL = [
  { key: "global_new", weight: 11, params: {} },
  { key: "global_popular", weight: 6, params: {} },
  {
    key: "global_liked",
    weight: 3,
    params: {
      sort_by: "vote_average.desc",
      vote_count_gte: 1000,
    },
  },
];

// Hero rows are restricted to the major Indian OTT platforms.
const HERO_PLATFORMS = [
  "netflix",
  "prime",
  "jiohotstar",
  "disneyplus",
  "sonyliv",
  "zee5",
];

const GENRE_NAMES = {
  12: "Adventure",
  14: "Fantasy",
  16: "Animation",
  18: "Drama",
  27: "Horror",
  28: "Action",
  35: "Comedy",
  36: "History",
  37: "Western",
  53: "Thriller",
  80: "Crime",
  99: "Documentary",
  878: "Science Fiction",
  9648: "Mystery",
  10749: "Romance",
  10751: "Family",
  10752: "War",
  10759: "Action & Adventure",
  10762: "Kids",
  10763: "News",
  10764: "Reality",
  10765: "Sci-Fi & Fantasy",
  10766: "Soap",
  10767: "Talk",
  10768: "War & Politics",
};

const curatedCache = new LruCache(50);

function genresFromIds(ids = []) {
  return ids.map((id) => GENRE_NAMES[id]).filter(Boolean);
}

function releaseYear(date) {
  return date ? String(date).slice(0, 4) : undefined;
}

function ratingOf(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric.toFixed(1) : undefined;
}

function movieMeta(item, imageType = "movie") {
  const poster = tmdbImage(item.poster_path, "w500");
  const year = releaseYear(item.release_date);
  const genres = genresFromIds(item.genre_ids);
  return {
    id: `tmdb:${item.id}`,
    type: "movie",
    name: item.title || item.original_title,
    poster: posterUrl(imageType, item.id, poster),
    posterShape: "regular",
    background: tmdbImage(item.backdrop_path, "w1280") || undefined,
    description: item.overview || undefined,
    releaseInfo: year,
    year,
    imdbRating: ratingOf(item.vote_average),
    genres,
    genre: genres,
  };
}

function seriesMeta(item, imageType = "series") {
  const poster = tmdbImage(item.poster_path, "w500");
  const year = releaseYear(item.first_air_date);
  const genres = genresFromIds(item.genre_ids);
  return {
    id: `tmdb:${item.id}`,
    type: "series",
    name: item.name || item.original_name,
    poster: posterUrl(imageType, item.id, poster),
    posterShape: "regular",
    background: tmdbImage(item.backdrop_path, "w1280") || undefined,
    description: item.overview || undefined,
    releaseInfo: year,
    year,
    imdbRating: ratingOf(item.vote_average),
    genres,
    genre: genres,
  };
}

function toMeta(type, item) {
  return type === "movie" ? movieMeta(item) : seriesMeta(item);
}

/** Full-detail meta for curated anchors (genres are objects, not ids). */
function detailMeta(detail, type) {
  const isMovie = type === "movie";
  const poster = tmdbImage(detail.poster_path, "w500");
  const year = releaseYear(
    isMovie ? detail.release_date : detail.first_air_date
  );
  const genres = (detail.genres || [])
    .map((genre) => genre.name)
    .filter(Boolean);
  return {
    id: `tmdb:${detail.id}`,
    type,
    name: isMovie
      ? detail.title || detail.original_title
      : detail.name || detail.original_name,
    poster: posterUrl(type, detail.id, poster),
    posterShape: "regular",
    background: tmdbImage(detail.backdrop_path, "w1280") || undefined,
    description: detail.overview || undefined,
    releaseInfo: year,
    year,
    imdbRating: ratingOf(detail.vote_average),
    genres,
    genre: genres,
  };
}

function detectProvider(detail) {
  return providerService.resolveProvider(detail);
}

function heroMeta(detail, type, provider) {
  const isMovie = type === "movie";
  const backdropPath = pickBackdrop(detail.images, detail.backdrop_path);
  const logoPath = pickLogo(detail.images);
  const year = releaseYear(
    isMovie ? detail.release_date : detail.first_air_date
  );
  const genres = (detail.genres || [])
    .map((genre) => genre.name)
    .filter(Boolean);

  rememberFallback(type, detail.id, {
    poster: tmdbImage(detail.poster_path, "w500"),
    background: tmdbImage(backdropPath, "w1280"),
  });

  return {
    id: `tmdb:${detail.id}`,
    type,
    name: isMovie
      ? detail.title || detail.original_title
      : detail.name || detail.original_name,
    poster: heroPosterUrl(detail.id, type, provider),
    posterShape: "regular",
    background: tmdbImage(backdropPath, "original") || undefined,
    logo: tmdbImage(logoPath, "w500") || undefined,
    description: detail.overview || undefined,
    releaseInfo: year,
    year,
    imdbRating: ratingOf(detail.vote_average),
    genres,
    genre: genres,
  };
}

function dedupeById(items) {
  const seen = new Set();
  return items.filter((item) => {
    if (!item || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function monthsAgoISO(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

function heroParams(type, { india = false } = {}) {
  const base = type === "movie" ? HERO_QUERY : HERO_SERIES_QUERY;
  const dateKey =
    type === "movie" ? "primary_release_date_gte" : "first_air_date_gte";
  const params = {
    ...base,
    [dateKey]: monthsAgoISO(type === "movie" ? 548 : 730),
    with_watch_providers: providerService.heroProviderString(),
  };
  if (india) params.with_origin_country = "IN";
  return params;
}

// Indian series need a wider date window: the recent 2-year slice only has
// about 19 titles, which is not enough for a balanced half-Indian row.
function heroIndiaQueries(type) {
  const recent = heroParams(type, { india: true });
  if (type !== "series") return [recent];
  return [
    recent,
    { ...recent, first_air_date_gte: monthsAgoISO(365 * 6) },
  ];
}

// Recent popularity with no OTT-provider filter: theatrical releases and
// titles awaiting a web/OTT premiere still belong on a buzz-driven row.
function heroBuzzParams(type, { india = false } = {}) {
  const dateKey =
    type === "movie" ? "primary_release_date_gte" : "first_air_date_gte";
  const params = {
    watch_region: "IN",
    sort_by: "popularity.desc",
    vote_count_gte: 5,
    [dateKey]: monthsAgoISO(type === "movie" ? 180 : 365),
  };
  if (india) params.with_origin_country = "IN";
  return params;
}

/**
 * Build two candidate streams (Indian and global) from daily/weekly trending,
 * a no-provider recent-buzz pass, and IN-provider discover. Trending/buzz
 * candidates lead each group so provider availability cannot crowd them out.
 */
async function heroCandidates(type) {
  const params = heroParams(type);
  const pages = Array.from({ length: HERO_SOURCE_PAGES }, (_, index) => index);
  const buzzPages = Array.from({ length: HERO_BUZZ_PAGES }, (_, index) => index);
  const indiaQueries = heroIndiaQueries(type);
  const buzzGlobalParams = heroBuzzParams(type);
  const buzzIndiaParams = heroBuzzParams(type, { india: true });

  const [
    trendPages,
    weekTrendPages,
    freshPages,
    indiaPages,
    buzzGlobalPages,
    buzzIndiaPages,
  ] = await Promise.all([
    runWithConcurrency(pages, 3, async (index) => {
      try {
        return await trending(type, "day", index + 1);
      } catch (error) {
        console.error(
          `[hero] trending ${type} page ${index + 1} failed: ${error.message}`
        );
        return [];
      }
    }),
    runWithConcurrency([0], 1, async () => {
      try {
        return await trending(type, "week", 1);
      } catch (error) {
        console.error(`[hero] weekly trending ${type} failed: ${error.message}`);
        return [];
      }
    }),
    runWithConcurrency(pages, 3, async (index) => {
      try {
        return (await discover(type, params, index * PAGE_SIZE)).results;
      } catch (error) {
        console.error(
          `[hero] discover ${type} page ${index + 1} failed: ${error.message}`
        );
        return [];
      }
    }),
    Promise.all(
      indiaQueries.map((indiaParams) =>
        runWithConcurrency(pages, 3, async (index) => {
          try {
            return (await discover(type, indiaParams, index * PAGE_SIZE)).results;
          } catch (error) {
            console.error(
              `[hero] India discover ${type} page ${index + 1} failed: ${error.message}`
            );
            return [];
          }
        })
      )
    ),
    runWithConcurrency(buzzPages, 2, async (index) => {
      try {
        return (
          await discover(type, buzzGlobalParams, index * PAGE_SIZE)
        ).results;
      } catch (error) {
        console.error(
          `[hero] buzz discover ${type} page ${index + 1} failed: ${error.message}`
        );
        return [];
      }
    }),
    runWithConcurrency(buzzPages, 2, async (index) => {
      try {
        return (
          await discover(type, buzzIndiaParams, index * PAGE_SIZE)
        ).results;
      } catch (error) {
        console.error(
          `[hero] India buzz discover ${type} page ${index + 1} failed: ${error.message}`
        );
        return [];
      }
    }),
  ]);

  const trend = trendPages.flat();
  const weekTrend = weekTrendPages.flat();
  const fresh = freshPages.flat();
  const india = indiaPages.flat(2);
  const buzzGlobal = buzzGlobalPages.flat();
  const buzzIndia = buzzIndiaPages.flat();

  const groups = { indian: [], global: [] };
  const byId = new Map();
  const today = todayISO();
  const releaseKey = type === "movie" ? "release_date" : "first_air_date";

  function valid(item) {
    if (!item || !item.id) return false;
    const releaseDate = item[releaseKey];
    return !(releaseDate && releaseDate > today);
  }

  function add(item, flags = {}, forceIndian = false) {
    if (!valid(item)) return;
    const existing = byId.get(item.id);
    if (existing) {
      if (flags.trending) existing.trending = true;
      if (flags.weekTrending) existing.weekTrending = true;
      if (flags.buzz) existing.buzz = true;
      if (
        flags.trendRank &&
        (!existing.trendRank || flags.trendRank < existing.trendRank)
      ) {
        existing.trendRank = flags.trendRank;
      }
      if (
        flags.weekTrendRank &&
        (!existing.weekTrendRank ||
          flags.weekTrendRank < existing.weekTrendRank)
      ) {
        existing.weekTrendRank = flags.weekTrendRank;
      }
      return;
    }
    const indian = forceIndian || isIndianItem(item);
    const entry = {
      item,
      trending: Boolean(flags.trending),
      weekTrending: Boolean(flags.weekTrending),
      buzz: Boolean(flags.buzz),
      trendRank: flags.trendRank || null,
      weekTrendRank: flags.weekTrendRank || null,
      indian,
    };
    byId.set(item.id, entry);
    groups[indian ? "indian" : "global"].push(entry);
  }

  trend.forEach((item, index) =>
    add(item, { trending: true, trendRank: index + 1 })
  );
  weekTrend.forEach((item, index) =>
    add(item, { weekTrending: true, weekTrendRank: index + 1 })
  );

  const buzzEntries = [];
  const buzzSeen = new Set();
  function addBuzzCandidate(item, forceIndian) {
    if (!valid(item) || buzzSeen.has(item.id)) return;
    buzzSeen.add(item.id);
    buzzEntries.push({ item, forceIndian });
  }
  buzzGlobal.forEach((item) => addBuzzCandidate(item, false));
  buzzIndia.forEach((item) => addBuzzCandidate(item, true));

  for (const { item } of buzzEntries) {
    const existing = byId.get(item.id);
    if (existing) existing.buzz = true;
  }
  const addedBuzz = { indian: 0, global: 0 };
  for (const { item, forceIndian } of buzzEntries) {
    if (byId.has(item.id)) continue;
    const groupKey =
      forceIndian || isIndianItem(item) ? "indian" : "global";
    if (addedBuzz[groupKey] >= HERO_BUZZ_PER_GROUP) continue;
    add(item, { buzz: true }, forceIndian);
    addedBuzz[groupKey] += 1;
  }

  fresh.forEach((item) => add(item));
  india.forEach((item) => add(item, {}, true));

  const out = [];
  const max = Math.max(groups.indian.length, groups.global.length);
  for (let i = 0; i < max; i += 1) {
    if (groups.indian[i]) out.push(groups.indian[i]);
    if (groups.global[i]) out.push(groups.global[i]);
  }
  return out.slice(0, HERO_ENRICH_LIMIT);
}

function heroScore(entry, type) {
  const detail = entry.detail;
  const dateValue =
    type === "movie"
      ? detail.release_date
      : detail.last_air_date || detail.first_air_date;
  const ageDays = dateValue
    ? (Date.now() - new Date(dateValue).getTime()) / 86400000
    : Infinity;
  const recent = ageDays <= (type === "movie" ? 548 : 730);
  const platformRank = HERO_PLATFORMS.indexOf(entry.provider);

  let score = Number(detail.popularity) || 0;
  if (recent) score += 10000;
  if (entry.trending) score += 6000;
  if (entry.weekTrending) score += 3000;
  if (entry.trendRank) score += Math.max(0, 1000 - entry.trendRank * 20);
  if (entry.weekTrendRank) score += Math.max(0, 500 - entry.weekTrendRank * 10);
  if (entry.buzz && !entry.trending && !entry.weekTrending) score += 2500;
  if (platformRank >= 0) score += 1000 - platformRank * 10;
  return score;
}

async function buildHeroCatalog(def) {
  const type = def.type === "series" ? "series" : "movie";
  const candidates = await heroCandidates(type);
  const enriched = [];

  for (let i = 0; i < candidates.length; i += 6) {
    const batch = candidates.slice(i, i + 6);
    const resolved = await runWithConcurrency(
      batch,
      6,
      async (entry) => {
        try {
          const detail = await details(type, entry.item.id);
          const imageSet = await images(type, entry.item.id).catch(() => null);
          // Dedicated textless payload drives backdrops; logos keep the
          // language-aware assets from the details response.
          const merged = imageSet
            ? {
                ...detail,
                images: {
                  ...(detail.images || {}),
                  backdrops:
                    imageSet.backdrops && imageSet.backdrops.length
                      ? imageSet.backdrops
                      : detail.images && detail.images.backdrops,
                  logos:
                    detail.images && detail.images.logos && detail.images.logos.length
                      ? detail.images.logos
                      : imageSet.logos,
                },
              }
            : detail;
          if (type === "series" && entry.indian && isBroadcastIndianSeries(merged)) {
            return null;
          }
          return {
            detail: merged,
            trending: entry.trending,
            weekTrending: entry.weekTrending,
            buzz: entry.buzz,
            trendRank: entry.trendRank,
            weekTrendRank: entry.weekTrendRank,
            indian: Boolean(entry.indian),
            provider: detectProvider(merged),
          };
        } catch (error) {
          console.error(
            `[hero] failed to enrich ${type} ${entry.item.id}: ${error.message}`
          );
          return null;
        }
      }
    );
    enriched.push(...resolved.filter(Boolean));

    const indianCount = enriched.filter((entry) => entry.indian).length;
    const globalCount = enriched.length - indianCount;
    // Keep ranking a little beyond both quotas so streaming candidates and
    // buzz candidates compete on the same score instead of provider status.
    if (
      (indianCount >= HERO_INDIA_QUOTA + HERO_ENRICH_BUFFER &&
        globalCount >= HERO_GLOBAL_QUOTA + HERO_ENRICH_BUFFER) ||
      enriched.length >= HERO_ENRICH_STOP
    ) {
      break;
    }
  }

  const byScore = (a, b) => heroScore(b, type) - heroScore(a, type);
  const rankedIndia = enriched
    .filter((entry) => entry.indian)
    .sort(byScore);
  const rankedGlobal = enriched
    .filter((entry) => !entry.indian)
    .sort(byScore);

  // Alternate India/global slots and cap each group at its quota. If one side
  // is thin, the other backfills so the row still reaches 50 when possible.
  const queues = {
    indian: { items: rankedIndia, index: 0, quota: HERO_INDIA_QUOTA },
    global: { items: rankedGlobal, index: 0, quota: HERO_GLOBAL_QUOTA },
  };
  const selected = [];
  for (let slot = 0; slot < HERO_SIZE; slot += 1) {
    const preferredKey = slot % 2 === 0 ? "indian" : "global";
    const fallbackKey = preferredKey === "indian" ? "global" : "indian";
    let key = preferredKey;
    const preferredQueue = queues[key];
    if (
      preferredQueue.index >= preferredQueue.quota ||
      preferredQueue.index >= preferredQueue.items.length
    ) {
      key = fallbackKey;
    }
    const queue = queues[key];
    if (queue.index >= queue.items.length) {
      const other = queues[key === "indian" ? "global" : "indian"];
      if (other.index >= other.items.length) break;
      selected.push(other.items[other.index]);
      other.index += 1;
    } else {
      selected.push(queue.items[queue.index]);
      queue.index += 1;
    }
  }

  return selected.map((entry) => heroMeta(entry.detail, type, entry.provider));
}

const ANIME_GENRE = "16";
const NOISE_GENRES = ["10767", "10763"]; // Talk, News

/**
 * Platform rows never surface anime (except the dedicated Crunchyroll row),
 * and never surface Talk/News shows. Merge into any existing exclusions.
 */
function withoutNoise(params, platform, type) {
  if (platform === "crunchyroll") return params;
  const excluded = [ANIME_GENRE];
  if (type === "series") excluded.push(...NOISE_GENRES);

  const existing = String(params.without_genres || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  for (const genre of excluded) {
    if (!existing.includes(genre)) existing.push(genre);
  }
  return { ...params, without_genres: existing.join(",") };
}

/** Swap static platform ids for live-discovered ones when available. */
function platformParams(def, params) {
  if (!def.platform || !params) return params;
  let next = params;
  if (params.with_watch_providers) {
    const ids = providerService.providerString(def.platform);
    if (ids) next = { ...next, with_watch_providers: ids };
  }
  return withoutNoise(next, def.platform, def.type);
}

function relaxedParams(params) {
  const out = { ...params, vote_count_gte: 0 };
  delete out.vote_average_gte;
  return out;
}

function releaseDateKeys(type) {
  return type === "movie"
    ? { gte: "primary_release_date_gte", lte: "primary_release_date_lte" }
    : { gte: "first_air_date_gte", lte: "first_air_date_lte" };
}

/** Fetch enough 20-item TMDB pages to cover the requested skip window. */
async function fetchPages(def, params, needed) {
  const pages = Math.max(1, Math.ceil(needed / 20));
  const first = await discover(def.type, params, 0);
  const out = [...first.results];
  if (first.results.length < 20 || pages === 1) return out;

  const rest = await runWithConcurrency(
    Array.from({ length: pages - 1 }, (_, index) => index + 1),
    5,
    (page) => discover(def.type, params, page * 20)
  );
  for (const { results } of rest) {
    out.push(...results);
    if (results.length < 20) break;
  }
  return out;
}

// TMDB discover has no origin-exclusion filter, so the global block filters
// Indian-language titles client-side to keep it genuinely global.
const INDIAN_LANGUAGES = new Set([
  "hi", "ta", "te", "ml", "kn", "bn", "mr", "pa", "gu", "or", "as", "ur",
  "sa", "kok", "mai", "bho",
]);

function isIndianLanguage(item) {
  return INDIAN_LANGUAGES.has(item.original_language);
}

function isIndianItem(item) {
  return isIndianLanguage(item) || (item.origin_country || []).includes("IN");
}

function segmentQuery(keys, segment) {
  const isNew = segment.key.endsWith("_new");
  return {
    ...segment.params,
    [isNew ? keys.gte : keys.lte]: isNew ? RECENT_FROM : RECENT_UNTIL,
  };
}

// Build one ranked pool per row (4 pages) and slice it for every `skip`, so
// pages stay stable and never repeat titles across boundaries. The pool lives
// in the shared cache (memory + disk) so restarts keep pagination consistent.
const POOL_PAGES = 4;
const POOL_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Indian TV serials are not OTT originals even when the OTT service carries
 * them. TMDB cannot exclude networks in discover, so platform series candidates
 * are checked here (cached on disk, so only new titles cost an API call).
 */
const SERIES_FILTER_FILE = path.join(CACHE_ROOT, "tv-series-filter.json");
const BROADCAST_NETWORK_RE = /^(?:star ?plus|zee(?: tv| marathi| bangla| kannada| telugu| tamil| sarthak| anmol| yuva| ganga| biskope| cinemalu)|colors(?: .*)?|sony(?: entertainment television| sab| marathi| pal| max(?: 2)?| wah| aath| vizha)|&tv|life ok|star(?: bharat| pravah| jalsha| vijay| maa| suvarna| utsav| gold)|asianet.*|sun tv|gemini(?: tv| movies| comedy| music)|udaya(?: tv| movies| music)|surya(?: tv| movies| music)|mazhavil manorama|flowers tv|amrita tv|kairali.*|etv.*|dd .*|doordarshan.*|sahara one|imagine tv|9x.*|big magic|dangal(?: tv)?|shemaroo.*|b4u.*|mtv india|channel v|zing|epic tv|.*vizha)$/i;
const TV_FORMAT_RE = /\b(?:sa re ga ma pa|saregamapa|bigg boss|crime patrol|super serial|shrimad bhagwat|mahapuran|audio launch|grand launch)\b/i;
const SERIES_CACHE = { map: null, timer: null };

function loadSeriesCache() {
  if (SERIES_CACHE.map) return SERIES_CACHE.map;
  try {
    const parsed = JSON.parse(fs.readFileSync(SERIES_FILTER_FILE, "utf8"));
    SERIES_CACHE.map = new Map(Object.entries(parsed.items || {}));
  } catch {
    SERIES_CACHE.map = new Map();
  }
  return SERIES_CACHE.map;
}

function saveSeriesCacheSoon() {
  if (SERIES_CACHE.timer || !SERIES_CACHE.map) return;
  SERIES_CACHE.timer = setTimeout(async () => {
    SERIES_CACHE.timer = null;
    try {
      await fsp.mkdir(CACHE_ROOT, { recursive: true });
      await fsp.writeFile(
        SERIES_FILTER_FILE,
        JSON.stringify({ savedAt: Date.now(), items: Object.fromEntries(SERIES_CACHE.map) })
      );
    } catch (error) {
      console.error(`[series-filter] cache write failed: ${error.message}`);
    }
  }, 1500);
  if (SERIES_CACHE.timer.unref) SERIES_CACHE.timer.unref();
}

function isBroadcastIndianSeries(detail) {
  if (!(detail.origin_country || []).includes("IN")) return false;
  const networks = (detail.networks || []).map((network) => network.name || "");
  if (networks.some((name) => BROADCAST_NETWORK_RE.test(name))) return true;
  if ((detail.genres || []).some((genre) => genre.id === 10764)) return true;
  if (TV_FORMAT_RE.test(detail.name || detail.original_name || "")) return true;

  const episodes = Number(detail.number_of_episodes) || 0;
  // Daily soaps carried only under the OTT network still run for hundreds of
  // episodes; Indian OTT originals are short seasons.
  if (episodes >= 100) return true;

  // TMDB leaves networks empty for many regional serials. A long-running or
  // one-episode title with no network and an old start date is broadcast TV.
  if (!networks.length && detail.first_air_date) {
    const ageDays =
      (Date.now() - new Date(detail.first_air_date).getTime()) / 86400000;
    if (ageDays > 45 && (episodes <= 2 || episodes >= 50)) return true;
  }
  return false;
}

// TMDB detail lookups are capped so warming many rows stays within limits.
const DETAIL_CONCURRENCY = 6;

async function isBroadcastSeriesCached(id) {
  const cache = loadSeriesCache();
  const key = String(id);
  if (cache.has(key)) return cache.get(key);
  try {
    const detail = await tmdb(`/tv/${key}`);
    const flag = isBroadcastIndianSeries(detail);
    cache.set(key, flag);
    saveSeriesCacheSoon();
    return flag;
  } catch (error) {
    console.error(`[series-filter] ${id} detail failed: ${error.message}`);
    return false;
  }
}

async function filterBroadcastSeries(items) {
  if (!items.length) return items;
  const flags = await runWithConcurrency(
    items,
    DETAIL_CONCURRENCY,
    (item) => isBroadcastSeriesCached(item.id)
  );
  return items.filter((_, index) => !flags[index]);
}

/** Page through an India series segment until enough serial-free titles exist. */
async function fetchFilteredIndiaSeries(def, params, needed) {
  const out = [];
  const seen = new Set();

  async function collect(query) {
    for (let page = 1; page <= 12 && out.length < needed; page += 1) {
      const { results } = await discover(def.type, query, (page - 1) * 20);
      if (!results.length) return;
      const kept = await filterBroadcastSeries(results);
      for (const item of kept) {
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
      if (results.length < 20) return;
    }
  }

  await collect(params);
  // Small catalogues (ZEE5, SonyLIV) run out of well-voted originals before
  // four full pages; a lower vote floor adds more OTT titles, never serials.
  if (out.length < needed) await collect(relaxedParams(params));
  return out;
}

/**
 * Ranked India-first pool: Indian fresh -> Indian popular -> Indian most-liked,
 * then global fresh -> global popular -> global most-liked. Global segments
 * exclude Indian-language titles so the tail is genuinely global.
 */
async function buildPlatformPool(def, { relaxed = false } = {}) {
  const base = relaxed
    ? relaxedParams(platformParams(def, def.params))
    : platformParams(def, def.params);
  const keys = releaseDateKeys(def.type);
  const indiaFirst = def.indiaFirst !== false;
  const segmentDefs = indiaFirst ? PLATFORM_SEGMENTS : PLATFORM_SEGMENTS_GLOBAL;
  const segments = segmentDefs.map((segment) => ({
    ...segment,
    params: segmentQuery(keys, segment),
  }));

  const fetched = await runWithConcurrency(
    segments,
    6,
    async (segment) => {
      const isGlobal = segment.key.startsWith("global");
      const isIndiaSeries = def.type === "series" && !isGlobal;
      const quota = segment.weight * POOL_PAGES;
      const params = { ...base, ...segment.params };
      let items;
      if (isIndiaSeries) {
        items = await fetchFilteredIndiaSeries(def, params, quota + 8);
      } else {
        // Global segments need a deeper reserve because Indian-language titles
        // are filtered out after fetching.
        items = await fetchPages(def, params, quota + (isGlobal ? 20 : 8));
        if (isGlobal) items = items.filter((item) => !isIndianLanguage(item));
      }
      return { ...segment, quota, items };
    }
  );

  const used = new Set();
  const pool = [];
  const cursors = fetched.map(() => 0);

  function take(indices, max) {
    let taken = 0;
    // First pass: each segment's intended share.
    for (const index of indices) {
      let quota = fetched[index].weight;
      while (
        quota > 0 &&
        taken < max &&
        cursors[index] < fetched[index].items.length
      ) {
        const item = fetched[index].items[cursors[index]];
        cursors[index] += 1;
        if (!item || used.has(item.id)) continue;
        used.add(item.id);
        pool.push(item);
        taken += 1;
        quota -= 1;
      }
    }
    // Second pass: cover a thin segment from the rest of the same group.
    for (const index of indices) {
      while (taken < max && cursors[index] < fetched[index].items.length) {
        const item = fetched[index].items[cursors[index]];
        cursors[index] += 1;
        if (!item || used.has(item.id)) continue;
        used.add(item.id);
        pool.push(item);
        taken += 1;
      }
    }
  }

  // Interleave page by page: 12 India slots (8 fresh, 3 popular, 1 liked) then
  // 8 global slots (5 fresh, 2 popular, 1 liked). Thin India segments backfill
  // from the other India segments before any global title is used.
  const allIndices = fetched.map((_, index) => index);
  for (let page = 0; page < POOL_PAGES; page += 1) {
    const pageStart = pool.length;
    if (indiaFirst) {
      take([0, 1, 2], 12);
      take([3, 4, 5], 8);
    } else {
      take(allIndices, PAGE_SIZE);
    }
    if (pool.length - pageStart < PAGE_SIZE) {
      take(allIndices, PAGE_SIZE - (pool.length - pageStart));
    }
  }

  // Some services have thin India/global slices. Fill the remaining pages from
  // the provider's overall popular catalogue, then from the relaxed catalogue,
  // keeping India first and keeping every page slice consistent.
  const target = POOL_PAGES * PAGE_SIZE;
  const fillers = [base];
  if (!relaxed) fillers.push(relaxedParams(base));

  for (const fillerParams of fillers) {
    if (pool.length >= target) break;
    try {
      let filler = await fetchPages(def, fillerParams, target + PAGE_SIZE);
      if (!indiaFirst) {
        filler = filler.filter((item) => !isIndianLanguage(item));
      } else if (def.type === "series") {
        filler = await filterBroadcastSeries(filler);
      }
      for (const item of filler) {
        if (pool.length >= target) break;
        if (!item || used.has(item.id)) continue;
        used.add(item.id);
        pool.push(item);
      }
    } catch (error) {
      console.error(`[platform] ${def.id} filler failed: ${error.message}`);
    }
  }

  return pool;
}

/** Stable pooled pagination for home rows that must stay OTT-originals only. */
async function ottSeriesResults(def, skip, { force = false } = {}) {
  const { getOrFetch } = require("./cacheWorker");
  const { items } = await getOrFetch(
    `ott_pool_${def.id}`,
    async () => {
      const pool = await fetchFilteredIndiaSeries(
        def,
        def.params,
        POOL_PAGES * PAGE_SIZE
      );
      console.log(`[ott-pool] ${def.id} -> ${pool.length}`);
      return { items: pool };
    },
    { ttlMs: POOL_TTL_MS, force }
  );
  return items.slice(skip, skip + PAGE_SIZE);
}

async function platformResults(def, skip, { relaxed = false, force = false } = {}) {
  const { getOrFetch } = require("./cacheWorker");
  const cacheKey = `platform_pool_${def.type}_${def.id}_${
    relaxed ? "relaxed" : "normal"
  }`;
  const { items } = await getOrFetch(
    cacheKey,
    async () => {
      const pool = await buildPlatformPool(def, { relaxed });
      console.log(
        `[platform] pool ${def.id}/${def.type}${
          relaxed ? " (relaxed)" : ""
        } -> ${pool.length}`
      );
      return { items: pool };
    },
    { ttlMs: POOL_TTL_MS, force }
  );
  return items.slice(skip, skip + PAGE_SIZE);
}

async function queryWithFallbacks(def, skip, options = {}) {
  const params = platformParams(def, def.params);
  const force = Boolean(options.force);
  let results = def.platform
    ? await platformResults(def, skip, { force })
    : (await discover(def.type, params, skip)).results;

  // A filtered platform pool can run out before 4 full pages. Do not fall
  // back to the relaxed pool past the end: it would repeat earlier titles.
  const exhaustedPlatformPage =
    def.platform && skip > 0 && results.length === 0;

  if (results.length < SPARSE_THRESHOLD && !exhaustedPlatformPage) {
    try {
      if (def.platform) {
        const relaxed = await platformResults(def, skip, {
          relaxed: true,
          force,
        });
        if (relaxed.length > results.length) results = relaxed;
      } else {
        const relaxed = await discover(def.type, relaxedParams(params), skip);
        if (relaxed.results.length > results.length) results = relaxed.results;
      }
    } catch (error) {
      console.error(`[catalog] ${def.id} relaxed query failed: ${error.message}`);
    }
  }

  if (results.length < (def.minResults || SPARSE_THRESHOLD) && def.fallbackParams) {
    try {
      const fallback = await discover(
        def.type,
        platformParams(def, def.fallbackParams),
        skip
      );
      if (fallback.results.length > results.length) results = fallback.results;
    } catch (error) {
      console.error(`[catalog] ${def.id} fallback query failed: ${error.message}`);
    }
  }

  return results;
}

function normalizeTitle(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function itemTitle(item, type) {
  return type === "movie"
    ? item.title || item.original_title
    : item.name || item.original_name;
}

/** Resolve one curated anchor, preferring its exact title and platform. */
async function resolveAnchor(def, title, requiredProvider) {
  const wanted = normalizeTitle(title);
  const results = await search(def.type, title);
  const ranked = [...results]
    .sort((a, b) => {
      const aExact = normalizeTitle(itemTitle(a, def.type)) === wanted ? 1 : 0;
      const bExact = normalizeTitle(itemTitle(b, def.type)) === wanted ? 1 : 0;
      return bExact - aExact;
    })
    .slice(0, 3);

  for (const candidate of ranked) {
    try {
      const detail = await details(def.type, candidate.id);
      const provider = detectProvider(detail);
      if (requiredProvider && provider !== requiredProvider) continue;
      return detailMeta(detail, def.type);
    } catch (error) {
      // Try the next search candidate.
    }
  }
  return null;
}

/** Curated originals first, cached in memory for the life of the process. */
async function curatedMetas(def) {
  // Every curated anchor list is a series list; never apply it to movie rows.
  if (def.type !== "series") return [];
  const config = CURATED[def.id];
  if (!config) return [];
  if (curatedCache.has(def.id)) return curatedCache.get(def.id);

  const resolvedAnchors = await runWithConcurrency(
    config.titles,
    5,
    async (title) => {
      try {
        return await resolveAnchor(def, title, config.provider);
      } catch (error) {
        console.error(`[curated] ${def.id} ${title} failed: ${error.message}`);
        return null;
      }
    }
  );

  // Keep originals first, but lead with the newest ones (2025/2026 era).
  const resolved = dedupeById(resolvedAnchors.filter(Boolean))
    .sort(
      (a, b) => (Number(b.releaseInfo) || 0) - (Number(a.releaseInfo) || 0)
    )
    .slice(0, 12);
  curatedCache.set(def.id, resolved);
  console.log(`[curated] ${def.id}: ${resolved.length} originals resolved`);
  return resolved;
}

async function buildDiscoverCatalog(def, skip, options = {}) {
  // Platform rows rank purely on popularity/recency; curated anchors are only
  // used for the Indian binge home row where they represent the theme.
  const curated =
    skip === 0 && !def.platform ? await curatedMetas(def) : [];
  const results = def.ottOnly
    ? await ottSeriesResults(def, skip, options)
    : await queryWithFallbacks(def, skip, options);
  const discovered = dedupeById(results.map((item) => toMeta(def.type, item)));

  if (!curated.length) return discovered;

  const curatedIds = new Set(curated.map((meta) => meta.id));
  return [
    ...curated,
    ...discovered.filter((meta) => !curatedIds.has(meta.id)),
  ].slice(0, PAGE_SIZE);
}

async function buildMdblistCatalog(def, skip) {
  const listId = process.env.MDBLIST_HINDI_DUB_LIST_ID;
  const apiKey = process.env.MDBLIST_API_KEY;

  if (!listId || !apiKey) return null;

  try {
    const response = await externalClient.get(
      `${MDBLIST_BASE}/lists/${encodeURIComponent(listId)}/items`,
      {
        timeout: 3000,
        headers: { Accept: "application/json" },
        params: {
          limit: PAGE_SIZE,
          offset: skip,
          append_to_response: "poster,description,ratings",
          apikey: apiKey,
        },
      }
    );

    if (response.status !== 200 || !response.data) return null;

    const items = response.data.movies || response.data.items || [];
    const metas = items
      .filter((item) => (item.mediatype || "movie") === "movie")
      .map((item) => {
        const tmdbId = item.ids?.tmdb || item.tmdbid || item.id;
        if (!tmdbId) return null;
        const poster =
          item.poster || tmdbImage(item.poster_path, "w500") || undefined;
        const imdb = (item.ratings || []).find(
          (rating) => rating.source === "imdb"
        );
        const year = releaseYear(item.release_date || item.release_year);
        const genres = Array.isArray(item.genres)
          ? item.genres.map((g) => g.name || g).filter(Boolean)
          : [];
        return {
          id: `tmdb:${tmdbId}`,
          type: "movie",
          name: item.title || item.name,
          poster: posterUrl("movie", tmdbId, poster),
          posterShape: "regular",
          description: item.description || undefined,
          releaseInfo: year,
          year,
          imdbRating: ratingOf(imdb ? imdb.value || imdb.score : undefined),
          genres,
          genre: genres,
        };
      })
      .filter(Boolean);

    return metas.length ? metas : null;
  } catch (error) {
    console.error(
      `[mdblist] list ${listId} unavailable, using TMDB fallback: ${error.message}`
    );
    return null;
  }
}

async function fetchCatalog(def, skip, options = {}) {
  if (def.source === "hero") return buildHeroCatalog(def);

  if (def.source === "mdblist") {
    const mdblistMetas = await buildMdblistCatalog(def, skip);
    if (mdblistMetas) return mdblistMetas;
  }

  return buildDiscoverCatalog(def, skip, options);
}

async function getCatalog(type, id, skip = 0, options = {}) {
  const def = findCatalog(type, id);
  if (!def) return null;

  const normalizedSkip = Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0;
  const { getOrFetch } = require("./cacheWorker");

  // Hero/trending rows cache one ranked list and slice pages from it, so the
  // carousel and later pages share the same order and daily refresh.
  if (def.source === "hero") {
    const { metas } = await getOrFetch(
      `hero_pool_${HERO_CACHE_VERSION}_${type}_${id}`,
      async () => ({ metas: await buildHeroCatalog(def) }),
      options
    );
    return metas.slice(normalizedSkip, normalizedSkip + PAGE_SIZE);
  }

  const { metas } = await getOrFetch(
    `catalog_${type}_${id}_${normalizedSkip}`,
    async () => ({ metas: await fetchCatalog(def, normalizedSkip, options) }),
    options
  );
  return metas;
}

/** TMDB-backed search with a 6-hour memory + disk cache. */
async function searchCatalog(type, query, skip = 0) {
  const normalizedType = type === "series" ? "series" : "movie";
  const normalizedQuery = String(query || "").trim().replace(/\s+/g, " ");
  if (!normalizedQuery) return [];

  const normalizedSkip =
    Number.isFinite(skip) && skip > 0 ? Math.floor(skip) : 0;
  const page = Math.floor(normalizedSkip / PAGE_SIZE) + 1;
  const digest = crypto
    .createHash("sha1")
    .update(`${normalizedType}:${normalizedQuery.toLowerCase()}`)
    .digest("hex");

  const { getOrFetch } = require("./cacheWorker");
  const { metas } = await getOrFetch(
    `search_${digest}_p${page}`,
    async () => {
      const results = await search(normalizedType, normalizedQuery, page);
      return {
        metas: dedupeById(
          results.map((item) => toMeta(normalizedType, item))
        ),
      };
    },
    {
      ttlMs: SEARCH_TTL_MS,
      dir: SEARCH_DIR,
      cacheGroup: "search",
      negativeIfEmpty: true,
    }
  );
  return metas;
}

function heroJobFromMeta(meta, fallbackType) {
  try {
    const url = new URL(meta.poster);
    const id = url.searchParams.get("id");
    if (!id) return null;
    return {
      id,
      type: url.searchParams.get("type") || fallbackType,
      provider: url.searchParams.get("provider") || undefined,
    };
  } catch {
    return null;
  }
}

/** Warm both hero rows so their badged posters are ready on first scroll. */
async function warmHeroPosters() {
  const rows = [
    ["movie", "hero_top10_movies"],
    ["series", "hero_top10_series"],
  ];
  const warmedRows = await runWithConcurrency(rows, 2, async ([type, id]) => {
    try {
      return { type, metas: await getCatalog(type, id, 0) };
    } catch (error) {
      console.error(`[hero] ${id} warm failed: ${error.message}`);
      return { type, metas: [] };
    }
  });

  const jobs = warmedRows.flatMap(({ type, metas }) =>
    metas.map((meta) => heroJobFromMeta(meta, type)).filter(Boolean)
  );

  await runWithConcurrency(jobs, 6, async (job) => {
    try {
      await generateHeroPoster(job);
    } catch (error) {
      console.error(`[hero] poster warm failed: ${error.message}`);
    }
  });
}

/** Warm standard row posters from the already-fetched catalog pages. */
async function warmPosterCache() {
  const { CATALOGS } = require("../config/catalogs");
  const catalogs = await runWithConcurrency(CATALOGS, 4, async (catalog) => {
    try {
      return await getCatalog(catalog.type, catalog.id, 0);
    } catch {
      return [];
    }
  });

  const seen = new Set();
  const jobs = [];
  for (const metas of catalogs) {
    for (const meta of metas || []) {
      try {
        const url = new URL(meta.poster);
        if (url.pathname !== "/poster") continue;
        const id = url.searchParams.get("id");
        const type = url.searchParams.get("type") || meta.type;
        if (!id) continue;
        const key = `${type}-${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        jobs.push({ id, type });
      } catch {
        /* skip non-proxied posters */
      }
    }
  }

  let warmed = 0;
  let failed = 0;
  await runWithConcurrency(jobs, 6, async (job) => {
    try {
      await generateRowPoster(job);
      warmed += 1;
    } catch (error) {
      failed += 1;
      console.error(
        `[warm] poster ${job.type}/${job.id} failed: ${error.message}`
      );
    }
  });
  console.log(`[warm] posters: ${warmed} ok, ${failed} failed`);
}

module.exports = {
  getCatalog,
  searchCatalog,
  warmHeroPosters,
  warmPosterCache,
  detectProvider,
  PAGE_SIZE,
};
