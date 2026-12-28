"use strict";

const { PLATFORMS } = require("./catalogs");

/**
 * Build the Nuvio collections file (an array of Collection objects).
 *
 * One collection ("Catlist OTT Hubs") with one folder per platform catalog
 * pair. Each folder uses the ROWS view so its Movie and Series catalogs open
 * as two separate rows. Both `sources` (current apps) and `catalogSources`
 * (legacy imports) are emitted for compatibility across mobile, TV and web.
 */
function buildNuvioCollections({ addonId, baseUrl }) {
  const root = String(baseUrl || "").replace(/\/+$/, "");
  const asset = (name) => `${root}/collections/${name}`;

  const folders = PLATFORMS.map((platform) => {
    const sources = ["movie", "series"].map((type) => ({
      provider: "addon",
      addonId,
      type,
      catalogId: `platform_${platform.key}`,
    }));

    return {
      id: `catlist-${platform.key}`,
      title: platform.label,
      // Landscape name banner: used as the folder tile and, on mobile, as the
      // opened-folder banner (Nuvio Mobile crops coverImageUrl into its hero).
      coverImageUrl: asset(`${platform.key}-banner.jpg`),
      tileShape: "landscape",
      hideTitle: false,
      sources,
      catalogSources: sources.map(({ addonId: id, type, catalogId }) => ({
        addonId: id,
        type,
        catalogId,
      })),
      // Clean brand backdrop for TV/web heroes, with a horizontal wordmark
      // layered over it by the client.
      heroBackdropUrl: asset(`${platform.key}-backdrop.jpg`),
      titleLogoUrl: asset(`${platform.key}-wordmark.png`),
    };
  });

  return [
    {
      id: "catlist-ott-hubs",
      title: "Catlist OTT Hubs",
      backdropImageUrl: asset("catlist-backdrop.jpg"),
      pinToTop: false,
      viewMode: "ROWS",
      showAllTab: false,
      folders,
    },
  ];
}

module.exports = { buildNuvioCollections };
