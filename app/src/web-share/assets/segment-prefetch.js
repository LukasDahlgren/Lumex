/**
 * Bounded JS RAM-only HLS segment prefetch for Lumex Web Sharing.
 *
 * Sits behind hls.js's MSE SourceBuffer via a custom `fLoader` wrapper without changing MSE
 * budgets, playback startup, native HLS, or direct playback. Fetches at most one sequential
 * low-priority next VOD fragment at a time once playback has a healthy MSE buffer, coalesces
 * in-flight prefetches when hls.js catches up, preserves loader cancellation/stats without
 * inflating ABR estimates, preserves useful matching RAM entries and in-flight requests across
 * nearby seeks, and cleans up on distant seeks, level/track changes, pause, errors, and
 * teardown.
 *
 * Pure ES module with injectable clock/fetch/timers so it can be verified headlessly.
 */

const MIB = 1024 * 1024;

export const DESKTOP_PREFETCH_BUDGET_BYTES = 256 * MIB;
export const MOBILE_PREFETCH_BUDGET_BYTES = 64 * MIB;

// Wait until playback has a healthy MSE buffer before starting low-priority RAM prefetch.
// Scaled down automatically when a high-bitrate stream caps hls.js maxBufferLength below this.
export const DEFAULT_MIN_BUFFER_AHEAD_SEC = 8;
const MIN_SCALED_BUFFER_AHEAD_SEC = 3;
const DEFAULT_ESTIMATED_SEGMENT_BYTES = 2 * MIB;
const MAX_CONSECUTIVE_ERRORS = 3;
const BASE_ERROR_BACKOFF_MS = 5000;
const BASE_RATE_LIMIT_BACKOFF_MS = 15000;
const MAX_BACKOFF_MS = 60000;
const HAVE_CURRENT_DATA = 2;
const SEEK_TOLERANCE_SEC = 0.5;
const CONTIGUITY_GAP_SEC = 1.0;

/** Choose the JS RAM prefetch policy for a buffer profile (from detectBufferProfile). */
export function selectPrefetchPolicy(bufferProfile, env = {}) {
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
    return Object.freeze({ enabled: true, budgetBytes: MOBILE_PREFETCH_BUDGET_BYTES, profile: "mobile", reason: "mobile" });
  }
  return Object.freeze({ enabled: true, budgetBytes: DESKTOP_PREFETCH_BUDGET_BYTES, profile: "desktop", reason: "desktop" });
}

/** Stable cache key for a fragment URL and optional exclusive byte range. */
export function makeFragmentKey(url, rangeStart, rangeEnd) {
  const cleanUrl = String(url || "");
  if (Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd > rangeStart) {
    return `${cleanUrl}|${rangeStart}-${rangeEnd}`;
  }
  return `${cleanUrl}|full`;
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

function isSameOriginUrl(url, baseOrigin) {
  if (!url || typeof url !== "string") return false;
  if (url.startsWith("/") && !url.startsWith("//")) return true;
  if (!baseOrigin) return true;
  try {
    const parsed = new URL(url, baseOrigin);
    return parsed.origin === baseOrigin;
  } catch {
    return false;
  }
}

function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== "function") return 0;
  const raw = headers.get("retry-after");
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_BACKOFF_MS, Math.ceil(seconds) * 1000);
  }
  return 0;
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

function bufferedRangeAt(video, timeSec) {
  const ranges = video && video.buffered;
  if (!ranges || !ranges.length || !Number.isFinite(timeSec)) return null;
  for (let i = 0; i < ranges.length; i += 1) {
    const start = ranges.start(i);
    const end = ranges.end(i);
    if (timeSec >= start - SEEK_TOLERANCE_SEC && timeSec <= end + SEEK_TOLERANCE_SEC) {
      return { start, end };
    }
  }
  return null;
}

function bufferEndAtPlayhead(video) {
  const t = Number.isFinite(video && video.currentTime) ? video.currentTime : 0;
  const ranges = video && video.buffered;
  if (!ranges || !ranges.length) return t;
  for (let i = 0; i < ranges.length; i += 1) {
    if (t >= ranges.start(i) - 0.25 && t <= ranges.end(i)) {
      return Math.max(t, ranges.end(i));
    }
  }
  return t;
}

/**
 * Create a per-hls.js-instance RAM segment prefetch controller.
 *
 * Call `controller.createFragmentLoaderClass()` to obtain the `fLoader` class to pass in
 * `new Hls({ fLoader })`, then call `controller.attach(hls, Hls)` once the instance is created.
 * Call `controller.destroy()` during teardown.
 */
