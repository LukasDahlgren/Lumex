import { readSubtitleAppearance, renderSubtitleAppearance } from "./subtitle-appearance.js";
/**
 * Lumex Web Sharing — Receiving Screen Player (GET /player).
 * Plays /s/:token/hls/:movieId/master.m3u8?audio=&quality=&video= (delivery "hls" only: original files
 * are never opened in a browser; the per-stream token comes from GET /api/stream/:movieId;
 * native in Safari, vendored hls.js elsewhere), obeys SSE `command` events, renders subtitles in
 * its own overlay, and reports confirmed WebSharePlayerState via POST /api/state.
 */

import {
  apiFetch,
  classifyPlaybackError,
  clearMovieInfoCache,
  clearSessionState,
  connectEvents,
  formatClock,
  getLibrary,
  ORIGINAL_ONLY_REASON,
  getMovieInfo,
  getStreamToken,
  getSession,
  getSessionCapabilities,
  isBrowserSession,
  onUnpaired,
  postPlayerState,
  saveTrackChoice,
  setLoginNotice,
  setRangeFill,
  setupKeyboardNav,
  showToast,
} from "/assets/api.js";
import { canPlayHlsNatively, codecErrorMessage, isNativeHlsPreferred, loadHls } from "/assets/hls-loader.js";
import { buildPlaybackInfoRows, formatBitrate } from "/assets/playback-info.js";
import { bufferAheadOf, createStreamStats } from "/assets/stream-stats.js";
import { installAppendSlicer } from "/assets/append-slicer.js";
import {
  createKeepAwake,
  createMediaMetadataSetter,
  mediaSessionSupported,
  setMediaAction,
  setMediaPosition,
} from "/assets/keep-awake.js";
import { chooseVideoFormat, h264DeliveryLabel, h264ReasonText } from "/assets/video-format.js";
import { chooseAudioFormat, canCopyDolby, dolbyCodec } from "/assets/audio-format.js";
import {
  DEFAULT_CUSTOM_BITRATE_MBPS,
  QUALITY_KEY,
  hlsMasterQuery,
  formatCustomQuality,
  isValidQuality,
  loadQuality,
  mediaEnv,
  iphoneFlacFailed,
  rememberIphoneFlacFailure,
  parseCustomBitrateMbps,
  pickDefaultAudio,
} from "/assets/hls-choice.js";
import {
  QUOTA_RESTORE_AFTER_MS,
  SEEK_HOLD_MAX_MS,
  STARTUP_HOLD_TIMEOUT_MS,
  computeHlsBufferConfig,
  detectBufferProfile,
  estimateBufferedBytes,
  evaluateStartupReadiness,
  isCapacityQuotaError,
  seekHoldBufferSec,
  shrinkBudgetOnQuotaError,
} from "/assets/playback-buffer.js";
import { createSegmentPrefetchController } from "/assets/segment-prefetch.js";
import { createPreloadHandoff } from "/assets/detail-preload.js";

const $ = (id) => document.getElementById(id);

const PLAY_PATH = "M6 4Q6 2 8 3L21 11Q23 12 21 13L8 21Q6 22 6 20Z";
const PAUSE_PATH = "M5 4Q5 3 6 3H9Q10 3 10 4V20Q10 21 9 21H6Q5 21 5 20ZM14 4Q14 3 15 3H18Q19 3 19 4V20Q19 21 18 21H15Q14 21 14 20Z";
const WAVES_PATH = "M16 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12";
const MUTED_PATH = "M16 9l6 6m0-6-6 6";
const FS_ENTER_PATH = "M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3";
const FS_EXIT_PATH = "M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3";

const HEARTBEAT_MS = 2000;
// WebShareQuality: "auto" follows the host's TV Sharing cap; the others are fixed per-browser choices.
const QUALITY_OPTIONS = [
  { value: "auto", label: "Auto", note: "Host setting" },
  { value: "original", label: "Original", note: "No re-encode" },
  { value: "1080p", label: "1080p", note: "15 Mbps" },
  { value: "720p", label: "720p", note: "8 Mbps" },
];
const HUD_HIDE_DELAY_MS = 3200;
// Relative seeks (arrow keys, skip buttons) stack on a pending target and commit once, so holding
// an arrow or tapping +30 three times costs one range request / one HLS restart, not one per step.
// Keys commit on release; the timer is only a fallback for a lost keyup (it must outlast the OS
// key-repeat delay). Button taps commit after a short pause.
const NUDGE_KEY_IDLE_MS = 1000;
const NUDGE_CLICK_IDLE_MS = 250;
const NUDGE_KEYS = new Set(["ArrowLeft", "ArrowRight", "j", "J", "l", "L"]);
// Only seek and volume keys auto-repeat (as in the native players); holding Space must not flicker.
const REPEATABLE_KEYS = new Set([...NUDGE_KEYS, "ArrowUp", "ArrowDown"]);
// Skip amounts match the native players: HUD buttons and j/l ±10 s, arrow keys ±5 s.
const SKIP_BUTTON_SEC = 10;
const SKIP_ARROW_SEC = 5;
// As in the native players: a seek into unbuffered media shows the ring at once; one inside the
// buffer only if it takes longer than this.
const SEEK_RING_DELAY_MS = 200;

const video = $("videoEl");
const streamStats = createStreamStats(video);
// Devtools: lumexStreamStats.records / .jsonl() (same data as "Copy stream log").
window.lumexStreamStats = streamStats;
const stage = $("playerStage");
/** The start-up spinner in player.html: visible until the player first draws its UI or a notice. */
function hideBootSpinner() {
  const el = $("bootSpinner");
  if (el) el.hidden = true;
}
const seekRange = $("seekRange");
const seekPreview = $("seekPreview");
const volumeRange = $("volumeRange");

const state = {
  session: null,
  capabilities: getSessionCapabilities(null),
  moviesById: new Map(),
  events: null,
  sessionExpiryTimer: null,
  sessionSeq: 0,
  movieId: null,
  status: "ready", // WebSharePlaybackStatus
  needsGesture: false,
  error: null,
  errorTitle: "Playback error",
  pendingStartSec: null,
  lastNonZeroVolume: 1,
  draggingSeek: false,
  nudgeTargetSec: null, // pending relative-seek target (not yet sent to the <video>)
  nudgeTimer: null,
  seekLoad: null, // { since, uncached } while a seek is in flight, for the loading ring
  seekLoadTimer: null,
  hoveringSeek: false,
  hudTimer: null,
  heartbeatTimer: null,
  statePostInFlight: false,
  statePostQueued: false,
  // Pass 2
  streamToken: null, // per-stream token for /s/:token/... URLs (current movie only)
  hls: null, // active hls.js instance (null for native HLS / original)
  hlsPrefetch: null, // active JS RAM segment prefetch controller (hls.js only)
  hlsPreload: null, // handed-off detail-page RAM preload store (consumed once on Play)
  hlsCodecs: "", // CODECS attribute from the master playlist, for readable errors
  hlsStartSec: 0,
  hlsRecoveries: { network: 0, media: 0 },
  hlsBufferProfile: detectBufferProfile(),
  hlsBudgetBytes: null,
  hlsLastQuotaBackoffAt: 0,
  hlsLastQuotaAt: 0,
  startupHold: null, // Wait for a decoded frame and enough buffered data at the requested position.
  segmentRates: [], // [{ start, end, kbps }] per loaded main fragment, for the live bitrate row
  infoTimer: null,
  info: null, // WebShareMovieInfo for the current movie (null if unavailable)
  delivery: "original",
  audioTrackId: null,
  subtitleTrackId: null,
  quality: loadQuality(),
  customBitrateMbps: parseCustomBitrateMbps(loadQuality()) ?? DEFAULT_CUSTOM_BITRATE_MBPS,
  customBitrateDraftMbps: parseCustomBitrateMbps(loadQuality()) ?? DEFAULT_CUSTOM_BITRATE_MBPS,
  customQualityOpen: false,
  // WebShareVideoFormat for HLS: "h264" when this browser can't decode the source or show its HDR.
  videoFormat: "auto",
  videoFormatReason: null, // "codec" | "hdr" | "error" while videoFormat is "h264"
  videoProbe: null,
  audioFormat: "auto", // "flac" while the lossless track is sent as FLAC (?sound=flac)
  flacFailed: false, // the browser could not play FLAC for this movie: stay on AAC
  ignoreErrorsUntil: 0,
  reloading: false, // source swap in flight (audio switch / retry): ignore element errors, keep reported position
  resumePlaying: true,
  lastPositionSec: 0,
  tapAt: null, // Date.now() of the home page's Play tap, until the first stream start logs it
  tapToStartMovieMs: null,
  subStyle: { size: 1, brightness: 1, color: "white", background: false },
  subTrackEl: null,
  subTrackBlobUrl: null,
  subLoadSeq: 0,
  subLoadedKey: null,
  subCues: [],
  subCueKeys: new Set(),
  subPgsCues: [],
  subPgsCueKeys: new Set(),
  subPgsDrawSeq: 0,
  lastRenderedPgsKey: "",
  subPagesLoaded: new Set(),
  subPagesInFlight: new Map(),
  subPagesFailedAt: new Map(),
  subAbort: null,
  subErrorShown: false,
  lastRenderedCueKey: "",
  nativeFullscreen: false,
  pseudoFullscreen: false, // iPhone: the stage (and its host frame) fills the screen; there is no element fullscreen
  forceLandscape: false, // iPhone: CSS 90deg rotated landscape while physically in portrait
  videoFill: false, // iPhone landscape: object-fit: cover zoom to eliminate windowboxing on scope remuxes
  openMenu: null,
  sheetResume: false,
  subSettingsOpen: false,
  showAllAudio: false,
  showAllSubs: false,
};

const SUB_SIZE_MIN = 0.5;
const SUB_SIZE_MAX = 2;
const SUB_BRIGHTNESS_MIN = 0.2;
const SUB_BRIGHTNESS_MAX = 1;
const SUB_POS_MIN = 20;
const SUB_POS_MAX = 108;

/**
 * Set when the home page opened this player in a frame (Play pressed on this device). Fullscreen then
 * belongs to that frame element in the parent document, and leaving the player closes the frame.
 */
const hostFrame = (() => {
  try {
    if (window.parent === window || window.parent.location.origin !== window.location.origin) return null;
    return window.frameElement || null;
  } catch {
    return null;
  }
})();
const fullscreenDoc = hostFrame ? hostFrame.ownerDocument : document;
const fullscreenTarget = hostFrame || stage;
/**
 * iPhone: no element fullscreen, only Apple's own video player (webkitEnterFullscreen). We stay in our
 * HUD (inline) and make "fullscreen" a pseudo-fullscreen that fills the screen; Apple's player is one
 * explicit button away. iPad, Android and desktops have element fullscreen and never take this path.
 */
const nativeFullscreenOnly = typeof fullscreenTarget.requestFullscreen !== "function" &&
  typeof fullscreenTarget.webkitRequestFullscreen !== "function" &&
  typeof video.webkitEnterFullscreen === "function";

function notifyHost(type, detail = {}) {
  window.parent.postMessage({ ...detail, type }, window.location.origin);
}

function canPersistLocalPrefs() {
  return Boolean(state.capabilities.persistTrackChoices);
}

/** A track the viewer picked: remember it for this movie on every Lumex player. Best effort (older hosts refuse it). */
function rememberTrackChoice(movieId, choice) {
  if (!movieId || !state.capabilities?.rememberTracks) return;
  // The page's cached movie info (and so its next Play preload) must pick up the new choice.
  void saveTrackChoice(movieId, choice).then(() => notifyHost("lumex-player-tracks", { movieId }), () => {});
}

function clearExpiryTimer() {
  if (state.sessionExpiryTimer !== null) {
    window.clearTimeout(state.sessionExpiryTimer);
    state.sessionExpiryTimer = null;
  }
}

function scheduleExpiryCheck(session) {
  clearExpiryTimer();
  if (!isBrowserSession(session)) return;
  const expiresAtMs = Number(session.expiresAtMs);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return;
  const delay = Math.min(2_147_483_647, Math.max(1000, expiresAtMs - Date.now() + 250));
  state.sessionExpiryTimer = window.setTimeout(async () => {
    state.sessionExpiryTimer = null;
    if (!isBrowserSession(state.session)) return;
    try {
      const fresh = await getSession();
      if (!isBrowserSession(fresh)) {
        handleSessionExpired();
        return;
      }
      state.session = fresh;
      state.capabilities = getSessionCapabilities(fresh);
      scheduleExpiryCheck(fresh);
    } catch (err) {
      if (err && err.status === 401) handleSessionExpired();
    }
  }, delay);
}

function handleSessionExpired() {
  window.clearInterval(leaseTimer);
  leaseTimer = null;
  clearExpiryTimer();
  state.sessionSeq += 1;
  state.movieId = null;
  state.pendingStartSec = null;
  state.needsGesture = false;
  state.error = null;
  state.errorTitle = "Playback error";
  state.reloading = false;
  state.info = null;
  state.audioTrackId = null;
  state.subtitleTrackId = null;
  state.showAllAudio = false;
  state.showAllSubs = false;
  state.streamToken = null;
  state.lastPositionSec = 0;
  state.moviesById.clear();
  primedToken = null;
  cancelNudge();
  endSeekLoad();
  closeMenus();
  setInfoPanelOpen(false);
  renderCue(null);
  clearHlsPreload("expired");
  stopMediaElement();
  stage.hidden = true;
  $("hudMovieTitle").textContent = "";
  const topTitle = $("hudTopTitle");
  if (topTitle) topTitle.textContent = "";
  $("infoRows").replaceChildren();
  if (state.events) {
    state.events.close();
    state.events = null;
  }
  state.session = null;
  state.capabilities = getSessionCapabilities(null);
  clearSessionState();
  clearMovieInfoCache();
  void exitFullscreen();
  if (hostFrame) {
    notifyHost("lumex-player-expired");
  } else {
    setLoginNotice("expired");
    window.location.replace("/login");
  }
}

function redirectToPairing(err) {
  if (state.capabilities.isBrowser || (err && err.code === "unauthenticated")) {
    handleSessionExpired();
    return;
  }
  clearExpiryTimer();
  clearHlsPreload("expired");
  stopMediaElement();
  if (state.events) {
    state.events.close();
    state.events = null;
  }
  if (hostFrame) notifyHost("lumex-player-unpaired");
  else window.location.replace("/?role=player");
}

function getFiniteDuration() {
  if (Number.isFinite(video.duration) && video.duration > 0) {
    return video.duration;
  }
  const movie = state.movieId ? state.moviesById.get(state.movieId) : null;
  if (movie && Number.isFinite(movie.durationSec) && movie.durationSec > 0) {
    return movie.durationSec;
  }
  return null;
}

function reportedPosition() {
  // While a source swap is in flight currentTime is 0; keep reporting where we will resume.
  if ((state.reloading || video.readyState < 1) && state.pendingStartSec !== null) {
    return Math.max(0, state.pendingStartSec);
  }
  return Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
}

function buildStatePayload() {
  const duration = getFiniteDuration();
  const payload = {
    screenId: (state.session && state.session.deviceId) || "",
    sessionSeq: state.sessionSeq,
    status: state.status,
    positionSec: reportedPosition(),
    volume: Number.isFinite(video.volume) ? Math.max(0, Math.min(1, video.volume)) : 1,
    muted: Boolean(video.muted),
  };

  if (state.movieId) {
    payload.movieId = state.movieId;
  }
  if (duration !== null) {
    payload.durationSec = duration;
  }
  if (state.movieId) {
    if (state.audioTrackId) payload.audioTrackId = state.audioTrackId;
    // null (not undefined) means "subtitles off"; undefined means unknown.
    payload.subtitleTrackId = state.subtitleTrackId;
  }
  if (state.needsGesture) {
    payload.needsGesture = true;
  }
  if (state.error) {
    payload.error = state.error;
  }
  return payload;
}

async function flushStateReport() {
  if (!state.session || !state.session.paired || state.session.role !== "player") return;
  if (state.statePostInFlight) {
    state.statePostQueued = true;
    return;
  }
  state.statePostInFlight = true;
  try {
    await postPlayerState(buildStatePayload());
  } catch (err) {
    if (err && err.status === 401) {
      return;
    }
  } finally {
    state.statePostInFlight = false;
    if (state.statePostQueued) {
      state.statePostQueued = false;
      flushStateReport();
    }
  }
}

