"use strict";

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const zlib = require("zlib");
const cron = require("node-cron");

const { decodeXmlEntities } = require("./xmlUtils");
const dashProxyService = require("./dashProxyService");

const LIVE_DIR = path.join(__dirname, "../../public/live");
const M3U_PATH = path.join(LIVE_DIR, "jiotv.m3u");
const EPG_PATH = path.join(LIVE_DIR, "epg.xml");
const EPG_GZ_PATH = path.join(LIVE_DIR, "epg.xml.gz");
const STATUS_PATH = path.join(LIVE_DIR, "status.json");
const CURATED_PATH = path.join(__dirname, "../config/jiotv-curated.json");

const SOURCE_PLAYLIST_URL = "https://sxcce.dpdns.org/jtv.m3u";
const JTV_STREAM_BASE = "https://sxcce.dpdns.org/jtv/";

// Legacy channel IDs for channels whose logo filename has no numeric JioTV ID.
// These keep the public playlist on the /jtv/ route, which works in external
// players without the session cookie required by /jpf/ segments.
const JTV_ID_BY_NAME = {
  "Bansal News": "300179",
  "DD News": "300005",
  "Hindi Khabar": "300145",
  "IBC 24": "300023",
  "India News Haryana": "300028",
  "India News Rajasthan": "300026",
  "India News UP UK": "300025",
  "India Voice": "300139",
  "Khabar Fast": "300508",
  "Mh One News": "300024",
  "News 24": "300022",
  "News J": "300507",
  "News Nation": "300021",
  "News State UP Uttarakhand": "300141",
  "Sadhna News Plus": "300031",
  "Samachar Plus": "300143",
  "Sudarshan News": "300030",
  "Saam Tv": "300094",
  "DD bharati": "300039",
  "DD Kisan": "300041",
  "DD Sports": "300006",
  "9XM": "300043",
  "9X Jalwa": "300011",
  "9x Jhakaas": "300012",
  "E24": "300044",
  "Music India": "300008",
  "Sangeet Marathi": "300117",
  "Aastha": "300000",
  "Aastha Bhajan": "300046",
  "Aradhana TV": "300131",
  "Hare Krsna Music": "300524",
  "Hare Krsna Pravachan": "300525",
  "Ishwar TV": "300050",
  "Sadhna TV": "300045",
  "Sanskar": "300009",
  "Satsang TV": "300048",
  "Shubh TV": "300149",
  "Vedic": "300160",
};
const JIOTV_EPG_URL =
  "https://raw.githubusercontent.com/jasonramg/iptv-epg/main/epg/jiotv.xml.gz";
const TATA_EPG_URL =
  "https://raw.githubusercontent.com/jasonramg/iptv-epg/main/epg/tataplay.xml.gz";

// Channels missing from the JioTV guide are mapped to a matching Tata Play EPG ID.
const TATA_EPG_BY_TVG_ID = {
  577234: "ts15",
  577413: "ts119",
  577030: "ts81",
  576926: "ts462",
  577223: "ts464",
  576975: "ts35",
  577418: "ts1894",
  576985: "ts601",
  577427: "ts1895",
  577296: "ts1925",
  577046: "ts246",
  576988: "ts1930",
};

// Curated playlist name -> upstream JioTV playlist name.
const SOURCE_NAME_ALIASES = {
  "Sony Entertainment Television HD": "SET HD",
  "Discovery Kids": "Discovery Kids Hindi",
  "Star Sports 1 HD": "Star Sports 1",
  "Sony Sports Ten 1 HD": "Sony Ten 1 HD",
  "Cartoon Network HD+": "Cartoon Network HD+ Hindi",
  "Star Pravah Pictures HD": "Star Pravah Picture HD",
  "&TV HD": "And TV HD",
};

const CHANNELS_SCHEDULE = "*/15 * * * *";
const EPG_SCHEDULE = "10 */3 * * *";
const CHANNELS_MAX_AGE_MS = 15 * 60 * 1000;
const EPG_MAX_AGE_MS = 3 * 60 * 60 * 1000;
const LIVE_CHECK_TIMEOUT_MS = 8000;
const LIVE_CHECK_CONCURRENCY = 6;

let schedulerStarted = false;
let playlistRunning = null;
let epgRunning = null;
let statusCache = null;

function normalizeName(value) {
  return decodeXmlEntities(String(value || ""))
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\+/g, " plus ")
    .replace(/[^a-z0-9]+/g, "");
}

