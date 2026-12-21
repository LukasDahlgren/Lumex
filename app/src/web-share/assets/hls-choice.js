/**
 * The HLS stream a player will ask for when it starts a movie: audio track, quality, ?video= and
 * ?sound=. Shared by the player (player.js startMovie) and the home page, which sends the same
 * choice ahead of Play in POST /api/prefetch { hls } so the host can start that exact pipeline
 * early (web-share-hls.ts prewarmHls). If the two ever disagreed the host would discard the prewarm
 * and start cold, so both sides must use these helpers.
 */
import { canCopyDolby, canPlayOriginalFile, chooseAudioFormat } from "./audio-format.js";
import { isNativeHlsPreferred } from "./hls-loader.js";
import { chooseVideoFormat } from "./video-format.js";

export const QUALITY_KEY = "lumex.webShare.quality";
export const QUALITY_VALUES = Object.freeze(["auto", "original", "1080p", "720p"]);
export const CUSTOM_BITRATE_MIN_MBPS = 2;
export const CUSTOM_BITRATE_MAX_MBPS = 100;
export const DEFAULT_CUSTOM_BITRATE_MBPS = 40;
const CUSTOM_BITRATE_RE = /^([1-9]\d{0,2})mbps$/;

/** Parse a custom `?quality=<N>mbps` ceiling (integer 2..100 Mbps), or null if not one. */
export function parseCustomBitrateMbps(value) {
  if (typeof value !== "string") return null;
  const m = CUSTOM_BITRATE_RE.exec(value);
  if (!m) return null;
  const mbps = Number(m[1]);
  return Number.isInteger(mbps) && mbps >= CUSTOM_BITRATE_MIN_MBPS && mbps <= CUSTOM_BITRATE_MAX_MBPS ? mbps : null;
}

/** Format an integer Mbps value (clamped 2..100) as a `?quality=` value. */
export function formatCustomQuality(mbps) {
  const clamped = Math.max(CUSTOM_BITRATE_MIN_MBPS, Math.min(CUSTOM_BITRATE_MAX_MBPS, Math.round(Number(mbps) || DEFAULT_CUSTOM_BITRATE_MBPS)));
  return `${clamped}mbps`;
}

/** True for fixed presets ("auto", "original", "1080p", "720p") or valid custom bitrates ("<N>mbps"). */
export function isValidQuality(value) {
  return QUALITY_VALUES.includes(value) || parseCustomBitrateMbps(value) !== null;
}

/** The player's saved quality choice (per browser), "auto" when unset or unknown. */
export function loadQuality(storage = globalThis.localStorage) {
  let stored = null;
  try {
    stored = storage ? storage.getItem(QUALITY_KEY) : null;
  } catch {
    stored = null;
  }
  return isValidQuality(stored) ? stored : "auto";
}

/**
 * The audio track a player starts with: the one remembered for this movie (shared with the desktop
 * player), else the host's default, else the first. Preloads use it too, so Play continues their run.
 */
export function pickDefaultAudio(info) {
  const tracks = (info && info.audioTracks) || [];
  const rememberedId = info && info.remembered && info.remembered.audioTrackId;
  const chosen = (rememberedId && tracks.find((t) => t.id === rememberedId)) || tracks.find((t) => t.default) || tracks[0];
  return chosen ? chosen.id : null;
}

/** Capability probes for chooseVideoFormat / chooseAudioFormat, from a <video> element. */
export function mediaEnv(video, win = globalThis.window) {
  const nativeHls = isNativeHlsPreferred(video);
  return {
    nativeHls,
    iphoneHls: nativeHls && /\biPhone\b/i.test(globalThis.navigator?.userAgent || ""),
    canPlayType: (type) => video.canPlayType(type),
    MediaSource: win && (win.MediaSource || win.ManagedMediaSource),
    mediaCapabilities: globalThis.navigator && globalThis.navigator.mediaCapabilities,
    matchMedia: win && typeof win.matchMedia === "function" ? (query) => win.matchMedia(query) : null,
  };
}

// Retry periodically in case a browser update or replacement file fixes decoding.
const FLAC_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

function flacRetryKey(movieId, trackId) {
  return "lumex.webShare.flacRetry." + JSON.stringify([movieId, trackId]);
}

export function rememberIphoneFlacFailure(env, movieId, trackId) {
  if (!env.iphoneHls || !movieId || !trackId) return false;
  try {
    localStorage.setItem(flacRetryKey(movieId, trackId), String(Date.now() + FLAC_RETRY_MS));
    return true;
  } catch {
    return false;
  }
}

export function iphoneFlacFailed(env, movieId, trackId) {
  if (!env.iphoneHls || !movieId || !trackId) return false;
  const key = flacRetryKey(movieId, trackId);
  try {
    const retry = localStorage.getItem(key);
    if (Number(retry) > Date.now()) return true;
    if (retry !== null) localStorage.removeItem(key);
  } catch {
    // Playback still has its in-memory fallback when storage is unavailable.
  }
  return false;
}

/**
 * Effective `?quality=` for the HLS master playlist. On native HLS (Safari/iPhone), Auto's extra
 * 1080p adaptive rung makes AVPlayer open in 1080p (screen-size cap + cold-start ABR) and never
 * climb back to 4K; requesting "original" omits that rung whenever no host cap or H.264 fallback
 * applies. Explicit 1080p/720p choices and host caps remain unchanged.
 */
