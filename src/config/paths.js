"use strict";

const path = require("path");

const CACHE_ROOT = process.env.CACHE_DIR || path.resolve(process.cwd(), "data/cache");

module.exports = {
  CACHE_ROOT,
  POSTERS_DIR: path.join(CACHE_ROOT, "posters"),
  BADGES_DIR: path.join(CACHE_ROOT, "badges"),
  CATALOGS_DIR: path.join(CACHE_ROOT, "catalogs"),
  FALLBACKS_DIR: path.join(CACHE_ROOT, "fallbacks"),
};