function syncHeartbeat() {
  if (state.status === "playing") {
    if (state.heartbeatTimer === null) {
      state.heartbeatTimer = window.setInterval(() => {
        if (state.status === "playing") {
          flushStateReport();
        }
      }, HEARTBEAT_MS);
    }
  } else if (state.heartbeatTimer !== null) {
    window.clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
}

function setStatus(nextStatus, errorMsg = null, errorTitle = "Playback error") {
  const changed = state.status !== nextStatus;
  state.status = nextStatus;
  if (changed) reportViewerState(nextStatus === "paused" || nextStatus === "ended");
  state.error = errorMsg;
  state.errorTitle = errorTitle || "Playback error";
  syncHeartbeat();
  updatePlaybackUi();
  flushStateReport();
  keepAwake.refresh();
  syncMediaSession();
}

// ---------- Screen wake lock + Media Session (keyboard media keys, OS media overlays) ----------

// Browsers keep the screen on for playing video anyway; the wake lock also covers loading and
// buffering. Native only: secure contexts (the HTTPS domain), no hidden-video fallback on a TV.
const keepAwake = createKeepAwake({
  wanted: () => Boolean(state.movieId) && ["loading", "buffering", "playing"].includes(state.status),
});
const setMediaMetadata = createMediaMetadataSetter();

function syncMediaSession() {
  if (!mediaSessionSupported()) return;
  if (!state.movieId) {
    setMediaMetadata(null);
    navigator.mediaSession.playbackState = "none";
    return;
  }
  const movie = state.moviesById.get(state.movieId);
  const poster = movie && typeof movie.posterUrl === "string" && movie.posterUrl.startsWith("/") ? movie.posterUrl : "";
  setMediaMetadata({
    title: (movie && movie.title) || "Playing movie",
    artist: movie && movie.year ? String(movie.year) : "",
    album: "Lumex",
    ...(poster ? { artworkUrl: poster } : {}),
  });
  navigator.mediaSession.playbackState = state.status === "playing" || state.status === "buffering" ? "playing" : "paused";
  syncMediaPosition();
}

function syncMediaPosition() {
  if (!state.movieId || state.reloading) return;
  setMediaPosition(getFiniteDuration() ?? NaN, reportedPosition(), video.playbackRate || 1);
}

function bindMediaSession() {
  if (!mediaSessionSupported()) return;
  setMediaAction("play", () => {
    if (!state.movieId) return;
    if (video.ended) seekTo(0);
    void attemptPlay();
  });
  setMediaAction("pause", () => {
    if (state.movieId) pausePlayback();
  });
  setMediaAction("stop", () => {
    if (state.movieId) void stopPlayback();
  });
  setMediaAction("seekbackward", (details) => {
    if (!state.movieId) return;
    const step = Number(details && details.seekOffset) || 10;
    seekTo(reportedPosition() - step);
  });
  setMediaAction("seekforward", (details) => {
    if (!state.movieId) return;
    const step = Number(details && details.seekOffset) || 10;
    seekTo(reportedPosition() + step);
  });
  setMediaAction("seekto", (details) => {
    const target = Number(details && details.seekTime);
    if (!state.movieId || !Number.isFinite(target)) return;
    seekTo(target, { fast: Boolean(details.fastSeek) });
  });
  for (const name of ["loadedmetadata", "durationchange", "seeked", "ratechange"]) {
    video.addEventListener(name, syncMediaPosition);
  }
}

function isFullscreenActive() {
  return Boolean(
    state.pseudoFullscreen ||
    fullscreenDoc.fullscreenElement ||
    fullscreenDoc.webkitFullscreenElement ||
    video.webkitDisplayingFullscreen
  );
}

async function enterFullscreen() {
  try {
    if (typeof fullscreenTarget.requestFullscreen === "function") {
      await fullscreenTarget.requestFullscreen();
      return true;
    }
    if (typeof fullscreenTarget.webkitRequestFullscreen === "function") {
      fullscreenTarget.webkitRequestFullscreen();
      return true;
    }
    if (nativeFullscreenOnly) {
      setPseudoFullscreen(true);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function exitFullscreen() {
  setPseudoFullscreen(false);
  setForceLandscape(false);
  setVideoFill(false);
  try {
    if (fullscreenDoc.fullscreenElement && typeof fullscreenDoc.exitFullscreen === "function") {
      await fullscreenDoc.exitFullscreen();
    } else if (fullscreenDoc.webkitFullscreenElement && typeof fullscreenDoc.webkitExitFullscreen === "function") {
      fullscreenDoc.webkitExitFullscreen();
    } else if (video.webkitDisplayingFullscreen && typeof video.webkitExitFullscreen === "function") {
      video.webkitExitFullscreen();
    }
  } catch {
    // Ignore fullscreen exit failures
  }
}

/**
 * iPhone "fullscreen": the stage fills the whole screen (safe areas padded by the HUD) and follows
 * rotation. Inside the home page's frame, the host page sizes that frame to the screen too.
 */
function setPseudoFullscreen(on) {
  if (state.pseudoFullscreen === on) return;
  state.pseudoFullscreen = on;
  document.documentElement.classList.toggle("pseudo-fullscreen", on);
  stage.classList.toggle("pseudo-fullscreen", on);
  if (hostFrame) notifyHost("lumex-player-fullscreen", { active: on });
  window.scrollTo(0, 0);
  updateFullscreenButton();
}

/**
 * iOS reports no safe-area insets inside a frame, so the player reads the host page's insets
 * (notch, home indicator) and pads its HUD by whichever is larger. iPhone frames only: elsewhere
 * the frame goes element-fullscreen and the HUD keeps its own insets.
 */
function syncHostSafeArea() {
  if (!hostFrame || !nativeFullscreenOnly) return;
  try {
    const doc = hostFrame.ownerDocument;
    const probe = doc.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    for (const [name, value] of [["position", "fixed"], ["top", "0"], ["left", "0"], ["visibility", "hidden"], ["pointer-events", "none"]]) {
      probe.style.setProperty(name, value);
    }
    const sides = ["top", "right", "bottom", "left"];
    for (const side of sides) probe.style.setProperty(`padding-${side}`, `env(safe-area-inset-${side})`);
    doc.body.append(probe);
    const computed = doc.defaultView.getComputedStyle(probe);
    for (const side of sides) {
      document.documentElement.style.setProperty(`--host-safe-${side}`, computed.getPropertyValue(`padding-${side}`) || "0px");
    }
    probe.remove();
  } catch {
    // The HUD keeps its own env() insets.
  }
}

function isPhysicallyLandscape() {
  if (typeof window.matchMedia === "function" && window.matchMedia("(orientation: landscape)").matches) {
    return true;
  }
  return window.innerWidth > window.innerHeight;
}

const FILL_EXPAND_PATH = "M9.5 12H6m0 0 2-2m-2 2 2 2M14.5 12H18m0 0-2-2m2 2-2 2";
const FILL_FIT_PATH = "M6 12h3.5m0 0-2-2m2 2-2 2M18 12h-3.5m0 0 2-2m-2 2 2 2";

function isEffectiveLandscape() {
  return isPhysicallyLandscape() || state.forceLandscape;
}

function syncVideoFill() {
  const landscape = isEffectiveLandscape();
  const active = Boolean(state.videoFill) && landscape;
  stage.classList.toggle("video-fill", active);
  const fillBtn = $("videoFillBtn");
  if (fillBtn) {
    fillBtn.hidden = !landscape;
    fillBtn.setAttribute("aria-pressed", state.videoFill ? "true" : "false");
    fillBtn.setAttribute("aria-label", state.videoFill ? "Fit to screen" : "Fill screen");
    fillBtn.title = state.videoFill ? "Fit to screen" : "Fill screen";
  }
  const fillPath = $("videoFillPath");
  if (fillPath) fillPath.setAttribute("d", state.videoFill ? FILL_FIT_PATH : FILL_EXPAND_PATH);
}

function setVideoFill(on) {
  state.videoFill = Boolean(on);
  syncVideoFill();
}

/**
 * Phones get a larger, touch-first HUD (title top-left, big centre transport, labelled track buttons
 * under the seek bar). touch-hud: a coarse pointer on a phone-sized screen; touch-hud-wide: that
 * phone held (or CSS-rotated) landscape, where the buttons have room for their labels.
 */
function syncTouchHud() {
  const media = (query) => typeof window.matchMedia === "function" && Boolean(window.matchMedia(query).matches);
  const shortSide = Math.min(Number(window.innerWidth) || 0, Number(window.innerHeight) || 0);
  const touch = media("(pointer: coarse)") && shortSide > 0 && shortSide <= 600;
  stage.classList.toggle("touch-hud", touch);
  stage.classList.toggle("touch-hud-wide", touch && isEffectiveLandscape());
}

function setupTouchHud() {
  syncTouchHud();
  window.addEventListener("resize", syncTouchHud);
  window.addEventListener("orientationchange", syncTouchHud);
}

function setForceLandscape(on) {
  const next = Boolean(on) && nativeFullscreenOnly && !isPhysicallyLandscape();
  state.forceLandscape = next;
  document.documentElement.classList.toggle("force-landscape", next);
  stage.classList.toggle("force-landscape", next);
  syncTouchHud();
  const rotateBtn = $("rotateBtn");
  if (rotateBtn) {
    rotateBtn.setAttribute("aria-pressed", next ? "true" : "false");
    rotateBtn.setAttribute("aria-label", next ? "Exit landscape" : "Rotate to landscape");
    rotateBtn.title = next ? "Exit landscape" : "Rotate to landscape";
  }
  syncVideoFill();
}

function syncRotateButton() {
  if (!nativeFullscreenOnly) return;
  const landscape = isPhysicallyLandscape();
  if (landscape && state.forceLandscape) {
    setForceLandscape(false);
  }
  const rotateBtn = $("rotateBtn");
  if (rotateBtn) rotateBtn.hidden = landscape;
  syncVideoFill();
}

/**
 * iPhone only: Audio, Subtitles, Quality, and Info stay bottom-right; AirPlay (when available),
 * Fill screen (landscape) and Rotate (portrait) live top-right.
 * Each iOS video API is called directly in its tap.
 */
function setupIosPresentationControls() {
  if (!nativeFullscreenOnly) return;
  stage.classList.add("ios-controls");
  // Safari on iPhone has no page fullscreen: the player always fills the screen while a movie is open.
  $("fullscreenBtn").hidden = true;
  $("videoFillBtn")?.addEventListener("click", () => {
    closeMenus();
    setVideoFill(!state.videoFill);
    bumpHud();
  });

  // Two-finger pinch on the picture toggles Fill screen / Fit to screen in landscape.
  let pinchStartDist = 0;
  let pinchDone = false;
  const touchDist = (touches) => Math.hypot(
    touches[0].clientX - touches[1].clientX,
    touches[0].clientY - touches[1].clientY,
  );
  stage.addEventListener("touchstart", (event) => {
    if (!event.touches || event.touches.length !== 2 || !isEffectiveLandscape()) {
      pinchStartDist = 0;
      pinchDone = false;
      return;
    }
    if (event.target && event.target.closest && event.target.closest("input, .hud-bar, .hud-menu, .info-panel, .player-hud-top")) return;
    pinchStartDist = touchDist(event.touches);
    pinchDone = false;
  }, { passive: true });
  stage.addEventListener("touchmove", (event) => {
    if (!pinchStartDist || pinchDone || !event.touches || event.touches.length !== 2 || !isEffectiveLandscape()) return;
    const ratio = touchDist(event.touches) / pinchStartDist;
    if (ratio > 1.18 && !state.videoFill) {
      pinchDone = true;
      setVideoFill(true);
    } else if (ratio < 0.85 && state.videoFill) {
      pinchDone = true;
      setVideoFill(false);
    }
  }, { passive: true });
  stage.addEventListener("touchend", (event) => {
    if (!event.touches || event.touches.length < 2) {
      pinchStartDist = 0;
      pinchDone = false;
    }
  }, { passive: true });

  const rotateBtn = $("rotateBtn");
  if (rotateBtn) {
    rotateBtn.addEventListener("click", () => {
      setForceLandscape(!state.forceLandscape);
      bumpHud();
    });
    syncRotateButton();
    window.addEventListener("resize", syncRotateButton);
    window.addEventListener("orientationchange", syncRotateButton);
    if (typeof window.matchMedia === "function") {
      const mq = window.matchMedia("(orientation: landscape)");
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", syncRotateButton);
      else if (typeof mq.addListener === "function") mq.addListener(syncRotateButton);
    }
  }

  const airplayBtn = $("airplayBtn");
  if (window.WebKitPlaybackTargetAvailabilityEvent && typeof video.webkitShowPlaybackTargetPicker === "function") {
    video.addEventListener("webkitplaybacktargetavailabilitychanged", (event) => {
      airplayBtn.hidden = event.availability !== "available";
    });
    airplayBtn.addEventListener("click", () => {
      closeMenus();
      try {
        video.webkitShowPlaybackTargetPicker();
      } catch {
        // No picker (no source yet); the button stays.
      }
    });
  }
}

function updateFullscreenButton() {
  const active = isFullscreenActive();
  $("fullscreenPath").setAttribute("d", active ? FS_EXIT_PATH : FS_ENTER_PATH);
  $("fullscreenBtn").setAttribute("aria-label", active ? "Exit fullscreen" : "Enter fullscreen");
}

function updateVolumeUi() {
  const effectivePct = video.muted ? 0 : Math.round((Number.isFinite(video.volume) ? video.volume : 1) * 100);
  volumeRange.value = String(effectivePct);
  setRangeFill(volumeRange);
  const muted = video.muted || effectivePct === 0;
  $("volumeWavesPath").setAttribute("d", muted ? MUTED_PATH : WAVES_PATH);
  $("muteBtn").setAttribute("aria-label", muted ? "Unmute" : "Mute");
}

function updateTimelineUi(overrideSec = null) {
  const duration = getFiniteDuration() || 0;
  const current = overrideSec !== null
    ? overrideSec
    : state.nudgeTargetSec !== null
      ? state.nudgeTargetSec
      : (Number.isFinite(video.currentTime) ? video.currentTime : 0);
  const forceHours = duration >= 3600;

  seekRange.max = String(Math.max(0, Math.floor(duration)));
  if (!state.draggingSeek || overrideSec !== null) {
    seekRange.value = String(Math.max(0, Math.min(Math.floor(duration || current), Math.floor(current))));
    setRangeFill(seekRange);
  }
  $("elapsedLabel").textContent = formatClock(current, forceHours);
  $("durationLabel").textContent = duration > 0 ? `-${formatClock(Math.max(0, duration - current), forceHours)}` : "--:--";
  seekRange.setAttribute("aria-valuetext", formatClock(current, forceHours));
}

/** Buffered-ahead range of the playhead as --buffered on the scrubber track (CSSOM, CSP-safe). */
function updateBufferedUi() {
  const duration = getFiniteDuration();
  let pct = 0;
  if (duration && state.movieId) {
    const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i += 1) {
      if (ranges.start(i) <= current + 0.5 && ranges.end(i) >= current) {
        pct = Math.max(0, Math.min(100, (ranges.end(i) / duration) * 100));
        break;
      }
    }
  }
  seekRange.style.setProperty("--buffered", `${pct}%`);
}

function updatePlaybackUi() {
  const hasMovie = Boolean(state.movieId);
  if (hasMovie) hideBootSpinner();
  stage.hidden = !hasMovie;

  if (!hasMovie) {
    updateBufferedUi();
    return;
  }

  const isPlaying = state.status === "playing";
  $("playPausePath").setAttribute("d", isPlaying ? PAUSE_PATH : PLAY_PATH);
  $("playPauseBtn").setAttribute(
    "aria-label",
    isPlaying ? "Pause" : state.status === "ended" ? "Replay" : "Play"
  );

  const showBuffering = (state.status === "loading" || state.status === "buffering" || seekLoading()) &&
    !state.needsGesture && !state.error;
  $("bufferingOverlay").hidden = !showBuffering;
  // Spinner only: the center transport would sit on top of it while loading.
  $("hudCenterTransport").hidden = showBuffering;

  $("gestureOverlay").hidden = !state.needsGesture || Boolean(state.error);
  $("errorOverlay").hidden = !state.error;
  if (state.error) {
    const titleEl = $("errorTitle");
    if (titleEl) titleEl.textContent = state.errorTitle || "Playback error";
    $("errorMessage").textContent = state.error;
  }

  updateTimelineUi();
  updateVolumeUi();
  updateFullscreenButton();

  if (state.status !== "playing" || state.needsGesture || state.draggingSeek || state.nudgeTargetSec !== null || state.error || state.openMenu) {
    keepHudVisible();
  }
}

function keepHudVisible() {
  stage.classList.add("hud-visible");
  stage.classList.remove("cursor-hidden");
  if (state.hudTimer !== null) {
    window.clearTimeout(state.hudTimer);
    state.hudTimer = null;
  }
}

function hudCanHide() {
  return state.status === "playing" && !state.needsGesture && !state.draggingSeek && state.nudgeTargetSec === null &&
    !state.error && !state.openMenu;
}

function bumpHud() {
  keepHudVisible();
  if (hudCanHide()) {
    state.hudTimer = window.setTimeout(() => {
      state.hudTimer = null;
      if (hudCanHide()) {
        stage.classList.remove("hud-visible");
        stage.classList.add("cursor-hidden");
      }
    }, HUD_HIDE_DELAY_MS);
  }
}

function renderMovieHeader(movieId) {
  const movie = state.moviesById.get(movieId);
  const title = (movie && movie.title) || "Playing movie";
  $("hudMovieTitle").textContent = title;
  const topTitle = $("hudTopTitle");
  if (topTitle) topTitle.textContent = title;
  $("gestureMovieTitle").textContent = title;
  document.title = movie ? `${movie.title} · Lumex` : "Lumex · Player";
}

async function ensureMovieKnown(movieId) {
  if (state.moviesById.has(movieId)) return;
  try {
    const library = await getLibrary();
    state.moviesById.clear();
    for (const movie of (library && library.movies) || []) {
      state.moviesById.set(movie.id, movie);
    }
  } catch {
    // Keep going even if metadata refresh fails
  }
}

function clearHlsPreload(reason = "clear") {
  const preload = state.hlsPreload;
  state.hlsPreload = null;
  if (!preload) return;
  try {
    preload.store?.clear?.(reason);
  } catch {
    // Ignore store clear errors
  }
  if (preload.streamToken && state.capabilities?.isBrowser) {
    const token = preload.streamToken;
    preload.streamToken = null;
    void apiFetch("/api/playback", { method: "POST", body: { token, stop: true }, keepalive: true }).catch(() => {});
  }
}

/**
 * The home page's Play tap time (Date.now()) for this movie, for the stream log's start-up timing:
 * `sinceTapMs` on the start events, and `toStartMovieMs` (frame load and session) on "start".
 */
function takeHostTap(movieId) {
  state.tapAt = null;
  state.tapToStartMovieMs = null;
  let tap = null;
  try {
    tap = hostFrame && hostFrame.lumexTap;
    if (hostFrame) hostFrame.lumexTap = null;
  } catch {
    tap = null;
  }
  if (!tap || tap.movieId !== movieId || !Number.isFinite(tap.at) || tap.at <= 0) return;
  state.tapAt = tap.at;
  state.tapToStartMovieMs = Math.max(0, Date.now() - tap.at);
}

function takeHostPreload(movieId, startSec) {
  const preload = hostFrame && hostFrame.lumexPreload ? hostFrame.lumexPreload : null;
  if (!preload) return null;
  hostFrame.lumexPreload = null;
  const targetStart = Number.isFinite(startSec) && startSec > 0 ? Math.floor(startSec) : 0;
  const startMatches = Math.abs(targetStart - (preload.startSec || 0)) <= 15 ||
    Boolean(preload.store && preload.store.coversTime && preload.store.coversTime(targetStart));
  if (preload.movieId !== movieId || !startMatches || !preload.store || !preload.store.hasData) {
    preload.releaseOrClear?.();
    return null;
  }
  preload.markConsumed?.();
  return preload;
}

function teardownHls(keepPreload = false) {
  if (!keepPreload) clearHlsPreload("teardown");
  if (state.hlsPrefetch) {
    const prefetch = state.hlsPrefetch;
    state.hlsPrefetch = null;
    try {
      prefetch.destroy();
    } catch {
      // Ignore prefetch destroy errors
    }
  }
  if (state.hls) {
    const instance = state.hls;
    state.ignoreErrorsUntil = performance.now() + 1000;
    state.hls = null; // detach first so the element error from revoking the blob URL is ignored
    try {
      instance.destroy();
    } catch {
      // Ignore destroy errors
    }
  }
}

function stopMediaElement() {
  cancelStartupHold();
  try {
    video.pause();
  } catch {
    // Ignore pause errors
  }
  teardownHls();
  streamStats.stop();
  removeSubtitleTrackElement();
  video.removeAttribute("src");
  video.load();
}

function retryCompatibleStream() {
  if (!state.movieId || !state.copyDolby) return false;
  void reloadHls(() => {
    state.dolbyFailed = true;
    state.copyDolby = false;
  }, true);
  return true;
}

async function attemptPlay() {
  const seq = state.sessionSeq;
  if (!state.movieId) return;
  cancelStartupHold();
  try {
    streamStats.startupEvent("play-request");
    await video.play();
    if (seq !== state.sessionSeq) return;
    state.needsGesture = false;
    state.error = null;
    updatePlaybackUi();
    bumpHud();
  } catch (err) {
    if (seq !== state.sessionSeq) return;
    if (err && err.name === "NotAllowedError") {
      state.needsGesture = true;
      setStatus("paused");
    } else if (err && err.name !== "AbortError") {
      if (retryCompatibleStream()) return;
      failPlayback("Browser could not start video playback.");
    }
  }
}

function deliveryFor(movieId, info) {
  const movie = state.moviesById.get(movieId);
  const value = (info && info.delivery) || (movie && movie.delivery);
  return value === "original" ? "original" : "hls";
}

/** Media, HLS and subtitle URLs for the current stream token. */
function streamUrl(kind, movieId, rest = "") {
  return `/s/${encodeURIComponent(state.streamToken || "")}/${kind}/${encodeURIComponent(movieId)}${rest}`;
}

function hlsUrl(movieId, audioTrackId, quality, videoFormat, audioFormat, startSec) {
  const base = streamUrl("hls", movieId, "/master.m3u8");
  const query = hlsMasterQuery({
    startSec,
    isBrowser: Boolean(state.capabilities.isBrowser),
    copyDolby: state.copyDolby,
    nativeHls: isNativeHlsPreferred(video),
    audioTrackId,
    quality,
    info: state.info,
    videoFormat,
    audioFormat,
    // Older public gateways reject unknown query keys before Safari can load the playlist.
    videoReason: state.videoFormatReason && (!state.capabilities.isBrowser || state.session?.supportsVideoReason === true)
      ? (state.videoProbe || state.videoFormatReason)
      : null,
  });
  return query ? `${base}?${query}` : base;
}

function videoFormatEnv() {
  return mediaEnv(video, window);
}

/** Pick ?video= for the current movie and quality. A runtime decode failure ("error") sticks. */
async function decideVideoFormat(quality = state.quality) {
  if (state.videoFormatReason === "error") return;
  const source = state.delivery === "hls" && state.info ? state.info.sourceVideo : null;
  let choice = { format: "auto", reason: null };
  try {
    state.videoProbe = null;
    choice = await chooseVideoFormat(source, quality, {
      ...videoFormatEnv(),
      onVideoRejection: (probe) => { state.videoProbe = probe; },
    });
  } catch {
    // Capability APIs failed: keep the source codec; the decode-error fallback still applies.
  }
  state.videoFormat = choice.format;
  state.videoFormatReason = choice.reason;
}

function audioTrackById(trackId) {
  const tracks = (state.info && state.info.audioTracks) || [];
  return tracks.find((t) => t.id === trackId);
}

/** Pick ?sound= for a track and quality. A runtime FLAC failure sticks for the movie. */
async function decideAudioFormat(trackId = state.audioTrackId, quality = state.quality) {
  let format = "auto";
  if (!state.flacFailed && state.delivery === "hls" && state.info) {
    try {
      const capped = Boolean(state.info.playback && state.info.playback.mode === "transcoded");
      const env = videoFormatEnv();
      if (iphoneFlacFailed(env, state.movieId, trackId)) return "auto";
      format = await chooseAudioFormat(audioTrackById(trackId), quality, { capped }, env);
    } catch {
      format = "auto";
    }
  }
  return format;
}

/**
 * The browser rejected the lossless stream: go back to AAC for this movie. Tried before the H.264
 * fallback, because FLAC is the newer and less proven half. Returns true when a reload started.
 */
function fallBackFromFlac() {
  if (!state.movieId || state.delivery !== "hls" || state.audioFormat !== "flac") return false;
  reloadHls(() => {
    state.audioFormat = "auto";
    // Keep the existing movie-wide fallback when per-track storage isn't used.
    state.flacFailed = !rememberIphoneFlacFailure(videoFormatEnv(), state.movieId, state.audioTrackId);
  });
  return true;
}

/**
 * The browser rejected the stream it was sent: ask the host for H.264 once per movie. Returns true
 * when a reload started (the caller must not report the error).
 */
function fallBackToH264() {
  if (!state.movieId || state.delivery !== "hls" || state.videoFormat === "h264") return false;
  if (!state.info || !state.info.sourceVideo) return false;
  reloadHls(() => {
    state.videoFormat = "h264";
    state.videoFormatReason = "error";
    state.videoProbe = null;
  });
  return true;
}

function describeHlsError(data) {
  const details = (data && data.details) || "";
  if (details === "manifestIncompatibleCodecsError" || details === "bufferAddCodecError" || details === "bufferIncompatibleCodecsError") {
    return codecErrorMessage(state.hlsCodecs);
  }
  if (data && data.type === "networkError") return "Network error while streaming from the host.";
  if (data && data.type === "mediaError") return "This browser could not decode the video stream.";
  return "Could not play this video stream.";
}

function parseHlsHttpError(data) {
  const status = Number(data && data.response && data.response.code) || 0;
  if (!status) return null;
  let body = null;
  const rawText = (data.response && typeof data.response.text === "string" && data.response.text)
    || (data.networkDetails && typeof data.networkDetails.responseText === "string" && data.networkDetails.responseText)
    || "";
  if (rawText) {
    try { body = JSON.parse(rawText); } catch { body = null; }
  }
  let retryAfterSec = 0;
  if (data.networkDetails && typeof data.networkDetails.getResponseHeader === "function") {
    const header = Number(data.networkDetails.getResponseHeader("retry-after"));
    if (Number.isFinite(header) && header > 0) retryAfterSec = Math.ceil(header);
  }
  return { status, body, code: body && typeof body.error === "string" ? body.error : "", retryAfterSec };
}

let leaseTimer = null;
let viewerReportSeq = 0;
let legacyViewerGateway = false;

function viewerLease(token, stop, heartbeat = false) {
  const positionSec = video.currentTime;
  const status = state.status === "loading" ? (state.resumePlaying ? "buffering" : "paused") : state.status;
  if (status === "buffering") return stop ? { token, stop } : { token, stop, status, reportSeq: ++viewerReportSeq };
  if (!["playing", "paused", "ended"].includes(status)) return { token, stop };
  const report = { token, stop, status, reportSeq: ++viewerReportSeq };
  if (state.reloading || video.seeking || !Number.isFinite(positionSec) || positionSec <= 0 ||
      (heartbeat && status !== "playing")) return report;
  return { ...report, positionSec, durationSec: getFiniteDuration() ?? 0 };
}

async function postViewerLease(body, keepalive = false) {
  const post = (payload) => apiFetch("/api/playback", { method: "POST", body: payload, keepalive });
  const { token, stop, positionSec, durationSec, status } = body;
  const legacy = () => post(positionSec === undefined ? { token, stop } : { token, stop, positionSec, durationSec, status });
  if (legacyViewerGateway) return legacy();
  try {
    return await post(body);
  } catch (err) {
    if (err?.status !== 400 || body.reportSeq === undefined) throw err;
    // Older gateways accept only bare leases and full progress reports.
    const result = await legacy();
    legacyViewerGateway = true;
    return result;
  }
}

function reportViewerState(keepalive = false) {
  if (!state.capabilities.isBrowser || !state.streamToken) return;
  const body = viewerLease(state.streamToken, false);
  if (body.status) void postViewerLease(body, keepalive).catch(() => {});
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) reportViewerState(true);
});

function releaseViewerPlayback() {
  window.clearInterval(leaseTimer);
  leaseTimer = null;
  if (!state.capabilities.isBrowser || !state.streamToken) return;
  const token = state.streamToken;
  state.streamToken = null;
  return postViewerLease(viewerLease(token, true), true).catch(() => {});
}

window.addEventListener("pagehide", () => {
  clearHlsPreload("pagehide");
  releaseViewerPlayback();
});

function failPlayback(message, title = "Playback error") {
  cancelStartupHold();
  clearHlsPreload("error");
  if (state.hlsPrefetch) state.hlsPrefetch.onStop("error");
  releaseViewerPlayback();
  state.reloading = false;
  state.needsGesture = false;
  setStatus("error", message, title);
}

const HLS_QUOTA_BACKOFF_COOLDOWN_MS = 2000;

function fallbackBitrateBps() {
  const kbps = state.info && state.info.playback && Number(state.info.playback.bitrateKbps);
  return Number.isFinite(kbps) && kbps > 0 ? kbps * 1000 : 0;
}

function fitHlsBuffer(hls, level) {
  const profile = state.hlsBufferProfile || detectBufferProfile();
  const levelBps = level && (level.averageBitrate || level.bitrate);
  const bitrateBps = levelBps > 0 ? levelBps : fallbackBitrateBps();
  const cfg = computeHlsBufferConfig(profile, {
    bitrateBps,
    budgetBytes: state.hlsBudgetBytes ?? profile.budgetBytes,
  });
  hls.config.maxBufferLength = cfg.maxBufferLength;
  hls.config.maxMaxBufferLength = cfg.maxMaxBufferLength;
  hls.config.maxBufferSize = cfg.maxBufferSize;
  hls.config.backBufferLength = cfg.backBufferLength;
}

function currentHlsLevel(hls) {
  const levels = hls && hls.levels;
  const idx = hls && Number.isInteger(hls.currentLevel) && hls.currentLevel >= 0 ? hls.currentLevel : (levels ? levels.length - 1 : -1);
  return levels && idx >= 0 ? levels[idx] : null;
}

function bufferedRanges() {
  const out = [];
  const ranges = video.buffered;
  for (let i = 0; i < (ranges ? ranges.length : 0); i += 1) out.push([ranges.start(i), ranges.end(i)]);
  return out;
}

function handleHlsBufferFull(hls, data) {
  const now = performance.now();
  state.hlsLastQuotaAt = now;
  const profile = state.hlsBufferProfile || detectBufferProfile();
  const current = state.hlsBudgetBytes ?? profile.budgetBytes;
  // Only shrink when the buffer is really near its budget; a refusal with little buffered says
  // nothing about capacity (see append-slicer.js), and shrinking would starve the rest of the session.
  const frag = data && data.frag;
  const fragBytes = frag && frag.stats && frag.stats.loaded;
  if (!isCapacityQuotaError({
    bufferedBytes: estimateBufferedBytes(state.segmentRates, bufferedRanges()),
    fragBytes,
    budgetBytes: current,
  })) return;
  if (now - state.hlsLastQuotaBackoffAt < HLS_QUOTA_BACKOFF_COOLDOWN_MS) return;
  state.hlsLastQuotaBackoffAt = now;
  const next = shrinkBudgetOnQuotaError(current, profile);
  if (next >= current) return;
  state.hlsBudgetBytes = next;
  fitHlsBuffer(hls, currentHlsLevel(hls));
}

/**
 * After QUOTA_RESTORE_AFTER_MS without a QuotaExceeded, refit the buffer lengths: hls.js lowers
 * maxMaxBufferLength on each bufferFullError and never raises it. A budget shrunk for a real
 * capacity error steps back up one notch per quiet period, not straight to full, so it does not
 * cycle through the same refusal.
 */
function maybeRestoreHlsBuffer(hls) {
  if (!state.hlsLastQuotaAt) return;
  const now = performance.now();
  if (now - state.hlsLastQuotaAt < QUOTA_RESTORE_AFTER_MS) return;
  const profile = state.hlsBufferProfile || detectBufferProfile();
  const current = state.hlsBudgetBytes ?? profile.budgetBytes;
  const next = Math.min(profile.budgetBytes, Math.ceil(current / 0.75));
  state.hlsBudgetBytes = next;
  // Keep checking until the budget is back to full.
  state.hlsLastQuotaAt = next < profile.budgetBytes ? now : 0;
  fitHlsBuffer(hls, currentHlsLevel(hls));
}

function cancelStartupHold() {
  if (!state.startupHold) return;
  if (state.startupHold.timer !== null) {
    window.clearTimeout(state.startupHold.timer);
  }
  state.startupHold = null;
}

function checkStartupHold() {
  const hold = state.startupHold;
  if (!hold) return;
  if (hold.seq !== state.sessionSeq || !state.movieId || state.error || !state.resumePlaying) {
    cancelStartupHold();
    return;
  }
  const holdSec = hold.seek ? seekHoldBufferSec(state.segmentRates) : undefined;
  const readiness = evaluateStartupReadiness({
    readyState: video.readyState,
    seeking: Boolean(video.seeking),
    currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    duration: getFiniteDuration(),
    bufferedAhead: bufferAheadSec(),
    pendingStartSec: state.pendingStartSec,
    expectedStartSec: hold.expectedStartSec,
    // Paused iPhone HLS can stop fetching after a partial resume segment.
    // A seek that needs no extra buffer still waits for the picture.
    targetBufferSec: hold.seek ? holdSec || 0.05 : hold.iphoneHls && video.readyState === 4 ? 1 : undefined,
  });
  if (hold.seek && !hold.capped && !video.seeking && video.readyState >= 2) {
    // The picture is there: from now on the wait is only for extra buffer, so keep it short.
    hold.capped = true;
    window.clearTimeout(hold.timer);
    hold.timer = window.setTimeout(() => releaseSeekHold(hold, "timeout"), SEEK_HOLD_MAX_MS);
  }
  if (readiness.ready) {
    if (hold.seek) {
      releaseSeekHold(hold, "ready");
      return;
    }
    streamStats.startupEvent("startup-ready");
    cancelStartupHold();
    void attemptPlay();
  }
}

function beginStartupHold(seq, expectedStartSec = 0) {
  cancelStartupHold();
  if (seq !== state.sessionSeq || !state.movieId || state.error || !state.resumePlaying) return;
  if (!state.hls) video.preload = "auto";
  const timer = window.setTimeout(() => {
    if (!state.startupHold || state.startupHold.seq !== seq) return;
    streamStats.startupEvent("startup-timeout");
    cancelStartupHold();
    if (seq === state.sessionSeq && state.movieId && !state.error && state.resumePlaying) {
      void attemptPlay();
    }
  }, STARTUP_HOLD_TIMEOUT_MS);
  state.startupHold = {
    seq,
    iphoneHls: !state.hls && state.delivery === "hls" && videoFormatEnv().iphoneHls,
    expectedStartSec: Number.isFinite(expectedStartSec) && expectedStartSec > 0 ? expectedStartSec : 0,
    timer,
  };
  checkStartupHold();
}

function releaseSeekHold(hold, reason) {
  if (state.startupHold !== hold) return;
  streamStats.seekHoldEvent(reason);
  cancelStartupHold();
  if (hold.seq === state.sessionSeq && state.movieId && !state.error && state.resumePlaying) void attemptPlay();
}

/**
 * A seek outside the buffer while playing through hls.js: on a connection that can't refill quickly,
 * pause until enough is buffered instead of showing a moment of video and freezing.
 */
function beginSeekHold(targetSec) {
  const holding = Boolean(state.startupHold && state.startupHold.seek);
  if (state.startupHold && !holding) return; // Startup already waits.
  if (!state.hls || (video.paused && !holding) || video.ended || isBuffered(targetSec)) {
    // A new seek back into the buffer needs no fresh wait; the current hold is released by its checks.
    return;
  }
  if (!holding && seekHoldBufferSec(state.segmentRates) === 0) return;
  cancelStartupHold();
  state.resumePlaying = true;
  const hold = { seq: state.sessionSeq, seek: true, capped: false, expectedStartSec: targetSec, timer: null };
  hold.timer = window.setTimeout(() => releaseSeekHold(hold, "timeout"), STARTUP_HOLD_TIMEOUT_MS);
  state.startupHold = hold;
  if (!video.paused) video.pause();
  setStatus("buffering");
}

function pausePlayback() {
  if (!state.movieId) return;
  const wasWaitingToStart = Boolean(state.startupHold) || (state.status === "loading" && state.resumePlaying);
  cancelStartupHold();
  state.resumePlaying = false;
  if (state.hlsPrefetch) state.hlsPrefetch.onPause();
  video.pause();
  if (wasWaitingToStart && !video.ended) {
    setStatus("paused");
  }
}

async function attachHlsJs(movieId, url, startSec, seq) {
  let Hls;
  try {
    Hls = await loadHls();
  } catch {
    if (seq === state.sessionSeq) failPlayback("Could not load the HLS player library.");
    return;
  }
  if (seq !== state.sessionSeq || state.movieId !== movieId) return;
  if (!Hls.isSupported()) {
    if (canPlayHlsNatively(video)) {
      video.src = url;
      video.load();
      return;
    }
    failPlayback("This browser can't play this stream (no Media Source support).");
    return;
  }

  state.hlsCodecs = "";
  state.hlsStartSec = startSec;
  state.hlsRecoveries = { network: 0, media: 0 };
  state.hlsBufferProfile = detectBufferProfile();
  state.hlsBudgetBytes = state.hlsBufferProfile.budgetBytes;
  state.hlsLastQuotaBackoffAt = 0;
  state.hlsLastQuotaAt = 0;
  state.segmentRates = [];
  // Before hls.js creates its SourceBuffers: slice large appends (Chrome muxed-buffer quota trap).
  installAppendSlicer(window);
  const initialBuffer = computeHlsBufferConfig(state.hlsBufferProfile, {
    bitrateBps: fallbackBitrateBps(),
    budgetBytes: state.hlsBudgetBytes,
  });
  const preloadStore = state.hlsPreload && state.hlsPreload.movieId === movieId && state.hlsPreload.store && state.hlsPreload.store.hasData
    ? state.hlsPreload.store
    : null;
  const handoff = preloadStore
    ? createPreloadHandoff(preloadStore, { baseOrigin: window.location.origin })
    : null;
  if (state.hlsPreload) state.hlsPreload.handoff = handoff;
  const prefetch = createSegmentPrefetchController({
    video,
    bufferProfile: state.hlsBufferProfile,
    fallbackBitrateBps,
    ...(handoff ? { fetchFn: handoff.wrapFetch((...args) => fetch(...args)) } : {}),
  });
  state.hlsPrefetch = prefetch;
  const defaultBaseLoader = Hls.DefaultConfig && Hls.DefaultConfig.loader;
  const baseLoader = handoff ? handoff.createBaseLoaderClass(defaultBaseLoader) : defaultBaseLoader;
  const fLoader = prefetch.policy.enabled
    ? prefetch.createFragmentLoaderClass(baseLoader)
    : (handoff ? baseLoader : undefined);
  // enableWorker:false keeps the strict CSP free of worker-src blob:. media-src blob: is still required for MSE.
  const hls = new Hls({
    enableWorker: false,
    startPosition: startSec > 0 ? startSec : -1,
    lowLatencyMode: false,
    // Segments from different host pipeline runs (detail preload, prewarm, a restart after a seek)
    // can meet with a gap of a FLAC frame or two (~0.1-0.15 s). With hls.js's 0.1 s default it
    // treats the buffer as ending there and stops loading until playback stalls at the gap.
    maxBufferHole: 0.5,
    ...initialBuffer,
    ...(fLoader ? { fLoader } : {}),
  });
  state.hls = hls;
  prefetch.attach(hls, Hls);
  streamStats.attachHls(hls, Hls);
  streamStats.attachPrefetch(prefetch, handoff);

  hls.on(Hls.Events.MANIFEST_LOADED, (_event, data) => {
    const level = data && data.levels && data.levels[0];
    const attrs = level && level.attrs;
    state.hlsCodecs = (attrs && (attrs.CODECS || attrs.codecs)) || [level && level.videoCodec, level && level.audioCodec].filter(Boolean).join(",");
  });
  hls.on(Hls.Events.ERROR, (_event, data) => {
    if (state.hls !== hls || !data) return;
    const httpErr = parseHlsHttpError(data);
    if (httpErr && httpErr.status === 401) {
      teardownHls();
      redirectToPairing({ status: 401, code: httpErr.code || "unauthenticated" });
      return;
    }
    // Like the desktop player, Auto never steps down to a transcode on its own: it buffers instead.
    // A transcode costs host GPU and CPU, and stalls were mostly host restarts, now fixed. 1080p and
    // 720p stay available in the quality menu.
    // A non-fatal error (for example a busy adaptive rung) leaves hls.js on its current level.
    if (!data.fatal) {
      if (data.details === "bufferFullError") handleHlsBufferFull(hls, data);
      return;
    }
    if (httpErr && (httpErr.status === 429 || httpErr.status === 503 || httpErr.status === 404)) {
      const classified = classifyPlaybackError(httpErr);
      if (classified.kind === "busy" || classified.kind === "rate_limited" || classified.kind === "unavailable" || classified.kind === "not_found") {
        teardownHls();
        failPlayback(classified.message, classified.title);
        return;
      }
    }
    if (httpErr && httpErr.status === 403 && state.capabilities.isBrowser) {
      teardownHls();
      getSession().then(() => {
        if (seq === state.sessionSeq) {
          const classified = classifyPlaybackError(httpErr);
          failPlayback(classified.message, classified.title);
        }
      }).catch((err) => {
        if (err && err.status === 401) handleSessionExpired();
        else if (seq === state.sessionSeq) failPlayback(describeHlsError(data));
      });
      return;
    }
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && state.hlsRecoveries.network < 1) {
      state.hlsRecoveries.network += 1;
      hls.startLoad();
      return;
    }
    const codecError = data.details === "manifestIncompatibleCodecsError" || data.details === "bufferAddCodecError" || data.details === "bufferIncompatibleCodecsError";
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !codecError && state.hlsRecoveries.media < 1) {
      state.hlsRecoveries.media += 1;
      hls.recoverMediaError();
      return;
    }
    if ((codecError || data.type === Hls.ErrorTypes.MEDIA_ERROR) && (retryCompatibleStream() || fallBackFromFlac() || fallBackToH264())) return;
    failPlayback(describeHlsError(data));
  });
  // Real bytes/second of each segment, so the info panel can show the bitrate at the playhead.
  hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
    const frag = data && data.frag;
    if (state.hls !== hls || !frag || frag.type !== "main") return;
    const bytes = frag.stats && frag.stats.loaded;
    if (!(bytes > 0) || !(frag.duration > 0)) return;
    const kbps = (bytes * 8) / frag.duration / 1000;
    const rates = state.segmentRates.filter((r) => r.start !== frag.start);
    const loading = frag.stats.loading || {};
    rates.push({ start: frag.start, end: frag.start + frag.duration, kbps, xferMs: loading.end - loading.first });
    state.segmentRates = rates.slice(-120);
  });
  // play() before MSE is attached would be aborted by the source swap, so start once the manifest is parsed.
  hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
    // Auto with a lower rung: lock the top rung (the source copy; hls.js sorts levels by bandwidth),
    // like the desktop player, which never transcodes. hls.js's bandwidth estimate is wrong here:
    // segments are produced on demand, so a sample includes pipeline start-up and encoder speed.
    const levels = data && data.levels;
    if (state.hls === hls && levels && levels.length) fitHlsBuffer(hls, levels[levels.length - 1]);
    if (state.hls === hls && levels && levels.length > 1) {
      hls.startLevel = levels.length - 1;
      hls.loadLevel = levels.length - 1;
    }
    if (state.hls === hls && seq === state.sessionSeq && state.resumePlaying) {
      beginStartupHold(seq, state.pendingStartSec ?? state.hlsStartSec);
    }
  });
  hls.on(Hls.Events.FRAG_BUFFERED, () => {
    if (state.hls !== hls) return;
    checkStartupHold();
    maybeRestoreHlsBuffer(hls);
  });
  hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
    if (state.hls === hls && data && hls.levels) fitHlsBuffer(hls, hls.levels[data.level]);
  });
  hls.on(Hls.Events.MEDIA_ATTACHED, () => {
    if (state.hls === hls) hls.loadSource(url);
  });
  hls.attachMedia(video);
}

