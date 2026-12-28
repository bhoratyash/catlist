(function () {
  "use strict";

  const elements = {
    video: document.getElementById("player"),
    placeholder: document.getElementById("player-placeholder"),
    loading: document.getElementById("player-loading"),
    loadingText: document.getElementById("player-loading-text"),
    error: document.getElementById("player-error"),
    nowLogo: document.getElementById("now-logo"),
    nowLogoFallback: document.getElementById("now-logo-fallback"),
    nowTitle: document.getElementById("now-title"),
    nowMeta: document.getElementById("now-meta"),
    reload: document.getElementById("reload-stream"),
    count: document.getElementById("channel-count"),
    search: document.getElementById("channel-search"),
    groupChips: document.getElementById("group-chips"),
    grid: document.getElementById("channel-grid"),
    empty: document.getElementById("channels-empty"),
    results: document.getElementById("results-count"),
    template: document.getElementById("channel-card-template"),
  };

  const TRANSPARENT_PIXEL =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

  const state = {
    channels: [],
    cards: new Map(),
    group: "all",
    query: "",
    activeKey: null,
    sources: [],
    attemptIndex: 0,
    loadToken: 0,
    hls: null,
  };

  function initials(name) {
    const words = String(name || "")
      .replace(/[^\p{L}\p{N}&+]+/gu, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!words.length) return "TV";
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }

  function setLoading(visible, text) {
    elements.loading.hidden = !visible;
    if (text) elements.loadingText.textContent = text;
  }

  function showError(message) {
    elements.error.textContent = message;
    elements.error.hidden = false;
  }

  function hideError() {
    elements.error.hidden = true;
    elements.error.textContent = "";
  }

  function destroyHls() {
    if (state.hls) {
      try {
        state.hls.destroy();
      } catch (error) {
        // Ignore teardown errors from an already-failed instance.
      }
      state.hls = null;
    }
  }

  function resetVideo() {
    elements.video.pause();
    elements.video.removeAttribute("src");
    elements.video.load();
  }

  function getActiveChannel() {
    return state.channels.find((channel) => channel.key === state.activeKey) || null;
  }

  function setNowPlaying(channel) {
    elements.nowTitle.textContent = channel.name;
    elements.nowMeta.textContent = channel.group || "Live TV";
    elements.reload.disabled = false;

    const fallback = initials(channel.name);
    const logo = elements.nowLogo;

    logo.classList.remove("is-loaded");
    elements.nowLogoFallback.textContent = fallback;

    if (!channel.logo) {
      logo.onload = null;
      logo.onerror = null;
      logo.src = TRANSPARENT_PIXEL;
      return;
    }

    const requestedLogo = channel.logo;
    logo.onload = () => {
      if (logo.getAttribute("src") === requestedLogo) {
        logo.classList.add("is-loaded");
      }
    };
    logo.onerror = () => {
      logo.onload = null;
      logo.onerror = null;
      logo.classList.remove("is-loaded");
      logo.src = TRANSPARENT_PIXEL;
    };
    logo.src = requestedLogo;
  }

  function updateActiveCard() {
    for (const [key, entry] of state.cards) {
      const active = key === state.activeKey;
      entry.node.classList.toggle("is-active", active);
      entry.node.setAttribute("aria-pressed", active ? "true" : "false");
    }
  }

  function updateUrl(channel) {
    const url = new URL(window.location.href);
    url.searchParams.set("channel", channel.key);
    const next = `${url.pathname}?${url.searchParams.toString()}${url.hash}`;
    window.history.replaceState(null, "", next);
  }

  function handleFatal(token, reason) {
    if (token !== state.loadToken) return;
    destroyHls();

    if (state.attemptIndex + 1 < state.sources.length) {
      state.attemptIndex += 1;
      setLoading(true, "Trying another source…");
      window.setTimeout(() => {
        if (token !== state.loadToken) return;
        startAttempt(token, true);
      }, 250);
      return;
    }

    setLoading(false);
    const channel = getActiveChannel();
    const name = channel ? channel.name : "This channel";
    showError(
      reason ||
        `${name} isn't responding right now. It may be offline or blocked upstream — pick another channel, or hit Reload stream.`
    );
  }

  function startAttempt(token, autoplay) {
    destroyHls();
    resetVideo();

    const channel = getActiveChannel();
    const source = state.sources[state.attemptIndex];
    if (!channel || !source) {
      setLoading(false);
      showError("No playable stream was found for this channel.");
      return;
    }

    const HlsLib = window.Hls;
    const hlsSupported = Boolean(HlsLib && HlsLib.isSupported());
    const nativeHls = Boolean(
      elements.video.canPlayType("application/vnd.apple.mpegurl")
    );

    if (!hlsSupported && !nativeHls) {
      setLoading(false);
      showError(
        "This browser can't play HLS streams. Try a current version of Chrome, Edge, Firefox, or Safari."
      );
      return;
    }

    setLoading(true, state.attemptIndex > 0 ? "Trying another source…" : "Tuning in…");
    hideError();
    elements.placeholder.hidden = true;

    if (hlsSupported) {
      const hls = new HlsLib({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 20,
        manifestLoadingTimeOut: 12000,
        manifestLoadingMaxRetry: 1,
        manifestLoadingRetryDelay: 500,
        levelLoadingTimeOut: 12000,
        levelLoadingMaxRetry: 1,
        fragLoadingTimeOut: 20000,
        fragLoadingMaxRetry: 2,
      });
      state.hls = hls;
      let recoveredMedia = false;

      hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
        if (token !== state.loadToken) return;
        if (!autoplay) return;
        const playPromise = elements.video.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => {});
        }
      });

      hls.on(HlsLib.Events.ERROR, (_, data) => {
        if (token !== state.loadToken || !data || !data.fatal) return;
        if (data.type === HlsLib.ErrorTypes.MEDIA_ERROR && !recoveredMedia) {
          recoveredMedia = true;
          hls.recoverMediaError();
          return;
        }
        handleFatal(token);
      });

      hls.loadSource(source);
      hls.attachMedia(elements.video);
      return;
    }

    let settled = false;
    elements.video.addEventListener(
      "loadedmetadata",
      () => {
        if (settled || token !== state.loadToken) return;
        if (!autoplay) return;
        const playPromise = elements.video.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(() => {});
        }
      },
      { once: true }
    );
    elements.video.addEventListener(
      "error",
      () => {
        if (settled || token !== state.loadToken) return;
        settled = true;
        handleFatal(token);
      },
      { once: true }
    );
    elements.video.src = source;
    elements.video.load();
  }

  function playChannel(channel, autoplay) {
    if (!channel) return;

    state.loadToken += 1;
    const token = state.loadToken;
    state.activeKey = channel.key;
    state.sources = Array.isArray(channel.sources) ? channel.sources.slice() : [];
    state.attemptIndex = 0;

    updateActiveCard();
    setNowPlaying(channel);
    updateUrl(channel);
    startAttempt(token, Boolean(autoplay));
  }

  function applyFilters() {
    const query = state.query.trim().toLowerCase();
    let visible = 0;

    for (const entry of state.cards.values()) {
      const channel = entry.channel;
      const inGroup = state.group === "all" || channel.group === state.group;
      const haystack = `${channel.name} ${channel.group || ""}`.toLowerCase();
      const matchesQuery = !query || haystack.includes(query);
      const show = inGroup && matchesQuery;
      entry.node.hidden = !show;
      if (show) visible += 1;
    }

    const total = state.channels.length;
    elements.results.textContent =
      visible === total ? `${total} channels` : `${visible} of ${total} channels`;
    elements.empty.hidden = visible > 0;
  }

  function updateGroupChips() {
    const buttons = elements.groupChips.querySelectorAll(".group-chip");
    buttons.forEach((button) => {
      button.setAttribute(
        "aria-pressed",
        button.dataset.group === state.group ? "true" : "false"
      );
    });
  }

  function renderGroups() {
    const counts = new Map();
    for (const channel of state.channels) {
      const group = channel.group || "Live TV";
      counts.set(group, (counts.get(group) || 0) + 1);
    }

    const groups = [
      ["all", "All", state.channels.length],
      ...Array.from(counts.entries()).map(([group, count]) => [group, group, count]),
    ];

    const fragment = document.createDocumentFragment();
    for (const [value, label, count] of groups) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "group-chip";
      button.dataset.group = value;
      button.setAttribute("aria-pressed", value === state.group ? "true" : "false");
      button.append(document.createTextNode(`${label} `));
      const countNode = document.createElement("span");
      countNode.className = "group-count";
      countNode.textContent = String(count);
      button.appendChild(countNode);
      button.addEventListener("click", () => {
        state.group = value;
        updateGroupChips();
        applyFilters();
      });
      fragment.appendChild(button);
    }

    elements.groupChips.replaceChildren(fragment);
  }

  function renderChannels() {
    const fragment = document.createDocumentFragment();

    for (const channel of state.channels) {
      const node = elements.template.content.firstElementChild.cloneNode(true);
      node.dataset.key = channel.key;
      node.setAttribute("aria-pressed", "false");
      node.title = channel.group
        ? `${channel.name} — ${channel.group}`
        : channel.name;

      node.querySelector(".channel-name").textContent = channel.name;
      node.querySelector(".channel-group").textContent = channel.group || "Live TV";

      const logo = node.querySelector(".channel-logo");
      const fallback = node.querySelector(".channel-logo-fallback");
      fallback.textContent = initials(channel.name);

      if (channel.logo) {
        const requestedLogo = channel.logo;
        logo.addEventListener(
          "load",
          () => {
            if (logo.getAttribute("src") === requestedLogo) {
              logo.classList.add("is-loaded");
            }
          },
          { once: true }
        );
        logo.addEventListener(
          "error",
          () => {
            logo.classList.remove("is-loaded");
            logo.src = TRANSPARENT_PIXEL;
          },
          { once: true }
        );
        logo.src = channel.logo;
      }

      node.addEventListener("click", () => playChannel(channel, true));

      fragment.appendChild(node);
      state.cards.set(channel.key, { node, channel });
    }

    elements.grid.replaceChildren(fragment);
  }

  function bindMediaEvents() {
    elements.video.addEventListener("playing", () => {
      setLoading(false);
      hideError();
    });
    elements.video.addEventListener("canplay", () => {
      setLoading(false);
    });
    elements.video.addEventListener("waiting", () => {
      if (state.activeKey) setLoading(true, "Buffering…");
    });
    elements.video.addEventListener("stalled", () => {
      if (state.activeKey) setLoading(true, "Buffering…");
    });
  }

  function bindControls() {
    elements.search.addEventListener("input", () => {
      state.query = elements.search.value;
      applyFilters();
    });
    elements.search.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !elements.search.value) return;
      elements.search.value = "";
      state.query = "";
      applyFilters();
    });
    elements.reload.addEventListener("click", () => {
      const channel = getActiveChannel();
      if (channel) playChannel(channel, true);
    });
    window.addEventListener("pagehide", destroyHls);
  }

  async function init() {
    bindMediaEvents();
    bindControls();

    try {
      const res = await fetch("/live/channels.json", {
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const data = await res.json();
      const channels = Array.isArray(data.channels) ? data.channels : [];
      state.channels = channels.filter(
        (channel) =>
          channel &&
          channel.key &&
          channel.name &&
          Array.isArray(channel.sources) &&
          channel.sources.length > 0
      );

      if (!state.channels.length) throw new Error("playlist is empty");

      elements.count.textContent = `${state.channels.length} channels ready`;
      renderGroups();
      renderChannels();
      applyFilters();

      const requested = new URLSearchParams(window.location.search).get("channel");
      const initial = requested
        ? state.channels.find((channel) => channel.key === requested)
        : null;
      if (initial) playChannel(initial, true);
    } catch (error) {
      console.error("[tv] channel load failed:", error);
      elements.count.textContent = "Channels unavailable";
      elements.results.textContent = "";
      elements.empty.hidden = false;
      elements.empty.textContent =
        "Couldn't load the channel lineup. Refresh the page to try again.";
      showError("The channel lineup could not be loaded right now.");
    }
  }

  init();
})();