function xmlEscape(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function m3uAttr(value) {
  return String(value || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/"/g, "'");
}

function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  return fsp.writeFile(tmp, data).then(() => fsp.rename(tmp, file));
}

function fileMtime(file) {
  try {
    return fs.statSync(file).mtime;
  } catch (error) {
    return null;
  }
}

function readCurated() {
  return JSON.parse(fs.readFileSync(CURATED_PATH, "utf8"));
}

function parseM3u(text) {
  const channels = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#EXTINF")) {
      const nameMatch = line.match(/,(.*)$/);
      current = {
        id: (line.match(/tvg-id="([^"]*)"/) || [])[1] || "",
        logo: (line.match(/tvg-logo="([^"]*)"/) || [])[1] || "",
        name:
          (line.match(/tvg-name="([^"]*)"/) || [])[1] ||
          (nameMatch ? nameMatch[1].trim() : ""),
        group: (line.match(/group-title="([^"]*)"/) || [])[1] || "",
      };
    } else if (current && /^https?:\/\//.test(line.trim())) {
      current.url = line.trim();
      channels.push(current);
      current = null;
    }
  }
  return channels;
}

function readCurrentPlaylistUrlByName() {
  const map = new Map();
  try {
    for (const channel of parseM3u(fs.readFileSync(M3U_PATH, "utf8"))) {
      if (channel.name && channel.url) map.set(normalizeName(channel.name), channel.url);
    }
  } catch (error) {
    // The curated JSON fallback URLs are used when no playlist exists yet.
  }
  return map;
}

function jtvUrlForChannel(channel) {
  const logoId = (String(channel.logo || "").match(/\/(\d{5,7})_[^/]*$/) || [])[1];
  const id = logoId || JTV_ID_BY_NAME[channel.name];
  return id ? `${JTV_STREAM_BASE}${id}.m3u8` : null;
}

let curatedFallbackByName = null;

// Returns the curated /jpf/ stream URL for browser playback fallback.
function getFallbackUrl(name) {
  if (!curatedFallbackByName) {
    curatedFallbackByName = new Map();
    for (const channel of readCurated()) {
      if (channel.name && channel.url) {
        curatedFallbackByName.set(normalizeName(channel.name), channel.url);
      }
    }
  }
  return curatedFallbackByName.get(normalizeName(name)) || null;
}

function urlRank(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "sxcce.dpdns.org") return 99;
    if (parsed.pathname.startsWith("/jtv/")) return 0;
    if (parsed.pathname.startsWith("/jpf/m/")) return 1;
    return 2;
  } catch (error) {
    return 99;
  }
}

function parseSourcePlaylist(text) {
  const byName = new Map();
  const byPath = new Map();
  let current = null;

  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#EXTINF")) {
      const nameMatch = line.match(/,(.*)$/);
      current = {
        names: [
          (line.match(/tvg-name="([^"]*)"/) || [])[1],
          nameMatch ? nameMatch[1].trim() : "",
        ].filter(Boolean),
      };
    } else if (current && /^https?:\/\//.test(line.trim())) {
      const url = line.trim();
      if (urlRank(url) < 99) {
        const entry = { url, rank: urlRank(url) };
        for (const name of current.names) {
          const key = normalizeName(name);
          if (!byName.has(key)) byName.set(key, []);
          byName.get(key).push(entry);
        }
        try {
          const pathname = new URL(url).pathname;
          if (!byPath.has(pathname)) byPath.set(pathname, url);
        } catch (error) {
          // ignore malformed urls
        }
      }
      current = null;
    }
  }

  for (const entries of byName.values()) {
    entries.sort((a, b) => a.rank - b.rank);
  }
  return { byName, byPath };
}

async function fetchBuffer(url, { timeoutMs = 30000, retries = 1 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "user-agent":
            "plaYtv/7.1.4 (Linux;Android 10) 1.0 Mozilla/5.0 (compatible; Catlist/1.0)",
          accept: "*/*",
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }
  throw new Error(`${url} failed: ${lastError.message}`);
}

function bufferToText(buffer) {
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    return zlib.gunzipSync(buffer).toString("utf8");
  }
  return buffer.toString("utf8");
}