/**
 * The first stream token for a movie, requested while the player page is still loading the library
 * (see beginPlayback). Taken once, by that movie's first attach, seconds after it was issued.
 */
let primedToken = null;

function primeStart(movieId) {
  if (!movieId) return;
  // Cached per page: startMovie's own getMovieInfo call picks up this request.
  getMovieInfo(movieId).catch(() => {});
  const request = getStreamToken(movieId);
  request.catch(() => {});
  primedToken = { movieId, request };
}

function takePrimedToken(movieId) {
  const primed = primedToken;
  primedToken = null;
  return primed && primed.movieId === movieId ? primed.request : null;
}

/** Point the <video> at the right source for the current movie/delivery/audio track. */
async function attachSource(startSec, seq) {
  const movieId = state.movieId;
  // A browser playback keeps one admission slot across track and quality changes.
  let token = null;
  let tokenErr = null;
  const reused = state.capabilities.isBrowser && state.streamToken;
  const handedToken = !reused && state.hlsPreload && state.hlsPreload.movieId === movieId && state.hlsPreload.streamToken
    ? state.hlsPreload.streamToken
    : null;
  if (handedToken) state.hlsPreload.streamToken = null;
  try {
    const answer = reused
      ? { token: state.streamToken }
      : handedToken
        ? { token: handedToken }
        : await (takePrimedToken(movieId) || getStreamToken(movieId));
    token = answer && typeof answer.token === "string" ? answer.token : null;
  } catch (err) {
    if (err && err.status === 401) {
      redirectToPairing(err);
      return;
    }
    tokenErr = err;
  }
  if (seq !== state.sessionSeq || state.movieId !== movieId) {
    // Stop or a movie switch won the race: give back the slot this request just took.
    if (token && !reused && state.capabilities.isBrowser && token !== state.streamToken) {
      void apiFetch("/api/playback", { method: "POST", body: { token, stop: true }, keepalive: true }).catch(() => {});
    }
    return;
  }
  if (!token) {
    clearHlsPreload("token-error");
    const classified = classifyPlaybackError(
      tokenErr,
      "Playback error",
      "Could not start the stream. The movie may no longer be shared."
    );
    if (classified.kind === "expired") {
      redirectToPairing(tokenErr);
      return;
    }
    failPlayback(classified.message, classified.title);
    return;
  }
  state.streamToken = token;
  if (state.capabilities.isBrowser) {
    if (!reused) reportViewerState();
    window.clearInterval(leaseTimer);
    leaseTimer = window.setInterval(() => {
      void postViewerLease(viewerLease(token, false, true)).catch((err) => {
        if (state.streamToken !== token || err.status !== 403) return;
        clearHlsPreload("expired");
  stopMediaElement();
        failPlayback("Start playback again to renew this stream.");
      });
    }, 12000);
  }
  teardownHls(true);
  video.removeAttribute("src");
  const env = videoFormatEnv();
  state.copyDolby = state.capabilities.isBrowser && !state.dolbyFailed &&
    state.delivery === "hls" && canCopyDolby(audioTrackById(state.audioTrackId), env);
  renderInfoPanel();
  streamStats.start({
    delivery: state.delivery,
    quality: state.quality,
    video: state.videoFormat || undefined,
    videoReason: state.videoProbe || state.videoFormatReason || undefined,
    audioFallback: state.flacFailed || iphoneFlacFailed(env, movieId, state.audioTrackId) ? "flac" :
      state.dolbyFailed ? "dolby" : undefined,
    audio: state.audioFormat || undefined,
    startSec: Math.round(startSec || 0),
    player: isNativeHlsPreferred(video) ? "native-hls" : "hls.js",
    hostPreload: state.hlsPreload && state.hlsPreload.movieId === movieId ? "ram" : undefined,
    ...(state.tapAt ? { tapAt: state.tapAt, toStartMovieMs: state.tapToStartMovieMs ?? undefined } : {}),
  });
  // Only the first start after a tap is timed from it; reloads and seeks are not.
  state.tapAt = null;
  state.tapToStartMovieMs = null;
  const url = hlsUrl(movieId, state.audioTrackId, state.quality, state.videoFormat, state.audioFormat, startSec);
  if (isNativeHlsPreferred(video)) {
    clearHlsPreload("native-hls");
    video.src = url;
    video.load();
    return;
  }
  await attachHlsJs(movieId, url, startSec, seq);
}

