/*
 * Lumex TV: talks to the Lumex host's Web Sharing API as an "app client".
 * The credential travels as `Authorization: Bearer ...` (see app/src/shared/web-share-protocol.ts).
 * Written for old TV browsers (Tizen 3, Chromium 47): no modules, no ?. or ??, no object spread,
 * no catch without a binding, no AbortController, no Promise#finally.
 */
(function () {
  "use strict";

  var L = (window.Lumex = window.Lumex || {});
  var STORE_KEY = "lumex.tv.v1";
  var DEFAULT_PORT = 47100;
  var REQUEST_TIMEOUT_MS = 15000;

  /**
   * Stored shape: { hosts: [{ id, server, name, credential, lastUsedAt }], activeServer, lastServer, prefs }.
   * `server` and `credential` at the top level mirror the active host, so an older build still connects.
   * Older builds stored only { server, credential, lastServer, prefs }; that becomes one saved host.
   */
  function migrate(raw) {
    var cfg = raw && typeof raw === "object" ? raw : {};
    if (Array.isArray(cfg.hosts)) {
      cfg.hosts = cfg.hosts.filter(function (h) {
        return h && typeof h.server === "string" && h.server && typeof h.credential === "string" && h.credential;
      });
      dropOutsideHosts(cfg);
      if (cfg.activeServer && !findIn(cfg.hosts, cfg.activeServer)) cfg.activeServer = null;
      return cfg;
    }
    var hosts = [];
    if (typeof cfg.server === "string" && cfg.server && typeof cfg.credential === "string" && cfg.credential) {
      hosts.push({ id: cfg.server, server: cfg.server, name: "", credential: cfg.credential, lastUsedAt: 0 });
    }
    var out = { hosts: hosts, activeServer: hosts.length ? hosts[0].server : null, lastServer: cfg.lastServer || cfg.server || "" };
    if (cfg.prefs) out.prefs = cfg.prefs;
    dropOutsideHosts(out);
    if (!out.hosts.length) out.activeServer = null;
    return out;
  }

  // Set when a computer saved under a web address was forgotten, so Setup can say why.
  var droppedOutsideHost = false;

  /** Older builds could pair through a public domain. Those pairings cannot work any more. */
  function dropOutsideHosts(cfg) {
    var kept = cfg.hosts.filter(function (h) {
      return !isOutsideAddress(h.server);
    });
    if (kept.length !== cfg.hosts.length) droppedOutsideHost = true;
    cfg.hosts = kept;
    if (isOutsideAddress(cfg.lastServer)) cfg.lastServer = "";
  }

  /** True when this config says something on purpose (even "no hosts"), so a backup must not override it. */
  function isExplicit(raw) {
    return Boolean(raw && (Array.isArray(raw.hosts) || raw.server || raw.lastServer || raw.credential === null));
  }

  function hasHosts(raw) {
    return Boolean(raw && ((Array.isArray(raw.hosts) && raw.hosts.length) || (raw.server && raw.credential)));
  }

  function findIn(hosts, server) {
    for (var i = 0; i < hosts.length; i += 1) if (hosts[i].server === server) return hosts[i];
    return null;
  }

  var rawConfig = null;

  function loadConfig() {
    try {
      rawConfig = JSON.parse(window.localStorage.getItem(STORE_KEY) || "{}");
    } catch (e) {
      rawConfig = {};
    }
    return migrate(rawConfig);
  }

  var config = loadConfig();
  var settingsDb = null;

  function findHost(server) {
    return server ? findIn(config.hosts, server) : null;
  }

  function activeHost() {
    return findHost(config.activeServer);
  }

  // Keep a second app-origin copy for TV browsers that drop or disable localStorage.
  // Never restore over an explicit disconnect, or after startup has timed out.
  function restoreSettings() {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(finish, 1500);
      function finish() {
        done = true;
        clearTimeout(timer);
        resolve();
      }
      try {
        if (!window.indexedDB) return finish();
        var open = window.indexedDB.open("lumex-settings", 1);
        open.onupgradeneeded = function () {
          open.result.createObjectStore("settings");
        };
        open.onerror = open.onblocked = finish;
        open.onsuccess = function () {
          if (done) return open.result.close();
          settingsDb = open.result;
          try {
            if (isExplicit(rawConfig)) {
              saveConfig();
              return finish();
            }
            var read = settingsDb.transaction("settings").objectStore("settings").get(STORE_KEY);
            read.onerror = finish;
            read.onsuccess = function () {
              if (done) return;
              if (hasHosts(read.result)) {
                var prefs = config.prefs;
                config = migrate(read.result);
                if (!config.prefs && prefs) config.prefs = prefs;
                saveConfig();
              }
              finish();
            };
          } catch (e) {
            finish();
          }
        };
      } catch (e) {
        finish();
      }
    });
  }

  function saveConfig() {
    var active = activeHost();
    config.server = active ? active.server : null;
    config.credential = active ? active.credential : null;
    rawConfig = config;
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(config));
    } catch (e) {
      // IndexedDB may still be available.
    }
    try {
      if (settingsDb) settingsDb.transaction("settings", "readwrite").objectStore("settings").put(config, STORE_KEY);
    } catch (e) {
      // Older TV browsers may only support localStorage.
    }
  }

  /** True for a name or address on the home network: a private IPv4, "lumex.local" or a bare computer name. */
  function isLocalName(host) {
    if (/^[\d.]+$/.test(host)) return /^(?:10\.\d+|127\.0|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(host);
    return /\.local$/.test(host) || host.indexOf(".") < 0;
  }

  /** Splits a typed address into { host, port }, or null when it is not an address at all. */
  function parseAddress(input) {
    var s = String(input || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    var m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(s);
    if (!m) return null;
    var port = m[2] ? Number(m[2]) : DEFAULT_PORT;
    return port > 0 && port < 65536 ? { host: m[1], port: port } : null;
  }

  /**
   * "192.168.1.20", "192.168.1.20:47100" or "http://lumex.local:47100/" -> "http://host:port".
   * Lumex only accepts the TV on the home network, so anything else is null and never sees a credential.
   */
  function normalizeServer(input) {
    var a = parseAddress(input);
    return a && isLocalName(a.host) ? "http://" + a.host + ":" + a.port : null;
  }

  /** A web or public address, such as the Browser access domain. The TV cannot connect there. */
  function isOutsideAddress(input) {
    var a = parseAddress(input);
    return Boolean(a && !isLocalName(a.host));
  }

  function ApiError(status, code) {
    var err = new Error(code || "HTTP " + status);
    err.status = status;
    err.code = code || "request_failed";
    return err;
  }

  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(ApiError(0, "timeout"));
      }, ms);
      promise.then(
        function (v) {
          clearTimeout(timer);
          resolve(v);
        },
        function (e) {
          clearTimeout(timer);
          reject(e);
        }
      );
    });
  }

  var unpairedHandler = null;

  function rawFetch(path, opts) {
    opts = opts || {};
    var server = opts.server || config.activeServer;
    if (!server) return Promise.reject(ApiError(0, "no_server"));
    var host = findHost(server);
    var sent = opts.credential || (host && host.credential) || "new";
    var headers = { Accept: opts.accept || "application/json" };
    headers.Authorization = "Bearer " + sent;
    var init = {
      method: opts.method || "GET",
      headers: headers,
      mode: "cors",
      credentials: "omit",
      cache: "no-store",
    };
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    var request = fetch(server + path, init).then(function (res) {
      var rotated = res.headers.get("x-lumex-credential");
      if (rotated && sent !== "new") {
        // Rotate the host this request went to, and only if nothing replaced its credential meanwhile.
        var target = findHost(server);
        if (target && target.credential === sent) {
          target.credential = rotated;
          saveConfig();
        }
      }
      return res;
    });
    return opts.stream ? request : withTimeout(request, opts.timeoutMs || REQUEST_TIMEOUT_MS);
  }

  function request(path, opts) {
    opts = opts || {};
    var server = opts.server || config.activeServer;
    return rawFetch(path, opts).then(
      function (res) {
        return res.text().then(function (text) {
          var data = null;
          try {
            data = text ? JSON.parse(text) : null;
          } catch (e) {
            data = null;
          }
          if (res.status === 401 && !opts.allowUnpaired) {
            if (unpairedHandler) unpairedHandler(server);
          }
          if (!res.ok) throw ApiError(res.status, data && data.error);
          return data;
        });
      },
      function (err) {
        if (err && err.status !== undefined) throw err;
        throw ApiError(0, "network");
      }
    );
  }

  // ---------- Images (posters and art need the credential, so they become blob URLs) ----------

  var imageCache = {};
  var imageQueue = [];
  var imagesInFlight = 0;
  var MAX_IMAGE_REQUESTS = 4;

  // Blob URLs hold their bytes until revoked, and TVs have little memory. Large art (1600x900 backdrops,
  // card backdrops, logos) gets a small LRU; posters are small, so they get a generous one.
  var ART_PREFIX = "/api/art/";
  var lru = {
    art: { max: 20, order: [], urls: {} },
    other: { max: 300, order: [], urls: {} },
  };

  function bucketFor(path) {
    return path.indexOf(ART_PREFIX) === 0 ? lru.art : lru.other;
  }

  function touch(path) {
    var b = bucketFor(path);
    if (!b.urls[path]) return;
    var i = b.order.indexOf(path);
    if (i >= 0) b.order.splice(i, 1);
    b.order.push(path);
  }

  /** blob: URLs currently set as an <img> src in the page; those must not be revoked. */
  function urlsInUse() {
    var used = {};
    var imgs = document.getElementsByTagName("img");
    for (var i = 0; i < imgs.length; i += 1) {
      var src = imgs[i].getAttribute("src");
      if (src && src.indexOf("blob:") === 0) used[src] = true;
    }
    return used;
  }

  function evict(b) {
    if (b.order.length <= b.max) return;
    var used = null;
    // Oldest first; entries still shown on screen are skipped and stay cached until a later pass.
    for (var i = 0; i < b.order.length && b.order.length > b.max; ) {
      var path = b.order[i];
      var url = b.urls[path];
      if (!used) used = urlsInUse();
      if (used[url]) {
        i += 1;
        continue;
      }
      b.order.splice(i, 1);
      delete b.urls[path];
      delete imageCache[path];
      try {
        URL.revokeObjectURL(url);
      } catch (e) {
        // Already revoked.
      }
    }
  }

  function remember(path, url) {
    var b = bucketFor(path);
    b.urls[path] = url;
    b.order.push(path);
    evict(b);
  }

  // Image paths are the same on every host, so switching hosts drops everything cached so far.
  var imageGeneration = 0;

  function clearImages() {
    imageGeneration += 1;
    var queued = imageQueue;
    imageQueue = [];
    queued.forEach(function (job) {
      job.resolve(null);
    });
    [lru.art, lru.other].forEach(function (b) {
      b.order.forEach(function (path) {
        try {
          URL.revokeObjectURL(b.urls[path]);
        } catch (e) {
          // Already revoked.
        }
      });
      b.order = [];
      b.urls = {};
    });
    imageCache = {};
    imageToken = null;
    imageTokenRequest = null;
  }

  // ---------- Image tokens (posters and art as plain URLs the TV's own image cache can keep) ----------

  // The host hands out a per-device image token with the session. /i/:token/poster/... and
  // /i/:token/art/... need no Authorization header, so an <img> loads them directly: decoding and the
  // HTTP disk cache stay in the browser's native pipeline. Memory only; a new session brings a new one.
  var imageToken = null;
  var imageTokenRequest = null;
  var imageTokensByServer = {};

  function recordImageToken(server, session) {
    if (!server || !session) return;
    if (session.paired && typeof session.imageToken === "string" && /^[A-Za-z0-9_-]+$/.test(session.imageToken)) {
      imageTokensByServer[server] = session.imageToken;
      if (config.activeServer === server) imageToken = session.imageToken;
    } else if (session.paired === false) {
      delete imageTokensByServer[server];
      if (config.activeServer === server) imageToken = null;
    }
  }

  /** Asks the host for the session (and so the image token). Never rejects. */
  function refreshImageToken() {
    var server = config.activeServer;
    var host = activeHost();
    if (!server || !host || !host.credential) return Promise.resolve(null);
    if (imageTokenRequest) return imageTokenRequest;
    var p = request("/api/session", { server: server, allowUnpaired: true, timeoutMs: 6000 }).then(
      function (session) {
        noteSession(server, session);
        return config.activeServer === server ? imageToken : null;
      },
      function () {
        return null;
      }
    );
    imageTokenRequest = p;
    p.then(function () {
      if (imageTokenRequest === p) imageTokenRequest = null;
    });
    return p;
  }

  var TOKEN_IMAGE_PREFIXES = ["/api/poster/", "/api/art/"];

  /** Absolute tokenized URL for a poster or art path, or null when there is no image token (yet). */
  function imageUrl(path) {
    var server = config.activeServer;
    var tok = imageToken || (server ? imageTokensByServer[server] : null);
    if (!tok || !server || typeof path !== "string") return null;
    for (var i = 0; i < TOKEN_IMAGE_PREFIXES.length; i += 1) {
      if (path.indexOf(TOKEN_IMAGE_PREFIXES[i]) === 0) return server + "/i/" + tok + path.slice(4);
    }
    return null;
  }

  function pumpImages() {
    while (imagesInFlight < MAX_IMAGE_REQUESTS && imageQueue.length) {
      var job = imageQueue.shift();
      imagesInFlight += 1;
      (function (job) {
        rawFetch(job.path, { server: job.server, accept: "image/*" })
          .then(function (res) {
            if (!res.ok) throw ApiError(res.status, "image");
            return res.blob();
          })
          .then(
            function (blob) {
              if (job.generation !== imageGeneration) return job.resolve(null);
              var url = URL.createObjectURL(blob);
              imageCache[job.path] = Promise.resolve(url);
              job.resolve(url);
              // The new URL is the newest entry, so it survives this eviction pass even though its
              // caller only sets it as a src once the promise callbacks run.
              remember(job.path, url);
            },
            function () {
              if (job.generation === imageGeneration) delete imageCache[job.path];
              job.resolve(null);
            }
          )
          .then(function () {
            imagesInFlight -= 1;
            pumpImages();
          });
      })(job);
    }
  }

  /**
   * Resolves to an image URL: the tokenized /i/ URL when the host gave an image token, else a blob: URL
   * (null when the host has no image). Urgent jobs jump the blob queue.
   */
  function image(path, urgent) {
    if (!path) return Promise.resolve(null);
    var direct = imageUrl(path);
    if (direct) return Promise.resolve(direct);
    if (imageTokenRequest && !imageCache[path]) {
      // The session (and its token) is on its way: wait for it rather than fetch a blob we won't need.
      return imageTokenRequest.then(function () {
        return imageUrl(path) || blobImage(path, urgent);
      });
    }
    return blobImage(path, urgent);
  }

  function blobImage(path, urgent) {
    if (imageCache[path]) {
      touch(path);
      return imageCache[path];
    }
    var p = new Promise(function (resolve) {
      var job = { path: path, resolve: resolve, server: config.activeServer, generation: imageGeneration };
      if (urgent) imageQueue.unshift(job);
      else imageQueue.push(job);
    });
    imageCache[path] = p;
    pumpImages();
    return p;
  }

  // ---------- Server-Sent Events over fetch (EventSource cannot send the credential) ----------

  // The host writes a ": ping" comment every 20 s, so this much silence means the link is dead even
  // when no close arrived (host asleep, network gone, a proxy holding the socket open).
  var EVENTS_IDLE_MS = 45000;

  /**
   * Keeps the host's event stream open, reconnecting with backoff. handlers.open runs each time the
   * stream (re)connects and handlers.close each time it drops, so the app can tell when Lumex is gone.
   */
  function openEvents(handlers) {
    var stopped = false;
    var retryMs = 2000;
    var reader = null;
    var attempt = 0;
    var idleTimer = null;
    var server = config.activeServer; // The stream stays with the host it was opened for.

    function dispatch(block) {
      var event = "message";
      var data = "";
      block.split("\n").forEach(function (line) {
        if (line.indexOf("event:") === 0) event = line.slice(6).trim();
        else if (line.indexOf("data:") === 0) data += line.slice(5).trim();
      });
      if (!data) return;
      var parsed;
      try {
        parsed = JSON.parse(data);
      } catch (e) {
        return;
      }
      if (handlers[event]) handlers[event](parsed);
    }

    function cancelReader(r) {
      if (!r) return;
      try {
        r.cancel();
      } catch (e) {
        // Already closed.
      }
    }

    /** Ends attempt `id` (if it is still the current one) and schedules the next. */
    function fail(id) {
      if (stopped || id !== attempt) return;
      attempt += 1; // A late answer from the abandoned fetch is ignored.
      clearTimeout(idleTimer);
      cancelReader(reader);
      reader = null;
      if (handlers.close) handlers.close();
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 10000);
    }

    function armIdle(id) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(function () {
        fail(id);
      }, EVENTS_IDLE_MS);
    }

    function connect() {
      if (stopped) return;
      var id = attempt;
      // Old TV browsers cannot abort a fetch, so a connect that hangs is abandoned by this timer too.
      armIdle(id);
      rawFetch("/api/events", { server: server, accept: "text/event-stream", stream: true })
        .then(function (res) {
          if (stopped || id !== attempt) {
            if (res.body && res.body.getReader) cancelReader(res.body.getReader());
            return;
          }
          if (res.status === 401) {
            stopped = true;
            clearTimeout(idleTimer);
            if (unpairedHandler) unpairedHandler(server);
            return;
          }
          if (!res.ok || !res.body || !res.body.getReader) throw ApiError(res.status, "events");
          retryMs = 2000;
          armIdle(id);
          // The host may have restarted, and image tokens live only in its memory.
          if (config.activeServer === server) refreshImageToken();
          if (handlers.open) handlers.open();
          var r = (reader = res.body.getReader());
          var decoder = new TextDecoder();
          var buffer = "";
          function pump() {
            return r.read().then(function (chunk) {
              if (stopped || id !== attempt) return;
              if (chunk.done) throw ApiError(0, "closed");
              armIdle(id);
              buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
              var idx;
              while ((idx = buffer.indexOf("\n\n")) >= 0) {
                dispatch(buffer.slice(0, idx));
                buffer = buffer.slice(idx + 2);
              }
              return pump();
            });
          }
          return pump();
        })
        .catch(function () {
          fail(id);
        });
    }

    connect();
    return {
      close: function () {
        stopped = true;
        clearTimeout(idleTimer);
        cancelReader(reader);
        reader = null;
      },
    };
  }

  // ---------- Movie info prewarm cache ----------

  var MOVIE_CACHE_MAX = 8;
  var MOVIE_CACHE_TTL_MS = 300000;
  var movieCache = Object.create(null);
  var movieCacheOrder = [];
  var tokenCache = Object.create(null);
  var tokenCacheOrder = [];
  var pendingTrackSaves = Object.create(null);

  function evictMovieCacheEntry(id) {
    delete movieCache[id];
    var i = movieCacheOrder.indexOf(id);
    if (i >= 0) movieCacheOrder.splice(i, 1);
  }

  function evictTokenCacheEntry(id) {
    delete tokenCache[id];
    var i = tokenCacheOrder.indexOf(id);
    if (i >= 0) tokenCacheOrder.splice(i, 1);
  }

  function clearMovieCache() {
    movieCache = Object.create(null);
    movieCacheOrder = [];
    tokenCache = Object.create(null);
    tokenCacheOrder = [];
    pendingTrackSaves = Object.create(null);
  }

  function fetchStreamToken(id) {
    var now = Date.now();
    var entry = tokenCache[id];
    if (entry && now - entry.at < MOVIE_CACHE_TTL_MS) {
      var idx = tokenCacheOrder.indexOf(id);
      if (idx >= 0) tokenCacheOrder.splice(idx, 1);
      tokenCacheOrder.push(id);
      return entry.promise;
    }
    if (entry) evictTokenCacheEntry(id);
    var p = request("/api/stream/" + encodeURIComponent(id));
    var record = { promise: p, at: now };
    tokenCache[id] = record;
    tokenCacheOrder.push(id);
    while (tokenCacheOrder.length > MOVIE_CACHE_MAX) {
      var oldest = tokenCacheOrder.shift();
      delete tokenCache[oldest];
    }
    p.then(null, function () {
      if (tokenCache[id] === record) evictTokenCacheEntry(id);
    });
    return p;
  }

  function warmStreamToken(id) {
    if (!id) return Promise.resolve(null);
    return fetchStreamToken(id);
  }

  function fetchMovie(id) {
    var pending = pendingTrackSaves[id];
    if (pending) {
      var server = config.activeServer;
      var saves = pendingTrackSaves;
      return pending.then(function () {
        if (config.activeServer !== server || pendingTrackSaves !== saves) throw ApiError(0, "stale");
        return fetchMovie(id);
      });
    }
    var now = Date.now();
    var entry = movieCache[id];
    if (entry && now - entry.at < MOVIE_CACHE_TTL_MS) {
      var idx = movieCacheOrder.indexOf(id);
      if (idx >= 0) movieCacheOrder.splice(idx, 1);
      movieCacheOrder.push(id);
      return entry.promise;
    }
    if (entry) evictMovieCacheEntry(id);
    var quality = (config.prefs && config.prefs.quality) || "auto";
    var query = quality === "auto" ? "" : "?quality=" + encodeURIComponent(quality);
    var p = request("/api/movie/" + encodeURIComponent(id) + query, { timeoutMs: 60000 });
    var record = { promise: p, at: now };
    movieCache[id] = record;
    movieCacheOrder.push(id);
    while (movieCacheOrder.length > MOVIE_CACHE_MAX) {
      var oldest = movieCacheOrder.shift();
      delete movieCache[oldest];
    }
    p.then(null, function () {
      if (movieCache[id] === record) evictMovieCacheEntry(id);
    });
    return p;
  }

  function warmMovie(id) {
    if (!id) return Promise.resolve(null);
    return fetchMovie(id);
  }

  // ---------- Saved hosts ----------

  var PROBE_TIMEOUT_MS = 5000;

  function addressOf(server) {
    return String(server || "").replace(/^https?:\/\//, "");
  }

  /** What the TV shows for a host: its computer name when the host sends one, else its address. */
  function labelOf(host) {
    var name = host && host.name;
    return name && name !== "Lumex" ? name : addressOf(host && host.server);
  }

  function publicHost(host) {
    return {
      id: host.id || host.server,
      server: host.server,
      name: host.name || "",
      label: labelOf(host),
      address: addressOf(host.server),
      lastUsedAt: host.lastUsedAt || 0,
      active: host.server === config.activeServer,
    };
  }

  /** Active host first, then the most recently used. */
  function orderedHosts() {
    return config.hosts.slice().sort(function (a, b) {
      if (a.server === config.activeServer) return -1;
      if (b.server === config.activeServer) return 1;
      return (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
    });
  }

  function noteSession(server, session) {
    recordImageToken(server, session);
    var host = findHost(server);
    if (host && session && typeof session.hostName === "string" && session.hostName && host.name !== session.hostName) {
      host.name = session.hostName;
      saveConfig();
    }
  }

  function saveHost(server, credential, session) {
    var host = findHost(server);
    if (!host) {
      host = { id: server, server: server, name: "", credential: credential, lastUsedAt: 0 };
      config.hosts.push(host);
    }
    host.credential = credential;
    host.lastUsedAt = Date.now();
    if (session && typeof session.hostName === "string") host.name = session.hostName;
    config.activeServer = server;
    config.lastServer = server;
    saveConfig();
  }

  function selectHost(server) {
    var host = findHost(server);
    if (!host) return false;
    if (config.activeServer !== server) {
      clearMovieCache();
      clearImages();
    }
    config.activeServer = server;
    config.lastServer = server;
    imageToken = imageTokensByServer[server] || null;
    host.lastUsedAt = Date.now();
    saveConfig();
    return true;
  }

  function removeHost(server) {
    var target = server || config.activeServer;
    var host = findHost(target);
    if (!host) return false;
    delete imageTokensByServer[target];
    config.hosts.splice(config.hosts.indexOf(host), 1);
    config.lastServer = target;
    if (config.activeServer === target) {
      config.activeServer = null;
      clearMovieCache();
      clearImages();
    }
    saveConfig();
    return true;
  }

  /**
   * Asks a saved host whether this TV is still paired, with that host's own credential. Never touches
   * the active host or the unpaired handler. Resolves the session; rejects with code "unpaired",
   * "unknown_host" or a network error.
   */
  function checkHost(server, timeoutMs) {
    var host = findHost(server);
    if (!host) return Promise.reject(ApiError(0, "unknown_host"));
    return request("/api/session", {
      server: server,
      credential: host.credential,
      allowUnpaired: true,
      timeoutMs: timeoutMs || PROBE_TIMEOUT_MS,
    }).then(function (session) {
      if (!session || !session.paired || session.role !== "player") throw ApiError(401, "unpaired");
      noteSession(server, session);
      return session;
    }, function (err) {
      if (err && err.status === 401) throw ApiError(401, "unpaired");
      throw err;
    });
  }

  // ---------- Finding Lumex on the home network ----------

  // The web platform has no network discovery, so the TV asks every address on its own network (a /24).
  var SCAN_PARALLEL = 32;
  var SCAN_TIMEOUT_MS = 1500;
  var COMMON_NETWORKS = ["192.168.1.", "192.168.0.", "10.0.0."];

  /** "192.168.1." for a private IPv4 address, else "". */
  function networkOf(ip) {
    return /^\d+(\.\d+){3}$/.test(ip) && isLocalName(ip) && ip.indexOf("127.") !== 0 ? ip.replace(/\d+$/, "") : "";
  }

  /** The TV's own address, or "" when the TV does not say (needs the network.public privilege). */
  function tvAddress() {
    try {
      return String(window.webapis.network.getIp() || "");
    } catch (e) {
      return "";
    }
  }

  /** Addresses worth asking, likeliest first, without the TV itself and computers it already knows. */
  function scanTargets(first) {
    var own = tvAddress();
    var networks = [networkOf(own)];
    if (!networks[0]) {
      networks = config.hosts
        .map(function (host) {
          return host.server;
        })
        .concat(first || [], config.lastServer || [])
        .map(function (server) {
          return networkOf((parseAddress(server) || {}).host);
        })
        .concat(COMMON_NETWORKS);
    }
    var targets = [];
    var seen = {};
    function add(server) {
      if (!server || seen[server] || findHost(server)) return;
      seen[server] = true;
      targets.push(server);
    }
    if (own) seen[normalizeServer(own)] = true;
    add(first);
    add(normalizeServer(config.lastServer));
    networks.forEach(function (network) {
      for (var i = 1; network && i < 255; i += 1) add("http://" + network + i + ":" + DEFAULT_PORT);
    });
    return targets;
  }

  /**
   * Asks one address whether it is Lumex. done(name) gets the computer's name, or "" for anything else.
   * Sends no credential: whatever answers here is not trusted yet. XHR, because Chromium 47 cannot abort
   * a fetch. Returns a cancel function.
   */
  function askForLumex(server, done) {
    var xhr = new XMLHttpRequest();
    var timer = setTimeout(finish, SCAN_TIMEOUT_MS);
    function cancel() {
      clearTimeout(timer);
      xhr.onload = xhr.onerror = null;
      xhr.abort();
    }
    function finish() {
      var session = null;
      try {
        if (xhr.status === 200) session = JSON.parse(xhr.responseText);
      } catch (e) {
        // Some other device answered.
      }
      cancel();
      done(session && typeof session.paired === "boolean" && typeof session.hostName === "string" ? session.hostName || "Lumex" : "");
    }
    xhr.onload = xhr.onerror = finish;
    xhr.open("GET", server + "/api/session", true);
    xhr.send();
    return cancel;
  }

  /**
   * Looks for Lumex computers this TV is not paired with. onFound({ server, name, address }) runs for each
   * one as it answers, then onDone(). `first` is an address to try before the rest. Returns a stop function.
   */
  function discover(first, onFound, onDone) {
    var targets = scanTargets(first);
    var cancels = {};
    var waiting = targets.length;
    var next = 0;
    function askNext() {
      if (next >= targets.length) return;
      var server = targets[next];
      next += 1;
      cancels[server] = askForLumex(server, function (name) {
        delete cancels[server];
        waiting -= 1;
        askNext();
        if (name) onFound({ server: server, name: name, address: addressOf(server) });
        if (!waiting) onDone();
      });
    }
    for (var i = 0; i < SCAN_PARALLEL; i += 1) askNext();
    return function () {
      next = targets.length;
      waiting = -1;
      Object.keys(cancels).forEach(function (server) {
        cancels[server]();
      });
      cancels = {};
    };
  }

  /**
   * Probes saved hosts in parallel and resolves { host, session } for the first one in priority order
   * (active, then most recently used) that answers and still knows this TV, or null. Hosts that answer
   * but no longer know this TV are forgotten. opts.exclude skips one server.
   */
  function findOnlineHost(opts) {
    opts = opts || {};
    var list = orderedHosts().filter(function (h) {
      return h.server !== opts.exclude;
    });
    if (!list.length) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var results = [];
      var settled = false;
      function settle() {
        if (settled) return;
        for (var i = 0; i < list.length; i += 1) {
          var r = results[i];
          if (!r) return; // A higher-priority host has not answered yet.
          if (r.ok) {
            settled = true;
            var host = findHost(list[i].server);
            return resolve(host ? { host: publicHost(host), session: r.session } : null);
          }
        }
        settled = true;
        resolve(null);
      }
      list.forEach(function (h, i) {
        checkHost(h.server, opts.timeoutMs).then(
          function (session) {
            results[i] = { ok: true, session: session };
            settle();
          },
          function (err) {
            if (err && err.code === "unpaired") removeHost(h.server);
            results[i] = { ok: false };
            settle();
          }
        );
      });
    });
  }

  // ---------- Public API ----------

  L.api = {
    restoreSettings: restoreSettings,
    normalizeServer: normalizeServer,
    isOutsideAddress: isOutsideAddress,
    get droppedOutsideHost() {
      return droppedOutsideHost;
    },
    get server() {
      return config.activeServer || null;
    },
    get paired() {
      return Boolean(activeHost());
    },
    get lastServer() {
      return config.activeServer || config.lastServer || "";
    },
    /** The active host's display name (computer name or address). */
    get hostLabel() {
      var host = activeHost();
      return host ? labelOf(host) : "";
    },
    listHosts: function () {
      return orderedHosts().map(publicHost);
    },
    selectHost: selectHost,
    removeHost: removeHost,
    checkHost: checkHost,
    findOnlineHost: findOnlineHost,
    discover: discover,
    pref: function (key, fallback) {
      var prefs = config.prefs || {};
      return prefs[key] === undefined ? fallback : prefs[key];
    },
    setPref: function (key, value) {
      config.prefs = config.prefs || {};
      config.prefs[key] = value;
      saveConfig();
    },
    /** The stream quality for every movie on this TV. Movie info depends on it, so what is cached goes. */
    setQuality: function (quality) {
      movieCache = Object.create(null);
      movieCacheOrder = [];
      this.setPref("quality", quality);
    },
    /** fn(server) runs when a host rejects this TV's credential; server is the host that did. */
    onUnpaired: function (fn) {
      unpairedHandler = fn;
    },
    /** Forgets the active host only; other saved computers stay paired. */
    forget: function () {
      clearMovieCache();
      removeHost(config.activeServer);
    },
    /** Checks that a Lumex host answers at this address. */
    probe: function (server) {
      return request("/api/session", { server: server, credential: "new", allowUnpaired: true, timeoutMs: 6000 });
    },
    pair: function (server, code, deviceName) {
      return request("/api/pair", {
        server: server,
        credential: "new",
        method: "POST",
        allowUnpaired: true,
        body: { code: code, role: "player", deviceName: deviceName, guest: false },
      }).then(function (out) {
        if (!out || !out.ok || !out.credential) throw ApiError(400, (out && out.error) || "pair_failed");
        if (config.activeServer !== server) {
          clearMovieCache();
          clearImages();
        }
        saveHost(server, out.credential, out.session);
        imageToken = null;
        noteSession(server, out.session);
        return out.session;
      });
    },
    session: function () {
      var server = config.activeServer;
      return request("/api/session", { allowUnpaired: true }).then(function (session) {
        noteSession(server, session);
        return session;
      });
    },
    library: function () {
      // Fetch the session alongside, so poster URLs can use the image token from the first render.
      if (!imageToken && !(config.activeServer && imageTokensByServer[config.activeServer])) refreshImageToken();
      return request("/api/library");
    },
    movie: function (id) {
      return fetchMovie(id);
    },
    warmMovie: warmMovie,
    warmStreamToken: warmStreamToken,
    clearMovieCache: clearMovieCache,
    prefetch: function (id, reason, opts) {
      var body = { movieId: id, reason: reason || "page" };
      if (opts && opts.live) body.live = opts.live;
      return request("/api/prefetch", { method: "POST", body: body });
    },
    cancelPrefetch: function (id, server, reason) {
      var body = id ? { movieId: id, cancel: true } : { cancel: true };
      if (reason) body.reason = reason;
      return request("/api/prefetch", { server: server, method: "POST", body: body });
    },
    streamToken: function (id) {
      return fetchStreamToken(id);
    },
    streamRate: function () {
      return request("/api/stream-rate", { timeoutMs: 3000 });
    },
    reportState: function (state) {
      return request("/api/state", { method: "POST", body: state });
    },
    setListed: function (kind, id, on) {
      return request("/api/" + kind, { method: "POST", body: { movieId: id, on: on } });
    },
    saveTracks: function (id, choice) {
      evictMovieCacheEntry(id);
      var body = { movieId: id };
      if (choice.audioTrackId !== undefined) body.audioTrackId = choice.audioTrackId;
      if (choice.subtitleTrackId !== undefined) body.subtitleTrackId = choice.subtitleTrackId;
      var saves = pendingTrackSaves;
      var server = config.activeServer;
      var send = function () { return request("/api/tracks", { server: server, method: "POST", body: body }); };
      var save = saves[id] ? saves[id].then(send) : send();
      var settled = save.then(finish, finish);
      saves[id] = settled;
      function finish() {
        if (saves[id] === settled) delete saves[id];
      }
      return save;
    },
    invite: function (cancel) {
      return request("/api/invite", { method: "POST", body: cancel ? { cancel: true } : {} });
    },
    /**
     * Tells a host (the active one by default) to drop this TV, then forgets that host here even when
     * it does not answer. Other saved computers stay paired.
     */
    unpair: function (server) {
      var target = server || config.activeServer;
      var host = findHost(target);
      if (!host) return Promise.resolve(false);
      return request("/api/unpair", { server: target, credential: host.credential, method: "POST", allowUnpaired: true, body: {} })
        .then(null, function () {
          return null;
        })
        .then(function () {
          removeHost(target);
          return true;
        });
    },
    image: image,
    imageUrl: imageUrl,
    events: openEvents,
    /** Absolute URL of a stream path (/s/:token/...). The token alone authorizes it. */
    streamUrl: function (token, rest) {
      return config.activeServer + "/s/" + token + rest;
    },
    fetchText: function (url, timeoutMs) {
      var limit = timeoutMs || REQUEST_TIMEOUT_MS;
      if (typeof XMLHttpRequest === "function") {
        return new Promise(function (resolve, reject) {
          var xhr = new XMLHttpRequest();
          var done = false;
          var timer = setTimeout(function () {
            if (done) return;
            done = true;
            try {
              xhr.abort();
            } catch (e) {}
            reject(ApiError(0, "timeout"));
          }, limit);
          xhr.open("GET", url, true);
          xhr.withCredentials = false;
          xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4 || done) return;
            done = true;
            clearTimeout(timer);
            if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.responseText);
            else reject(ApiError(xhr.status || 0, "fetch"));
          };
          xhr.onerror = function () {
            if (done) return;
            done = true;
            clearTimeout(timer);
            reject(ApiError(0, "network"));
          };
          xhr.send();
        });
      }
      return withTimeout(
        fetch(url, { mode: "cors", credentials: "omit", cache: "no-store" }).then(function (res) {
          if (!res.ok) throw ApiError(res.status, "fetch");
          return res.text();
        }),
        limit
      );
    },
    headHeader: function (url, headerName, timeoutMs) {
      var limit = timeoutMs || 3000;
      if (typeof XMLHttpRequest === "function") {
        return new Promise(function (resolve) {
          var xhr = new XMLHttpRequest();
          var done = false;
          var timer = setTimeout(function () {
            if (done) return;
            done = true;
            try {
              xhr.abort();
            } catch (e) {}
            resolve(null);
          }, limit);
          xhr.open("HEAD", url, true);
          xhr.withCredentials = false;
          xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4 || done) return;
            done = true;
            clearTimeout(timer);
            if (xhr.status >= 200 && xhr.status < 300) {
              var val = null;
              try {
                val = xhr.getResponseHeader(headerName);
              } catch (e) {}
              var trimmed = val != null ? String(val).trim() : "";
              resolve(trimmed ? trimmed : null);
            } else {
              resolve(null);
            }
          };
          xhr.onerror = function () {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(null);
          };
          try {
            xhr.send();
          } catch (e) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(null);
          }
        });
      }
      if (typeof fetch !== "function") return Promise.resolve(null);
      return withTimeout(
        fetch(url, { method: "HEAD", mode: "cors", credentials: "omit", cache: "no-store" }).then(function (res) {
          if (!res || !res.ok || !res.headers || typeof res.headers.get !== "function") return null;
          var val = res.headers.get(headerName);
          var trimmed = val != null ? String(val).trim() : "";
          return trimmed ? trimmed : null;
        }),
        limit
      ).then(
        function (val) {
          return val;
        },
        function () {
          return null;
        }
      );
    },
  };
})();