export function createSegmentPrefetchController({
  video,
  bufferProfile,
  env = {},
  fallbackBitrateBps = () => 0,
  minBufferAheadSec = DEFAULT_MIN_BUFFER_AHEAD_SEC,
  fetchFn = typeof fetch === "function" ? (...args) => fetch(...args) : null,
  nowFn = () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  setTimeoutFn = (fn, ms) => (typeof window !== "undefined" ? window.setTimeout(fn, ms) : setTimeout(fn, ms)),
  clearTimeoutFn = (id) => (typeof window !== "undefined" ? window.clearTimeout(id) : clearTimeout(id)),
  baseOrigin = typeof window !== "undefined" && window.location ? window.location.origin : "",
} = {}) {
  const policy = selectPrefetchPolicy(bufferProfile, env);
  const enabled = policy.enabled && typeof fetchFn === "function";
  const budgetBytes = enabled ? policy.budgetBytes : 0;

  /** @type {Map<string, { key: string, sn: number, level: number, start: number, end: number, data: ArrayBuffer, byteLength: number, responseUrl: string, status: number, ttfbMs: number, loadMs: number }>} */
  const cache = new Map();
  let cachedBytes = 0;

  let hlsRef = null;
  let detachHls = null;
  let detachVideo = null;
  let destroyed = false;
  let paused = false;
  let seeking = false;
  let epoch = 0;

  let activeLevel = -1;
  /** @type {Map<number, any>} */
  const levelDetailsByLevel = new Map();
  let highestDemandedSn = -1;
  // Don't repeatedly download a large VBR segment on every timeupdate while RAM is full.
  let blockedSegment = null;
  let activeDemandLoads = 0;
  let lastObservedSegmentBytes = 0;

  let inFlight = null;
  let scheduleTimer = null;
  let backoffUntil = 0;
  let consecutiveErrors = 0;
  let disabledReason = enabled ? null : policy.reason;

  const counters = {
    prefetched: 0,
    hits: 0,
    hitBytes: 0,
    coalesced: 0,
    misses: 0,
    aborted: 0,
    errors: 0,
    evicted: 0,
  };

  function clearScheduleTimer() {
    if (scheduleTimer !== null) {
      clearTimeoutFn(scheduleTimer);
      scheduleTimer = null;
    }
  }

  function evictEntry(key) {
    const entry = cache.get(key);
    if (!entry) return false;
    cache.delete(key);
    cachedBytes = Math.max(0, cachedBytes - entry.byteLength);
    counters.evicted += 1;
    return true;
  }

  function clearCache() {
    if (cache.size === 0) return;
    counters.evicted += cache.size;
    cache.clear();
    cachedBytes = 0;
  }

  function pruneBehindPlayhead() {
    if (cache.size === 0 || !video) return;
    const t = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const lvl = resolveActiveLevel();
    for (const [key, entry] of cache) {
      if ((lvl >= 0 && entry.level !== lvl) || entry.end <= t - SEEK_TOLERANCE_SEC || entry.sn <= highestDemandedSn) {
        evictEntry(key);
      }
    }
  }

  function abortInFlight(reason, { keepAttachedDemand = false } = {}) {
    const current = inFlight;
    if (!current) return;
    if (current.attachedDemand && keepAttachedDemand) return;
    inFlight = null;
    current.abortReason = reason;
    counters.aborted += 1;
    try {
      current.abortController.abort();
    } catch {
      // Ignore abort errors
    }
  }

  function resetEpoch({ clearEntries = true, abortActive = true, keepAttachedDemand = false, reason = "reset" } = {}) {
    epoch += 1;
    clearScheduleTimer();
    highestDemandedSn = -1;
    blockedSegment = null;
    if (abortActive) abortInFlight(reason, { keepAttachedDemand });
    if (clearEntries) clearCache();
  }

  function resolveActiveLevel() {
    if (!hlsRef) return activeLevel;
    if (Number.isInteger(hlsRef.currentLevel) && hlsRef.currentLevel >= 0) return hlsRef.currentLevel;
    if (Number.isInteger(hlsRef.loadLevel) && hlsRef.loadLevel >= 0) return hlsRef.loadLevel;
    return activeLevel;
  }

  function activeLevelDetails() {
    const lvl = resolveActiveLevel();
    if (lvl < 0) return null;
    if (levelDetailsByLevel.has(lvl)) return levelDetailsByLevel.get(lvl);
    const levelObj = hlsRef && Array.isArray(hlsRef.levels) ? hlsRef.levels[lvl] : null;
    return levelObj && levelObj.details ? levelObj.details : null;
  }

  function activeBitrateBps() {
    const lvl = resolveActiveLevel();
    const levelObj = hlsRef && Array.isArray(hlsRef.levels) && lvl >= 0 ? hlsRef.levels[lvl] : null;
    const levelBps = levelObj && (levelObj.averageBitrate || levelObj.bitrate);
    if (Number.isFinite(levelBps) && levelBps > 0) return levelBps;
    const fb = typeof fallbackBitrateBps === "function" ? fallbackBitrateBps() : 0;
    return Number.isFinite(fb) && fb > 0 ? fb : 0;
  }

  function estimateFragmentBytes(frag) {
    const rs = frag && frag.byteRangeStartOffset;
    const re = frag && frag.byteRangeEndOffset;
    if (Number.isFinite(rs) && Number.isFinite(re) && re > rs) {
      return re - rs;
    }
    const bps = activeBitrateBps();
    const dur = frag && Number.isFinite(frag.duration) && frag.duration > 0 ? frag.duration : 0;
    const fromBitrate = bps > 0 && dur > 0 ? Math.ceil((bps * dur) / 8) : 0;
    const estimate = Math.max(fromBitrate, lastObservedSegmentBytes || 0);
    return estimate > 0 ? estimate : DEFAULT_ESTIMATED_SEGMENT_BYTES;
  }

  function effectiveMinBufferAheadSec() {
    const hlsCap = Number(hlsRef && hlsRef.config && hlsRef.config.maxBufferLength);
    if (Number.isFinite(hlsCap) && hlsCap > 0) {
      return Math.min(minBufferAheadSec, Math.max(MIN_SCALED_BUFFER_AHEAD_SEC, Math.floor(hlsCap * 0.75)));
    }
    return minBufferAheadSec;
  }

  function canPrefetchNow() {
    if (!enabled || destroyed || disabledReason) return false;
    if (paused || seeking || inFlight || activeDemandLoads > 0) return false;
    if (!video || video.paused || video.ended || video.seeking) return false;
    if (!(video.readyState >= HAVE_CURRENT_DATA)) return false;
    if (nowFn() < backoffUntil) return false;
    const currentTime = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const bufferEnd = bufferEndAtPlayhead(video);
    const bufferAhead = Math.max(0, bufferEnd - currentTime);
    if (bufferAhead < effectiveMinBufferAheadSec()) return false;
    return true;
  }

  function pickNextFragment() {
    const details = activeLevelDetails();
    if (!details || details.live !== false) return null;
    const fragments = Array.isArray(details.fragments) ? details.fragments : [];
    if (fragments.length === 0) return null;

    const lvl = resolveActiveLevel();
    const currentTime = Number.isFinite(video && video.currentTime) ? video.currentTime : 0;
    const bufferEnd = bufferEndAtPlayhead(video);
    const frontierSec = Math.max(currentTime, bufferEnd) + 0.25;

    for (const frag of fragments) {
      if (!frag || !Number.isInteger(frag.sn) || frag.gap || !frag.url) continue;
      if (frag.level !== undefined && lvl >= 0 && frag.level !== lvl) continue;
      if (frag.sn <= highestDemandedSn) continue;
      const fragEnd = (Number.isFinite(frag.start) ? frag.start : 0) + (Number.isFinite(frag.duration) ? frag.duration : 0);
      if (fragEnd <= frontierSec) continue;
      if (!isSameOriginUrl(frag.url, baseOrigin)) continue;
      const key = makeFragmentKey(frag.url, frag.byteRangeStartOffset, frag.byteRangeEndOffset);
      if (cache.has(key)) continue;
      if (inFlight && inFlight.key === key) continue;
      return { frag, key, level: lvl, start: Number.isFinite(frag.start) ? frag.start : 0, end: fragEnd };
    }
    return null;
  }

  function recordPrefetchFailure(status, headers) {
    counters.errors += 1;
    consecutiveErrors += 1;
    if (status === 401 || status === 403) {
      disabledReason = "auth";
      clearCache();
      return;
    }
    if (status === 429 || status === 503) {
      const retryAfterMs = parseRetryAfterMs(headers);
      const backoffMs = retryAfterMs || Math.min(MAX_BACKOFF_MS, BASE_RATE_LIMIT_BACKOFF_MS * Math.pow(2, consecutiveErrors - 1));
      backoffUntil = nowFn() + backoffMs;
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        disabledReason = "rate-limit";
      } else {
        schedule(backoffMs);
      }
      return;
    }
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      disabledReason = "error-limit";
      return;
    }
    const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_ERROR_BACKOFF_MS * Math.pow(2, consecutiveErrors - 1));
    backoffUntil = nowFn() + backoffMs;
    schedule(backoffMs);
  }

  async function runPrefetch(candidate, estimatedBytes) {
    const reqEpoch = epoch;
    const { frag, key, level, start, end } = candidate;
    const rangeStart = frag.byteRangeStartOffset;
    const rangeEnd = frag.byteRangeEndOffset;
    const hasRange = Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd > rangeStart;

    const abortController = typeof AbortController === "function"
      ? new AbortController()
      : { signal: undefined, abort() {} };

    const headers = {};
    if (hasRange) {
      headers.Range = `bytes=${rangeStart}-${rangeEnd - 1}`;
    }

    const stateObj = {
      key,
      sn: frag.sn,
      level,
      start,
      end,
      reservedBytes: estimatedBytes,
      abortController,
      startedAt: nowFn(),
      firstByteAt: 0,
      attachedDemand: null,
      abortReason: null,
    };
    inFlight = stateObj;

    const deliverToDemandSuccess = (data, status, responseUrl, finishedAt) => {
      const demand = stateObj.attachedDemand;
      stateObj.attachedDemand = null;
      if (!demand) return false;
      demand.deliverSuccess(data, status, responseUrl, stateObj.startedAt, stateObj.firstByteAt || finishedAt, finishedAt);
      return true;
    };

    const fallbackDemandToBase = () => {
      const demand = stateObj.attachedDemand;
      stateObj.attachedDemand = null;
      if (!demand) return false;
      demand.fallbackToBase();
      return true;
    };

    try {
      const res = await fetchFn(frag.url, {
        credentials: "same-origin",
        cache: "no-store",
        priority: "low",
        signal: abortController.signal,
        headers,
      });

      if (inFlight !== stateObj && !stateObj.attachedDemand) return;
      stateObj.firstByteAt = nowFn();

      if (!res || !res.ok) {
        const status = Number(res && res.status) || 0;
        if (inFlight === stateObj) inFlight = null;
        recordPrefetchFailure(status, res && res.headers);
        fallbackDemandToBase();
        return;
      }

      const contentLength = Number(res.headers && typeof res.headers.get === "function" ? res.headers.get("content-length") : 0);
      if (Number.isFinite(contentLength) && contentLength > 0) {
        stateObj.reservedBytes = Math.max(stateObj.reservedBytes, contentLength);
        if (!stateObj.attachedDemand && cachedBytes + contentLength > budgetBytes) {
          blockedSegment = { key, bytes: contentLength };
          if (inFlight === stateObj) inFlight = null;
          stateObj.abortReason = "over-budget";
          counters.aborted += 1;
          try { abortController.abort(); } catch { /* ignore */ }
          return;
        }
      }

      let data;
      if (res.body && typeof res.body.getReader === "function") {
        const reader = res.body.getReader();
        const chunks = [];
        let receivedBytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (stateObj.abortReason) {
            fallbackDemandToBase();
            return;
          }
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const u8 = value instanceof Uint8Array ? value : new Uint8Array(value);
          receivedBytes += u8.byteLength;
          stateObj.reservedBytes = Math.max(stateObj.reservedBytes, receivedBytes);
          if (!stateObj.attachedDemand && cachedBytes + receivedBytes > budgetBytes) {
            blockedSegment = { key, bytes: receivedBytes };
            if (inFlight === stateObj) inFlight = null;
            stateObj.abortReason = "over-budget";
            counters.aborted += 1;
            try { await reader.cancel(); } catch { /* ignore */ }
            try { abortController.abort(); } catch { /* ignore */ }
            return;
          }
          chunks.push(u8);
        }
        data = concatChunks(chunks, receivedBytes);
      } else {
        data = await res.arrayBuffer();
      }

      const finishedAt = nowFn();
      if (inFlight === stateObj) inFlight = null;

      if (!(data instanceof ArrayBuffer)) {
        if (ArrayBuffer.isView(data)) {
          data = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        } else {
          fallbackDemandToBase();
          return;
        }
      }

      if (!data.byteLength || (contentLength > 0 && data.byteLength !== contentLength)) {
        recordPrefetchFailure(0, null);
        fallbackDemandToBase();
        return;
      }
      consecutiveErrors = 0;
      if (data.byteLength > 0) lastObservedSegmentBytes = data.byteLength;

      // If demand caught up while we were fetching, hand off directly without touching the cache.
      if (deliverToDemandSuccess(data, Number(res.status) || 200, res.url || frag.url, finishedAt)) {
        schedule(0);
        return;
      }

      if (destroyed || reqEpoch !== epoch || paused || stateObj.abortReason) return;

      const currentLvl = resolveActiveLevel();
      const currentTime = Number.isFinite(video && video.currentTime) ? video.currentTime : 0;
      if ((currentLvl >= 0 && level !== currentLvl) || frag.sn <= highestDemandedSn || end <= currentTime - SEEK_TOLERANCE_SEC) {
        return;
      }

      pruneBehindPlayhead();
      if (cachedBytes + data.byteLength > budgetBytes) {
        blockedSegment = { key, bytes: data.byteLength };
        counters.evicted += 1;
        return;
      }

      const loadMs = Math.max(1, finishedAt - stateObj.startedAt);
      const ttfbMs = Math.max(0, Math.min(loadMs, (stateObj.firstByteAt || finishedAt) - stateObj.startedAt));
      cache.set(key, {
        key,
        sn: frag.sn,
        level,
        start,
        end,
        data,
        byteLength: data.byteLength,
        responseUrl: res.url || frag.url,
        status: Number(res.status) || 200,
        ttfbMs,
        loadMs,
      });
      cachedBytes += data.byteLength;
      counters.prefetched += 1;
      if (!seeking) schedule(0);
    } catch (err) {
      if (inFlight === stateObj) inFlight = null;
      const isAbort = Boolean(stateObj.abortReason) || (err && err.name === "AbortError");
      if (stateObj.attachedDemand) {
        // Demand itself may have aborted us; if not, safely fall back to baseLoader.
        if (stateObj.abortReason !== "demand-abort") {
          fallbackDemandToBase();
        }
        return;
      }
      if (!isAbort && !destroyed && reqEpoch === epoch) {
        recordPrefetchFailure(0, null);
      }
    }
  }

  function pump() {
    clearScheduleTimer();
    if (!canPrefetchNow()) return;
    pruneBehindPlayhead();
    const candidate = pickNextFragment();
    if (!candidate) return;
    if (blockedSegment?.key === candidate.key && cachedBytes + blockedSegment.bytes > budgetBytes) return;
    blockedSegment = null;
    const estimatedBytes = estimateFragmentBytes(candidate.frag);
    if (cachedBytes + estimatedBytes > budgetBytes) return;
    void runPrefetch(candidate, estimatedBytes);
  }

  function schedule(delayMs = 0) {
    if (!enabled || destroyed || disabledReason) return;
    if (scheduleTimer !== null) return;
    const waitMs = Math.max(0, delayMs, backoffUntil > nowFn() ? backoffUntil - nowFn() : 0);
    scheduleTimer = setTimeoutFn(() => {
      scheduleTimer = null;
      pump();
    }, waitMs);
  }

  function noteDemand(context) {
    const frag = context && context.frag;
    if (!frag || !Number.isInteger(frag.sn)) return;
    if (frag.type && frag.type !== "main") return;
    const lvl = resolveActiveLevel();
    if (frag.level !== undefined && lvl >= 0 && frag.level !== lvl) return;
    highestDemandedSn = frag.sn;
  }

  function takeCached(key, expectedLevel = -1) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (expectedLevel >= 0 && entry.level >= 0 && entry.level !== expectedLevel) {
      evictEntry(key);
      return null;
    }
    cache.delete(key);
    cachedBytes = Math.max(0, cachedBytes - entry.byteLength);
    counters.hits += 1;
    counters.hitBytes += entry.byteLength;
    return entry;
  }

  function preemptForDemand() {
    if (inFlight && !inFlight.attachedDemand) {
      abortInFlight("demand-preempt");
    }
  }

  function attachDemandToInFlight(key, demandHandle, expectedLevel = -1) {
    if (!inFlight || inFlight.key !== key || inFlight.attachedDemand) return false;
    if (expectedLevel >= 0 && inFlight.level >= 0 && inFlight.level !== expectedLevel) return false;
    inFlight.attachedDemand = demandHandle;
    counters.coalesced += 1;
    return true;
  }

  function detachDemandFromInFlight(demandHandle, { abortRequest = true } = {}) {
    if (!inFlight || inFlight.attachedDemand !== demandHandle) return;
    inFlight.attachedDemand = null;
    if (abortRequest) {
      abortInFlight("demand-abort");
    }
  }

  function createFragmentLoaderClass(defaultBaseLoader = null) {
    return class PrefetchFragmentLoader {
      constructor(config) {
        // hls.js always supplies config.loader. Give the detail-page handoff first refusal.
        const BaseLoader = defaultBaseLoader || (config && config.loader);
        this.baseLoader = BaseLoader ? new BaseLoader(config) : null;
        this.stats = this.baseLoader ? this.baseLoader.stats : createLoadStats();
        this.context = null;
        this.config = null;
        this.callbacks = null;
        this.mode = "idle";
        this._demandSettled = false;
        this._coalesceTimer = null;
        this._demandHandle = null;
      }

      _clearCoalesceTimer() {
        if (this._coalesceTimer !== null) {
          clearTimeoutFn(this._coalesceTimer);
          this._coalesceTimer = null;
        }
      }

      _settleDemandLoad() {
        if (!this._demandSettled) {
          this._demandSettled = true;
          activeDemandLoads = Math.max(0, activeDemandLoads - 1);
        }
      }

      _delegateToBase(context, loaderConfig, callbacks) {
        this.mode = "base";
        if (!this.baseLoader) {
          if (callbacks && callbacks.onError) {
            callbacks.onError({ code: 0, text: "No base loader configured" }, context, null, this.stats);
          }
          return;
        }
        this._demandSettled = false;
        activeDemandLoads += 1;
        const wrappedCallbacks = {
          onSuccess: (response, stats, ctx, networkDetails) => {
            this._settleDemandLoad();
            if (stats && stats.loaded > 0) lastObservedSegmentBytes = stats.loaded;
            if (callbacks && callbacks.onSuccess) callbacks.onSuccess(response, stats, ctx, networkDetails);
            schedule(0);
          },
          onError: (response, ctx, networkDetails, stats) => {
            this._settleDemandLoad();
            if (callbacks && callbacks.onError) callbacks.onError(response, ctx, networkDetails, stats);
          },
          onTimeout: (stats, ctx, networkDetails) => {
            this._settleDemandLoad();
            if (callbacks && callbacks.onTimeout) callbacks.onTimeout(stats, ctx, networkDetails);
          },
          onAbort: (stats, ctx, networkDetails) => {
            this._settleDemandLoad();
            if (callbacks && callbacks.onAbort) callbacks.onAbort(stats, ctx, networkDetails);
          },
          ...(callbacks && callbacks.onProgress ? { onProgress: callbacks.onProgress } : {}),
        };
        this.baseLoader.load(context, loaderConfig, wrappedCallbacks);
      }

      load(context, loaderConfig, callbacks) {
        this.context = context;
        this.config = loaderConfig;
        this.callbacks = callbacks;

        const eligible = enabled &&
          !destroyed &&
          context &&
          context.type === "media-fragment" &&
          context.responseType === "arraybuffer" &&
          !context.part &&
          !(context.frag && context.frag.sn === "initSegment");

        if (!eligible) {
          this._delegateToBase(context, loaderConfig, callbacks);
          return;
        }

        noteDemand(context);
        const key = makeFragmentKey(context.url, context.rangeStart, context.rangeEnd);
        const demandLevel = context.frag && Number.isInteger(context.frag.level) ? context.frag.level : -1;

        // 1. RAM cache hit: serve asynchronously with real prefetch timing anchored to now
        //    so ABR estimates and stream stats reflect real network speed without inflation.
        const cached = takeCached(key, demandLevel);
        if (cached) {
          this.mode = "hit";
          Promise.resolve().then(() => {
            if (this.mode !== "hit" || !this.callbacks) return;
            this.mode = "done";
            const now = nowFn();
            const loadMs = Math.max(1, cached.loadMs);
            const ttfbMs = Math.max(0, Math.min(loadMs, cached.ttfbMs));
            const start = now - loadMs;
            this.stats.aborted = false;
            this.stats.loaded = cached.byteLength;
            this.stats.total = cached.byteLength;
            this.stats.chunkCount = 1;
            this.stats.loading.start = start;
            this.stats.loading.first = start + ttfbMs;
            this.stats.loading.end = now;
            const cbs = this.callbacks;
            cbs.onSuccess(
              { url: cached.responseUrl || context.url, data: cached.data, code: cached.status || 200 },
              this.stats,
              context,
              null,
            );
            schedule(0);
          });
          return;
        }

        // 2. In-flight coalescing: demand caught up to the active prefetch for this exact segment.
        const demandHandle = {
          deliverSuccess: (data, status, responseUrl, startedAt, firstByteAt, finishedAt) => {
            this._clearCoalesceTimer();
            if (this.mode !== "coalesced" || !this.callbacks) return;
            this.mode = "done";
            this.stats.aborted = false;
            this.stats.loaded = data.byteLength;
            this.stats.total = data.byteLength;
            this.stats.chunkCount = 1;
            this.stats.loading.start = startedAt;
            this.stats.loading.first = firstByteAt;
            this.stats.loading.end = finishedAt;
            this.callbacks.onSuccess(
              { url: responseUrl || context.url, data, code: status || 200 },
              this.stats,
              context,
              null,
            );
          },
          fallbackToBase: () => {
            this._clearCoalesceTimer();
            if (destroyed || this.mode !== "coalesced" || !this.callbacks) return;
            this._demandHandle = null;
            this._delegateToBase(context, loaderConfig, this.callbacks);
          },
        };

        if (attachDemandToInFlight(key, demandHandle, demandLevel)) {
          this.mode = "coalesced";
          this._demandHandle = demandHandle;
          const timeoutMs = Number(
            (loaderConfig && loaderConfig.loadPolicy && loaderConfig.loadPolicy.maxLoadTimeMs) ||
            (loaderConfig && loaderConfig.timeout) || 0,
          );
          if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            this._coalesceTimer = setTimeoutFn(() => {
              this._coalesceTimer = null;
              if (this.mode !== "coalesced") return;
              detachDemandFromInFlight(demandHandle, { abortRequest: true });
              this._demandHandle = null;
              this.mode = "aborted";
              if (this.callbacks && this.callbacks.onTimeout) {
                this.callbacks.onTimeout(this.stats, this.context, null);
              }
            }, timeoutMs);
          }
          return;
        }

        // 3. Cache miss: preempt any unrelated background prefetch and load via baseLoader.
        counters.misses += 1;
        preemptForDemand();
        this._delegateToBase(context, loaderConfig, callbacks);
      }

      abort() {
        this._clearCoalesceTimer();
        if (this.mode === "base") {
          this._settleDemandLoad();
          if (this.baseLoader) this.baseLoader.abort();
          return;
        }
        if (this.mode === "hit" || this.mode === "coalesced") {
          const prevMode = this.mode;
          this.mode = "aborted";
          if (prevMode === "coalesced" && this._demandHandle) {
            detachDemandFromInFlight(this._demandHandle, { abortRequest: true });
            this._demandHandle = null;
          }
          if (this.stats) this.stats.aborted = true;
          if (this.callbacks && this.callbacks.onAbort) {
            this.callbacks.onAbort(this.stats, this.context, null);
          }
        }
      }

      destroy() {
        this._clearCoalesceTimer();
        if (this.mode === "base") {
          this._settleDemandLoad();
        } else if (this.mode === "coalesced" && this._demandHandle) {
          detachDemandFromInFlight(this._demandHandle, { abortRequest: true });
          this._demandHandle = null;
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

  function onLevelLoaded(level, details) {
    if (destroyed || !Number.isInteger(level) || level < 0 || !details) return;
    levelDetailsByLevel.set(level, details);
    if (activeLevel < 0) activeLevel = level;
    if (level === resolveActiveLevel()) schedule(0);
  }

  function onLevelChange(level) {
    if (destroyed || !Number.isInteger(level) || level < 0) return;
    if (level === activeLevel) return;
    activeLevel = level;
    resetEpoch({ clearEntries: true, abortActive: true, reason: "level-change" });
    schedule(0);
  }

  function onTrackChange() {
    if (destroyed) return;
    resetEpoch({ clearEntries: true, abortActive: true, reason: "track-change" });
    schedule(0);
  }

  function isSegmentRelevantAt(seg, level, t) {
    if (!seg) return false;
    if (level >= 0 && seg.level !== level) return false;
    return seg.end > t - SEEK_TOLERANCE_SEC;
  }

  function coversTime(seg, t) {
    return Boolean(seg) && t >= seg.start - SEEK_TOLERANCE_SEC && t <= seg.end + SEEK_TOLERANCE_SEC;
  }

  function onSeek() {
    if (destroyed) return;
    seeking = true;
    clearScheduleTimer();
    highestDemandedSn = -1;
    blockedSegment = null;

    if (!video || !Number.isFinite(video.currentTime) || (cache.size === 0 && !inFlight)) {
      resetEpoch({ clearEntries: true, abortActive: true, reason: "seek" });
      return;
    }

    const t = video.currentTime;
    const lvl = resolveActiveLevel();
    const mseRange = bufferedRangeAt(video, t);

    const candidates = [];
    for (const entry of cache.values()) {
      if (isSegmentRelevantAt(entry, lvl, t)) {
        candidates.push(entry);
      }
    }
    candidates.sort((a, b) => (a.sn - b.sn) || (a.start - b.start));

    const inFlightRelevant = isSegmentRelevantAt(inFlight, lvl, t);
    const targetInCache = candidates.some((entry) => coversTime(entry, t));
    const targetInFlight = inFlightRelevant && coversTime(inFlight, t);

    // Distant seek: outside both MSE buffered ranges and the prefetched/in-flight window.
    if (!mseRange && !targetInCache && !targetInFlight) {
      resetEpoch({ clearEntries: true, abortActive: true, reason: "seek" });
      return;
    }

    // Nearby seek: keep only the contiguous window anchored at the seek target / MSE buffer end.
    const keepKeys = new Set();
    let windowEnd = mseRange ? Math.max(t, mseRange.end) : t;
    let hasAnchor = Boolean(mseRange);

    for (const entry of candidates) {
      if (!hasAnchor) {
        if (!coversTime(entry, t)) continue;
        hasAnchor = true;
        keepKeys.add(entry.key);
        windowEnd = Math.max(windowEnd, entry.end);
        continue;
      }
      const entryDur = Math.max(0, entry.end - entry.start);
      // Allow a 1-segment bridge from MSE end in case the preceding fragment was just consumed
      // from RAM cache and is still being appended to the SourceBuffer.
      const maxGap = keepKeys.size === 0 && mseRange
        ? Math.max(CONTIGUITY_GAP_SEC, entryDur * 1.5)
        : CONTIGUITY_GAP_SEC;
      if (entry.start <= windowEnd + maxGap) {
        keepKeys.add(entry.key);
        windowEnd = Math.max(windowEnd, entry.end);
      } else {
        break;
      }
    }

    for (const key of [...cache.keys()]) {
      if (!keepKeys.has(key)) {
        evictEntry(key);
      }
    }

    let keepInFlight = false;
    if (inFlightRelevant) {
      if (targetInFlight) {
        keepInFlight = true;
      } else if (hasAnchor) {
        const inFlightDur = Math.max(0, inFlight.end - inFlight.start);
        const maxGap = keepKeys.size === 0 && mseRange
          ? Math.max(CONTIGUITY_GAP_SEC, inFlightDur * 1.5)
          : CONTIGUITY_GAP_SEC;
        if (inFlight.start <= windowEnd + maxGap) {
          keepInFlight = true;
        }
      }
    }

    if (!keepInFlight) {
      epoch += 1;
      abortInFlight("seek");
    }
  }

  function onSeeked() {
    if (destroyed) return;
    seeking = false;
    pruneBehindPlayhead();
    schedule(0);
  }

  function onPause() {
    if (destroyed) return;
    paused = true;
    clearScheduleTimer();
    abortInFlight("pause", { keepAttachedDemand: true });
  }

  function onPlay() {
    if (destroyed) return;
    paused = false;
    schedule(0);
  }

  function onStop(reason = "stop") {
    if (destroyed) return;
    paused = true;
    resetEpoch({ clearEntries: true, abortActive: true, reason });
  }

  function attach(hls, Hls) {
    if (destroyed) return;
    if (detachHls) detachHls();
    if (detachVideo) detachVideo();
    hlsRef = hls;

    const events = (Hls && Hls.Events) || {};
    const onHlsLevelLoaded = (_ev, data) => {
      if (data) onLevelLoaded(data.level, data.details);
    };
    const onHlsLevelSwitching = (_ev, data) => {
      if (data && Number.isInteger(data.level)) onLevelChange(data.level);
    };
    const onHlsLevelSwitched = (_ev, data) => {
      if (data && Number.isInteger(data.level)) onLevelChange(data.level);
    };
    const onHlsAudioSwitching = () => onTrackChange();
    const onHlsFragBuffered = () => {
      pruneBehindPlayhead();
      schedule(0);
    };
    const onHlsError = (_ev, data) => {
      if (data && data.fatal) onStop("fatal-error");
    };

    const hlsBindings = [
      [events.LEVEL_LOADED, onHlsLevelLoaded],
      [events.LEVEL_SWITCHING, onHlsLevelSwitching],
      [events.LEVEL_SWITCHED, onHlsLevelSwitched],
      [events.AUDIO_TRACK_SWITCHING, onHlsAudioSwitching],
      [events.AUDIO_TRACK_SWITCHED, onHlsAudioSwitching],
      [events.FRAG_BUFFERED, onHlsFragBuffered],
      [events.ERROR, onHlsError],
    ];
    for (const [ev, fn] of hlsBindings) {
      if (ev && typeof hls.on === "function") hls.on(ev, fn);
    }
    detachHls = () => {
      for (const [ev, fn] of hlsBindings) {
        if (ev && typeof hls.off === "function") hls.off(ev, fn);
      }
    };

    if (video && typeof video.addEventListener === "function") {
      const onVideoPlaying = () => onPlay();
      const onVideoPause = () => onPause();
      const onVideoSeeking = () => onSeek();
      const onVideoSeeked = () => onSeeked();
      const onVideoEnded = () => onStop("ended");
      const onVideoTimeUpdate = () => {
        pruneBehindPlayhead();
        if (!inFlight && scheduleTimer === null) schedule(0);
      };
      const videoBindings = [
        ["playing", onVideoPlaying],
        ["pause", onVideoPause],
        ["seeking", onVideoSeeking],
        ["seeked", onVideoSeeked],
        ["ended", onVideoEnded],
        ["timeupdate", onVideoTimeUpdate],
      ];
      for (const [ev, fn] of videoBindings) video.addEventListener(ev, fn);
      detachVideo = () => {
        for (const [ev, fn] of videoBindings) video.removeEventListener(ev, fn);
      };
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    disabledReason = "destroyed";
    resetEpoch({ clearEntries: true, abortActive: true, reason: "destroy" });
    levelDetailsByLevel.clear();
    if (detachHls) detachHls();
    if (detachVideo) detachVideo();
    detachHls = null;
    detachVideo = null;
    hlsRef = null;
  }

  /** Safe numeric/enum diagnostic snapshot for stream logs (never includes URLs or tokens). */
  function getDiagnostics() {
    return {
      enabled,
      profile: policy.profile,
      budgetBytes,
      cachedBytes,
      inFlightBytes: inFlight ? inFlight.reservedBytes : 0,
      cachedSegments: cache.size,
      prefetched: counters.prefetched,
      hits: counters.hits,
      hitBytes: counters.hitBytes,
      coalesced: counters.coalesced,
      misses: counters.misses,
      aborted: counters.aborted,
      errors: counters.errors,
      evicted: counters.evicted,
      pausedReason: disabledReason || (paused ? "paused" : seeking ? "seeking" : null),
    };
  }

  return {
    policy,
    budgetBytes,
    attach,
    destroy,
    createFragmentLoaderClass,
    schedule,
    pump,
    onLevelLoaded,
    onLevelChange,
    onTrackChange,
    onSeek,
    onSeeked,
    onPause,
    onPlay,
    onStop,
    getDiagnostics,
    isDestroyed: () => destroyed,
  };
}