async function startMovie(movieId, startSec = 0) {
  if (!movieId) return;
  if (state.movieId !== movieId) releaseViewerPlayback();
  clearHlsPreload("new-movie");
  const initialPreload = takeHostPreload(movieId, startSec);
  takeHostTap(movieId);
  await ensureMovieKnown(movieId);

  state.sessionSeq += 1;
  const seq = state.sessionSeq;
  state.movieId = movieId;
  state.hlsPreload = initialPreload;
  // iPhone: fill the screen and lock the page so the picture can't be dragged or bounced.
  if (nativeFullscreenOnly) setPseudoFullscreen(true);
  state.needsGesture = false;
  state.error = null;
  state.reloading = true;
  state.resumePlaying = true;
  state.info = null;
  state.audioTrackId = null;
  state.subtitleTrackId = null;
  state.showAllAudio = false;
  state.showAllSubs = false;
  state.videoFormat = "auto";
  state.videoFormatReason = null;
  state.audioFormat = "auto";
  state.copyDolby = false;
  state.dolbyFailed = false;
  state.flacFailed = false;
  state.lastPositionSec = Number.isFinite(startSec) && startSec > 0 ? startSec : 0;
  state.pendingStartSec = Number.isFinite(startSec) && startSec > 0 ? startSec : null;
  cancelStartupHold();
  cancelNudge();
  endSeekLoad();
  closeMenus();
  removeSubtitleTrackElement();
  renderCue(null);
  loadSubtitleStyle(movieId);

  video.preload = "auto";
  renderMovieHeader(movieId);
  setStatus("loading");

  let info = null;
  try {
    info = await getMovieInfo(movieId);
  } catch (err) {
    if (err && err.status === 401) {
      redirectToPairing(err);
      return;
    }
    const classified = classifyPlaybackError(err);
    if (classified.kind === "busy" || classified.kind === "rate_limited" || classified.kind === "unavailable" || classified.kind === "not_found") {
      if (seq === state.sessionSeq && state.movieId === movieId) {
        failPlayback(classified.message, classified.title);
      }
      return;
    }
  }
  if (seq !== state.sessionSeq || state.movieId !== movieId) return;

  state.info = info;
  applySubtitlePosition(readLocalSubtitlePosition(movieId) ?? (info && info.subtitlePosition), false);
  state.delivery = deliveryFor(movieId, info);
  if (state.delivery !== "hls") {
    // The host never sends a browser an original file: its container would reach the browser's parsers unchecked.
    failPlayback(ORIGINAL_ONLY_REASON, "Clean this movie first");
    return;
  }
  state.audioTrackId = pickDefaultAudio(info);
  // The remembered subtitle (shared with the desktop player); applied once the source loads.
  const rememberedSub = info && info.remembered ? info.remembered.subtitleTrackId : undefined;
  if (typeof rememberedSub === "string" && isSubtitleSelectable(subtitleTracks().find((t) => t.id === rememberedSub))) {
    state.subtitleTrackId = rememberedSub;
    state.lastSubtitleTrackId = rememberedSub;
  }
  await decideVideoFormat();
  const audioFormat = await decideAudioFormat();
  if (seq !== state.sessionSeq || state.movieId !== movieId) return;
  state.audioFormat = audioFormat;
  renderTrackMenus();
  renderInfoPanel();

  await attachSource(state.pendingStartSec || 0, seq);
  if (seq !== state.sessionSeq) return;
  if (!state.hls && !state.error && state.resumePlaying) beginStartupHold(seq, state.pendingStartSec || 0);
}

/** Audio switch: reload the HLS master with ?audio=<id>, restore position and play state. */
async function switchAudio(trackId) {
  if (!state.movieId || !state.info || state.delivery !== "hls") return;
  const tracks = state.info.audioTracks || [];
  if (!trackId || trackId === state.audioTrackId || !tracks.some((t) => t.id === trackId)) return;
  const movieId = state.movieId;
  const audioFormat = await decideAudioFormat(trackId);
  if (state.movieId !== movieId) return;
  await reloadHls(() => {
    state.audioTrackId = trackId;
    state.audioFormat = audioFormat;
  });
  rememberTrackChoice(movieId, { audioTrackId: trackId });
}

/** Quality switch: reload the HLS master with ?quality=<value> (keeping ?audio=), remember the choice. */
async function switchQuality(quality) {
  if (!isValidQuality(quality) || quality === state.quality) return;
  const customMbps = parseCustomBitrateMbps(quality);
  if (customMbps !== null) state.customBitrateMbps = customMbps;
  if (canPersistLocalPrefs()) {
    try {
      localStorage.setItem(QUALITY_KEY, quality);
    } catch {
      // Storage blocked: the choice still applies to this page.
    }
  }
  if (!state.movieId || state.delivery !== "hls") {
    state.quality = quality;
    renderTrackMenus();
    return;
  }
  // 1080p and 720p convert HDR for an SDR display, so the video format can change with the quality.
  const movieId = state.movieId;
  await decideVideoFormat(quality);
  // Re-evaluate lossless audio too. iPhone Auto uses AAC even when video stays original.
  const audioFormat = await decideAudioFormat(state.audioTrackId, quality);
  if (state.movieId !== movieId) return;
  await reloadHls(() => {
    state.quality = quality;
    state.audioFormat = audioFormat;
  });
}

/** Swap the HLS source in place: same position, same play/pause state. */
async function reloadHls(apply, recovering = false) {
  const position = reportedPosition() || (recovering ? state.lastPositionSec : 0);
  const holdingToPlay = Boolean(state.startupHold) && state.resumePlaying && state.status !== "paused";
  state.resumePlaying = recovering ? state.resumePlaying && state.status !== "paused"
    : (holdingToPlay || !video.paused) && !video.ended && state.status !== "paused";
  apply();
  clearHlsPreload("reload");
  cancelStartupHold();
  state.pendingStartSec = position;
  state.reloading = true;
  state.sessionSeq += 1;
  const seq = state.sessionSeq;
  if (state.resumePlaying) video.preload = "auto";
  setStatus("loading");
  renderTrackMenus();
  renderInfoPanel();

  await attachSource(position, seq);
  if (seq !== state.sessionSeq) return;
  applySubtitleTrack();
  if (state.resumePlaying && !state.hls && !state.error) {
    beginStartupHold(seq, state.pendingStartSec || 0);
  }
}

/** The home page's browser Back stops like the Stop button: final resume point first, then "closed". */
if (hostFrame) {
  let stopRequested = false;
  window.lumexStopFromHost = () => {
    if (stopRequested) return;
    stopRequested = true;
    void stopPlayback();
  };
}

async function stopPlayback() {
  const finalReport = releaseViewerPlayback();
  state.sessionSeq += 1;
  state.movieId = null;
  state.pendingStartSec = null;
  state.needsGesture = false;
  state.error = null;
  state.reloading = false;
  state.info = null;
  state.audioTrackId = null;
  state.subtitleTrackId = null;
  state.showAllAudio = false;
  state.showAllSubs = false;
  state.streamToken = null;
  primedToken = null;
  cancelNudge();
  endSeekLoad();
  closeMenus();
  setInfoPanelOpen(false);
  renderCue(null);

  clearHlsPreload("expired");
  stopMediaElement();
  await exitFullscreen();
  // Let the parent reload the library after the host has stored the final resume point.
  if (finalReport) await Promise.race([finalReport, new Promise(resolve => setTimeout(resolve, 1200))]);

  // Tell the host (and any remote) playback stopped before leaving, then go back to the home page.
  state.status = "ready";
  syncHeartbeat();
  if (state.session && state.session.paired && state.session.role === "player") {
    try {
      await postPlayerState(buildStatePayload());
    } catch {
      // The home page reconnects either way.
    }
  }
  goHome();
}

