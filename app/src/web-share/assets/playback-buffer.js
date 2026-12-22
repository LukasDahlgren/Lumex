/**
 * Bounded forward buffering (#6) and startup buffer hold (#8) helpers for the Web Sharing player.
 * Pure functions so they can be verified headlessly without a browser or DOM.
 */

// Desktop Chrome caps a video SourceBuffer around ~150 MB; mobile Chrome/WebKit are tighter (~45-60 MB).
// Size forward buffering from bitrate within a per-profile byte budget and hard second bounds so we
// buffer ahead without tripping QuotaExceeded or wasting mobile memory and cellular data.
export const DESKTOP_BUFFER_PROFILE = Object.freeze({
  kind: "desktop",
  budgetBytes: 120 * 1000 * 1000,
  minBudgetBytes: 30 * 1000 * 1000,
  backBufferSec: 6,
  minAheadSec: 6,
  initialAheadSec: 30,
  maxAheadSec: 60,
});

export const MOBILE_BUFFER_PROFILE = Object.freeze({
  kind: "mobile",
  budgetBytes: 45 * 1000 * 1000,
  minBudgetBytes: 18 * 1000 * 1000,
  backBufferSec: 4,
  minAheadSec: 6,
  initialAheadSec: 15,
  maxAheadSec: 25,
});

export const CONSTRAINED_BUFFER_PROFILE = Object.freeze({
  kind: "constrained",
  budgetBytes: 30 * 1000 * 1000,
  minBudgetBytes: 15 * 1000 * 1000,
  backBufferSec: 4,
  minAheadSec: 6,
  initialAheadSec: 12,
  maxAheadSec: 18,
});

// Startup hold targets the first decoded frame (HAVE_CURRENT_DATA) plus 3 s buffered ahead,
// matching the native macOS player's STARTUP_BUFFER_SECONDS, with an upper timeout bound so
// browsers that refuse to preload while paused (e.g. mobile Safari) never stall indefinitely.
export const STARTUP_BUFFER_SEC = 3;
export const STARTUP_HOLD_TIMEOUT_MS = 8000;

// After a seek, playing at once is fine when the next segment arrives before the rest of this one runs
// out. On a slower connection the player waits for just that much buffer, and never longer than
// SEEK_HOLD_MAX_MS after the picture at the new position is ready.
export const SEEK_HOLD_MAX_MS = 2000;
const SEEK_HOLD_MIN_SEC = 0.5;
const SEEK_HOLD_MARGIN = 1.2;
const SEEK_HOLD_SAMPLES = 4;

/**
 * Seconds of buffer a seek needs so playback doesn't freeze waiting for the next segment; 0 = play at
 * once. `rates` are the loaded segments, oldest first ({ start, end, xferMs }). Transfer time against
 * segment duration covers a slow connection and a slow transcode, whatever the bitrate.
 */
export function seekHoldBufferSec(rates) {
  const recent = (rates || []).filter((r) => r.xferMs > 0 && r.end > r.start).slice(-SEEK_HOLD_SAMPLES);
  if (!recent.length) return 0;
  const nextLoadSec = recent.reduce((sum, r) => sum + r.xferMs, 0) / 1000 / recent.length;
  const need = nextLoadSec * SEEK_HOLD_MARGIN;
  return need < SEEK_HOLD_MIN_SEC ? 0 : Math.min(STARTUP_BUFFER_SEC, need);
}

const HAVE_CURRENT_DATA = 2;
const SHORT_TAIL_TOLERANCE_SEC = 0.25;
const RESUME_POS_TOLERANCE_SEC = 1.5;

