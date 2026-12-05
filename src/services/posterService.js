"use strict";

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const sharp = require("sharp");

const { POSTERS_DIR, BADGES_DIR, FALLBACKS_DIR } = require("../config/paths");
const { details, tmdb } = require("./tmdbService");
const { externalClient } = require("./httpClient");
const { LruCache } = require("../utils/lruCache");

const POSTER_WIDTH = 500;
const POSTER_HEIGHT = 750;
const BADGE_WIDTH = 168;
const BADGE_HEIGHT = 50;

const BADGES = {
  netflix: { label: "NETFLIX", background: "#E50914", fontSize: 22 },
  prime: { label: "prime video", background: "#00A8E1", fontSize: 19 },
  jiohotstar: { label: "JioHotstar", background: "#1B2A6B", fontSize: 18 },
  disneyplus: { label: "Disney+", background: "#113CCF", fontSize: 21 },
  sonyliv: { label: "SonyLIV", background: "#1E5AA8", fontSize: 21 },
  zee5: { label: "ZEE5", background: "#8230C6", fontSize: 22 },
  appletv: { label: "Apple TV+", background: "#111111", fontSize: 20 },
  crunchyroll: { label: "Crunchyroll", background: "#F47521", fontSize: 17 },
  hbomax: { label: "HBO Max", background: "#3B0FA8", fontSize: 19 },
  paramount: { label: "Paramount+", background: "#0064FF", fontSize: 17 },
};

const inFlight = new Map();
const fallbackMemory = new LruCache(1000);

function fallbackFile(type, id) {
  return path.join(FALLBACKS_DIR, `${type}-${id}.json`);
}

/** Store the plain TMDB artwork so /hero-poster can redirect if rendering fails. */
function rememberFallback(type, id, urls = {}) {
  const key = `${type}-${id}`;
  const value = { poster: urls.poster || null, background: urls.background || null };
  fallbackMemory.set(key, value);
  try {
    fs.mkdirSync(FALLBACKS_DIR, { recursive: true });
    fs.writeFileSync(fallbackFile(type, id), JSON.stringify(value));
  } catch {
    /* non fatal */
  }
}