/** The player page only exists while a movie is on screen; otherwise this device is on the home page. */
function goHome() {
  clearExpiryTimer();
  if (state.events) {
    state.events.close();
    state.events = null;
  }
  if (hostFrame) notifyHost("lumex-player-closed");
  else window.location.replace("/");
}

function isBuffered(targetSec) {
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i += 1) {
    if (targetSec >= ranges.start(i) && targetSec <= ranges.end(i) - 0.5) return true;
  }
  return false;
}

function seekLoading() {
  if (!state.seekLoad) return false;
  return state.seekLoad.uncached || performance.now() - state.seekLoad.since >= SEEK_RING_DELAY_MS;
}

/** Called as a seek is issued so the ring can show even while paused (no "waiting" fires then). */
function anticipateSeek(targetSec) {
  if (state.seekLoadTimer !== null) window.clearTimeout(state.seekLoadTimer);
  state.seekLoad = { since: performance.now(), uncached: !isBuffered(targetSec) };
  state.seekLoadTimer = state.seekLoad.uncached ? null : window.setTimeout(() => {
    state.seekLoadTimer = null;
    updatePlaybackUi();
  }, SEEK_RING_DELAY_MS);
  updatePlaybackUi();
}

function endSeekLoad() {
  if (state.seekLoadTimer !== null) {
    window.clearTimeout(state.seekLoadTimer);
    state.seekLoadTimer = null;
  }
  if (!state.seekLoad) return;
  state.seekLoad = null;
  updatePlaybackUi();
}

/**
 * Absolute seek. `fast` (scrubber release) lands on a nearby keyframe where the browser supports
 * fastSeek(), like the native timeline; skips and remote seeks stay exact.
 */
function seekTo(positionSec, { fast = false } = {}) {
  if (!state.movieId) return;
  // An absolute seek (scrubber, remote) replaces any relative seek still being collected.
  cancelNudge();
  const duration = getFiniteDuration();
  let target = Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0;
  if (duration !== null) {
    target = Math.min(duration, target);
  }
  if (state.startupHold) {
    state.startupHold.expectedStartSec = target;
  }
  if (state.hlsPreload && state.hlsPreload.store && !state.hlsPreload.store.coversTime(target)) {
    clearHlsPreload("seek");
  }
  if (video.readyState < 1) {
    state.pendingStartSec = target;
    updateTimelineUi(target);
    return;
  }
  beginSeekHold(target);
  anticipateSeek(target);
  if (fast && typeof video.fastSeek === "function") {
    video.fastSeek(target);
  } else {
    video.currentTime = target;
  }
  updateTimelineUi(target);
  flushStateReport();
}

/** Time bubble above the scrubber at targetSec (positioned over the range, not the whole row). */
function showSeekPreview(targetSec) {
  const duration = Number(seekRange.max) || 0;
  const frac = duration > 0 ? Math.max(0, Math.min(1, targetSec / duration)) : 0;
  const x = seekRange.offsetLeft + frac * seekRange.offsetWidth;
  seekPreview.hidden = false;
  seekPreview.textContent = formatClock(targetSec, duration >= 3600);
  seekPreview.style.left = `clamp(38px, ${x}px, calc(100% - 38px))`;
}

/** Where the next relative seek starts: the pending target, else where playback is (or will resume). */
function relativeSeekBase() {
  return state.nudgeTargetSec !== null ? state.nudgeTargetSec : reportedPosition();
}

/** Collect a relative seek; the <video> only seeks when commitNudge() runs. */
function nudgeSeek(deltaSec, idleMs) {
  if (!state.movieId || state.error) return;
  const duration = getFiniteDuration();
  let target = Math.max(0, relativeSeekBase() + deltaSec);
  if (duration !== null) target = Math.min(duration, target);
  state.nudgeTargetSec = target;
  keepHudVisible();
  showSeekPreview(target);
  updateTimelineUi(target);
  if (state.nudgeTimer !== null) window.clearTimeout(state.nudgeTimer);
  state.nudgeTimer = window.setTimeout(commitNudge, idleMs);
}

function clearNudge() {
  if (state.nudgeTimer !== null) {
    window.clearTimeout(state.nudgeTimer);
    state.nudgeTimer = null;
  }
  const had = state.nudgeTargetSec !== null;
  state.nudgeTargetSec = null;
  if (had && !state.draggingSeek && !state.hoveringSeek) seekPreview.hidden = true;
  return had;
}

function cancelNudge() {
  if (clearNudge()) updateTimelineUi();
}

function commitNudge() {
  const target = state.nudgeTargetSec;
  if (!clearNudge()) return;
  seekTo(target);
  bumpHud();
}

function applyVolume(level, muted) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(level) ? level : video.volume));
  if (clamped > 0) {
    state.lastNonZeroVolume = clamped;
  }
  video.volume = clamped;
  if (typeof muted === "boolean") {
    video.muted = muted;
    if (!muted && video.volume === 0) {
      video.volume = state.lastNonZeroVolume > 0 ? state.lastNonZeroVolume : 1;
    }
  } else if (clamped > 0 && video.muted) {
    video.muted = false;
  }
  updateVolumeUi();
  flushStateReport();
}

function toggleMute() {
  if (video.muted || video.volume === 0) {
    const restore = state.lastNonZeroVolume > 0 ? state.lastNonZeroVolume : 1;
    applyVolume(restore, false);
  } else {
    state.lastNonZeroVolume = video.volume;
    applyVolume(video.volume, true);
  }
}

async function togglePlayPause() {
  if (!state.movieId) return;
  if (state.startupHold || (state.status === "loading" && state.resumePlaying)) {
    pausePlayback();
    return;
  }
  if (video.ended) {
    seekTo(0);
    await attemptPlay();
    return;
  }
  if (video.paused) {
    await attemptPlay();
  } else {
    pausePlayback();
  }
}

async function handleCommand(cmd) {
  if (!cmd || typeof cmd.type !== "string") return;
  if (cmd.screenId && state.session && cmd.screenId !== state.session.deviceId) {
    return;
  }

  switch (cmd.type) {
    case "play":
      await startMovie(cmd.movieId, Number(cmd.startSec) || 0);
      break;
    case "pause":
      if (state.movieId) {
        pausePlayback();
      }
      break;
    case "resume":
      if (state.movieId) {
        if (video.ended) {
          seekTo(0);
        }
        await attemptPlay();
      }
      break;
    case "seek":
      seekTo(Number(cmd.positionSec));
      break;
    case "volume":
      applyVolume(Number(cmd.level), cmd.muted);
      break;
    case "stop":
      await stopPlayback();
      break;
    case "audio":
      await switchAudio(String(cmd.trackId || ""));
      break;
    case "subtitle":
      selectSubtitle(typeof cmd.trackId === "string" ? cmd.trackId : null);
      break;
    case "subtitleStyle":
      applySubtitleStyle({ size: cmd.size, brightness: cmd.brightness }, true);
      break;
    default:
      break;
  }
}

function describeMediaError(mediaError) {
  if (!mediaError) return "Could not play this video stream.";
  switch (mediaError.code) {
    case 1:
      return "Playback was aborted.";
    case 2:
      return "Network error while streaming from the host.";
    case 3:
      return "This browser could not decode the video stream.";
    case 4:
      return "Video format is not supported by this browser.";
    default:
      return "Could not play this video stream.";
  }
}

function bindVideoEvents() {
  video.addEventListener("loadedmetadata", () => {
    if (!state.movieId) return;
    if (state.hls && state.pendingStartSec !== null && Math.abs(state.pendingStartSec - state.hlsStartSec) <= 0.5) {
      // hls.js already started at startPosition.
      state.pendingStartSec = null;
    }
    if (state.pendingStartSec !== null) {
      const duration = getFiniteDuration();
      const target = duration !== null
        ? Math.min(duration, Math.max(0, state.pendingStartSec))
        : Math.max(0, state.pendingStartSec);
      state.pendingStartSec = null;
      if (state.startupHold) state.startupHold.expectedStartSec = target;
      video.currentTime = target;
    }
    state.reloading = false;
    if (!state.resumePlaying && video.paused) {
      setStatus("paused");
    }
    renderMovieHeader(state.movieId);
    updateTimelineUi();
    updateBufferedUi();
    applySubtitleTrack();
    syncSubtitlesForTime(reportedPosition());
    flushStateReport();
    checkStartupHold();
  });

  for (const name of ["progress", "seeking", "emptied"]) {
    video.addEventListener(name, updateBufferedUi);
  }
  for (const name of ["loadeddata", "canplay", "canplaythrough", "progress"]) {
    video.addEventListener(name, checkStartupHold);
  }

  video.addEventListener("playing", () => {
    if (!state.movieId) return;
    cancelStartupHold();
    state.needsGesture = false;
    setStatus("playing");
    bumpHud();
  });

  video.addEventListener("pause", () => {
    if (!state.movieId || video.ended) return;
    if (state.startupHold) return; // Paused by the player itself while it buffers.
    if (state.status === "playing" || state.status === "buffering") {
      setStatus("paused");
    }
  });

  video.addEventListener("waiting", () => {
    if (!state.movieId) return;
    if (!video.paused && !video.ended) {
      setStatus("buffering");
    }
  });

  // No "stalled" handler: it only means the network fetch paused, which happens on every
  // healthy stream once hls.js fills maxBufferLength and stops loading. Playback has not
  // stopped, so no "playing" would follow to clear the spinner. "waiting" is the real signal.

  video.addEventListener("seeked", () => {
    if (!state.movieId) return;
    endSeekLoad();
    updateTimelineUi();
    syncSubtitlesForTime(reportedPosition());
    flushStateReport();
    checkStartupHold();
  });

  video.addEventListener("timeupdate", () => {
    if (!state.movieId) return;
    if (!state.reloading && Number.isFinite(video.currentTime) && video.currentTime > 0) state.lastPositionSec = video.currentTime;
    // Self-heal: if time advances with data ahead, playback is running even if "playing" never fired.
    if (state.status === "buffering" && !video.paused && !video.seeking &&
        video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      setStatus("playing");
    }
    updateBufferedUi();
    syncSubtitlesForTime(Number.isFinite(video.currentTime) ? video.currentTime : 0);
    if (state.draggingSeek) return;
    updateTimelineUi();
  });

  video.addEventListener("ended", () => {
    if (!state.movieId) return;
    setStatus("ended");
  });

  video.addEventListener("volumechange", () => {
    if (video.volume > 0) {
      state.lastNonZeroVolume = video.volume;
    }
    updateVolumeUi();
    flushStateReport();
  });

  // A source swap or failure ends any seek in flight (seeked will not come).
  video.addEventListener("emptied", endSeekLoad);
  video.addEventListener("error", endSeekLoad);
  video.addEventListener("error", () => {
    // hls.js reports its own fatal errors; element errors during a source swap are noise.
    if (!state.movieId || state.hls || !video.error) return;
    if (retryCompatibleStream() || performance.now() < state.ignoreErrorsUntil) return;
    // Native HLS (Safari) reports decode failures here; try the H.264 stream before giving up.
    const code = video.error && video.error.code;
    if ((code === 3 || code === 4) && (fallBackFromFlac() || fallBackToH264())) return;
    state.needsGesture = false;
    const message = describeMediaError(video.error);
    if (state.capabilities.isBrowser) {
      const seq = state.sessionSeq;
      getSession().then(() => {
        if (seq === state.sessionSeq && state.movieId) {
          failPlayback(message);
        }
      }).catch((err) => {
        if (err && err.status === 401) {
          handleSessionExpired();
        } else if (seq === state.sessionSeq && state.movieId) {
          const classified = classifyPlaybackError(err, "Playback error", message);
          failPlayback(classified.message, classified.title);
        }
      });
      return;
    }
    failPlayback(message);
  });
}

function bindControls() {
  setupKeyboardNav();
  onUnpaired(redirectToPairing);

  // Gesture overlay: single "Play fullscreen" button
  $("playFullscreenBtn").addEventListener("click", async () => {
    state.needsGesture = false;
    await enterFullscreen();
    await attemptPlay();
    flushStateReport();
  });

  $("retryBtn").addEventListener("click", () => {
    if (state.movieId) {
      const resumeAt = Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : state.lastPositionSec;
      startMovie(state.movieId, resumeAt);
    } else {
      window.location.reload();
    }
  });
  $("errorReadyBtn").addEventListener("click", stopPlayback);

  // Top & bottom controls
  $("stopBtn").addEventListener("click", stopPlayback);
  $("playPauseBtn").addEventListener("click", togglePlayPause);
  $("backBtn").addEventListener("click", () => nudgeSeek(-SKIP_BUTTON_SEC, NUDGE_CLICK_IDLE_MS));
  $("forwardBtn").addEventListener("click", () => nudgeSeek(SKIP_BUTTON_SEC, NUDGE_CLICK_IDLE_MS));

  // Timeline drag preview + single seek on release
  function showPreviewAt(targetSec) {
    showSeekPreview(targetSec);
    updateTimelineUi(targetSec);
    setRangeFill(seekRange);
  }

  function finishSeek(commit) {
    if (!state.draggingSeek) return;
    state.draggingSeek = false;
    seekPreview.hidden = !state.hoveringSeek;
    if (commit) {
      seekTo(Number(seekRange.value), { fast: true });
    } else {
      updateTimelineUi();
    }
    bumpHud();
  }

  /**
   * WebKit's native <input type="range"> drag tracks viewport X instead of the rotated axis inside a
   * 90deg-rotated stage. In force-landscape mode, map touch Y across the slider's viewport rect directly.
   */
  function bindRotatedRangeTouch(input, { onInput, onCommit, onCancel }) {
    let active = false;
    const valueFromTouch = (touch) => {
      const min = Number(input.min) || 0;
      const max = Number(input.max) || 0;
      if (max <= min) return min;
      const rect = input.getBoundingClientRect();
      const frac = rect.height > 0 ? Math.max(0, Math.min(1, (touch.clientY - rect.top) / rect.height)) : 0;
      const step = Number(input.step);
      const raw = min + frac * (max - min);
      const snapped = Number.isFinite(step) && step > 0 ? Math.round((raw - min) / step) * step + min : raw;
      return Math.max(min, Math.min(max, snapped));
    };
    input.addEventListener("touchstart", (event) => {
      if (!state.forceLandscape || !event.touches || event.touches.length === 0) return;
      active = true;
      event.preventDefault();
      input.value = String(valueFromTouch(event.touches[0]));
      onInput();
    }, { passive: false });
    input.addEventListener("touchmove", (event) => {
      if (!active || !event.touches || event.touches.length === 0) return;
      event.preventDefault();
      input.value = String(valueFromTouch(event.touches[0]));
      onInput();
    }, { passive: false });
    input.addEventListener("touchend", (event) => {
      if (!active) return;
      active = false;
      event.preventDefault();
      if (onCommit) onCommit();
    }, { passive: false });
    input.addEventListener("touchcancel", () => {
      if (!active) return;
      active = false;
      if (onCancel) onCancel();
    });
  }

  const handleSeekInput = () => {
    clearNudge();
    state.draggingSeek = true;
    keepHudVisible();
    showPreviewAt(Number(seekRange.value));
  };

  seekRange.addEventListener("input", handleSeekInput);
  bindRotatedRangeTouch(seekRange, {
    onInput: handleSeekInput,
    onCommit: () => finishSeek(true),
    onCancel: () => finishSeek(false),
  });
  bindRotatedRangeTouch($("subSize"), {
    onInput: () => applySubtitleStyle({ size: Number($("subSize").value) / 100 }, true),
  });
  bindRotatedRangeTouch($("subBrightness"), {
    onInput: () => applySubtitleStyle({ brightness: Number($("subBrightness").value) / 100 }, true),
  });
  bindRotatedRangeTouch($("subHeight"), {
    onInput: () => applySubtitlePosition(100 - Number($("subHeight").value), true),
  });
  seekRange.addEventListener("change", () => finishSeek(true));
  seekRange.addEventListener("pointerup", () => finishSeek(true));
  seekRange.addEventListener("pointercancel", () => finishSeek(false));
  seekRange.addEventListener("blur", () => finishSeek(true));

  // Hover: show the time under the pointer (mouse/pen only; touch gets the drag preview).
  seekRange.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" || state.draggingSeek || state.nudgeTargetSec !== null) return;
    const duration = Number(seekRange.max) || 0;
    if (duration <= 0) return;
    const rect = seekRange.getBoundingClientRect();
    const frac = rect.width > 0 ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0;
    state.hoveringSeek = true;
    showSeekPreview(frac * duration);
  });
  seekRange.addEventListener("pointerleave", () => {
    state.hoveringSeek = false;
    if (!state.draggingSeek && state.nudgeTargetSec === null) seekPreview.hidden = true;
  });

  // Volume & mute
  $("muteBtn").addEventListener("click", () => {
    toggleMute();
    bumpHud();
  });
  volumeRange.addEventListener("input", () => {
    const pct = Number(volumeRange.value);
    applyVolume(pct / 100, pct === 0);
    bumpHud();
  });

  // Fullscreen
  $("fullscreenBtn").addEventListener("click", async () => {
    if (isFullscreenActive()) {
      await exitFullscreen();
    } else {
      await enterFullscreen();
    }
    updateFullscreenButton();
    bumpHud();
  });
  fullscreenDoc.addEventListener("fullscreenchange", updateFullscreenButton);
  fullscreenDoc.addEventListener("webkitfullscreenchange", updateFullscreenButton);
  video.addEventListener("webkitbeginfullscreen", () => {
    // iPhone-style fallback: only the <video> goes fullscreen, so our overlay is invisible; use native cue rendering there.
    setForceLandscape(false);
    state.nativeFullscreen = true;
    setSubtitleTrackMode();
    updateFullscreenButton();
  });
  video.addEventListener("webkitendfullscreen", () => {
    // Done in Apple's player (opened from "Open in iOS player") returns to our HUD; playback goes on.
    state.nativeFullscreen = false;
    setSubtitleTrackMode();
    updateFullscreenButton();
    bumpHud();
  });
  setupIosPresentationControls();
  setupTouchHud();

  // As in the native players, a single click on the video does nothing (it just wakes the HUD);
  // double-click toggles fullscreen.
  video.addEventListener("dblclick", async () => {
    if (nativeFullscreenOnly) return; // iPhone: already fills the screen
    if (isFullscreenActive()) {
      await exitFullscreen();
    } else {
      await enterFullscreen();
    }
    updateFullscreenButton();
  });

  // HUD activity tracking
  // A finger tap also fires small touch moves; only mouse/pen movement wakes the HUD, so tap-to-hide sticks.
  stage.addEventListener("pointermove", (event) => {
    if (event.pointerType !== "touch") bumpHud();
  });
  // iOS Safari still rubber-bands a fixed stage on vertical drag unless touchmove is prevented.
  // Keep range scrubbing, scrollable menus/info panels and buttons untouched: on iOS a cancelled
  // touchmove also drops the tap's click, so a finger that wobbles on Back or Close did nothing.
  stage.addEventListener("touchmove", (event) => {
    if (event.target && event.target.closest && event.target.closest("input, button, .hud-menu, .info-panel")) return;
    event.preventDefault();
  }, { passive: false });
  stage.addEventListener("pointerdown", (event) => {
    // Touch: a tap on the picture (not a control) hides a visible HUD, as on native mobile players.
    const onControl = event.target.closest && event.target.closest("button, input, a, label, .hud-bar, .hud-menu, .info-panel, .gesture-overlay");
    if (event.pointerType === "touch" && !onControl && stage.classList.contains("hud-visible") && hudCanHide()) {
      if (state.hudTimer !== null) {
        window.clearTimeout(state.hudTimer);
        state.hudTimer = null;
      }
      stage.classList.remove("hud-visible");
      return;
    }
    bumpHud();
  });

  // Keyboard shortcuts while a movie is loaded
  document.addEventListener("keydown", (event) => {
    if (!state.movieId || state.error) return;
    // Leave browser/OS shortcuts (Cmd+F, Ctrl+L, …) alone, as the native players do.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const tag = document.activeElement && document.activeElement.tagName;
    // A focused scrubber would otherwise step 1 s per arrow and commit a seek on every repeat;
    // the arrows fall through to the shared relative-seek handling below instead.
    if (tag === "INPUT" && event.target.closest && event.target.closest(".hud-menu") && event.key.startsWith("Arrow")) {
      return;
    }
    if (event.repeat && !REPEATABLE_KEYS.has(event.key)) {
      if (event.key === " ") event.preventDefault();
      return;
    }
    switch (event.key) {
      case "Escape":
        if (state.openMenu || !$("infoPanel").hidden) {
          event.preventDefault();
          closeSheets();
        } else if (isFullscreenActive()) {
          // Browsers usually leave element fullscreen on Escape themselves; this also covers
          // pseudo-fullscreen and browsers that hand the key to the page.
          event.preventDefault();
          void exitFullscreen().then(updateFullscreenButton);
          bumpHud();
        }
        break;
      case "i":
      case "I":
        event.preventDefault();
        setInfoPanelOpen($("infoPanel").hidden);
        bumpHud();
        break;
      case "c":
      case "C":
        event.preventDefault();
        toggleSubtitlesQuick();
        bumpHud();
        break;
      case " ":
      case "k":
      case "K":
        event.preventDefault();
        togglePlayPause();
        bumpHud();
        break;
      case "ArrowLeft":
      case "j":
      case "J":
        event.preventDefault();
        nudgeSeek(event.key === "ArrowLeft" ? -SKIP_ARROW_SEC : -SKIP_BUTTON_SEC, NUDGE_KEY_IDLE_MS);
        break;
      case "ArrowRight":
      case "l":
      case "L":
        event.preventDefault();
        nudgeSeek(event.key === "ArrowRight" ? SKIP_ARROW_SEC : SKIP_BUTTON_SEC, NUDGE_KEY_IDLE_MS);
        break;
      case "ArrowUp":
        event.preventDefault();
        applyVolume(Math.min(1, video.volume + 0.05), false);
        bumpHud();
        break;
      case "ArrowDown":
        event.preventDefault();
        applyVolume(Math.max(0, video.volume - 0.05), video.volume - 0.05 <= 0);
        bumpHud();
        break;
      case "m":
      case "M":
        event.preventDefault();
        toggleMute();
        bumpHud();
        break;
      case "f":
      case "F":
        event.preventDefault();
        if (isFullscreenActive()) {
          exitFullscreen();
        } else {
          enterFullscreen();
        }
        bumpHud();
        break;
      default:
        break;
    }
  });

  document.addEventListener("keyup", (event) => {
    if (NUDGE_KEYS.has(event.key)) commitNudge();
    // Space already toggled playback on keydown; don't let it also click a focused HUD button.
    if (event.key === " " && state.movieId && event.target && event.target.tagName === "BUTTON" &&
        event.target.closest(".player-hud-top, .hud-center-transport, .player-hud-bottom")) {
      event.preventDefault();
    }
  });
  window.addEventListener("blur", commitNudge);

  bindTrackControls();
}