/** Pick a buffer profile for the current browser environment (desktop, mobile, or constrained). */
export function detectBufferProfile(env = {}) {
  const nav = env.navigator !== undefined ? env.navigator : (typeof navigator !== "undefined" ? navigator : null);
  const win = env.window !== undefined ? env.window : (typeof window !== "undefined" ? window : null);

  let saveData = false;
  let deviceMemory = NaN;
  let mobile = false;
  try {
    saveData = Boolean(nav && nav.connection && nav.connection.saveData);
    deviceMemory = Number(nav && nav.deviceMemory);
    const ua = String((nav && nav.userAgent) || "");
    const uaMobile = Boolean(nav && nav.userAgentData && nav.userAgentData.mobile === true);
    const standalone = Boolean((nav && nav.standalone === true) || (win && win.parent && win.parent.navigator && win.parent.navigator.standalone === true));
    let coarseCompact = false;
    if (win && typeof win.matchMedia === "function") {
      const coarse = Boolean(win.matchMedia("(pointer: coarse)")?.matches);
      const width = Number(win.innerWidth);
      coarseCompact = coarse && Number.isFinite(width) && width > 0 && width <= 1024;
    }
    mobile = uaMobile || standalone || /android|iphone|ipad|ipod|mobile/i.test(ua) || coarseCompact;
  } catch {
    // Keep desktop defaults if any environment probe throws.
  }

  if (saveData || (Number.isFinite(deviceMemory) && deviceMemory > 0 && deviceMemory <= 2)) {
    return CONSTRAINED_BUFFER_PROFILE;
  }
  if (mobile || (Number.isFinite(deviceMemory) && deviceMemory > 0 && deviceMemory <= 4)) {
    return MOBILE_BUFFER_PROFILE;
  }
  return DESKTOP_BUFFER_PROFILE;
}

/** Compute bounded hls.js buffer settings for a profile, optional bitrate (bps), and active byte budget. */
export function computeHlsBufferConfig(profile = DESKTOP_BUFFER_PROFILE, { bitrateBps = 0, budgetBytes } = {}) {
  const rawBudget = Number.isFinite(budgetBytes) && budgetBytes > 0 ? budgetBytes : profile.budgetBytes;
  const maxBufferSize = Math.max(profile.minBudgetBytes, Math.min(profile.budgetBytes, Math.floor(rawBudget)));
  let ahead;
  let backBufferLength = profile.backBufferSec;
  if (Number.isFinite(bitrateBps) && bitrateBps > 0) {
    // At high bitrates even the nominal minimum can exceed the mobile budget.
    // Give up history before cutting forward playback. MSE still appends whole segments.
    const totalSec = Math.max(1, Math.floor((maxBufferSize * 8) / bitrateBps));
    backBufferLength = Math.min(backBufferLength, Math.max(0, totalSec - profile.minAheadSec));
    ahead = Math.min(profile.maxAheadSec, totalSec - backBufferLength);
  } else {
    const scale = maxBufferSize / profile.budgetBytes;
    ahead = Math.max(profile.minAheadSec, Math.min(profile.maxAheadSec, Math.floor(profile.initialAheadSec * scale)));
  }
  return {
    maxBufferLength: ahead,
    maxMaxBufferLength: ahead,
    maxBufferSize,
    backBufferLength,
  };
}

// A QuotaExceeded with less than this share of the byte budget buffered is not about capacity.
// Chrome can refuse an append into a nearly empty muxed SourceBuffer (see append-slicer.js), and
// shrinking the budget then only cuts the buffer for the rest of the session.
export const QUOTA_CAPACITY_SHARE = 0.5;
// After this long without a QuotaExceeded, restore the full byte budget and buffer lengths.
export const QUOTA_RESTORE_AFTER_MS = 30_000;

/**
 * Bytes buffered in `ranges` ([[start, end], ...] seconds), estimated from per-fragment rates
 * ([{ start, end, kbps }]). Returns null when no fragment overlaps, i.e. the size is unknown.
 */
export function estimateBufferedBytes(rates, ranges) {
  if (!Array.isArray(rates) || !Array.isArray(ranges) || !rates.length || !ranges.length) return null;
  let bytes = 0;
  let known = false;
  for (const r of rates) {
    if (!(r && r.end > r.start && r.kbps > 0)) continue;
    for (const [start, end] of ranges) {
      const overlap = Math.min(end, r.end) - Math.max(start, r.start);
      if (overlap > 0) {
        bytes += (overlap * r.kbps * 1000) / 8;
        known = true;
      }
    }
  }
  return known ? Math.round(bytes) : null;
}