function fallbackFor(type, id) {
  const key = `${type}-${id}`;
  if (fallbackMemory.has(key)) return fallbackMemory.get(key);
  try {
    const parsed = JSON.parse(fs.readFileSync(fallbackFile(type, id), "utf8"));
    fallbackMemory.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function tmdbImage(filePath, size = "w500") {
  if (!filePath) return null;
  return `https://image.tmdb.org/t/p/${size}${filePath}`;
}

/**
 * Non-hero posters come from OpenPosterDB (rating-badged, RPDB-compatible).
 * Falls back to the plain TMDB image when the service is not configured.
 * Hero posters stay self-hosted so they can carry the OTT badge.
 */
const OPENPOSTERDB_BASE = "https://openposterdb.com";
const OPENPOSTERDB_FREE_KEY = "t0-free-rpdb";

function openPosterUrl(type, id) {
  const key = process.env.OPENPOSTERDB_API_KEY || OPENPOSTERDB_FREE_KEY;
  const idType = type === "series" ? "series" : "movie";
  return `${OPENPOSTERDB_BASE}/${key}/tmdb/poster-default/${idType}-${id}.jpg?imageSize=medium`;
}

/**
 * Row posters are proxied through the addon so mobile clients fetch one warm,
 * resized image instead of following OpenPosterDB redirects on every scroll.
 */
function posterUrl(type, id, tmdbUrl) {
  const key = process.env.OPENPOSTERDB_API_KEY || OPENPOSTERDB_FREE_KEY;
  if (!key || !id) return tmdbUrl;
  return `${publicBaseUrl()}/poster?id=${encodeURIComponent(
    id
  )}&type=${encodeURIComponent(type === "series" ? "series" : "movie")}`;
}

function publicBaseUrl() {
  const domain = (process.env.APP_DOMAIN || "localhost").replace(/\/+$/, "");
  return `https://${domain}`;
}

function heroPosterUrl(id, type, provider) {
  const base = `${publicBaseUrl()}/hero-poster?id=${encodeURIComponent(
    id
  )}&type=${encodeURIComponent(type)}`;
  return provider
    ? `${base}&provider=${encodeURIComponent(provider)}`
    : base;
}

/**
 * Strictly textless 16:9 widescreen backdrops, best resolution first.
 * Never falls back to a poster path.
 */
function pickBackdrop(images, fallbackPath) {
  const backdrops = (images && images.backdrops) || [];
  const textless = backdrops
    .filter(
      (image) =>
        image.iso_639_1 === null &&
        image.file_path &&
        (image.aspect_ratio || 0) >= 1.6 &&
        (image.width || 0) >= 1280
    )
    .map((image) => ({
      image,
      score:
        (image.width || 0) *
        (1 + (image.vote_average || 0) / 10) *
        (1 + Math.min(1, ((image.vote_count || 0) / 5) * 0.1)),
    }))
    .sort((a, b) => b.score - a.score);

  if (textless.length) return textless[0].image.file_path;
  return fallbackPath && fallbackPath !== images?.poster_path
    ? fallbackPath
    : null;
}

function pickLogo(images) {
  const logos = (images && images.logos) || [];
  if (!logos.length) return null;
  const preferred = ["en", "hi", null, "xx"];
  for (const language of preferred) {
    const match = logos
      .filter((logo) => (logo.iso_639_1 || null) === language)
      .sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0))[0];
    if (match && match.file_path) return match.file_path;
  }
  return logos[0].file_path || null;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function badgeSvg(provider) {
  const badge = BADGES[provider];
  const label = escapeXml(badge.label);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${BADGE_WIDTH}" height="${BADGE_HEIGHT}" viewBox="0 0 ${BADGE_WIDTH} ${BADGE_HEIGHT}">
  <rect x="0" y="0" width="${BADGE_WIDTH}" height="${BADGE_HEIGHT}" rx="11" fill="${badge.background}" fill-opacity="0.96"/>
  <rect x="0" y="0" width="${BADGE_WIDTH}" height="${BADGE_HEIGHT}" rx="11" fill="none" stroke="#ffffff" stroke-opacity="0.28" stroke-width="1.5"/>
  <text x="${BADGE_WIDTH / 2}" y="${
    BADGE_HEIGHT / 2 + badge.fontSize * 0.36
  }" text-anchor="middle" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="${
    badge.fontSize
  }" font-weight="700" letter-spacing="0.5" fill="#ffffff">${label}</text>
</svg>`;
}

async function ensureBadge(provider) {
  if (!BADGES[provider]) return null;
  const file = path.join(BADGES_DIR, `${provider}.png`);
  if (fs.existsSync(file)) return file;
  await fsp.mkdir(BADGES_DIR, { recursive: true });
  const png = await sharp(Buffer.from(badgeSvg(provider))).png().toBuffer();
  await fsp.writeFile(file, png);
  return file;
}

async function downloadImage(url) {
  const response = await externalClient.get(url, {
    responseType: "arraybuffer",
    headers: { Accept: "image/*" },
  });
  if (response.status !== 200) {
    throw new Error(`Image download failed with HTTP ${response.status}`);
  }
  return Buffer.from(response.data);
}

/** Immediate TMDB artwork fallback when OpenPosterDB times out or fails. */
async function tmdbPosterBuffer(type, id, size = "w342") {
  const media = type === "series" ? "tv" : "movie";
  const detail = await tmdb(`/${media}/${id}`, { language: "en-US" }, { retries: 0 });
  const url =
    tmdbImage(detail.poster_path, size) ||
    tmdbImage(detail.backdrop_path, size === "w342" ? "w780" : "original");
  if (!url) throw new Error(`No TMDB artwork for ${type}/${id}`);
  return downloadImage(url);
}

async function rowArtwork(type, id) {
  try {
    return await downloadImage(openPosterUrl(type, id));
  } catch (error) {
    console.warn(
      `[poster] external artwork ${type}/${id} failed, using TMDB: ${error.message}`
    );
    return tmdbPosterBuffer(type, id, "w342");
  }
}

/**
 * Render (and cache) a hero poster: TMDB artwork with an OTT badge overlay.
 */
const ROW_POSTER_WIDTH = 342;
const ROW_POSTER_HEIGHT = 513;

async function generateRowPoster({ id, type = "movie" }) {
  const posterFile = path.join(POSTERS_DIR, `row-${type}-${id}.jpg`);
  if (fs.existsSync(posterFile)) return posterFile;

  const pending = inFlight.get(posterFile);
  if (pending) return pending;

  const job = (async () => {
    let artwork = await rowArtwork(type, id);
    await fsp.mkdir(POSTERS_DIR, { recursive: true });
    try {
      await sharp(artwork)
        .resize(ROW_POSTER_WIDTH, ROW_POSTER_HEIGHT, {
          fit: "cover",
          position: "attention",
        })
        .jpeg({ quality: 80, mozjpeg: true })
        .toFile(posterFile);
    } catch (error) {
      // An upstream poster can return a non-image body; retry once with TMDB.
      artwork = await tmdbPosterBuffer(type, id, "w342");
      await sharp(artwork)
        .resize(ROW_POSTER_WIDTH, ROW_POSTER_HEIGHT, {
          fit: "cover",
          position: "attention",
        })
        .jpeg({ quality: 80, mozjpeg: true })
        .toFile(posterFile);
    }
    return posterFile;
  })().finally(() => inFlight.delete(posterFile));

  inFlight.set(posterFile, job);
  return job;
}

async function generateHeroPoster({ id, type = "movie", provider }) {
  const media = type === "series" ? "tv" : "movie";
  const posterFile = path.join(
    POSTERS_DIR,
    `${type}-${id}-${provider || "none"}.jpg`
  );

  if (fs.existsSync(posterFile)) return posterFile;

  const pending = inFlight.get(posterFile);
  if (pending) return pending;

  const job = (async () => {
    const detail = await details(media, id);
    const sourceUrl =
      tmdbImage(detail.poster_path, "w500") ||
      tmdbImage(detail.backdrop_path, "original");
    if (!sourceUrl) throw new Error(`No artwork found for ${media}/${id}`);

    const [artwork, badge] = await Promise.all([
      downloadImage(sourceUrl),
      provider ? ensureBadge(provider) : Promise.resolve(null),
    ]);

    await fsp.mkdir(POSTERS_DIR, { recursive: true });

    let pipeline = sharp(artwork)
      .resize(POSTER_WIDTH, POSTER_HEIGHT, {
        fit: "cover",
        position: "attention",
      })
      .modulate({ saturation: 1.02 });

    if (badge) {
      const badgeInput = await sharp(badge)
        .resize({ width: 148 })
        .png()
        .toBuffer();
      pipeline = pipeline.composite([
        { input: badgeInput, top: 18, left: 18 },
      ]);
    }

    await pipeline.jpeg({ quality: 90, mozjpeg: true }).toFile(posterFile);
    return posterFile;
  })().finally(() => inFlight.delete(posterFile));

  inFlight.set(posterFile, job);
  return job;
}

module.exports = {
  BADGES,
  rememberFallback,
  fallbackFor,
  tmdbImage,
  openPosterUrl,
  posterUrl,
  heroPosterUrl,
  generateRowPoster,
  pickBackdrop,
  pickLogo,
  generateHeroPoster,
  publicBaseUrl,
};