// ---------- Subtitles (cues rendered in our own overlay) ----------

const SUB_STYLE_KEY_PREFIX = "lumex.webshare.subtitleStyle.";
const SUB_PAGE_RETRY_MS = 5000;

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function subtitleTracks() {
  return (state.info && state.info.subtitleTracks) || [];
}

function isPgsSubtitleTrack(track) {
  return Boolean(track && track.pgsOverlay && !track.available);
}

function isSubtitleSelectable(track) {
  return Boolean(track && (track.available || track.pgsOverlay));
}

function subtitlePageSeconds(track) {
  if (!track) return 0;
  if (Number.isFinite(track.pageSeconds) && track.pageSeconds > 0) return track.pageSeconds;
  return isPgsSubtitleTrack(track) ? 30 : 0;
}

function parseVttTimestamp(raw) {
  const m = /^(?:(\d{1,3}):)?(\d{2}):(\d{2})[.,](\d{1,3})$/.exec(String(raw || "").trim());
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const ms = Number(m[4].padEnd(3, "0").slice(0, 3));
  if (min >= 60 || sec >= 60) return null;
  return h * 3600 + min * 60 + sec + ms / 1000;
}

function parseVttCues(vttText) {
  const cues = [];
  const text = String(vttText || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (const block of text.split(/\n{2,}/)) {
    const lines = block.split("\n");
    const timingIdx = lines.findIndex((l) => l.includes("-->"));
    if (timingIdx < 0) continue;
    const timing = lines[timingIdx].trim();
    const m = /^(\S+)\s*-->\s*(\S+)/.exec(timing);
    if (!m) continue;
    const start = parseVttTimestamp(m[1]);
    const end = parseVttTimestamp(m[2]);
    if (start === null || end === null || end <= start) continue;
    const body = lines.slice(timingIdx + 1).join("\n").trim();
    if (!body) continue;
    cues.push({ start, end, text: body });
  }
  return cues;
}

function decodeVttEntities(text) {
  return text
    .replace(/&nbsp;/g, "\u00a0")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function appendCueLineNodes(container, rawText) {
  const stack = [container];
  const tokenRe = /<(\/?)(b|i|u)>/gi;
  let last = 0;
  let match;
  while ((match = tokenRe.exec(rawText)) !== null) {
    if (match.index > last) {
      stack[stack.length - 1].appendChild(document.createTextNode(decodeVttEntities(rawText.slice(last, match.index))));
    }
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if ((stack[i].tagName || stack[i].nodeName || "").toLowerCase() === tag) {
          stack.length = i;
          break;
        }
      }
    } else {
      const el = document.createElement(tag);
      stack[stack.length - 1].appendChild(el);
      stack.push(el);
    }
    last = tokenRe.lastIndex;
  }
  if (last < rawText.length) {
    stack[stack.length - 1].appendChild(document.createTextNode(decodeVttEntities(rawText.slice(last))));
  }
}