/**
 * True when a QuotaExceeded likely means the buffer really is full: the estimated buffered bytes
 * plus the refused fragment reach QUOTA_CAPACITY_SHARE of the budget. Unknown sizes count as full.
 */
export function isCapacityQuotaError({ bufferedBytes = null, fragBytes = 0, budgetBytes } = {}) {
  if (!Number.isFinite(bufferedBytes) || !(budgetBytes > 0)) return true;
  const frag = Number.isFinite(fragBytes) && fragBytes > 0 ? fragBytes : 0;
  return bufferedBytes + frag >= budgetBytes * QUOTA_CAPACITY_SHARE;
}

/** Step down the active MSE byte budget after a browser QuotaExceeded (bufferFullError) signal. */
export function shrinkBudgetOnQuotaError(currentBudgetBytes, profile = DESKTOP_BUFFER_PROFILE) {
  const base = Number.isFinite(currentBudgetBytes) && currentBudgetBytes > 0 ? currentBudgetBytes : profile.budgetBytes;
  return Math.max(profile.minBudgetBytes, Math.floor(base * 0.75));
}

/**
 * Decide whether the startup hold can release and start playback.
 * Requires: resume seek applied, not seeking, first frame decoded (readyState >= HAVE_CURRENT_DATA),
 * and at least targetBufferSec buffered ahead (clamped to remaining duration for short videos or
 * resumes near the end).
 */
export function evaluateStartupReadiness({
  readyState = 0,
  seeking = false,
  currentTime = 0,
  duration = null,
  bufferedAhead = 0,
  pendingStartSec = null,
  expectedStartSec = 0,
  targetBufferSec = STARTUP_BUFFER_SEC,
} = {}) {
  const pos = Number.isFinite(currentTime) && currentTime > 0 ? currentTime : 0;
  const dur = Number.isFinite(duration) && duration > 0 ? duration : null;
  const ahead = Number.isFinite(bufferedAhead) && bufferedAhead > 0 ? bufferedAhead : 0;
  const target = Number.isFinite(targetBufferSec) && targetBufferSec > 0 ? targetBufferSec : STARTUP_BUFFER_SEC;

  if (pendingStartSec !== null && pendingStartSec !== undefined) {
    return { ready: false, reason: "pending-start", requiredBufferSec: target };
  }
  if (seeking) {
    return { ready: false, reason: "seeking", requiredBufferSec: target };
  }
  const rawExpected = Number.isFinite(expectedStartSec) && expectedStartSec > 0 ? expectedStartSec : 0;
  const clampedExpected = dur !== null ? Math.min(dur, rawExpected) : rawExpected;
  if (clampedExpected > RESUME_POS_TOLERANCE_SEC && pos < clampedExpected - RESUME_POS_TOLERANCE_SEC) {
    return { ready: false, reason: "awaiting-resume-position", requiredBufferSec: target };
  }
  if (!(readyState >= HAVE_CURRENT_DATA)) {
    return { ready: false, reason: "no-first-frame", requiredBufferSec: target };
  }

  let requiredBufferSec = target;
  let reachedEnd = false;
  if (dur !== null) {
    const remaining = Math.max(0, dur - pos);
    requiredBufferSec = remaining <= SHORT_TAIL_TOLERANCE_SEC
      ? 0
      : Math.min(target, Math.max(0, remaining - SHORT_TAIL_TOLERANCE_SEC));
    reachedEnd = pos + ahead >= dur - SHORT_TAIL_TOLERANCE_SEC;
  }

  if (ahead >= requiredBufferSec || reachedEnd) {
    return { ready: true, reason: "ready", requiredBufferSec };
  }
  return { ready: false, reason: "buffering", requiredBufferSec };
}
