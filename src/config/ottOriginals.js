"use strict";

/**
 * OTT Originals & Streaming Curation Layer.
 *
 * These are verified anchor titles that surface real streaming originals at
 * the top of a row before TMDB discover filler (licensed movies, broadcast
 * serials, anime dumps). Titles are resolved through TMDB search at fetch time
 * and cached in memory per process.
 */

const SONYLIV_SERIES = [
  "Scam 1992",
  "Scam 2003",
  "Gullak",
  "Rocket Boys",
  "Maharani",
  "Undekhi",
  "Your Honor",
  "The Hunt",
  "Freedom at Midnight",
  "Tabbar",
  "Tanaav",
  "Manvat Murders",
  "Black White & Gray",
  "Kankhajura",
  "Mayasabha",
  "Nirmal Pathak Ki Ghar Wapsi",
  "Chamak",
  "Aukaat Se Zyada",
];

const ZEE5_SERIES = [
  "Devkhel",
  "Kaalipotka",
  "Andhar Maya",
  "Murshid",
  "Gyaarah Gyaarah",
  "Abhay",
  "Code M",
  "Rangbaaz",
  "State of Siege",
  "Hutatma",
  "Paithani",
  "Duranga",
  "Sunflower",
  "Pitchers",
  "The Broken News",
  "Taj",
];

const INDIAN_BINGE_SERIES = [
  "Scam 1992",
  "Rocket Boys",
  "Gullak",
  "Panchayat",
  "TVF Pitchers",
  "Kota Factory",
  "Mirzapur",
  "Paatal Lok",
  "The Family Man",
  "Sacred Games",
  "Delhi Crime",
  "Farzi",
  "Asur",
  "Aarya",
  "Made in Heaven",
  "Jubilee",
  "Dahaad",
  "Kaala Paani",
  "Kohrra",
  "Mumbai Diaries",
  "Special Ops",
  "The Night Manager",
];

// Keyed by catalog id. `provider` (optional) requires the resolved title to be
// carried by that platform in India, so anchors never mislabel a row.
const CURATED = {
  platform_sonyliv: { provider: "sonyliv", titles: SONYLIV_SERIES },
  platform_zee5: { provider: "zee5", titles: ZEE5_SERIES },
  in_web_series: { provider: null, titles: INDIAN_BINGE_SERIES },
};

module.exports = {
  CURATED,
  SONYLIV_SERIES,
  ZEE5_SERIES,
  INDIAN_BINGE_SERIES,
};
