"use strict";

/**
 * Catalog definitions for Catlist.
 *
 * Every catalog is served 20 items per page and supports the `skip` extra.
 * `source` can be:
 *   - "tmdb"    : TMDB /discover query (params below)
 *   - "hero"    : ranked India trending builder (backdrop + logo + badged poster)
 *   - "mdblist" : MDBList list with a TMDB discover fallback
 */

const SKIP_EXTRA = [{ name: "skip", isRequired: false }];

// Shared baseline for TMDB discover queries.
const DISCOVER_DEFAULTS = {
  include_adult: "false",
  language: "en-US",
  sort_by: "popularity.desc",
};

// Kept for callers that only need the core four; providerService merges the
// live-discovered ids for the same platforms at runtime.
const HERO_PROVIDERS = {
  netflix: 8,
  prime: 119,
  jiohotstar: [122, 220],
  disneyplus: 337,
};

const HERO_PROVIDER_ORDER = [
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

// Provider ids are injected from providerService.heroProviderString().
const HERO_QUERY = {
  watch_region: "IN",
  with_watch_monetization_types: "flatrate",
  sort_by: "popularity.desc",
  vote_count_gte: 25,
};

const HERO_SERIES_QUERY = {
  watch_region: "IN",
  with_watch_monetization_types: "flatrate",
  sort_by: "popularity.desc",
  vote_count_gte: 10,
};

// Vote-count floors by region/media, relaxed automatically when a row is thin.
const IN_MOVIE_VOTES = 25;
const IN_SERIES_VOTES = 10;
const US_VOTES = 50;

const HOME_CATALOGS = [
  {
    id: "hero_top10_movies",
    type: "movie",
    name: "Trending Movies in India",
    source: "hero",
  },
  {
    id: "hero_top10_series",
    type: "series",
    name: "Trending Series in India",
    source: "hero",
  },
  {
    id: "in_hindi_movies",
    type: "movie",
    name: "Bollywood & Hindi Hits",
    source: "tmdb",
    params: {
      with_original_language: "hi",
      region: "IN",
      sort_by: "popularity.desc",
      vote_count_gte: 10,
    },
  },
  {
    id: "in_web_series",
    type: "series",
    name: "Indian Binge-Worthy Series",
    source: "tmdb",
    ottOnly: true,
    params: {
      with_origin_country: "IN",
      without_genres: "10767,10763",
      first_air_date_gte: "2015-01-01",
      sort_by: "popularity.desc",
      vote_count_gte: 10,
    },
  },
  {
    id: "global_hindi_dub",
    type: "movie",
    name: "Hollywood & Global in Hindi",
    source: "mdblist",
    params: {
      watch_region: "IN",
      with_watch_providers: "8|119|122|220|337",
      without_origin_country: "IN",
      sort_by: "popularity.desc",
      vote_count_gte: 300,
    },
  },
  {
    id: "marathi_movies",
    type: "movie",
    name: "Marathi Cinema",
    source: "tmdb",
    params: {
      with_original_language: "mr",
      sort_by: "primary_release_date.desc",
      vote_count_gte: 3,
    },
  },
  {
    id: "en_top_movies",
    type: "movie",
    name: "Critically Acclaimed English",
    source: "tmdb",
    params: {
      with_original_language: "en",
      vote_average_gte: 7.2,
      vote_count_gte: 500,
      sort_by: "popularity.desc",
    },
  },
];

const PLATFORMS = [
  {
    key: "netflix",
    label: "Netflix",
    movie: { watch_region: "IN", with_watch_providers: "8", vote_count_gte: IN_MOVIE_VOTES },
    series: { watch_region: "IN", with_watch_providers: "8", vote_count_gte: IN_SERIES_VOTES },
  },
  {
    key: "prime",
    label: "Prime Video",
    movie: { watch_region: "IN", with_watch_providers: "119", vote_count_gte: IN_MOVIE_VOTES },
    series: { watch_region: "IN", with_watch_providers: "119", vote_count_gte: IN_SERIES_VOTES },
  },
  {
    key: "jiohotstar",
    label: "JioHotstar",
    movie: { watch_region: "IN", with_watch_providers: "122|220", vote_count_gte: IN_MOVIE_VOTES },
    series: { watch_region: "IN", with_watch_providers: "122|220", vote_count_gte: IN_SERIES_VOTES },
  },
  {
    key: "disneyplus",
    label: "Disney+",
    movie: {
      watch_region: "IN",
      with_watch_providers: "337",
      vote_count_gte: IN_MOVIE_VOTES,
      fallback: { watch_region: "US", with_watch_providers: "337", vote_count_gte: US_VOTES },
      minResults: 10,
    },
    series: { with_networks: "2739", vote_count_gte: US_VOTES },
  },
  {
    key: "sonyliv",
    label: "SonyLIV",
    movie: { watch_region: "IN", with_watch_providers: "237", vote_count_gte: IN_MOVIE_VOTES },
    series: {
      watch_region: "IN",
      with_watch_providers: "237",
      without_genres: "16,10767,10763",
      first_air_date_gte: "2015-01-01",
      vote_count_gte: IN_SERIES_VOTES,
    },
  },
  {
    key: "zee5",
    label: "ZEE5",
    movie: { watch_region: "IN", with_watch_providers: "232", vote_count_gte: IN_MOVIE_VOTES },
    series: { watch_region: "IN", with_watch_providers: "232", vote_count_gte: IN_SERIES_VOTES },
  },
  {
    key: "appletv",
    label: "Apple TV+",
    movie: { watch_region: "IN", with_watch_providers: "350", vote_count_gte: IN_MOVIE_VOTES },
    series: { watch_region: "IN", with_watch_providers: "350", vote_count_gte: IN_SERIES_VOTES },
  },
  {
    key: "crunchyroll",
    label: "Crunchyroll",
    movie: { watch_region: "IN", with_watch_providers: "283", with_genres: "16", vote_count_gte: IN_MOVIE_VOTES },
    series: { watch_region: "IN", with_watch_providers: "283", with_genres: "16", vote_count_gte: IN_SERIES_VOTES },
  },
  {
    key: "hbomax",
    label: "HBO Max",
    // Not an Indian service: rank its own catalogue, not Indian-first rows.
    indiaFirst: false,
    movie: { watch_region: "US", with_watch_providers: "384|1899", vote_count_gte: US_VOTES },
    series: { with_networks: "49|3186", vote_count_gte: US_VOTES },
  },
  {
    key: "paramount",
    label: "Paramount+",
    indiaFirst: false,
    movie: { watch_region: "US", with_watch_providers: "531", vote_count_gte: US_VOTES },
    series: { with_networks: "4330", vote_count_gte: US_VOTES },
  },
];

const GENRES = [
  {
    key: "action",
    label: "Action & Adventure",
    movie: { with_genres: "28|12" },
    series: { with_genres: "10759" },
  },
  {
    key: "comedy",
    label: "Comedy",
    movie: { with_genres: "35" },
    series: { with_genres: "35", without_genres: "27" },
  },
  {
    key: "thriller",
    label: "Thriller & Suspense",
    movie: { with_genres: "53" },
    series: { with_genres: "9648|80" },
  },
  {
    key: "crime",
    label: "Crime & Mystery",
    movie: { with_genres: "80|9648" },
    series: { with_genres: "80|9648" },
  },
  {
    key: "scifi",
    label: "Sci-Fi & Fantasy",
    movie: { with_genres: "878|14" },
    series: { with_genres: "10765" },
  },
  {
    key: "drama",
    label: "Drama",
    movie: { with_genres: "18", vote_average_gte: 6.8 },
    series: { with_genres: "18", vote_average_gte: 6.8 },
  },
  {
    key: "family",
    label: "Family & Kids",
    movie: {
      with_genres: "10751|16",
      without_genres: "27,53,80",
      include_adult: "false",
    },
    series: {
      with_genres: "10751|10762",
      without_genres: "27,53,80",
      include_adult: "false",
    },
  },
  {
    key: "horror",
    label: "Horror",
    movie: { with_genres: "27" },
    series: { with_genres: "27|9648" },
  },
  {
    key: "anime",
    label: "Anime",
    movie: { with_genres: "16", with_original_language: "ja" },
    series: { with_genres: "16", with_original_language: "ja" },
  },
];

function withDefaults(params) {
  return { ...DISCOVER_DEFAULTS, ...params };
}

const PLATFORM_CATALOGS = PLATFORMS.flatMap((platform) =>
  ["movie", "series"].map((type) => {
    const { fallback, minResults, ...query } = platform[type];
    return {
      id: `platform_${platform.key}`,
      type,
      name: `${platform.label} ${type === "movie" ? "Movies" : "Series"}`,
      source: "tmdb",
      params: withDefaults(query),
      fallbackParams: fallback ? withDefaults(fallback) : undefined,
      minResults,
      platform: platform.key,
      indiaFirst: platform.indiaFirst !== false,
    };
  })
);

const GENRE_CATALOGS = GENRES.flatMap((genre) =>
  ["movie", "series"].map((type) => ({
    id: `genre_${genre.key}`,
    type,
    name: `${genre.label} ${type === "movie" ? "Movies" : "Series"}`,
    source: "tmdb",
    params: withDefaults(genre[type]),
    genre: genre.key,
  }))
);

const CATALOGS = [...HOME_CATALOGS, ...PLATFORM_CATALOGS, ...GENRE_CATALOGS].map(
  (catalog) => ({ ...catalog, extra: SKIP_EXTRA })
);

// Search-only catalogs stay out of CATALOGS so home warming never queries
// them and Nuvio only sends these two requests when the user searches.
const SEARCH_CATALOGS = [
  {
    id: "catlist_search_movies",
    type: "movie",
    name: "Catlist Movies",
    extra: [
      { name: "search", isRequired: true },
      { name: "skip", isRequired: false },
    ],
  },
  {
    id: "catlist_search_series",
    type: "series",
    name: "Catlist Series",
    extra: [
      { name: "search", isRequired: true },
      { name: "skip", isRequired: false },
    ],
  },
];

function findCatalog(type, id) {
  return CATALOGS.find((c) => c.type === type && c.id === id);
}

function manifestCatalogs() {
  return [...CATALOGS, ...SEARCH_CATALOGS].map(({ id, type, name, extra }) => ({
    id,
    type,
    name,
    extra,
  }));
}

module.exports = {
  CATALOGS,
  SEARCH_CATALOGS,
  GENRES,
  PLATFORMS,
  HERO_PROVIDERS,
  HERO_PROVIDER_ORDER,
  HERO_QUERY,
  HERO_SERIES_QUERY,
  findCatalog,
  manifestCatalogs,
};
