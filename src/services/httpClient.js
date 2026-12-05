"use strict";

const http = require("http");
const https = require("https");
const axios = require("axios");

const MAX_SOCKETS = Number(process.env.HTTP_MAX_SOCKETS) || 40;
const SOCKET_IDLE_MS = 60000;

// Keep-alive agents are shared by every outbound client so bursts reuse
// sockets instead of paying TCP/TLS setup for each catalog or poster fetch.
const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: MAX_SOCKETS,
  maxFreeSockets: MAX_SOCKETS,
  scheduling: "lifo",
  timeout: SOCKET_IDLE_MS,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: MAX_SOCKETS,
  maxFreeSockets: MAX_SOCKETS,
  scheduling: "lifo",
  timeout: SOCKET_IDLE_MS,
});

function createClient(timeout, headers = {}) {
  return axios.create({
    timeout,
    httpAgent,
    httpsAgent,
    headers: { Accept: "application/json", ...headers },
    validateStatus: () => true,
  });
}

const TMDB_TIMEOUT_MS = 3000;
const EXTERNAL_TIMEOUT_MS = 1800;

const tmdbClient = createClient(TMDB_TIMEOUT_MS);
const externalClient = createClient(EXTERNAL_TIMEOUT_MS);

module.exports = {
  createClient,
  tmdbClient,
  externalClient,
  TMDB_TIMEOUT_MS,
  EXTERNAL_TIMEOUT_MS,
};
