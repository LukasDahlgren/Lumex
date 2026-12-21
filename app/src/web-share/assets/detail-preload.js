/**
 * Bounded JS RAM-only HLS preload for the Web Sharing movie detail page -> Play handoff.
 *
 * After a short dwell on a movie's detail sheet, fetches the exact VOD HLS init segment and
 * media segments starting at the movie's actual resume position into one shared bounded RAM store
 * (80 MiB desktop / 32 MiB mobile). Disabled on constrained/save-data devices, native HLS, and
 * direct-file/original playback.
 *
 * Viewer playback slots are strictly respected: once the preload budget is filled (or a hard
 * duration cap expires, or the detail sheet closes/changes/hides), any viewer stream lease is
 * released immediately via POST /api/playback { token, stop: true } without touching progress.
 * When Play is pressed for the same movie and start position, the downloaded init and matching
 * media segments are handed off with move semantics (zero duplication) to hls.js and the active
 * segment-prefetch controller.
 *
 * Pure ES module with injectable fetch/timers/clock so it can be verified headlessly.
 */

const MIB = 1024 * 1024;

export const DETAIL_PRELOAD_DWELL_MS = 350;
export const DETAIL_PRELOAD_MAX_DURATION_MS = 15_000;
export const DETAIL_PRELOAD_WARM_HOLD_MS = 8_000;
export const DETAIL_PRELOAD_RETRY_COOLDOWN_MS = 15_000;
export const DETAIL_PRELOAD_DESKTOP_BUDGET_BYTES = 80 * MIB;
export const DETAIL_PRELOAD_MOBILE_BUDGET_BYTES = 32 * MIB;

const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HLS_TOKEN_PATH_RE = /^\/s\/[A-Za-z0-9_-]{1,128}(\/hls\/[A-Za-z0-9_-]{1,128}\/.+)$/;
const START_MATCH_TOLERANCE_SEC = 15;

/** Choose the detail-page RAM preload policy for a buffer profile (from detectBufferProfile). */
export function selectDetailPreloadPolicy(bufferProfile, env = {}) {
  const nav = env.navigator !== undefined
    ? env.navigator
    : (typeof navigator !== "undefined" ? navigator : null);

  let saveData = false;
  try {
    saveData = Boolean(nav && nav.connection && nav.connection.saveData);
  } catch {
    saveData = false;
  }

  if (saveData) {
    return Object.freeze({ enabled: false, budgetBytes: 0, profile: "constrained", reason: "save-data" });
  }
  const kind = bufferProfile && bufferProfile.kind;
  if (kind === "constrained") {
    return Object.freeze({ enabled: false, budgetBytes: 0, profile: "constrained", reason: "constrained" });
  }
  if (kind === "mobile") {
    return Object.freeze({ enabled: true, budgetBytes: DETAIL_PRELOAD_MOBILE_BUDGET_BYTES, profile: "mobile", reason: "mobile" });
  }
  return Object.freeze({ enabled: true, budgetBytes: DETAIL_PRELOAD_DESKTOP_BUDGET_BYTES, profile: "desktop", reason: "desktop" });
}

function isSameOriginUrl(url, baseOrigin) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("/") && !url.startsWith("//")) return true;
  if (!baseOrigin) return false;
  try {
    return new URL(url, baseOrigin).origin === baseOrigin;
  } catch {
    return false;
  }
}

/**
 * Token-agnostic canonical key for a same-origin HLS init or media segment URL.
 * Strips `/s/:token` so a segment downloaded before a lease release still matches when Play
 * acquires a fresh stream token for the exact same movie, variant, choice query, and byte range.
 */
