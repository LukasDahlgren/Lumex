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

  function loadConfig() {
    try {
      var raw = JSON.parse(window.localStorage.getItem(STORE_KEY) || "{}");
      return raw && typeof raw === "object" ? raw : {};
    } catch (e) {
      return {};
    }
  }

  var config = loadConfig();

  function saveConfig() {
    try {
      window.localStorage.setItem(STORE_KEY, JSON.stringify(config));
    } catch (e) {
      // Storage full or disabled: the TV asks for the code again next launch.
    }
  }

  /**
   * "192.168.1.20", "192.168.1.20:47100" or "http://lumex.local:47100/" -> "http://host:port".
   * A domain name ("lumex.example.com") or "https://..." -> "https://host", for Web Sharing behind
   * a custom HTTPS domain, where Lumex only listens on the host computer itself.
   */
  function normalizeServer(input) {
    var s = String(input || "").trim().toLowerCase();
    if (!s) return null;
    var scheme = null;
    var sm = /^(https?):\/\//.exec(s);
    if (sm) {
      scheme = sm[1];
      s = s.slice(sm[0].length);
    }
    s = s.replace(/\/.*$/, "");
    var m = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(s);
    if (!m) return null;
    var host = m[1];
    if (!scheme) {
      var local = m[2] || /^\d+\.\d+\.\d+\.\d+$/.test(host) || /\.local$/.test(host) || host.indexOf(".") < 0;
      scheme = local ? "http" : "https";
    }
    var port = m[2] ? Number(m[2]) : scheme === "http" ? DEFAULT_PORT : 0;
    if (m[2] && !(port > 0 && port < 65536)) return null;
    return scheme + "://" + host + (port ? ":" + port : "");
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
    var server = opts.server || config.server;
    if (!server) return Promise.reject(ApiError(0, "no_server"));
    var headers = { Accept: opts.accept || "application/json" };
    headers.Authorization = "Bearer " + (opts.credential || config.credential || "new");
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
      if (rotated && config.credential && !opts.credential) {
        config.credential = rotated;
        saveConfig();
      }
      return res;
    });
    return opts.stream ? request : withTimeout(request, opts.timeoutMs || REQUEST_TIMEOUT_MS);
  }

  function request(path, opts) {
    opts = opts || {};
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
            if (unpairedHandler) unpairedHandler();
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

  function pumpImages() {
    while (imagesInFlight < MAX_IMAGE_REQUESTS && imageQueue.length) {
      var job = imageQueue.shift();
      imagesInFlight += 1;
      (function (job) {
        rawFetch(job.path, { accept: "image/*" })
          .then(function (res) {
            if (!res.ok) throw ApiError(res.status, "image");
            return res.blob();
          })
          .then(
            function (blob) {
              var url = URL.createObjectURL(blob);
              imageCache[job.path] = Promise.resolve(url);
              job.resolve(url);
              // The new URL is the newest entry, so it survives this eviction pass even though its
              // caller only sets it as a src once the promise callbacks run.
              remember(job.path, url);
            },
            function () {
              delete imageCache[job.path];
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

  /** Resolves to a blob: URL, or null when the host has no image. Urgent jobs jump the queue. */
  function image(path, urgent) {
    if (!path) return Promise.resolve(null);
    if (imageCache[path]) {
      touch(path);
      return imageCache[path];
    }
    var p = new Promise(function (resolve) {
      var job = { path: path, resolve: resolve };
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
      rawFetch("/api/events", { accept: "text/event-stream", stream: true })
        .then(function (res) {
          if (stopped || id !== attempt) {
            if (res.body && res.body.getReader) cancelReader(res.body.getReader());
            return;
          }
          if (res.status === 401) {
            stopped = true;
            clearTimeout(idleTimer);
            if (unpairedHandler) unpairedHandler();
            return;
          }
          if (!res.ok || !res.body || !res.body.getReader) throw ApiError(res.status, "events");
          retryMs = 2000;
          armIdle(id);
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

  // ---------- Public API ----------

  L.api = {
    normalizeServer: normalizeServer,
    get server() {
      return config.server || null;
    },
    get paired() {
      return Boolean(config.server && config.credential);
    },
    get lastServer() {
      return config.server || config.lastServer || "";
    },
    pref: function (key, fallback) {
      var prefs = config.prefs || {};
      return prefs[key] === undefined ? fallback : prefs[key];
    },
    setPref: function (key, value) {
      config.prefs = config.prefs || {};
      config.prefs[key] = value;
      saveConfig();
    },
    onUnpaired: function (fn) {
      unpairedHandler = fn;
    },
    forget: function () {
      if (config.server) config.lastServer = config.server;
      config.server = null;
      config.credential = null;
      saveConfig();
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
        config.server = server;
        config.credential = out.credential;
        config.lastServer = server;
        saveConfig();
        return out.session;
      });
    },
    session: function () {
      return request("/api/session", { allowUnpaired: true });
    },
    library: function () {
      return request("/api/library");
    },
    movie: function (id) {
      return request("/api/movie/" + encodeURIComponent(id), { timeoutMs: 60000 });
    },
    streamToken: function (id) {
      return request("/api/stream/" + encodeURIComponent(id));
    },
    reportState: function (state) {
      return request("/api/state", { method: "POST", body: state });
    },
    setListed: function (kind, id, on) {
      return request("/api/" + kind, { method: "POST", body: { movieId: id, on: on } });
    },
    saveTracks: function (id, choice) {
      var body = { movieId: id };
      if (choice.audioTrackId !== undefined) body.audioTrackId = choice.audioTrackId;
      if (choice.subtitleTrackId !== undefined) body.subtitleTrackId = choice.subtitleTrackId;
      return request("/api/tracks", { method: "POST", body: body });
    },
    invite: function (cancel) {
      return request("/api/invite", { method: "POST", body: cancel ? { cancel: true } : {} });
    },
    unpair: function () {
      return request("/api/unpair", { method: "POST", body: {} });
    },
    image: image,
    events: openEvents,
    /** Absolute URL of a stream path (/s/:token/...). The token alone authorizes it. */
    streamUrl: function (token, rest) {
      return config.server + "/s/" + token + rest;
    },
    fetchText: function (url) {
      return withTimeout(
        fetch(url, { mode: "cors", credentials: "omit", cache: "no-store" }).then(function (res) {
          if (!res.ok) throw ApiError(res.status, "fetch");
          return res.text();
        }),
        REQUEST_TIMEOUT_MS
      );
    },
  };
})();
