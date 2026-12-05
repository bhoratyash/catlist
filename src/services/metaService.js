"use strict";

const { META_DIR } = require("../config/paths");
const { findByImdb, metaDetails, seasonDetails } = require("./tmdbService");
const { getOrFetch, NEGATIVE_TTL_MS } = require("./cacheWorker");
const { runWithConcurrency } = require("../utils/concurrency");
const {
  posterUrl,
  tmdbImage,
  pickBackdrop,
  pickLogo,
} = require("./posterService");

const META_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeType(type) {
  if (type === "movie") return "movie";
  if (type === "series" || type === "tv") return "series";
  return null;
}

function parseMetaId(type, id) {
  const normalizedType = normalizeType(type);
  if (!normalizedType) return null;

  const value = String(id || "").trim();
  const tmdbMatch = /^tmdb:(\d+)$/.exec(value);
  if (tmdbMatch) {
    return { type: normalizedType, tmdbId: tmdbMatch[1] };
  }

  const imdbMatch = /^(tt\d+)$/i.exec(value);
  if (imdbMatch) {
    return { type: normalizedType, imdbId: imdbMatch[1].toLowerCase() };
  }

  return null;
}

async function resolveTmdbId(parsed) {
  if (parsed.tmdbId) return parsed.tmdbId;
  const found = await findByImdb(parsed.imdbId, parsed.type);
  return found && found.id ? String(found.id) : null;
}

function releaseYear(date) {
  return date ? String(date).slice(0, 4) : undefined;
}

function ratingOf(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric.toFixed(1) : undefined;
}

function uniqueNames(values) {
  return [...new Set(values.filter(Boolean))];
}

function castNames(detail) {
  return uniqueNames(
    ((detail.credits && detail.credits.cast) || []).map((person) => person.name)
  ).slice(0, 20);
}

function directorNames(detail) {
  const directors = uniqueNames(
    ((detail.credits && detail.credits.crew) || [])
      .filter((person) => person.job === "Director")
      .map((person) => person.name)
  );
  if (directors.length) return directors;
  return uniqueNames((detail.created_by || []).map((person) => person.name));
}

function countryName(detail) {
  const countries = uniqueNames(
    (detail.production_countries || []).map((country) => country.name)
  );
  if (countries.length) return countries.join(", ");
  const origins = uniqueNames(detail.origin_country || []);
  return origins.length ? origins.join(", ") : undefined;
}

function runtimeOf(detail, type) {
  const minutes =
    type === "movie"
      ? Number(detail.runtime)
      : Number(
          (detail.episode_run_time && detail.episode_run_time[0]) ||
            (detail.last_episode_to_air && detail.last_episode_to_air.runtime)
        );
  return Number.isFinite(minutes) && minutes > 0 ? `${minutes} min` : undefined;
}

function episodeReleaseDate(episode, detail) {
  if (episode.air_date) {
    const airDate = new Date(episode.air_date);
    if (!Number.isNaN(airDate.getTime())) return airDate.toISOString();
  }
  const fallback = new Date(detail.first_air_date || Date.now());
  return Number.isNaN(fallback.getTime())
    ? new Date().toISOString()
    : fallback.toISOString();
}

async function buildVideos(tmdbId, detail, poster, imdbId) {
  const contentId = imdbId || `tmdb:${tmdbId}`;
  const seasons = (detail.seasons || [])
    .map((season) => ({
      seasonNumber: Number(season.season_number),
      seasonPoster: season.poster_path
        ? `https://image.tmdb.org/t/p/w500${season.poster_path}`
        : poster,
    }))
    .filter(
      (season) => Number.isFinite(season.seasonNumber) && season.seasonNumber > 0
    )
    .sort((a, b) => a.seasonNumber - b.seasonNumber);

  const results = await runWithConcurrency(
    seasons,
    5,
    async ({ seasonNumber, seasonPoster }) => {
      try {
        const season = await seasonDetails(tmdbId, seasonNumber);
        return { season, seasonPoster };
      } catch (error) {
        console.error(
          `[meta] season ${tmdbId}/${seasonNumber} failed: ${
            error.message || error
          }`
        );
        return null;
      }
    }
  );

  const episodes = [];
  results.forEach((result) => {
    if (!result) return;
    const { season: seasonData, seasonPoster } = result;
    for (const episode of seasonData.episodes || []) {
      const season = Number(episode.season_number);
      const episodeNumber = Number(episode.episode_number);
      if (!(season > 0) || !(episodeNumber > 0)) continue;
      episodes.push({
        id: `${contentId}:${season}:${episodeNumber}`,
        title: episode.name || `Episode ${episodeNumber}`,
        season,
        episode: episodeNumber,
        number: episodeNumber,
        released: episodeReleaseDate(episode, detail),
        overview: episode.overview || "",
        thumbnail: episode.still_path
          ? `https://image.tmdb.org/t/p/w500${episode.still_path}`
          : seasonPoster,
        seasonPoster,
      });
    }
  });

  return episodes.sort((a, b) => a.season - b.season || a.episode - b.episode);
}

async function buildMeta(type, tmdbId) {
  const detail = await metaDetails(type, tmdbId);
  const isMovie = type === "movie";
  const date = isMovie ? detail.release_date : detail.first_air_date;
  const year = releaseYear(date);
  const genres = (detail.genres || []).map((genre) => genre.name).filter(Boolean);
  const backdropPath = pickBackdrop(detail.images, detail.backdrop_path);
  const logoPath = pickLogo(detail.images);
  const poster =
    posterUrl(type, tmdbId, tmdbImage(detail.poster_path, "w500")) ||
    undefined;
  const imdbId = (detail.external_ids && detail.external_ids.imdb_id) || undefined;

  const meta = {
    id: `tmdb:${tmdbId}`,
    type,
    name: isMovie
      ? detail.title || detail.original_title
      : detail.name || detail.original_name,
    poster,
    posterShape: "regular",
    background: tmdbImage(backdropPath, "w1280") || undefined,
    logo: tmdbImage(logoPath, "w500") || undefined,
    description: detail.overview || undefined,
    releaseInfo: year,
    year,
    imdbRating: ratingOf(detail.vote_average),
    genres,
    genre: genres,
    runtime: runtimeOf(detail, type),
    cast: castNames(detail),
    director: directorNames(detail),
    country: countryName(detail),
    imdb_id: imdbId,
    moviedb_id: Number(tmdbId),
  };

  if (type === "series") {
    meta.videos = await buildVideos(tmdbId, detail, poster, imdbId);
  }

  return meta;
}

/**
 * Native meta resource: accepts standard tmdb:<id> and IMDb tt<id> content
 * IDs and caches the enriched response under /app/cache/meta.
 */
async function getMeta(type, id) {
  const parsed = parseMetaId(type, id);
  if (!parsed) return null;

  const key = `meta-${parsed.type}-${parsed.tmdbId || parsed.imdbId}`;
  return getOrFetch(
    key,
    async () => {
      try {
        const tmdbId = await resolveTmdbId(parsed);
        return tmdbId ? await buildMeta(parsed.type, tmdbId) : null;
      } catch (error) {
        // Cache definitive misses for 10 minutes instead of retrying them.
        if (/HTTP 404\b/.test(String(error.message))) return null;
        throw error;
      }
    },
    {
      ttlMs: META_TTL_MS,
      dir: META_DIR,
      negativeTtlMs: NEGATIVE_TTL_MS,
      cacheGroup: "meta",
    }
  );
}

module.exports = {
  getMeta,
  parseMetaId,
};