export function effectiveHlsQuality(quality, info, videoFormat, nativeHls) {
  const capped = Boolean(info && info.playback && info.playback.mode === "transcoded");
  if (nativeHls && (!quality || quality === "auto") && !capped && videoFormat !== "h264") return "original";
  return quality || "auto";
}

/**
 * The query of the HLS master playlist URL the player requests (player.js hlsUrl), without the
 * leading "?". The movie-page and Continue Watching preloads request the same URL, so the host
 * hands their warm pipeline to Play (web-share-hls.ts handOffClient); a different query would only
 * start a second, cold pipeline.
 *
 * - isBrowser: a Browser access session (AAC only unless Dolby can be copied).
 * - nativeHls: the browser plays HLS itself (Safari), not hls.js.
 * - videoReason: sent with ?video=h264 on native HLS when the gateway accepts it.
 */
export function hlsMasterQuery({
  startSec = 0,
  isBrowser = false,
  copyDolby = false,
  nativeHls = false,
  audioTrackId = null,
  quality = "auto",
  info = null,
  videoFormat = "auto",
  audioFormat = "auto",
  videoReason = null,
} = {}) {
  const params = [];
  params.push(`start=${Number.isFinite(startSec) ? Math.min(86400, Math.max(0, startSec)).toFixed(3) : "0"}`);
  if (isBrowser) {
    if (!copyDolby) params.push("aacOnly=1");
  } else if (!nativeHls) params.push("aacOnly=1");
  if (audioTrackId) params.push(`audio=${encodeURIComponent(audioTrackId)}`);
  const effectiveQuality = effectiveHlsQuality(quality, info, videoFormat, nativeHls);
  if (effectiveQuality && effectiveQuality !== "auto") params.push(`quality=${encodeURIComponent(effectiveQuality)}`);
  if (videoFormat === "h264") params.push("video=h264");
  if (videoFormat === "h264" && nativeHls && videoReason) params.push("videoReason=" + videoReason);
  if (audioFormat === "flac") params.push("sound=flac");
  return params.join("&");
}

/**
 * The /api/prefetch `hls` body for a fresh start of `info` at `startSec`, exactly as startMovie
 * would request it, or null when the movie isn't delivered over HLS.
 */
export async function hlsPrewarmParams(info, startSec, quality, env, movieId) {
  if (!info || info.delivery !== "hls") return null;
  const audio = pickDefaultAudio(info);
  let video = "auto";
  try {
    video = (await chooseVideoFormat(info.sourceVideo, quality, env)).format;
  } catch {
    video = "auto";
  }
  let sound = "auto";
  try {
    const track = ((info.audioTracks) || []).find((t) => t.id === audio);
    const capped = Boolean(info.playback && info.playback.mode === "transcoded");
    if (!iphoneFlacFailed(env, movieId, audio)) sound = await chooseAudioFormat(track, quality, { capped }, env);
  } catch {
    sound = "auto";
  }
  const start = Number.isFinite(startSec) && startSec > 0 ? Math.min(86400, startSec) : 0;
  const effectiveQuality = effectiveHlsQuality(quality, info, video, Boolean(env && env.nativeHls));
  return { start, ...(!env.nativeHls ? { aacOnly: true } : {}), ...(audio ? { audio } : {}), quality: effectiveQuality, video, sound };
}

/**
 * What a Browser access preload (movie page or Continue Watching) should request so Play continues
 * the same host pipeline: the master query player.js would send for a fresh start of `info` at
 * `startSec`, mirroring its startMovie choices. Null when Play won't use HLS (original file or
 * direct delivery), or when the browser can play neither hls.js nor native HLS.
 *
 * `warmOnly` (native HLS, Safari): the browser's own player can't take bytes from JavaScript, so the
 * preload only gets the host producing the first segments and hands that pipeline over.
 */
export async function planHlsPreload(info, {
  startSec = 0,
  isBrowser = true,
  quality = "auto",
  env = {},
  movieId = "",
  supportsVideoReason = false,
} = {}) {
  if (!info || info.delivery !== "hls") return null;
  const nativeHls = Boolean(env.nativeHls);
  if (!nativeHls && !env.MediaSource) return null;
  const audioTrackId = pickDefaultAudio(info);
  const audioTrack = ((info.audioTracks) || []).find((t) => t.id === audioTrackId);

  let videoFormat = "auto";
  let videoReason = null;
  let videoProbe = null;
  try {
    const choice = await chooseVideoFormat(info.sourceVideo, quality, {
      ...env,
      onVideoRejection: (probe) => { videoProbe = probe; },
    });
    videoFormat = choice.format;
    videoReason = choice.reason;
  } catch {
    videoFormat = "auto";
  }

  if (isBrowser && canPlayOriginalFile(info, quality, videoFormat, audioTrackId, env)) return null;
  const copyDolby = isBrowser && canCopyDolby(audioTrack, env);

  let audioFormat = "auto";
  try {
    const capped = Boolean(info.playback && info.playback.mode === "transcoded");
    if (!iphoneFlacFailed(env, movieId, audioTrackId)) {
      audioFormat = await chooseAudioFormat(audioTrack, quality, { capped }, env);
    }
  } catch {
    audioFormat = "auto";
  }

  const query = hlsMasterQuery({
    startSec,
    isBrowser,
    copyDolby,
    nativeHls,
    audioTrackId,
    quality,
    info,
    videoFormat,
    audioFormat,
    videoReason: videoReason && (!isBrowser || supportsVideoReason) ? (videoProbe || videoReason) : null,
  });
  return { warmOnly: nativeHls, query };
}