async function isStreamLive(url) {
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(LIVE_CHECK_TIMEOUT_MS),
      headers: {
        "user-agent": "plaYtv/7.1.4 (Linux;Android 10) 1.0",
        accept: "*/*",
      },
    });
    if (!res.ok) return false;
    const body = await res.text();
    return body.includes("#EXTM3U");
  } catch (error) {
    return false;
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;
  async function run() {
    while (index < items.length) {
      const currentIndex = index;
      index += 1;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

async function refreshPlaylist() {
  if (playlistRunning) return playlistRunning;
  playlistRunning = (async () => {
    const startedAt = new Date().toISOString();
    console.log("[live] playlist refresh starting");
    try {
      const curated = readCurated();
      const origin = `https://${(process.env.APP_DOMAIN || "localhost").replace(/\/+$/, "")}`;
      const sourceData = await dashProxyService.getSourceData();

      const checked = curated.map((channel) => {
        const resolved = dashProxyService.resolveCuratedSource(channel, sourceData);
        let chosen;
        if (resolved) {
          chosen = resolved.url;
        } else {
          const fallback = jtvUrlForChannel(channel) || channel.url;
          chosen = fallback.includes("/jpf/")
            ? `${origin}/live/stream?url=${encodeURIComponent(fallback)}`
            : fallback;
        }
        return { ...channel, url: chosen, live: Boolean(resolved) };
      });

      const lines = ["#EXTM3U x-tvg-url=\"{{ORIGIN}}/live/epg.xml.gz\""];
      for (const channel of checked) {
        lines.push(
          `#EXTINF:-1 tvg-id="${m3uAttr(channel.id)}" tvg-logo="${m3uAttr(
            channel.logo
          )}" tvg-name="${m3uAttr(channel.name)}" group-title="${m3uAttr(
            channel.group
          )}",${channel.name}`
        );
        lines.push(channel.url);
      }
      if (checked.length !== curated.length) {
        throw new Error(`expected ${curated.length} channels, got ${checked.length}`);
      }
      const output = `${lines.join("\n")}\n`;
      await atomicWrite(M3U_PATH, output);

      const liveCount = checked.filter((channel) => channel.live).length;
      statusCache = {
        ...(statusCache || readStatus()),
        updatedAt: new Date().toISOString(),
        playlist: {
          updatedAt: new Date().toISOString(),
          checkedAt: new Date().toISOString(),
          channels: checked.length,
          live: liveCount,
          startedAt,
        },
      };
      await writeStatus();
      console.log(`[live] playlist refreshed: ${checked.length} channels, ${liveCount} live`);
      return { channels: checked.length, live: liveCount };
    } catch (error) {
      const now = new Date().toISOString();
      statusCache = {
        ...(statusCache || readStatus()),
        updatedAt: now,
        playlist: {
          ...((statusCache && statusCache.playlist) || {}),
          lastAttemptAt: now,
          lastError: error.message,
          startedAt,
        },
      };
      await writeStatus();
      console.error(`[live] playlist refresh failed: ${error.message}`);
      throw error;
    } finally {
      playlistRunning = null;
    }
  })();
  return playlistRunning;
}

function parseFeedProgrammes(xml, feedChannelToTarget) {
  const wanted = new Set(feedChannelToTarget.keys());
  const byTarget = new Map();
  const lines = xml.split(/\r?\n/);
  let current = null;

  const flush = () => {
    if (!current) return;
    const opening = current.lines[0].replace(
      /\bchannel="[^"]*"/,
      `channel="${current.target}"`
    );
    const block = [opening, ...current.lines.slice(1)].join("\n");
    if (!byTarget.has(current.target)) byTarget.set(current.target, []);
    byTarget.get(current.target).push(block);
    current = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("<programme") && !trimmed.startsWith("</")) {
      const feedChannel = (trimmed.match(/\bchannel="([^"]*)"/) || [])[1];
      const target = feedChannel && wanted.has(feedChannel)
        ? feedChannelToTarget.get(feedChannel)
        : null;
      if (trimmed.endsWith("/>")) {
        if (target) {
          if (!byTarget.has(target)) byTarget.set(target, []);
          byTarget.get(target).push(
            trimmed.replace(/\bchannel="[^"]*"/, `channel="${target}"`)
          );
        }
        continue;
      }
      current = target ? { target, lines: [line] } : null;
      if (current && trimmed.includes("</programme>")) flush();
    } else if (current) {
      current.lines.push(line);
      if (trimmed.includes("</programme>")) flush();
    }
  }
  return byTarget;
}

function countProgrammeBlocks(byTarget) {
  let count = 0;
  for (const blocks of byTarget.values()) count += blocks.length;
  return count;
}

function readOldEpgProgrammes(wantedTargets) {
  if (!fs.existsSync(EPG_PATH)) return new Map();
  try {
    const xml = fs.readFileSync(EPG_PATH, "utf8");
    const map = new Map();
    for (const target of wantedTargets) map.set(target, target);
    return parseFeedProgrammes(xml, map);
  } catch (error) {
    console.warn(`[live] could not read existing EPG fallback: ${error.message}`);
    return new Map();
  }
}

async function fetchFeedProgrammes(url, feedChannelToTarget, label) {
  try {
    const buffer = await fetchBuffer(url, { timeoutMs: 35000, retries: 1 });
    const xml = bufferToText(buffer);
    const map = parseFeedProgrammes(xml, feedChannelToTarget);
    console.log(
      `[live] ${label} EPG fetched: ${countProgrammeBlocks(map)} programmes across ${map.size} channels`
    );
    return { map, error: null };
  } catch (error) {
    console.warn(`[live] ${label} EPG unavailable: ${error.message}`);
    return { map: new Map(), error: error.message };
  }
}

async function refreshEpg() {
  if (epgRunning) return epgRunning;
  epgRunning = (async () => {
    const startedAt = new Date().toISOString();
    console.log("[live] EPG refresh starting");
    try {
      const curated = readCurated();
      const uniqueChannels = [];
      const seen = new Set();
      for (const channel of curated) {
        if (!channel.id || seen.has(channel.id)) continue;
        seen.add(channel.id);
        uniqueChannels.push(channel);
      }

      const jioWanted = new Map();
      const tataWanted = new Map();
      for (const channel of uniqueChannels) {
        const tataId = TATA_EPG_BY_TVG_ID[channel.id];
        if (tataId) tataWanted.set(tataId, channel.id);
        else jioWanted.set(`jtv${channel.id}`, channel.id);
      }

      const [jioResult, tataResult] = await Promise.all([
        fetchFeedProgrammes(JIOTV_EPG_URL, jioWanted, "JioTV"),
        fetchFeedProgrammes(TATA_EPG_URL, tataWanted, "Tata Play"),
      ]);
      if (jioResult.error && tataResult.error) {
        throw new Error("both EPG feeds are unavailable");
      }

      const fresh = new Map();
      for (const [target, blocks] of jioResult.map.entries()) {
        fresh.set(target, blocks);
      }
      for (const [target, blocks] of tataResult.map.entries()) {
        fresh.set(target, blocks);
      }

      const missingTargets = uniqueChannels
        .map((channel) => channel.id)
        .filter((id) => !fresh.has(id) || fresh.get(id).length === 0);
      const oldFallback = readOldEpgProgrammes(new Set(missingTargets));
      for (const id of missingTargets) {
        const blocks = oldFallback.get(id);
        if (blocks && blocks.length) fresh.set(id, blocks);
      }

      const output = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<tv generator-info-name="Catlist" generator-info-url="https://catlist.x86.pp.ua/">',
      ];
      for (const channel of uniqueChannels) {
        output.push(
          `  <channel id="${xmlEscape(channel.id)}"><display-name>${xmlEscape(
            channel.name
          )}</display-name><icon src="${xmlEscape(channel.logo)}"></icon></channel>`
        );
      }
      const covered = [];
      const uncovered = [];
      for (const channel of uniqueChannels) {
        const blocks = fresh.get(channel.id) || [];
        if (blocks.length) covered.push(channel.id);
        else uncovered.push(channel.id);
        for (const block of blocks) output.push(`  ${block.trim()}`);
      }
      output.push("</tv>");
      const xml = `${output.join("\n")}\n`;
      const programmeCount = countProgrammeBlocks(fresh);
      if (covered.length < uniqueChannels.length - 5 || programmeCount < 5000) {
        throw new Error(
          `EPG coverage too low (${covered.length}/${uniqueChannels.length} channels, ${programmeCount} programmes)`
        );
      }

      const gz = zlib.gzipSync(Buffer.from(xml, "utf8"), { level: 9 });
      const tmpXml = `${EPG_PATH}.tmp-${process.pid}-${Date.now()}`;
      const tmpGz = `${EPG_GZ_PATH}.tmp-${process.pid}-${Date.now()}`;
      await Promise.all([fsp.writeFile(tmpXml, xml), fsp.writeFile(tmpGz, gz)]);
      await fsp.rename(tmpXml, EPG_PATH);
      await fsp.rename(tmpGz, EPG_GZ_PATH);

      statusCache = {
        ...(statusCache || readStatus()),
        updatedAt: new Date().toISOString(),
        epg: {
          updatedAt: new Date().toISOString(),
          startedAt,
          channels: uniqueChannels.length,
          coveredChannels: covered.length,
          uncoveredChannels: uncovered,
          programmes: programmeCount,
          bytes: Buffer.byteLength(xml),
          gzipBytes: gz.length,
          sources: {
            jiotv: jioResult.error ? { error: jioResult.error } : { ok: true },
            tataplay: tataResult.error ? { error: tataResult.error } : { ok: true },
          },
          fallbackChannels: missingTargets.length - uncovered.length,
        },
      };
      await writeStatus();
      console.log(
        `[live] EPG refreshed: ${covered.length}/${uniqueChannels.length} channels, ${programmeCount} programmes, ${Math.round(
          gz.length / 1024
        )} KB gzip`
      );
      return { channels: uniqueChannels.length, covered: covered.length, programmes: programmeCount };
    } catch (error) {
      const now = new Date().toISOString();
      statusCache = {
        ...(statusCache || readStatus()),
        updatedAt: now,
        epg: {
          ...((statusCache && statusCache.epg) || {}),
          lastAttemptAt: now,
          lastError: error.message,
          startedAt,
        },
      };
      await writeStatus();
      console.error(`[live] EPG refresh failed: ${error.message}`);
      throw error;
    } finally {
      epgRunning = null;
    }
  })();
  return epgRunning;
}