export function canonicalHlsKey(url, rangeStart, rangeEnd, baseOrigin = "") {
  if (!isSameOriginUrl(url, baseOrigin)) return null;
  let parsed;
  try {
    parsed = new URL(url, baseOrigin || "https://lumex.local");
  } catch {
    return null;
  }
  const match = HLS_TOKEN_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const hlsRelPath = match[1];
  const params = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (k === "start") continue;
    params.push([k, v]);
  }
  params.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const query = params.length
    ? `?${params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
    : "";
  const rangePart = Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd > rangeStart
    ? `${rangeStart}-${rangeEnd}`
    : "full";
  return `${hlsRelPath}${query}|${rangePart}`;
}

function parseAttrList(raw) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,\s]*))/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1]] = m[3] !== undefined ? m[3] : m[4];
  }
  return attrs;
}

function resolvePlaylistUri(uri, baseUrl, baseOrigin) {
  if (!uri || typeof uri !== "string") return null;
  const trimmed = uri.trim();
  if (!trimmed) return null;
  try {
    const base = new URL(baseUrl, baseOrigin || "https://lumex.local");
    const resolved = new URL(trimmed, base);
    if (baseOrigin && resolved.origin !== baseOrigin) return null;
    if (!baseOrigin && resolved.origin !== base.origin) return null;
    return `${resolved.pathname}${resolved.search}`;
  } catch {
    return null;
  }
}

/**
 * Parse an HLS master playlist and pick the highest-bandwidth variant, matching player.js
 * (which locks the top rung when multiple levels exist).
 */
export function parseMasterPlaylist(text, masterUrl, baseOrigin = "") {
  if (typeof text !== "string" || !text.includes("#EXTM3U")) return null;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let best = null;
  let pendingBandwidth = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-STREAM-INF:".length));
      const bw = Number(attrs.BANDWIDTH);
      pendingBandwidth = Number.isFinite(bw) && bw >= 0 ? bw : 0;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingBandwidth !== null) {
      const uri = resolvePlaylistUri(line, masterUrl, baseOrigin);
      if (uri && (!best || pendingBandwidth >= best.bandwidth)) {
        best = { uri, bandwidth: pendingBandwidth };
      }
      pendingBandwidth = null;
    }
  }
  return best;
}

/**
 * Parse a VOD HLS media playlist into its optional init segment and ordered media segments.
 * Returns null for live/non-VOD playlists.
 */
export function parseMediaPlaylist(text, mediaUrl, baseOrigin = "") {
  if (typeof text !== "string" || !text.includes("#EXTM3U")) return null;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let isVod = false;
  let mediaSequence = 0;
  let initUrl = null;
  const segments = [];
  let pendingDuration = null;
  let timeCursor = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === "#EXT-X-ENDLIST" || line === "#EXT-X-PLAYLIST-TYPE:VOD") {
      isVod = true;
      continue;
    }
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const seq = Number(line.slice("#EXT-X-MEDIA-SEQUENCE:".length).trim());
      if (Number.isInteger(seq) && seq >= 0) mediaSequence = seq;
      continue;
    }
    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttrList(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI) {
        initUrl = resolvePlaylistUri(attrs.URI, mediaUrl, baseOrigin);
      }
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      const rawDur = line.slice("#EXTINF:".length).split(",")[0].trim();
      const dur = Number(rawDur);
      pendingDuration = Number.isFinite(dur) && dur > 0 ? dur : null;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pendingDuration !== null) {
      const url = resolvePlaylistUri(line, mediaUrl, baseOrigin);
      if (url) {
        const sn = mediaSequence + segments.length;
        const start = timeCursor;
        const end = timeCursor + pendingDuration;
        segments.push({ sn, url, start, duration: pendingDuration, end });
      }
      timeCursor += pendingDuration;
      pendingDuration = null;
    }
  }

  if (!isVod || segments.length === 0) return null;
  return { initUrl, segments };
}

/** Index of the segment containing `startSec` (or 0 for fresh starts, last segment near EOF). */
export function findStartSegmentIndex(segments, startSec) {
  if (!Array.isArray(segments) || segments.length === 0) return -1;
  const target = Number.isFinite(startSec) && startSec > 0 ? startSec : 0;
  if (target <= 0) return 0;
  for (let i = 0; i < segments.length; i += 1) {
    if (target < segments[i].end - 0.05) return i;
  }
  return segments.length - 1;
}

function concatChunks(chunks, totalBytes) {
  if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
    return chunks[0].buffer;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

/**
 * Single shared bounded RAM store for one movie's preloaded init and media segments.
 * Move-on-take (`take`) removes an entry the moment it is handed to hls.js or segment-prefetch
 * so bytes are never duplicated across stores.
 */
export function createPreloadStore({
  movieId = "",
  startSec = 0,
  budgetBytes = 0,
} = {}) {
  const maxBytes = Number.isFinite(budgetBytes) && budgetBytes > 0 ? Math.floor(budgetBytes) : 0;
  /** @type {Map<string, { key: string, isInit: boolean, sn: number, start: number, end: number, data: ArrayBuffer, byteLength: number, responseUrl: string, status: number, ttfbMs: number, loadMs: number }>} */
  const entries = new Map();
  let cachedBytes = 0;
  let minMediaStart = Infinity;
  let maxMediaEnd = -Infinity;
  let inFlight = null;

  function recomputeWindow() {
    minMediaStart = Infinity;
    maxMediaEnd = -Infinity;
    for (const entry of entries.values()) {
      if (entry.isInit) continue;
      if (entry.start < minMediaStart) minMediaStart = entry.start;
      if (entry.end > maxMediaEnd) maxMediaEnd = entry.end;
    }
  }

  function put(entry) {
    if (!entry || !entry.key || !isPayload(entry.data)) return false;
    const existing = entries.get(entry.key);
    const prevBytes = existing ? existing.byteLength : 0;
    const nextBytes = cachedBytes - prevBytes + entry.data.byteLength;
    if (nextBytes > maxBytes) return false;
    const record = {
      key: entry.key,
      isInit: Boolean(entry.isInit),
      sn: Number.isInteger(entry.sn) ? entry.sn : -1,
      start: Number.isFinite(entry.start) ? entry.start : 0,
      end: Number.isFinite(entry.end) ? entry.end : 0,
      data: entry.data,
      byteLength: entry.data.byteLength,
      responseUrl: entry.responseUrl || "",
      status: Number(entry.status) || 200,
      ttfbMs: Number.isFinite(entry.ttfbMs) ? entry.ttfbMs : 0,
      loadMs: Number.isFinite(entry.loadMs) && entry.loadMs > 0 ? entry.loadMs : 1,
    };
    entries.set(record.key, record);
    cachedBytes = nextBytes;
    if (!record.isInit) {
      if (record.start < minMediaStart) minMediaStart = record.start;
      if (record.end > maxMediaEnd) maxMediaEnd = record.end;
    }
    return true;
  }

  /** Move one entry out of the store (zero duplication). */
  function take(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    entries.delete(key);
    cachedBytes = Math.max(0, cachedBytes - entry.byteLength);
    if (!entry.isInit) recomputeWindow();
    return entry;
  }

  function setInFlight(descriptor) {
    inFlight = descriptor || null;
  }

  function clearInFlight(descriptor = null) {
    if (!inFlight) return;
    if (descriptor && inFlight !== descriptor) return;
    inFlight = null;
  }

  function abortInFlight(reason = "clear") {
    const current = inFlight;
    if (!current) return;
    inFlight = null;
    current.abortReason = reason;
    try {
      current.abortController?.abort();
    } catch {
      // Ignore abort errors
    }
  }

  /** Return a cached hit (moved out) or join an in-flight download for the exact same key. */
  function takeOrJoin(key) {
    const hit = take(key);
    if (hit) return { kind: "hit", entry: hit };
    if (inFlight && inFlight.key === key && !inFlight.claimed) {
      inFlight.claimed = true;
      return { kind: "inflight", descriptor: inFlight };
    }
    return null;
  }

  function coversTime(timeSec) {
    if (!Number.isFinite(timeSec)) return false;
    if (Number.isFinite(minMediaStart) && Number.isFinite(maxMediaEnd)) {
      return timeSec >= minMediaStart - 1 && timeSec <= maxMediaEnd + 1;
    }
    return Math.abs(timeSec - startSec) <= START_MATCH_TOLERANCE_SEC;
  }

  function clear(reason = "clear") {
    abortInFlight(reason);
    entries.clear();
    cachedBytes = 0;
    minMediaStart = Infinity;
    maxMediaEnd = -Infinity;
  }

  return {
    movieId,
    startSec,
    budgetBytes: maxBytes,
    put,
    take,
    takeOrJoin,
    has: (key) => entries.has(key),
    setInFlight,
    clearInFlight,
    abortInFlight,
    coversTime,
    clear,
    get cachedBytes() { return cachedBytes; },
    get size() { return entries.size; },
    get inFlight() { return inFlight; },
    get hasData() { return entries.size > 0 || Boolean(inFlight); },
    getDiagnostics() {
      return {
        movieId,
        startSec,
        budgetBytes: maxBytes,
        cachedBytes,
        entries: entries.size,
        hasInFlight: Boolean(inFlight),
      };
    },
  };
}

// The parent page and player iframe have different ArrayBuffer constructors.
function isPayload(data) {
  return data?.byteLength > 0 && Object.prototype.toString.call(data) === "[object ArrayBuffer]";
}

function playerBuffer(data) {
  return data instanceof ArrayBuffer ? data : structuredClone(data, { transfer: [data] });
}

function createLoadStats() {
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

/**
 * Create the player-side handoff adapter backed by one shared `PreloadStore`.
 *
 * - `createBaseLoaderClass(DefaultLoader)`: wraps hls.js's base fragment loader so `init.mp4`
 *   and matching media segments at startup are served directly from `store` (and moved out,
 *   zero duplication), or coalesced if still in flight from the detail page.
 * - `wrapFetch(baseFetch)`: wraps `fetch` for `segment-prefetch.js` so any remaining preloaded
 *   segments ahead of MSE move cleanly into `segment-prefetch`'s 256/64 MiB cache with zero
 *   network request and zero RAM duplication.
 */
export function createPreloadHandoff(store, {
  baseOrigin = typeof window !== "undefined" && window.location ? window.location.origin : "",
  nowFn = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
} = {}) {
  const counters = {
    initHits: 0,
    mediaHits: 0,
    coalesced: 0,
    prefetchMoves: 0,
    misses: 0,
  };

  function createBaseLoaderClass(defaultBaseLoader = null) {
    return class PreloadHandoffLoader {
      constructor(config) {
        const BaseLoader = (config && config.loader) || defaultBaseLoader;
        this.baseLoader = BaseLoader ? new BaseLoader(config) : null;
        this.stats = this.baseLoader ? this.baseLoader.stats : createLoadStats();
        this.context = null;
        this.config = null;
        this.callbacks = null;
        this.mode = "idle";
        this._joined = null;
      }

      _delegate(context, loaderConfig, callbacks) {
        this.mode = "base";
        if (!this.baseLoader) {
          if (callbacks && callbacks.onError) {
            callbacks.onError({ code: 0, text: "No base loader configured" }, context, null, this.stats);
          }
          return;
        }
        this.baseLoader.load(context, loaderConfig, callbacks);
      }

      _deliverEntry(entry, context) {
        const now = nowFn();
        const loadMs = Math.max(1, entry.loadMs);
        const ttfbMs = Math.max(0, Math.min(loadMs, entry.ttfbMs));
        // Keep loading.end anchored to the player iframe's clock so appendMs stays exact,
        // without clamping start to 0 when the iframe is younger than entry.loadMs.
        const start = now - loadMs;
        this.stats.aborted = false;
        this.stats.loaded = entry.byteLength;
        this.stats.total = entry.byteLength;
        this.stats.chunkCount = 1;
        this.stats.loading.start = start;
        this.stats.loading.first = start + ttfbMs;
        this.stats.loading.end = now;
        this.callbacks.onSuccess(
          { url: context.url, data: playerBuffer(entry.data), code: entry.status || 200 },
          this.stats,
          context,
          null,
        );
      }

      load(context, loaderConfig, callbacks) {
        this.context = context;
        this.config = loaderConfig;
        this.callbacks = callbacks;

        const isFragment = store &&
          context &&
          context.responseType === "arraybuffer" &&
          !context.part &&
          (context.type === "media-fragment" || (context.frag && context.frag.sn === "initSegment"));

        if (!isFragment) {
          this._delegate(context, loaderConfig, callbacks);
          return;
        }

        const key = canonicalHlsKey(context.url, context.rangeStart, context.rangeEnd, baseOrigin);
        if (!key) {
          this._delegate(context, loaderConfig, callbacks);
          return;
        }

        const match = store.takeOrJoin(key);
        if (match && match.kind === "hit") {
          if (match.entry.isInit || (context.frag && context.frag.sn === "initSegment")) {
            counters.initHits += 1;
          } else {
            counters.mediaHits += 1;
          }
          this.mode = "hit";
          Promise.resolve().then(() => {
            if (this.mode !== "hit" || !this.callbacks) return;
            this.mode = "done";
            this._deliverEntry(match.entry, context);
          });
          return;
        }

        if (match && match.kind === "inflight") {
          counters.coalesced += 1;
          this.mode = "coalesced";
          this._joined = match.descriptor;
          match.descriptor.promise.then((entry) => {
            if (this.mode !== "coalesced" || !this.callbacks) return;
            this._joined = null;
            if (entry && isPayload(entry.data)) {
              this.mode = "done";
              this._deliverEntry(entry, context);
            } else {
              this._delegate(context, loaderConfig, this.callbacks);
            }
          }, () => {
            if (this.mode !== "coalesced" || !this.callbacks) return;
            this._joined = null;
            this._delegate(context, loaderConfig, this.callbacks);
          });
          return;
        }

        counters.misses += 1;
        this._delegate(context, loaderConfig, callbacks);
      }

      abort() {
        if (this.mode === "base") {
          if (this.baseLoader) this.baseLoader.abort();
          return;
        }
        if (this.mode === "hit" || this.mode === "coalesced") {
          const prev = this.mode;
          this.mode = "aborted";
          if (prev === "coalesced" && this._joined) {
            this._joined.abortReason = "demand-abort";
            try { this._joined.abortController?.abort(); } catch { /* ignore */ }
            this._joined = null;
          }
          if (this.stats) this.stats.aborted = true;
          if (this.callbacks && this.callbacks.onAbort) {
            this.callbacks.onAbort(this.stats, this.context, null);
          }
        }
      }

      destroy() {
        if (this.mode === "coalesced" && this._joined) {
          this._joined.abortReason = "destroy";
          try { this._joined.abortController?.abort(); } catch { /* ignore */ }
          this._joined = null;
        }
        this.mode = "destroyed";
        if (this.baseLoader) {
          try { this.baseLoader.destroy(); } catch { /* ignore */ }
          this.baseLoader = null;
        }
        this.callbacks = null;
        this.context = null;
        this.config = null;
        this.stats = null;
      }

      getCacheAge() {
        if (this.mode === "base" && this.baseLoader && typeof this.baseLoader.getCacheAge === "function") {
          return this.baseLoader.getCacheAge();
        }
        return null;
      }

      getResponseHeader(name) {
        if (this.mode === "base" && this.baseLoader && typeof this.baseLoader.getResponseHeader === "function") {
          return this.baseLoader.getResponseHeader(name);
        }
        return null;
      }
    };
  }

  /**
   * Wrap `fetch` for `segment-prefetch.js`: if the requested segment is still sitting in `store`,
   * move it out of `store` and return a synthetic Response (zero network request, zero duplication).
   */
  function wrapFetch(baseFetch) {
    return async function handoffFetch(url, init) {
      if (store && store.size > 0) {
        let rangeStart;
        let rangeEnd;
        const rawRange = init && init.headers && (init.headers.Range || init.headers.range);
        if (typeof rawRange === "string") {
          const m = /^bytes=(\d+)-(\d+)$/.exec(rawRange.trim());
          if (m) {
            rangeStart = Number(m[1]);
            rangeEnd = Number(m[2]) + 1;
          }
        }
        const key = canonicalHlsKey(String(url || ""), rangeStart, rangeEnd, baseOrigin);
        if (key) {
          const entry = store.take(key);
          if (entry) {
            counters.prefetchMoves += 1;
            const len = String(entry.byteLength);
            return {
              ok: true,
              status: entry.status || 200,
              url: String(url || entry.responseUrl || ""),
              headers: {
                get(name) {
                  return String(name || "").toLowerCase() === "content-length" ? len : null;
                },
              },
              arrayBuffer: async () => playerBuffer(entry.data),
            };
          }
        }
      }
      return baseFetch(url, init);
    };
  }

  return {
    store,
    createBaseLoaderClass,
    wrapFetch,
    clear: (reason = "clear") => store && store.clear(reason),
    getDiagnostics: () => ({
      ...counters,
      ...(store ? store.getDiagnostics() : { cachedBytes: 0, entries: 0, hasInFlight: false }),
    }),
  };
}

/**
 * Detail-page HLS preloader controller for app.js.
 *
 * Manages dwell timing, single-movie bounded RAM allocation (80 MiB desktop / 32 MiB mobile),
 * viewer stream-slot acquisition & immediate release once full/expired/cancelled, and clean
 * handoff to Play.
 */
export function createDetailPreloader({
  getBufferProfile,
  capabilities,
  hidden = () => false,
  resolvePlan,
  acquireToken,
  releaseToken = null,
  fetchFn = typeof fetch === "function" ? (...args) => fetch(...args) : null,
  onAuthLost = null,
  baseOrigin = typeof window !== "undefined" && window.location ? window.location.origin : "",
  env = {},
  nowFn = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  dwellMs = DETAIL_PRELOAD_DWELL_MS,
  maxDurationMs = DETAIL_PRELOAD_MAX_DURATION_MS,
  warmHoldMs = DETAIL_PRELOAD_WARM_HOLD_MS,
  retryCooldownMs = DETAIL_PRELOAD_RETRY_COOLDOWN_MS,
} = {}) {
  if (typeof resolvePlan !== "function" || typeof acquireToken !== "function") {
    throw new TypeError("createDetailPreloader needs resolvePlan and acquireToken");
  }

  let seq = 0;
  let dwellTimer = null;
  let maxDurationTimer = null;
  let cooldownUntil = 0;
  let active = null; // { seq, movieId, startSec, isBrowser, store, liveToken, abortController, stopped }

  function clearDwellTimer() {
    if (dwellTimer !== null) {
      clearTimer(dwellTimer);
      dwellTimer = null;
    }
  }

  function clearMaxDurationTimer() {
    if (maxDurationTimer !== null) {
      clearTimer(maxDurationTimer);
      maxDurationTimer = null;
    }
  }

  function releaseLiveToken(run) {
    if (!run || !run.liveToken) return;
    const token = run.liveToken;
    run.liveToken = null;
    if (run.isBrowser && typeof releaseToken === "function") {
      try {
        Promise.resolve(releaseToken(token)).catch(() => {});
      } catch {
        // Best-effort release
      }
    }
  }

  function stopFetching(run, reason = "stop") {
    if (!run || run.stopped) return;
    run.stopped = true;
    clearMaxDurationTimer();
    try {
      run.abortController?.abort();
    } catch {
      // Ignore abort errors
    }
    run.store.abortInFlight(reason);
    releaseLiveToken(run);
  }

  function clearActive(reason = "clear") {
    seq += 1;
    clearDwellTimer();
    clearMaxDurationTimer();
    if (!active) return;
    const prev = active;
    active = null;
    stopFetching(prev, reason);
    prev.store.clear(reason);
  }

  function currentPolicy() {
    const profile = typeof getBufferProfile === "function" ? getBufferProfile() : null;
    return selectDetailPreloadPolicy(profile, env);
  }

  function isEligibleItem(item) {
    if (typeof fetchFn !== "function") return false;
    const caps = typeof capabilities === "function" ? capabilities() : capabilities;
    if (!caps?.isBrowser || !caps.authenticated || !caps.canPlay) return false;
    if (!item || item.playable !== true || typeof item.id !== "string" || !MOVIE_ID_RE.test(item.id)) return false;
    const policy = currentPolicy();
    return policy.enabled && policy.budgetBytes > 0;
  }

  async function readBoundedArrayBuffer(res, remainingBytes, abortController, stateObj) {
    const contentLength = Number(res.headers && typeof res.headers.get === "function" ? res.headers.get("content-length") : 0);
    if (Number.isFinite(contentLength) && contentLength > 0) {
      stateObj.reservedBytes = Math.max(stateObj.reservedBytes, contentLength);
      if (contentLength > remainingBytes) {
        try { abortController.abort(); } catch { /* ignore */ }
        return { kind: "over-budget" };
      }
    }

    let data;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (stateObj.abortReason) return { kind: "aborted" };
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const u8 = value instanceof Uint8Array ? value : new Uint8Array(value);
        received += u8.byteLength;
        stateObj.reservedBytes = Math.max(stateObj.reservedBytes, received);
        if (received > remainingBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          try { abortController.abort(); } catch { /* ignore */ }
          return { kind: "over-budget" };
        }
        chunks.push(u8);
      }
      data = concatChunks(chunks, received);
    } else {
      data = await res.arrayBuffer();
      if (!(data instanceof ArrayBuffer) && ArrayBuffer.isView(data)) {
        data = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      }
      if (data instanceof ArrayBuffer && data.byteLength > remainingBytes) {
        return { kind: "over-budget" };
      }
    }

    if (!(data instanceof ArrayBuffer) || data.byteLength <= 0) return { kind: "empty" };
    if (contentLength > 0 && data.byteLength !== contentLength) return { kind: "truncated" };
    return { kind: "ok", data };
  }

  async function fetchSegment(run, { url, isInit, sn, start, end }) {
    const key = canonicalHlsKey(url, undefined, undefined, baseOrigin);
    if (!key) return "skip";
    if (run.store.has(key)) return "ok";
    const remainingBytes = run.store.budgetBytes - run.store.cachedBytes;
    if (remainingBytes <= 0) return "budget-full";

    const segAbort = typeof AbortController === "function"
      ? new AbortController()
      : { signal: undefined, abort() {} };
    const startedAt = nowFn();
    const descriptor = {
      key,
      abortController: segAbort,
      abortReason: null,
      claimed: false,
      reservedBytes: 0,
      promise: null,
    };

    const runPromise = (async () => {
      try {
        const res = await fetchFn(url, {
          credentials: "same-origin",
          cache: "no-store",
          priority: "low",
          signal: segAbort.signal,
        });
        const firstByteAt = nowFn();
        if (!res || !res.ok) {
          const status = Number(res && res.status) || 0;
          if (status === 401 && typeof onAuthLost === "function") onAuthLost({ status: 401, code: "unauthenticated" });
          if (status === 429 || status === 503) cooldownUntil = nowFn() + retryCooldownMs;
          return { outcome: "error", status };
        }
        const read = await readBoundedArrayBuffer(res, run.store.budgetBytes - run.store.cachedBytes, segAbort, descriptor);
        const finishedAt = nowFn();
        if (read.kind !== "ok") {
          return { outcome: read.kind === "over-budget" ? "budget-full" : "aborted" };
        }
        const loadMs = Math.max(1, finishedAt - startedAt);
        const ttfbMs = Math.max(0, Math.min(loadMs, firstByteAt - startedAt));
        const entry = {
          key,
          isInit,
          sn,
          start,
          end,
          data: read.data,
          byteLength: read.data.byteLength,
          responseUrl: res.url || url,
          status: Number(res.status) || 200,
          ttfbMs,
          loadMs,
        };
        if (descriptor.claimed) {
          // Handed off directly to hls.js demand while in flight: do not also store in RAM.
          return { outcome: "claimed", entry };
        }
        if ((run.stopped && !run.handedOff) || (!run.handedOff && active !== run)) return { outcome: "aborted" };
        if (!run.store.put(entry)) return { outcome: "budget-full" };
        return { outcome: "ok", entry };
      } catch {
        return { outcome: "aborted" };
      } finally {
        run.store.clearInFlight(descriptor);
      }
    })();

    descriptor.promise = runPromise.then((res) => (res && res.entry ? res.entry : null));
    run.store.setInFlight(descriptor);
    const result = await runPromise;
    return result.outcome;
  }

  /**
   * Warm-only request (native HLS): wait for the host to start answering, then drop the body. The
   * host keeps producing into its session buffer, so Safari's own request for it is served from
   * host RAM after the handoff. Returns false on any error.
   */
  async function warmRequest(run, url) {
    if (!url || !isSameOriginUrl(url, baseOrigin)) return false;
    const reqAbort = typeof AbortController === "function"
      ? new AbortController()
      : { signal: undefined, abort() {} };
    const onRunAbort = () => { try { reqAbort.abort(); } catch { /* ignore */ } };
    run.abortController?.signal?.addEventListener?.("abort", onRunAbort, { once: true });
    try {
      const res = await fetchFn(url, {
        credentials: "same-origin",
        cache: "no-store",
        priority: "low",
        signal: reqAbort.signal,
      });
      if (!res || !res.ok) {
        const status = Number(res && res.status) || 0;
        if (status === 401 && typeof onAuthLost === "function") onAuthLost({ status: 401, code: "unauthenticated" });
        if (status === 429 || status === 503) cooldownUntil = nowFn() + retryCooldownMs;
        return false;
      }
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return !run.stopped && active === run;
    } catch {
      return false;
    } finally {
      run.abortController?.signal?.removeEventListener?.("abort", onRunAbort);
      try { reqAbort.abort(); } catch { /* ignore */ }
    }
  }

  async function executePreload(item, isOpen, runSeq) {
    if (runSeq !== seq || hidden() || (isOpen && !isOpen()) || !isEligibleItem(item)) return;
    if (nowFn() < cooldownUntil) return;

    const caps = typeof capabilities === "function" ? capabilities() : capabilities;
    const isBrowser = Boolean(caps && caps.isBrowser);
    const policy = currentPolicy();
    if (!policy.enabled || policy.budgetBytes <= 0) return;

    let plan;
    try {
      plan = await resolvePlan(item);
    } catch (err) {
      if (err && err.status === 401 && typeof onAuthLost === "function") onAuthLost(err);
      return;
    }
    if (!plan || !plan.eligible || typeof plan.masterUrlForToken !== "function") return;
    if (runSeq !== seq || hidden() || (isOpen && !isOpen())) return;

    const startSec = Number.isFinite(plan.startSec) && plan.startSec > 0 ? Math.floor(plan.startSec) : 0;
    const abortController = typeof AbortController === "function"
      ? new AbortController()
      : { signal: undefined, abort() {} };
    const store = createPreloadStore({
      movieId: item.id,
      startSec,
      budgetBytes: policy.budgetBytes,
    });
    const run = {
      seq: runSeq,
      movieId: item.id,
      startSec,
      isBrowser,
      store,
      liveToken: null,
      abortController,
      stopped: false,
      warmOnly: Boolean(plan.warmOnly),
      warmed: false,
      startedAt: nowFn(),
    };
    active = run;

    let token = null;
    try {
      const answer = await acquireToken(item.id);
      token = answer && typeof answer.token === "string" ? answer.token : null;
    } catch (err) {
      if (err && err.status === 401 && typeof onAuthLost === "function") onAuthLost(err);
      if (err && (err.status === 429 || err.status === 503)) cooldownUntil = nowFn() + retryCooldownMs;
      if (active === run) active = null;
      return;
    }

    if (!token || runSeq !== seq || active !== run || run.stopped || hidden() || (isOpen && !isOpen())) {
      if (token && isBrowser && typeof releaseToken === "function") {
        Promise.resolve(releaseToken(token)).catch(() => {});
      }
      if (active === run) {
        active = null;
        run.store.clear("cancelled");
      }
      return;
    }

    run.liveToken = token;
    const tokenAcquiredAt = nowFn();
    let preloadCompletedCleanly = false;

    // Hard cap on how long detail preload may hold a playback slot.
    if (maxDurationMs > 0) {
      maxDurationTimer = setTimer(() => {
        maxDurationTimer = null;
        if (active === run && !run.stopped) {
          stopFetching(run, "max-duration");
        }
      }, maxDurationMs);
    }

    try {
      const masterUrl = plan.masterUrlForToken(token);
      if (!masterUrl || !isSameOriginUrl(masterUrl, baseOrigin)) return;

      const masterRes = await fetchFn(masterUrl, {
        credentials: "same-origin",
        cache: "no-store",
        priority: "low",
        signal: abortController.signal,
      });
      if (run.stopped || active !== run) return;
      if (!masterRes || !masterRes.ok) {
        const status = Number(masterRes && masterRes.status) || 0;
        if (status === 401 && typeof onAuthLost === "function") onAuthLost({ status: 401, code: "unauthenticated" });
        if (status === 429 || status === 503) cooldownUntil = nowFn() + retryCooldownMs;
        return;
      }
      const masterText = await masterRes.text();
      if (run.stopped || active !== run) return;

      const variant = parseMasterPlaylist(masterText, masterUrl, baseOrigin);
      if (!variant || !variant.uri) return;

      const mediaRes = await fetchFn(variant.uri, {
        credentials: "same-origin",
        cache: "no-store",
        priority: "low",
        signal: abortController.signal,
      });
      if (run.stopped || active !== run) return;
      if (!mediaRes || !mediaRes.ok) {
        const status = Number(mediaRes && mediaRes.status) || 0;
        if (status === 401 && typeof onAuthLost === "function") onAuthLost({ status: 401, code: "unauthenticated" });
        if (status === 429 || status === 503) cooldownUntil = nowFn() + retryCooldownMs;
        return;
      }
      const mediaText = await mediaRes.text();
      if (run.stopped || active !== run) return;

      const media = parseMediaPlaylist(mediaText, variant.uri, baseOrigin);
      if (!media || !media.segments.length) return;

      if (plan.warmOnly) {
        const startIdx = findStartSegmentIndex(media.segments, startSec);
        if (startIdx < 0) return;
        for (const url of [media.initUrl, media.segments[startIdx].url]) {
          if (url && !(await warmRequest(run, url))) return;
        }
        run.warmed = true;
        if (!run.stopped && active === run && !hidden() && (!isOpen || isOpen())) preloadCompletedCleanly = true;
        return;
      }

      if (media.initUrl) {
        const initOutcome = await fetchSegment(run, {
          url: media.initUrl,
          isInit: true,
          sn: -1,
          start: 0,
          end: 0,
        });
        if (initOutcome !== "ok" || run.stopped || active !== run) return;
      }

      const startIdx = findStartSegmentIndex(media.segments, startSec);
      if (startIdx < 0) return;

      let lastMediaSegmentBytes = 0;
      let stoppedCleanly = true;
      for (let i = startIdx; i < media.segments.length; i += 1) {
        if (run.stopped || active !== run) {
          stoppedCleanly = false;
          break;
        }
        const remainingBytes = run.store.budgetBytes - run.store.cachedBytes;
        // Skip starting a segment that clearly won't fit, avoiding a wasted mid-stream abort.
        if (lastMediaSegmentBytes > 0 && remainingBytes < Math.floor(lastMediaSegmentBytes * 0.85)) {
          break;
        }
        const seg = media.segments[i];
        const beforeBytes = run.store.cachedBytes;
        const outcome = await fetchSegment(run, {
          url: seg.url,
          isInit: false,
          sn: seg.sn,
          start: seg.start,
          end: seg.end,
        });
        if (outcome === "ok") {
          const added = run.store.cachedBytes - beforeBytes;
          if (added > 0) lastMediaSegmentBytes = added;
          continue;
        }
        if (outcome !== "budget-full") stoppedCleanly = false;
        break;
      }
      if (stoppedCleanly && run.store.hasData && !run.stopped && active === run && !hidden() && (!isOpen || isOpen())) {
        preloadCompletedCleanly = true;
      }
    } catch {
      // Aborted or network error: fall through to release the stream slot cleanly.
    } finally {
      // On clean fill/EOF, keep the warm host HLS session alive briefly (bounded by warmHoldMs
      // and the hard maxDurationMs cap) so pressing Play shortly after skips a cold FFmpeg
      // restart on the next segment. Errors, closes, tab hides, or timer expiry release immediately.
      if (active === run) {
        // A cancelled request can finish after the next movie has acquired a slot.
        if (preloadCompletedCleanly && run.liveToken && warmHoldMs > 0 && !run.stopped && !hidden() && (!isOpen || isOpen())) {
          const elapsedMs = Math.max(0, nowFn() - tokenAcquiredAt);
          const remainingCapMs = maxDurationMs > 0 ? Math.max(0, maxDurationMs - elapsedMs) : warmHoldMs;
          const holdMs = Math.min(warmHoldMs, remainingCapMs);
          if (holdMs > 0) {
            clearMaxDurationTimer();
            maxDurationTimer = setTimer(() => {
              maxDurationTimer = null;
              if (active === run && !run.stopped) {
                stopFetching(run, "warm-hold-expired");
              }
            }, holdMs);
            return;
          }
        }
        clearMaxDurationTimer();
        run.stopped = true;
        releaseLiveToken(run);
      }
    }
  }

  return {
    /** Detail sheet opened (or stayed open) for `item`. */
    detailOpened(item, isOpen) {
      clearDwellTimer();
      if (!isEligibleItem(item)) {
        clearActive("ineligible");
        return;
      }
      if (active && active.movieId === item.id) {
        // Already preloaded or preloading this movie (e.g. sheet re-rendered).
        return;
      }
      clearActive("movie-change");
      const runSeq = seq;
      dwellTimer = setTimer(() => {
        dwellTimer = null;
        void executePreload(item, isOpen, runSeq);
      }, dwellMs);
    },

    /** Detail sheet closed: cancel pending preload, release any live slot, and free RAM. */
    detailClosed() {
      clearActive("detail-closed");
    },

    /** Tab hidden: stop holding any slot or firing a stale dwell. */
    paused() {
      clearDwellTimer();
      if (active && !active.stopped) {
        stopFetching(active, "hidden");
      }
    },

    /**
     * Claim the shared RAM store (and any still-live stream token) when Play is pressed.
     * Clears and returns null if the movie or start position does not match.
     */
    claimForPlay(movieId, startSec = 0) {
      // Invalidate pending capability checks even before a store has been allocated.
      seq += 1;
      clearDwellTimer();
      clearMaxDurationTimer();
      if (!active) return null;
      const run = active;
      active = null;

      const targetStart = Number.isFinite(startSec) && startSec > 0 ? Math.floor(startSec) : 0;
      const startMatches = Math.abs(targetStart - run.startSec) <= START_MATCH_TOLERANCE_SEC ||
        run.store.coversTime(targetStart);

      if (run.movieId !== movieId || !startMatches || !run.store.hasData) {
        stopFetching(run, "play-mismatch");
        run.store.clear("play-mismatch");
        return null;
      }

      // Stop scheduling further detail-only segments, but keep any already-downloaded entries,
      // any single in-flight segment (for coalescing), and any still-live stream token!
      run.handedOff = true;
      run.stopped = true;
      const handedToken = run.liveToken || null;
      run.liveToken = null;
      let consumed = false;

      return {
        movieId: run.movieId,
        startSec: run.startSec,
        streamToken: handedToken,
        store: run.store,
        markConsumed() {
          consumed = true;
        },
        releaseOrClear() {
          if (consumed) return;
          consumed = true;
          run.store.clear("unclaimed");
          if (handedToken && run.isBrowser && typeof releaseToken === "function") {
            Promise.resolve(releaseToken(handedToken)).catch(() => {});
          }
        },
      };
    },

    /** Clear everything (logout, expiry, unpair, teardown). */
    clear(reason = "clear") {
      clearActive(reason);
    },

    get activeMovieId() {
      return active ? active.movieId : "";
    },

    /** performance.now() when the active run started, or 0 (for re-arming a stale background warm). */
    get activeStartedAt() {
      return active ? active.startedAt : 0;
    },

    getDiagnostics() {
      return active ? { ...active.store.getDiagnostics(), warmOnly: active.warmOnly, warmed: active.warmed } : null;
    },
  };
}
