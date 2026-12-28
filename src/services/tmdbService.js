"use strict";

const { tmdbClient } = require("./httpClient");

const API_BASES = [
  process.env.TMDB_API_BASE || "https://api.tmdb.org/3",
  "https://api.themoviedb.org/3",
];

let preferredBase = 0;
const TMDB_CONCURRENCY = 6;
let activeRequests = 0;
const requestQueue = [];

async function withTmdbSlot(job) {
  if (activeRequests >= TMDB_CONCURRENCY) {
    await new Promise((resolve) => requestQueue.push(resolve));
  }
  activeRequests += 1;
  try {
    return await job();
  } finally {
    activeRequests -= 1;
    const next = requestQueue.shift();
    if (next) next();
  }
}

function todayISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// Config uses JS friendly keys such as vote_count_gte -> vote_count.gte
function normalizeParams(params = {}) {
  const out = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    const normalized = key.replace(/_gte$/, ".gte").replace(/_lte$/, ".lte");
    out[normalized] = value;
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Call the TMDB API, transparently failing over between API hosts and
 * retrying on rate limits / transient network errors.
 */
async function tmdb(pathname, params = {}, { retries = 2 } = {}) {
  const apiKey = process.env.TMDB_API_KEY;
  if (!apiKey) throw new Error("TMDB_API_KEY is not configured");

  const query = { api_key: apiKey, ...normalizeParams(params) };
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    for (let i = 0; i < API_BASES.length; i += 1) {
      const base = API_BASES[(preferredBase + i) % API_BASES.length];
      try {
        const response = await withTmdbSlot(() =>
          tmdbClient.get(`${base}${pathname}`, { params: query })
        );
        if (response.status === 200 && response.data) {
          preferredBase = API_BASES.indexOf(base);
          return response.data;
        }
        if (response.status === 429) {
          lastError = new Error("TMDB rate limit hit");
          await sleep(400 * (attempt + 1));
          break;
        }
        const detail =
          (response.data &&
            (response.data.status_message || response.data.errors)) ||
          "";
        lastError = new Error(
          `TMDB ${pathname} failed with HTTP ${response.status}${
            detail ? ` (${JSON.stringify(detail)})` : ""
          }`
        );
      } catch (error) {
        lastError = error;
      }
    }
    if (attempt < retries) await sleep(300 * (attempt + 1));
  }

  throw lastError || new Error(`TMDB request failed: ${pathname}`);
}

function normalizeMediaType(type) {
  return type === "series" || type === "tv" ? "tv" : "movie";
}

/**
 * Discover titles, always filtering out unreleased ones using today's date.
 * `skip` is translated into page/offset so catalogs can paginate 20 at a time.
 */
async function discover(type, params = {}, skip = 0) {
  const media = normalizeMediaType(type);
  const page = Math.floor(skip / 20) + 1;
  const dateFilter =
    media === "movie"
      ? { primary_release_date_lte: todayISO() }
      : { first_air_date_lte: todayISO() };

  const query = normalizeParams({
    ...dateFilter,
    ...params,
    page,
  });
  delete query.offset;

  const data = await tmdb(`/discover/${media}`, query);
  const offsetInPage = skip % 20;
  return {
    page: data.page || page,
    totalPages: data.total_pages || 0,
    totalResults: data.total_results || 0,
    results: (data.results || []).slice(offsetInPage, offsetInPage + 20),
    rawCount: (data.results || []).length,
  };
}

/** Movie/show details with images (logos/backdrops) and IN watch providers. */
async function details(type, id) {
  const media = normalizeMediaType(type);
  return tmdb(`/${media}/${id}`, {
    append_to_response: "images,watch/providers",
    include_image_language: "en,hi,null",
  });
}

/** Resolve an IMDb ID to its TMDB movie or TV entry. */
async function findByImdb(imdbId, type) {
  const data = await tmdb(`/find/${encodeURIComponent(imdbId)}`, {
    external_source: "imdb_id",
    language: "en-US",
  });
  const results =
    normalizeMediaType(type) === "tv" ? data.tv_results : data.movie_results;
  return (results || [])[0] || null;
}

/** Full detail payload for native meta responses (IDs, credits, artwork). */
async function metaDetails(type, id) {
  const media = normalizeMediaType(type);
  return tmdb(`/${media}/${id}`, {
    append_to_response: "external_ids,credits,images",
    include_image_language: "en,hi,null",
    language: "en-US",
  });
}

/** One TV season with its episode list, used to build standard video IDs. */
async function seasonDetails(id, seasonNumber) {
  return tmdb(`/tv/${id}/season/${seasonNumber}`, { language: "en-US" });
}

/**
 * Dedicated images payload: strictly textless assets (include_image_language=null)
 * used for the widescreen hero backgrounds.
 */
async function images(type, id) {
  const media = normalizeMediaType(type);
  return tmdb(`/${media}/${id}/images`, {
    include_image_language: "null",
  });
}

/** TMDB daily trending list (global; callers filter for India availability). */
async function trending(type, window = "day", page = 1) {
  const media = normalizeMediaType(type);
  const data = await tmdb(`/trending/${media}/${window}`, {
    language: "en-US",
    page,
  });
  return data.results || [];
}

/** Search used for catalog search and curated OTT-original anchors. */
async function search(type, query, page = 1) {
  const media = normalizeMediaType(type);
  const data = await tmdb(`/search/${media}`, {
    query,
    language: "en-US",
    include_adult: "false",
    page,
  });
  return data.results || [];
}

module.exports = {
  tmdb,
  discover,
  details,
  findByImdb,
  metaDetails,
  seasonDetails,
  images,
  trending,
  search,
  todayISO,
  normalizeParams,
};