function readStatus() {
  if (statusCache) return statusCache;
  try {
    statusCache = JSON.parse(fs.readFileSync(STATUS_PATH, "utf8"));
  } catch (error) {
    statusCache = { updatedAt: null, playlist: null, epg: null };
  }
  return statusCache;
}

async function writeStatus() {
  const status = readStatus();
  try {
    await atomicWrite(STATUS_PATH, `${JSON.stringify(status, null, 2)}\n`);
  } catch (error) {
    console.error(`[live] could not write status: ${error.message}`);
  }
}

function isStale(file, maxAgeMs) {
  const mtime = fileMtime(file);
  return !mtime || Date.now() - mtime.getTime() > maxAgeMs;
}

async function refreshAll() {
  const results = { playlist: null, epg: null };
  try {
    results.playlist = await refreshPlaylist();
  } catch (error) {
    results.playlist = { error: error.message };
  }
  try {
    results.epg = await refreshEpg();
  } catch (error) {
    results.epg = { error: error.message };
  }
  return results;
}

function startScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;

  cron.schedule(
    CHANNELS_SCHEDULE,
    () => {
      refreshPlaylist().catch(() => {});
    },
    { timezone: "Asia/Kolkata" }
  );
  cron.schedule(
    EPG_SCHEDULE,
    () => {
      refreshEpg().catch(() => {});
    },
    { timezone: "Asia/Kolkata" }
  );

  setTimeout(() => {
    if (isStale(M3U_PATH, CHANNELS_MAX_AGE_MS)) {
      refreshPlaylist().catch(() => {});
    }
    if (isStale(EPG_PATH, EPG_MAX_AGE_MS)) {
      refreshEpg().catch(() => {});
    }
  }, 10000).unref();

  console.log(
    `[live] scheduled playlist refresh ${CHANNELS_SCHEDULE} and EPG refresh ${EPG_SCHEDULE} Asia/Kolkata`
  );
}