function formatVttTimestamp(sec) {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor(totalMs / 60_000) % 60;
  const s = Math.floor(totalMs / 1000) % 60;
  const ms = totalMs % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

function serializeCuesToVtt(cues) {
  const out = ["WEBVTT", ""];
  for (const cue of cues) {
    out.push(`${formatVttTimestamp(cue.start)} --> ${formatVttTimestamp(cue.end)}`, cue.text, "");
  }
  return out.join("\n");
}

function renderCue(nodes) {
  const text = $("subtitleText");
  if (!nodes || nodes.length === 0) {
    text.replaceChildren();
    text.hidden = true;
    return;
  }
  text.replaceChildren(...nodes);
  text.hidden = false;
}

function renderActiveCues(textTrack) {
  const cues = textTrack && textTrack.activeCues ? Array.from(textTrack.activeCues) : [];
  if (cues.length === 0) {
    renderCue(null);
    return;
  }
  const lines = cues.map((cue) => {
    const line = document.createElement("div");
    line.className = "sub-line";
    if (typeof cue.getCueAsHTML === "function") {
      // DocumentFragment of text nodes plus <i>/<b>/<u>/<span>; no innerHTML involved.
      line.appendChild(cue.getCueAsHTML());
    } else {
      line.textContent = cue.text || "";
    }
    return line;
  });
  renderCue(lines);
}

function clearPgsCanvas() {
  state.subPgsDrawSeq += 1;
  state.lastRenderedPgsKey = "";
  const canvas = $("subtitlePgsCanvas");
  if (!canvas) return;
  if (!canvas.hidden) canvas.hidden = true;
  if (typeof canvas.getContext === "function") {
    const ctx = canvas.getContext("2d");
    if (ctx && canvas.width > 0 && canvas.height > 0) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }
}

function renderActivePgsSubtitles(timeSec = Number.isFinite(video.currentTime) ? video.currentTime : 0) {
  if (state.nativeFullscreen || !state.subtitleTrackId || state.subPgsCues.length === 0) {
    if (state.lastRenderedPgsKey !== "") clearPgsCanvas();
    return;
  }
  const active = state.subPgsCues.filter((cue) => cue.start <= timeSec && timeSec < cue.end);
  const key = active.map((c) => `${c.start}:${c.end}:${(c.items || []).length}`).join("|");
  if (key === state.lastRenderedPgsKey) return;
  if (active.length === 0) {
    clearPgsCanvas();
    return;
  }
  const canvas = $("subtitlePgsCanvas");
  if (!canvas || typeof canvas.getContext !== "function") return;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  state.lastRenderedPgsKey = key;
  const drawSeq = (state.subPgsDrawSeq += 1);
  const cw = active[0].cw || 1920;
  const ch = active[0].ch || 1080;
  const items = [];
  for (const cue of active) {
    for (const item of cue.items || []) {
      if (item && typeof item.src === "string" && item.src.startsWith("data:image/")) items.push(item);
    }
  }
  if (items.length === 0) {
    clearPgsCanvas();
    return;
  }
  const loadImage = (src) => new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
  void Promise.all(items.map((item) => loadImage(item.src))).then((images) => {
    if (drawSeq !== state.subPgsDrawSeq) return;
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    ctx.clearRect(0, 0, cw, ch);
    let drew = false;
    for (let i = 0; i < items.length; i += 1) {
      const img = images[i];
      if (!img) continue;
      const item = items[i];
      ctx.drawImage(img, item.x || 0, item.y || 0, item.w || img.width, item.h || img.height);
      drew = true;
    }
    canvas.hidden = !drew;
  });
}

function renderActiveSubtitles(timeSec = Number.isFinite(video.currentTime) ? video.currentTime : 0) {
  const meta = state.subtitleTrackId ? subtitleTracks().find((t) => t.id === state.subtitleTrackId) : null;
  if (isPgsSubtitleTrack(meta)) {
    if (state.lastRenderedCueKey !== "") {
      state.lastRenderedCueKey = "";
      renderCue(null);
    }
    renderActivePgsSubtitles(timeSec);
    return;
  }
  if (state.lastRenderedPgsKey !== "") clearPgsCanvas();
  if (state.nativeFullscreen || !state.subtitleTrackId || state.subCues.length === 0) {
    if (state.lastRenderedCueKey !== "") {
      state.lastRenderedCueKey = "";
      renderCue(null);
    }
    return;
  }
  const active = state.subCues.filter((cue) => cue.start <= timeSec && timeSec < cue.end);
  const key = active.map((c) => `${c.start}:${c.end}:${c.text}`).join("\0");
  if (key === state.lastRenderedCueKey) return;
  state.lastRenderedCueKey = key;
  if (active.length === 0) {
    renderCue(null);
    return;
  }
  const lines = active.map((cue) => {
    const line = document.createElement("div");
    line.className = "sub-line";
    appendCueLineNodes(line, cue.text);
    return line;
  });
  renderCue(lines);
}

function detachNativeTrackElement() {
  if (state.subTrackEl) {
    state.subTrackEl.remove();
    state.subTrackEl = null;
  }
  if (state.subTrackBlobUrl) {
    try { URL.revokeObjectURL(state.subTrackBlobUrl); } catch { /* ignore */ }
    state.subTrackBlobUrl = null;
  }
}

function removeSubtitleTrackElement() {
  state.subLoadSeq += 1;
  state.subLoadedKey = null;
  state.subErrorShown = false;
  state.lastRenderedCueKey = "";
  if (state.subAbort) {
    state.subAbort.abort();
    state.subAbort = null;
  }
  for (const ctrl of state.subPagesInFlight.values()) ctrl.abort();
  state.subPagesInFlight.clear();
  state.subPagesLoaded.clear();
  state.subPagesFailedAt.clear();
  state.subCues = [];
  state.subCueKeys.clear();
  state.subPgsCues = [];
  state.subPgsCueKeys.clear();
  clearPgsCanvas();
  detachNativeTrackElement();
}

function syncNativeSubtitleTrack() {
  detachNativeTrackElement();
  if (!state.nativeFullscreen || !state.subtitleTrackId || state.subCues.length === 0) return;
  const meta = subtitleTracks().find((t) => t.id === state.subtitleTrackId);
  if (!meta) return;
  const vtt = serializeCuesToVtt(state.subCues);
  const blobUrl = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
  const el = document.createElement("track");
  el.kind = "subtitles";
  el.label = meta.label || "Subtitles";
  if (meta.language) el.srclang = meta.language;
  el.default = true;
  el.src = blobUrl;
  video.appendChild(el);
  state.subTrackEl = el;
  state.subTrackBlobUrl = blobUrl;
  if (el.track) el.track.mode = "showing";
  el.addEventListener("load", () => {
    if (state.subTrackEl === el && el.track) {
      el.track.mode = state.nativeFullscreen ? "showing" : "disabled";
    }
  });
}

function setSubtitleTrackMode() {
  if (state.nativeFullscreen) {
    state.lastRenderedCueKey = "";
    renderCue(null);
    clearPgsCanvas();
    syncNativeSubtitleTrack();
  } else {
    detachNativeTrackElement();
    renderActiveSubtitles();
  }
}

function mergeSubtitleCues(parsed) {
  let added = false;
  for (const cue of parsed) {
    const key = `${cue.start}:${cue.end}:${cue.text}`;
    if (state.subCueKeys.has(key)) continue;
    state.subCueKeys.add(key);
    state.subCues.push(cue);
    added = true;
  }
  if (added) {
    state.subCues.sort((a, b) => a.start - b.start || a.end - b.end);
    if (state.nativeFullscreen) syncNativeSubtitleTrack();
    else renderActiveSubtitles();
  }
}

function mergePgsCues(cues) {
  let added = false;
  for (const cue of Array.isArray(cues) ? cues : []) {
    if (!cue || !Number.isFinite(cue.start) || !Number.isFinite(cue.end) || cue.end <= cue.start) continue;
    const key = `${cue.start}:${cue.end}:${(cue.items || []).length}`;
    if (state.subPgsCueKeys.has(key)) continue;
    state.subPgsCueKeys.add(key);
    state.subPgsCues.push(cue);
    added = true;
  }
  if (added) {
    state.subPgsCues.sort((a, b) => a.start - b.start || a.end - b.end);
    renderActiveSubtitles();
  }
}

async function fetchSubtitleVtt(url, signal) {
  const res = await fetch(url, { credentials: "same-origin", signal });
  if (res.status === 401) {
    redirectToPairing({ status: 401, code: "unauthenticated" });
    return null;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function ensureSubtitlePage(page, prefetch) {
  if (!Number.isInteger(page) || page < 0) return;
  const id = state.subtitleTrackId;
  if (!id || !state.movieId || !state.streamToken) return;
  if (state.subPagesLoaded.has(page) || state.subPagesInFlight.has(page)) return;
  const failedAt = state.subPagesFailedAt.get(page);
  if (failedAt !== undefined && performance.now() - failedAt < SUB_PAGE_RETRY_MS) return;

  const meta = subtitleTracks().find((track) => track.id === id);
  const pgs = isPgsSubtitleTrack(meta);
  const ext = pgs ? "pgs" : "vtt";
  const seq = state.subLoadSeq;
  const controller = new AbortController();
  state.subPagesInFlight.set(page, controller);
  const url = streamUrl("subs", state.movieId, `/${encodeURIComponent(id)}.${ext}?page=${page}`);
  void fetchSubtitleVtt(url, controller.signal).then((body) => {
    if (seq !== state.subLoadSeq) return;
    state.subPagesInFlight.delete(page);
    if (body === null) return;
    state.subPagesFailedAt.delete(page);
    state.subPagesLoaded.add(page);
    if (pgs) {
      const parsed = JSON.parse(body);
      mergePgsCues(parsed && Array.isArray(parsed.cues) ? parsed.cues : []);
    } else {
      mergeSubtitleCues(parseVttCues(body));
    }
    if (!prefetch) ensureSubtitlePage(page + 1, true);
  }).catch((err) => {
    if (seq !== state.subLoadSeq) return;
    state.subPagesInFlight.delete(page);
    if (err && err.name === "AbortError") return;
    state.subPagesFailedAt.set(page, performance.now());
    if (!prefetch && !state.subErrorShown) {
      state.subErrorShown = true;
      showToast("Could not load subtitles.", "error");
    }
  });
}

function syncSubtitlesForTime(timeSec) {
  if (!state.subtitleTrackId || !state.movieId) return;
  const t = Number.isFinite(timeSec) && timeSec >= 0 ? timeSec : 0;
  renderActiveSubtitles(t);
  const meta = subtitleTracks().find((track) => track.id === state.subtitleTrackId);
  const pageSec = subtitlePageSeconds(meta);
  if (!pageSec || !state.streamToken) return;
  const page = Math.max(0, Math.floor(t / pageSec));
  ensureSubtitlePage(page, false);
  if (state.subPagesLoaded.has(page) || (t - page * pageSec) >= Math.max(0, pageSec - 10)) {
    ensureSubtitlePage(page + 1, true);
  }
}

function applySubtitleTrack() {
  const id = state.subtitleTrackId;
  if (!id || !state.movieId) {
    removeSubtitleTrackElement();
    renderCue(null);
    return;
  }
  const meta = subtitleTracks().find((t) => t.id === id);
  if (!isSubtitleSelectable(meta) || !state.streamToken) {
    removeSubtitleTrackElement();
    renderCue(null);
    return;
  }
  const loadKey = `${state.movieId}|${id}|${state.streamToken}`;
  if (state.subLoadedKey === loadKey) {
    setSubtitleTrackMode();
    syncSubtitlesForTime(reportedPosition());
    return;
  }

  removeSubtitleTrackElement();
  renderCue(null);
  state.subLoadedKey = loadKey;
  const seq = state.subLoadSeq;

  if (subtitlePageSeconds(meta) > 0) {
    syncSubtitlesForTime(reportedPosition());
    return;
  }

  const controller = new AbortController();
  state.subAbort = controller;
  const url = streamUrl("subs", state.movieId, `/${encodeURIComponent(id)}.vtt`);
  void fetchSubtitleVtt(url, controller.signal).then((vtt) => {
    if (seq !== state.subLoadSeq) return;
    state.subAbort = null;
    if (vtt === null) return;
    mergeSubtitleCues(parseVttCues(vtt));
    renderActiveSubtitles(reportedPosition());
  }).catch((err) => {
    if (seq !== state.subLoadSeq) return;
    state.subAbort = null;
    if (err && err.name === "AbortError") return;
    state.subLoadedKey = null;
    if (!state.subErrorShown) {
      state.subErrorShown = true;
      showToast("Could not load subtitles.", "error");
    }
  });
}

function selectSubtitle(trackId) {
  if (!state.movieId) return;
  if (trackId !== null) {
    const meta = subtitleTracks().find((t) => t.id === trackId);
    if (!isSubtitleSelectable(meta)) return;
    state.lastSubtitleTrackId = trackId;
  }
  if (trackId !== state.subtitleTrackId) rememberTrackChoice(state.movieId, { subtitleTrackId: trackId });
  state.subtitleTrackId = trackId;
  applySubtitleTrack();
  renderTrackMenus();
  renderInfoPanel();
  flushStateReport();
}

function toggleSubtitlesQuick() {
  const usable = subtitleTracks().filter((t) => isSubtitleSelectable(t));
  if (usable.length === 0) return;
  if (state.subtitleTrackId) {
    selectSubtitle(null);
    return;
  }
  const remembered = usable.find((t) => t.id === state.lastSubtitleTrackId);
  selectSubtitle((remembered || usable.find((t) => t.default) || usable[0]).id);
}

/** The desktop player's height for this movie (mpv sub-pos: 100 = bottom, lower raises by that % of the frame). */
// A height picked in this browser wins over the desktop's for the same movie.
const SUB_POS_KEY_PREFIX = "lumex.webshare.subtitlePosition.";

function readLocalSubtitlePosition(movieId) {
  if (!canPersistLocalPrefs()) return state.localSubPos?.movieId === movieId ? state.localSubPos.pos : undefined;
  try {
    const pos = Number(localStorage.getItem(SUB_POS_KEY_PREFIX + movieId));
    return localStorage.getItem(SUB_POS_KEY_PREFIX + movieId) !== null && pos >= SUB_POS_MIN && pos <= SUB_POS_MAX ? pos : undefined;
  } catch {
    return undefined;
  }
}

function applySubtitlePosition(pos, persist) {
  const valid = Number.isFinite(pos) && pos >= SUB_POS_MIN && pos <= SUB_POS_MAX;
  const raise = valid ? Math.round(100 - pos) : 0;
  stage.style.setProperty("--sub-raise", String(raise));
  $("subHeight").value = String(raise);
  $("subHeightOut").textContent = `${raise}%`;
  setRangeFill($("subHeight"));
  if (!persist || !state.movieId) return;
  if (!canPersistLocalPrefs()) {
    state.localSubPos = { movieId: state.movieId, pos: 100 - raise };
    return;
  }
  try {
    localStorage.setItem(SUB_POS_KEY_PREFIX + state.movieId, String(100 - raise));
  } catch {
    // Storage may be blocked; the height still applies for this session.
  }
}

function loadSubtitleStyle(movieId) {
  if (!canPersistLocalPrefs()) {
    const fromHost = hostFrame && hostFrame.lumexSubtitleAppearance ? hostFrame.lumexSubtitleAppearance : null;
    applySubtitleStyle({ size: 1, brightness: 1, color: "white", background: false, ...state.subStyle, ...fromHost }, false);
    return;
  }
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem(SUB_STYLE_KEY_PREFIX + movieId) || "null");
  } catch {
    stored = null;
  }
  applySubtitleStyle({ size: 1, brightness: 1, color: "white", background: false, ...stored, ...readSubtitleAppearance() }, false);
}

function applySubtitleStyle(next, persist) {
  const size = clampNumber(next && next.size, SUB_SIZE_MIN, SUB_SIZE_MAX, state.subStyle.size);
  const brightness = clampNumber(next && next.brightness, SUB_BRIGHTNESS_MIN, SUB_BRIGHTNESS_MAX, state.subStyle.brightness);
  const color = (next?.color ?? state.subStyle.color) === "yellow" ? "yellow" : "white";
  const background = (next?.background ?? state.subStyle.background) === true;
  state.subStyle = { size, brightness, color, background };
  renderSubtitleAppearance(stage, state.subStyle);
  stage.style.setProperty("--sub-brightness", String(brightness));
  const subSize = $("subSize");
  if (subSize) {
    subSize.value = String(Math.round(size * 100));
    setRangeFill(subSize);
  }
  const subSizeOut = $("subSizeOut");
  if (subSizeOut) subSizeOut.textContent = `${Math.round(size * 100)}%`;
  $("subBrightness").value = String(Math.round(brightness * 100));
  $("subBrightnessOut").textContent = `${Math.round(brightness * 100)}%`;
  setRangeFill($("subBrightness"));
  if (persist && state.movieId && canPersistLocalPrefs()) {
    try {
      localStorage.setItem(SUB_STYLE_KEY_PREFIX + state.movieId, JSON.stringify({ size, brightness }));
    } catch {
      // Storage may be blocked; the style still applies for this session.
    }
  }
}

// ---------- Audio / subtitle menus and playback information ----------

const TRACK_LANG_ALIASES = {
  eng: "en", english: "en", swe: "sv", swedish: "sv",
  ara: "ar", ben: "bn", bul: "bg", cat: "ca", ces: "cs", cze: "cs",
  chi: "zh", zho: "zh", cmn: "zh", dan: "da", deu: "de", ger: "de",
  dut: "nl", nld: "nl", ell: "el", gre: "el", est: "et", fas: "fa",
  per: "fa", fin: "fi", fra: "fr", fre: "fr", heb: "he", hin: "hi",
  hrv: "hr", hun: "hu", ind: "id", isl: "is", ice: "is", ita: "it",
  jpn: "ja", kor: "ko", lav: "lv", lit: "lt", mal: "ml", mar: "mr",
  msa: "ms", may: "ms", nor: "no", nob: "no", nno: "no", nb: "no",
  nn: "no", pol: "pl", por: "pt", ron: "ro", rum: "ro", rus: "ru",
  slk: "sk", slo: "sk", slv: "sl", spa: "es", srp: "sr", tam: "ta",
  tel: "te", tha: "th", tur: "tr", ukr: "uk", urd: "ur", vie: "vi",
  kan: "kn", guj: "gu", pan: "pa", tgl: "tl", fil: "tl",
};
const DEFAULT_TRACK_LANGS = new Set(["", "und", "mul", "zxx", "en", "sv"]);

function canonicalTrackLanguage(raw) {
  if (typeof raw !== "string") return "";
  const base = raw.trim().toLowerCase().split(/[-_]/)[0] || "";
  return TRACK_LANG_ALIASES[base] || base;
}

// Match the desktop apps: English, Swedish, untagged tracks, and the title's original language are shown by default.
function isPreferredTrackLanguage(track, originalLanguage) {
  const lang = canonicalTrackLanguage(track && track.language);
  if (DEFAULT_TRACK_LANGS.has(lang)) return true;
  const orig = canonicalTrackLanguage(originalLanguage);
  return Boolean(orig) && lang === orig;
}

function preferredLanguagesLabel(originalLanguage) {
  const orig = canonicalTrackLanguage(originalLanguage);
  if (DEFAULT_TRACK_LANGS.has(orig)) return "Show English / Swedish";
  let name = "";
  try {
    if (typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
      name = new Intl.DisplayNames(["en"], { type: "language" }).of(orig) || "";
    }
  } catch {
    name = "";
  }
  return `Show English / Swedish / ${name || orig}`;
}

function filterVisibleTracks(tracks, showAll, originalLanguage, selectedId) {
  const visible = [];
  let hasHidden = false;
  for (const track of tracks) {
    const preferred = isPreferredTrackLanguage(track, originalLanguage);
    if (!preferred) hasHidden = true;
    if (showAll || preferred || (selectedId && track.id === selectedId)) {
      visible.push(track);
    }
  }
  return { visible, hasHidden };
}

function appendOption(list, { label, note, checked, disabled, keepOpen, expanded, controls, onSelect }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "menu-option";
  if (typeof checked === "boolean") {
    btn.setAttribute("role", "menuitemradio");
    btn.setAttribute("aria-checked", checked ? "true" : "false");
  } else {
    btn.setAttribute("role", "menuitem");
  }
  if (disabled) btn.setAttribute("aria-disabled", "true");
  if (typeof expanded === "boolean") btn.setAttribute("aria-expanded", expanded ? "true" : "false");
  if (controls) btn.setAttribute("aria-controls", controls);
  const name = document.createElement("span");
  name.textContent = label;
  btn.appendChild(name);
  if (note) {
    const noteEl = document.createElement("span");
    noteEl.className = "menu-option-note";
    noteEl.textContent = note;
    btn.appendChild(noteEl);
  }
  btn.addEventListener("click", () => {
    if (disabled) return;
    // The phone's Audio & subtitles page stays open across picks, as in phone video apps.
    if (!keepOpen && state.openMenu !== "tracks") closeSheets();
    onSelect();
  });
  list.appendChild(btn);
  return btn;
}

const AUDIO_EXTRA_LABELS = [
  [/commentary/i, "Commentary"],
  [/descri|narrat|\bad\b|visually impaired/i, "Audio description"],
];

/**
 * Audio rows show what a viewer picks by: the language (plus Commentary / Audio description) with the
 * channel layout and Atmos as the note. Codec names and copies of the stream title are dropped; the
 * codec comes back only to tell two otherwise identical tracks apart.
 */
function audioMenuLabels(tracks) {
  const out = new Map();
  for (const track of tracks) {
    if (track.renamed) {
      out.set(track.id, { label: track.label, note: "", codec: "" });
      continue;
    }
    const parts = String(track.label || "").split(" · ").map((p) => p.trim()).filter(Boolean);
    const language = parts[0] || "Audio";
    const extras = [];
    for (const [pattern, name] of AUDIO_EXTRA_LABELS) {
      if (parts.slice(1).some((p) => pattern.test(p)) && !extras.includes(name)) extras.push(name);
    }
    const channels = parts.find((p) => /^(Mono|Stereo|\d\.\d|\d+ ch)$/.test(p)) || "";
    const atmos = /atmos/i.test(`${track.codec || ""} ${track.label || ""}`);
    // The format from the label (TrueHD, DTS-HD MA, AC-3…), kept aside to tell twins apart.
    const format = parts.slice(1).find((p) => p !== channels && !AUDIO_EXTRA_LABELS.some(([pattern]) => pattern.test(p)));
    out.set(track.id, {
      label: [language, ...extras].join(" · "),
      note: [channels, atmos ? "Atmos" : ""].filter(Boolean).join(" · "),
      codec: String(format || track.codec || "").replace(/\s*Atmos$/i, ""),
    });
  }
  const seen = new Map();
  for (const entry of out.values()) {
    const key = `${entry.label}|${entry.note}`;
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  for (const entry of out.values()) {
    if (seen.get(`${entry.label}|${entry.note}`) > 1 && entry.codec) {
      entry.note = [entry.note, entry.codec].filter(Boolean).join(" · ");
    }
  }
  return out;
}

function renderTrackMenus() {
  const originalLanguage = state.moviesById.get(state.movieId)?.originalLanguage || "";
  const audioTracks = (state.info && state.info.audioTracks) || [];
  const canSwitchAudio = state.delivery === "hls" && audioTracks.length > 1;
  $("audioWrap").hidden = !canSwitchAudio;
  const audioList = $("audioList");
  audioList.replaceChildren();
  if (canSwitchAudio) {
    const { visible, hasHidden } = filterVisibleTracks(audioTracks, state.showAllAudio, originalLanguage, state.audioTrackId);
    const labels = audioMenuLabels(visible);
    for (const track of visible) {
      const { label, note } = labels.get(track.id);
      appendOption(audioList, {
        label,
        note,
        checked: track.id === state.audioTrackId,
        onSelect: () => switchAudio(track.id),
      });
    }
    if (hasHidden) {
      appendOption(audioList, {
        label: state.showAllAudio ? preferredLanguagesLabel(originalLanguage) : "Show all tracks",
        keepOpen: true,
        onSelect: () => {
          state.showAllAudio = !state.showAllAudio;
          renderTrackMenus();
          keepHudVisible();
        },
      });
    }
  }

  const canPickQuality = state.delivery === "hls" && Boolean(state.movieId);
  $("qualityWrap").hidden = !canPickQuality;
  const qualityList = $("qualityList");
  qualityList.replaceChildren();
  if (canPickQuality) {
    const activeCustomMbps = parseCustomBitrateMbps(state.quality);
    if (activeCustomMbps !== null) state.customBitrateMbps = activeCustomMbps;
    for (const option of QUALITY_OPTIONS) {
      appendOption(qualityList, {
        label: option.label,
        note: option.note,
        checked: option.value === state.quality,
        onSelect: () => switchQuality(option.value),
      });
    }
    const customBtn = appendOption(qualityList, {
      label: "Custom",
      note: activeCustomMbps !== null ? `${activeCustomMbps} Mbps` : "",
      checked: activeCustomMbps !== null,
      keepOpen: true,
      expanded: state.customQualityOpen,
      controls: "qualityCustomPanel",
      onSelect: () => setCustomQualityOpen(!state.customQualityOpen),
    });
    customBtn.id = "qualityCustomBtn";
    syncQualityBitrateSlider();
  }

  const subs = subtitleTracks();
  $("subtitleWrap").hidden = subs.length === 0;
  const tracksBtn = $("tracksBtn");
  if (tracksBtn) tracksBtn.hidden = $("audioWrap").hidden && subs.length === 0;
  const subList = $("subtitleList");
  subList.replaceChildren();
  if (subs.length > 0) {
    appendOption(subList, { label: "Off", checked: !state.subtitleTrackId, onSelect: () => selectSubtitle(null) });
    const { visible, hasHidden } = filterVisibleTracks(subs, state.showAllSubs, originalLanguage, state.subtitleTrackId);
    for (const track of visible) {
      const selectable = isSubtitleSelectable(track);
      appendOption(subList, {
        label: track.label,
        note: selectable ? "" : "Not available in browser",
        checked: track.id === state.subtitleTrackId,
        disabled: !selectable,
        onSelect: () => selectSubtitle(track.id),
      });
    }
    if (hasHidden) {
      appendOption(subList, {
        label: state.showAllSubs ? preferredLanguagesLabel(originalLanguage) : "Show all tracks",
        keepOpen: true,
        onSelect: () => {
          state.showAllSubs = !state.showAllSubs;
          renderTrackMenus();
          keepHudVisible();
        },
      });
    }
  }
}

function setSubtitleSettingsOpen(open) {
  state.subSettingsOpen = Boolean(open);
  const tracksView = $("subtitleTracksView");
  const settingsView = $("subtitleSettingsView");
  if (tracksView) tracksView.hidden = state.subSettingsOpen;
  if (settingsView) settingsView.hidden = !state.subSettingsOpen;
  const settingsBtn = $("subSettingsBtn");
  if (settingsBtn) settingsBtn.setAttribute("aria-expanded", state.subSettingsOpen ? "true" : "false");
  stage.classList.toggle("sub-settings-open", state.subSettingsOpen);
  if (state.subSettingsOpen) keepHudVisible();
}

function closeMenus() {
  state.openMenu = null;
  state.sheetResume = false;
  stage.classList.remove("tracks-sheet-open");
  const tracksBtn = $("tracksBtn");
  if (tracksBtn) tracksBtn.setAttribute("aria-expanded", "false");
  state.customQualityOpen = false;
  setSubtitleSettingsOpen(false);
  const customPanel = $("qualityCustomPanel");
  if (customPanel) customPanel.hidden = true;
  const customBtn = $("qualityCustomBtn");
  if (customBtn) customBtn.setAttribute("aria-expanded", "false");
  for (const name of ["audio", "quality", "subtitle"]) {
    $(`${name}Menu`).hidden = true;
    $(`${name}Btn`).setAttribute("aria-expanded", "false");
  }
}

function isPlayingForSheet() {
  return Boolean(state.movieId) && (!video.paused || Boolean(state.startupHold) || (state.status === "loading" && state.resumePlaying));
}

function toggleMenu(name) {
  if (state.openMenu === name) {
    closeSheets();
    return;
  }
  // Phones open menus as full-screen pages and pause behind them, like the Audio & subtitles page.
  const resume = stage.classList.contains("touch-hud") && isPlayingForSheet();
  closeMenus();
  setInfoPanelOpen(false);
  state.openMenu = name;
  state.sheetResume = resume;
  if (resume) pausePlayback();
  $(`${name}Menu`).hidden = false;
  $(`${name}Btn`).setAttribute("aria-expanded", "true");
  keepHudVisible();
}

/** Phones: Audio and Subtitles side by side on one full-screen page; playback pauses while it shows. */
function openTracksSheet() {
  const resume = isPlayingForSheet();
  closeMenus();
  setInfoPanelOpen(false);
  state.openMenu = "tracks";
  state.sheetResume = resume;
  if (resume) pausePlayback();
  $("audioMenu").hidden = false;
  $("subtitleMenu").hidden = false;
  $("tracksBtn").setAttribute("aria-expanded", "true");
  stage.classList.add("tracks-sheet-open");
  keepHudVisible();
}

/** Closes whatever menu or page is open and resumes playback a phone page paused. */
function closeSheets() {
  const resume = Boolean(state.openMenu) && state.sheetResume;
  closeMenus();
  setInfoPanelOpen(false);
  if (resume && state.movieId && video.paused) void attemptPlay();
  bumpHud();
}

function setInfoPanelOpen(open) {
  $("infoPanel").hidden = !open;
  $("infoBtn").setAttribute("aria-pressed", open ? "true" : "false");
  if (state.infoTimer !== null) {
    window.clearInterval(state.infoTimer);
    state.infoTimer = null;
  }
  if (open) {
    closeMenus();
    renderInfoPanel();
    // Live rows (bitrate, buffer, frames) change while playing; refresh while visible.
    state.infoTimer = window.setInterval(renderInfoPanel, 1000);
  }
}

/** Measured bitrate of the segment(s) around the playhead (hls.js only), in kbps. */
function currentSegmentKbps() {
  const t = video.currentTime;
  const near = state.segmentRates.filter((r) => r.end > t - 4 && r.start <= t + 4);
  if (!near.length) return null;
  const totalDuration = near.reduce((sum, r) => sum + (r.end - r.start), 0);
  return near.reduce((sum, r) => sum + r.kbps * (r.end - r.start), 0) / totalDuration;
}

function bufferAheadSec() {
  return bufferAheadOf(video);
}

function liveInfoRows() {
  const rows = [];
  const kbps = currentSegmentKbps();
  if (kbps) rows.push(["Current bitrate", formatBitrate(kbps)]);
  rows.push(["Buffer ahead", `${Math.round(bufferAheadSec())} s`]);
  const health = streamStats.summary();
  if (health.fragments) {
    // Delivery speed below 1× drains the buffer; the host wait is mostly segment production.
    rows.push(["Delivery speed", `${health.speedX.toFixed(1)}× real time (min ${health.minSpeedX.toFixed(1)}×)`]);
    if (health.xferMbps) rows.push(["Segment transfer", formatBitrate(health.xferMbps * 1000)]);
    if (health.ttfbMs !== null) rows.push(["Host wait", `${Math.round(health.ttfbMs)} ms`]);
    if (health.appendMs !== null) rows.push(["Buffer append", `${Math.round(health.appendMs)} ms`]);
  }
  const estimate = state.hls && state.hls.bandwidthEstimate;
  if (Number.isFinite(estimate) && estimate > 0) rows.push(["Player estimate", formatBitrate(estimate / 1000)]);
  rows.push(["Stalls", health.stalls ? `${health.stalls} (${health.stallSec.toFixed(1)} s)` : "None"]);
  if (video.videoWidth > 0 && video.videoHeight > 0) rows.push(["Decoded size", `${video.videoWidth} × ${video.videoHeight}`]);
  const quality = typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
  if (quality && quality.totalVideoFrames > 0) {
    rows.push(["Dropped frames", `${quality.droppedVideoFrames} / ${quality.totalVideoFrames}${health.recentDrops ? ` (+${health.recentDrops} in 10 s)` : ""}`]);
  }
  return rows;
}

/** The selected track as the info panel should describe it: "→ FLAC" while lossless is in use. */
function deliveredAudioTrack(track) {
  if (state.capabilities.isBrowser && state.delivery === "hls" && dolbyCodec(track) && !state.copyDolby) {
    return { ...track, delivered: "aac" };
  }
  if (!track || state.delivery !== "hls" || state.audioFormat !== "flac") return track;
  return { ...track, delivered: "flac" };
}

const INFO_SECTIONS = [
  { name: "Playback", labels: ["Mode", "Reason", "Quality"] },
  { name: "Source", labels: ["Container", "Source video", "Resolution", "HDR", "Source bitrate", "Delivered video", "Tags"] },
  { name: "Audio & subtitles", labels: ["Audio", "Audio channels", "Subtitles"] },
  { name: "Stream", labels: ["Current bitrate", "Buffer ahead", "Delivery speed", "Segment transfer", "Host wait", "Buffer append", "Player estimate", "Stalls"] },
  { name: "Display", labels: ["Display output", "Decoded size", "Dropped frames"] },
];
// Left and right columns of the info card (balanced by row count, as in the macOS inspector).
const INFO_COLUMNS = [["Playback", "Source", "Display"], ["Audio & subtitles", "Stream"]];
const INFO_SECTION_BY_LABEL = Object.fromEntries(INFO_SECTIONS.flatMap((s) => s.labels.map((l) => [l, s.name])));

function renderInfoPanel() {
  const panel = $("infoPanel");
  if (panel.hidden || !state.movieId) return;
  const info = state.info;
  let playback = info && info.playback;
  if (playback && state.delivery === "hls" && state.videoFormat === "h264") {
    const source = info.sourceVideo;
    playback = {
      ...playback,
      mode: "transcoded",
      deliveredVideoCodec: h264DeliveryLabel(source),
      reason: [h264ReasonText(state.videoFormatReason, source), playback.reason].filter(Boolean).join("; "),
    };
  }
  const rows = buildPlaybackInfoRows({
    playback,
    delivery: state.delivery,
    audioTrack: deliveredAudioTrack(info && (info.audioTracks || []).find((t) => t.id === state.audioTrackId)),
    subtitleTrack: subtitleTracks().find((t) => t.id === state.subtitleTrackId),
    movie: state.moviesById.get(state.movieId),
  });
  if (state.delivery === "hls") {
    const customMbps = parseCustomBitrateMbps(state.quality);
    if (customMbps !== null) {
      rows.push(["Quality", `Custom (${customMbps} Mbps)`]);
    } else {
      const option = QUALITY_OPTIONS.find((o) => o.value === state.quality);
      if (option) rows.push(["Quality", option.value === "auto" ? `${option.label} (${option.note})` : option.label]);
    }
  }
  rows.push(...liveInfoRows());
  const sectionOrder = (label) => INFO_SECTIONS.findIndex((s) => s.name === (INFO_SECTION_BY_LABEL[label] || "Playback"));
  rows.sort((a, b) => sectionOrder(a[0]) - sectionOrder(b[0])); // stable: keeps order within a section
  // The macOS inspector's layout: the reason as a note under the title, then two columns of sections
  // with one-line label/value rows (long values truncate; the full text is the row's tooltip).
  const container = $("infoRows");
  container.replaceChildren();
  const bySection = new Map();
  let reason = "";
  for (const [label, value] of rows) {
    if (label === "Reason") {
      reason = String(value);
      continue;
    }
    const name = INFO_SECTION_BY_LABEL[label] || "Playback";
    if (!bySection.has(name)) bySection.set(name, []);
    bySection.get(name).push([label, String(value)]);
  }
  if (reason) {
    const note = document.createElement("p");
    note.className = "info-reason";
    note.textContent = reason;
    container.append(note);
  }
  for (const names of INFO_COLUMNS) {
    const column = document.createElement("div");
    column.className = "info-col";
    for (const name of names) {
      const sectionRows = bySection.get(name);
      if (!sectionRows || !sectionRows.length) continue;
      const section = document.createElement("section");
      section.className = "info-section";
      const title = document.createElement("h3");
      title.className = "info-section-title";
      title.textContent = name;
      section.append(title);
      for (const [label, value] of sectionRows) {
        const row = document.createElement("div");
        row.className = "info-row";
        row.title = `${label}: ${value}`;
        const labelEl = document.createElement("span");
        labelEl.className = "info-label";
        labelEl.textContent = label;
        const valueEl = document.createElement("span");
        valueEl.className = "info-value";
        valueEl.textContent = value;
        row.append(labelEl, valueEl);
        section.append(row);
      }
      column.append(section);
    }
    if (column.children.length) container.append(column);
  }
  streamStats.drawGraph($("streamGraph"));
}

async function copyStreamLog() {
  const text = streamStats.jsonl();
  const button = $("streamLogCopy");
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // Clipboard API can be blocked inside the frame: fall back to a selected textarea.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.className = "stream-log-scratch";
    document.body.append(area);
    area.select();
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    area.remove();
  }
  button.textContent = ok ? "Copied" : "Copy failed";
  window.setTimeout(() => { button.textContent = "Copy stream log"; }, 1600);
}

function setCustomQualityOpen(open) {
  state.customQualityOpen = Boolean(open);
  if (state.customQualityOpen) {
    state.customBitrateDraftMbps = parseCustomBitrateMbps(state.quality) ?? state.customBitrateMbps;
  }
  const customBtn = $("qualityCustomBtn");
  if (customBtn) customBtn.setAttribute("aria-expanded", state.customQualityOpen ? "true" : "false");
  syncQualityBitrateSlider();
  keepHudVisible();
}

function syncQualityBitrateSlider() {
  const panel = $("qualityCustomPanel");
  if (panel) panel.hidden = !state.customQualityOpen;
  const input = $("qualityBitrate");
  const out = $("qualityBitrateOut");
  const applyBtn = $("qualityBitrateApply");
  const draftMbps = state.customBitrateDraftMbps;
  if (input) {
    input.value = String(draftMbps);
    setRangeFill(input);
  }
  if (out) out.textContent = `${draftMbps} Mbps`;
  if (applyBtn) {
    const alreadyApplied = parseCustomBitrateMbps(state.quality) === draftMbps;
    applyBtn.disabled = alreadyApplied;
    applyBtn.textContent = alreadyApplied ? "Applied" : "Apply";
  }
}

function bindTrackControls() {
  $("audioBtn").addEventListener("click", () => toggleMenu("audio"));
  $("qualityBtn").addEventListener("click", () => toggleMenu("quality"));
  $("subtitleBtn").addEventListener("click", () => toggleMenu("subtitle"));
  $("infoBtn").addEventListener("click", () => {
    setInfoPanelOpen($("infoPanel").hidden);
    bumpHud();
  });
  $("infoClose").addEventListener("click", () => closeSheets());
  const tracksBtn = $("tracksBtn");
  if (tracksBtn) {
    tracksBtn.addEventListener("click", () => {
      if (state.openMenu === "tracks") closeSheets();
      else openTracksSheet();
    });
  }
  // Phone pages: the backdrop swallows the tap's pointerdown (so the outside-tap handler doesn't close
  // early) and closes on click, so no ghost click lands beneath it. A stray tap between the Audio &
  // subtitles rows does nothing there; only the X or the button closes that page.
  const sheetBackdrop = $("sheetBackdrop");
  if (sheetBackdrop) {
    sheetBackdrop.addEventListener("pointerdown", (event) => event.stopPropagation());
    sheetBackdrop.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (state.openMenu !== "tracks") closeSheets();
    });
  }
  // Phones: a tap on the empty part of the full-screen Quality page closes it, like a tap on the blur.
  for (const name of ["audio", "quality", "subtitle"]) {
    $(`${name}Menu`).addEventListener("click", (event) => {
      if (event.target === event.currentTarget && state.openMenu !== "tracks" && stage.classList.contains("touch-hud")) {
        closeSheets();
      }
    });
  }
  const sheetClose = $("sheetClose");
  if (sheetClose) {
    sheetClose.addEventListener("pointerdown", (event) => event.stopPropagation());
    sheetClose.addEventListener("click", () => closeSheets());
  }
  $("streamLogCopy").addEventListener("click", () => { void copyStreamLog(); });
  document.addEventListener("pointerdown", (event) => {
    if (state.openMenu && state.openMenu !== "tracks" && !event.target.closest(".hud-menu-wrap")) {
      closeMenus();
      bumpHud();
    }
  });
  const subSettingsBtn = $("subSettingsBtn");
  if (subSettingsBtn) subSettingsBtn.addEventListener("click", () => setSubtitleSettingsOpen(true));
  const subSettingsBack = $("subSettingsBack");
  if (subSettingsBack) subSettingsBack.addEventListener("click", () => setSubtitleSettingsOpen(false));
  const subSize = $("subSize");
  if (subSize) {
    subSize.addEventListener("input", () => {
      applySubtitleStyle({ size: Number(subSize.value) / 100 }, true);
    });
  }
  $("subBrightness").addEventListener("input", () => {
    applySubtitleStyle({ brightness: Number($("subBrightness").value) / 100 }, true);
  });
  $("subHeight").addEventListener("input", () => {
    applySubtitlePosition(100 - Number($("subHeight").value), true);
  });
  const qualityBitrate = $("qualityBitrate");
  if (qualityBitrate) {
    qualityBitrate.addEventListener("input", () => {
      const mbps = parseCustomBitrateMbps(formatCustomQuality(qualityBitrate.value)) ?? DEFAULT_CUSTOM_BITRATE_MBPS;
      state.customBitrateDraftMbps = mbps;
      syncQualityBitrateSlider();
      keepHudVisible();
    });
  }
  const qualityBitrateApply = $("qualityBitrateApply");
  if (qualityBitrateApply) {
    qualityBitrateApply.addEventListener("click", () => {
      const mbps = parseCustomBitrateMbps(formatCustomQuality(state.customBitrateDraftMbps)) ?? DEFAULT_CUSTOM_BITRATE_MBPS;
      state.customBitrateMbps = mbps;
      closeSheets();
      void switchQuality(formatCustomQuality(mbps));
    });
  }
}