function readPlaylist(origin) {
  const text = fs.readFileSync(M3U_PATH, "utf8");
  return text.replace(/\{\{ORIGIN\}\}/g, origin);
}

function readChannels(origin = "") {
  try {
    return parseM3u(readPlaylist(origin));
  } catch (error) {
    return [];
  }
}

function getChannelCount() {
  try {
    const text = fs.readFileSync(M3U_PATH, "utf8");
    return (text.match(/^#EXTINF/gm) || []).length;
  } catch (error) {
    return readCurated().length;
  }
}

function getStatus() {
  const status = readStatus();
  const m3uMtime = fileMtime(M3U_PATH);
  const epgMtime = fileMtime(EPG_PATH);
  return {
    ...status,
    playlist: {
      ...(status.playlist || {}),
      updatedAt: m3uMtime ? m3uMtime.toISOString() : (status.playlist || {}).updatedAt || null,
      channels: getChannelCount(),
    },
    epg: {
      ...(status.epg || {}),
      updatedAt: epgMtime ? epgMtime.toISOString() : (status.epg || {}).updatedAt || null,
    },
  };
}

module.exports = {
  refreshPlaylist,
  refreshEpg,
  refreshAll,
  startScheduler,
  readPlaylist,
  readChannels,
  getFallbackUrl,
  getChannelCount,
  getStatus,
  isStale,
  M3U_PATH,
  EPG_PATH,
  EPG_GZ_PATH,
  CHANNELS_MAX_AGE_MS,
  EPG_MAX_AGE_MS,
};