async function init() {
  if (hostFrame && nativeFullscreenOnly) {
    syncHostSafeArea();
    window.addEventListener("resize", syncHostSafeArea); // rotation resizes the frame
  }
  bindVideoEvents();
  bindControls();
  bindMediaSession();

  let session;
  try {
    session = await getSession();
  } catch (err) {
    if (err && err.status === 401) {
      handleSessionExpired();
      return;
    }
    if (err && (err.status === 503 || err.status === 429 || err.code === "unavailable" || err.code === "busy" || err.code === "rate_limited")) {
      const classified = classifyPlaybackError(err);
      hideBootSpinner();
      stage.hidden = false;
      $("hudCenterTransport").hidden = true;
      $("bufferingOverlay").hidden = true;
      $("gestureOverlay").hidden = true;
      const titleEl = $("errorTitle");
      if (titleEl) titleEl.textContent = classified.title;
      $("errorMessage").textContent = classified.message;
      $("errorOverlay").hidden = false;
      return;
    }
    showToast("Could not connect to the Lumex host.", "error");
    redirectToPairing(err);
    return;
  }

  const caps = getSessionCapabilities(session);
  state.capabilities = caps;

  if (!caps.authenticated) {
    redirectToPairing();
    return;
  }

  if (caps.isBrowser) {
    // Viewer sessions keep quality and track choices in page memory only.
    state.quality = "auto";
    if (!caps.canPlay) {
      hideBootSpinner();
      $("roleMismatchView").hidden = false;
      return;
    }
    scheduleExpiryCheck(session);
  } else if (session.role !== "player") {
    hideBootSpinner();
    $("roleMismatchView").hidden = false;
    return;
  }

  const query = new URLSearchParams(window.location.search);
  if (hostFrame && query.get("standby") === "1") {
    // Preloaded, hidden, by the home page on iPhones. Play calls this synchronously inside its tap,
    // which is the only way iOS lets this frame's <video> start playing audibly.
    window.lumexStartFromHost = (movieId, startSec) => {
      window.lumexStartFromHost = null;
      unlockInlinePlayback();
      beginPlayback(session, movieId, Number(startSec) || 0);
    };
    notifyHost("lumex-player-standby");
    return;
  }

  const initialMovieId = query.get("movieId");
  if (!initialMovieId) {
    goHome();
    return;
  }
  await beginPlayback(session, initialMovieId, Number(query.get("startSec")) || 0);
}

/**
 * iPhone only (standby frame): play() inside the user's tap lifts WebKit's gesture restrictions on
 * this <video>, so the later real play() is audible. The video keeps playsinline, so playback stays
 * in our HUD (seeking, track menus, subtitles) instead of opening Apple's fullscreen player, whose
 * scrubbing requests far-away HLS segments mid-drag and restarts the host's transcode.
 */
function unlockInlinePlayback() {
  if (typeof video.webkitEnterFullscreen !== "function") return;
  try {
    video.play()?.catch?.(() => {});
  } catch {
    // Nothing loaded yet; the restriction is lifted either way.
  }
}

async function beginPlayback(session, initialMovieId, initialStartSec) {
  state.session = session;
  // Start the authorized movie-info and token requests before any metadata lookup.
  if (!state.capabilities?.isBrowser) primeStart(initialMovieId);

  const initialMovie = hostFrame?.lumexInitialMovie;
  if (initialMovie && initialMovie.id === initialMovieId) {
    state.moviesById.set(initialMovieId, initialMovie);
  } else {
    try {
      const library = await getLibrary();
      for (const movie of (library && library.movies) || []) {
        state.moviesById.set(movie.id, movie);
      }
    } catch (err) {
      if (err && err.status === 401) {
        if (typeof redirectToPairing === "function") redirectToPairing(err);
        return;
      }
    }
  }

  if (session && session.paired && session.role === "player") {
    state.events = connectEvents({
      onCommand: (cmd) => {
        handleCommand(cmd);
      },
      onRevoked: () => {
        showToast("This screen was disconnected by the host.", "error");
        redirectToPairing();
      },
    });
  }

  updateVolumeUi();
  await startMovie(initialMovieId, initialStartSec);
}

init();
