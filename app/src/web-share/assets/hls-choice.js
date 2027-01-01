/**
 * The HLS stream a player will ask for when it starts a movie: audio track, quality, ?video= and
 * ?sound=. Shared by the player (player.js startMovie) and the home page, which asks for the same
 * stream ahead of Play so the host can hand over that exact pipeline. If the two ever disagreed the
 * host would start cold, so both sides must use these helpers.
 */
import { canCopyDolby, chooseAudioFormat } from "./audio-format.js";
import { isNativeHlsPreferred } from "./hls-loader.js";
import { chooseVideoFormat } from "./video-format.js";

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
 * - copyDolby: the browser decodes Dolby, so the host copies it; otherwise it sends AAC only.
 * - nativeHls: the browser plays HLS itself (Safari), not hls.js.
 * - videoReason: sent with ?video=h264 on native HLS when the gateway accepts it.
 */
export function hlsMasterQuery({
  startSec = 0,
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
  if (!copyDolby) params.push("aacOnly=1");
  if (audioTrackId) params.push(`audio=${encodeURIComponent(audioTrackId)}`);
  const effectiveQuality = effectiveHlsQuality(quality, info, videoFormat, nativeHls);
  if (effectiveQuality && effectiveQuality !== "auto") params.push(`quality=${encodeURIComponent(effectiveQuality)}`);
  if (videoFormat === "h264") params.push("video=h264");
  if (videoFormat === "h264" && nativeHls && videoReason) params.push("videoReason=" + videoReason);
  if (audioFormat === "flac") params.push("sound=flac");
  return params.join("&");
}

/**
 * What a browser streaming preload (movie page or Continue Watching) should request so Play continues
 * the same host pipeline: the master query player.js would send for a fresh start of `info` at
 * `startSec`, mirroring its startMovie choices. Null when Play won't use HLS (original file or
 * direct delivery), or when the browser can play neither hls.js nor native HLS.
 *
 * `warmOnly` (native HLS, Safari): the browser's own player can't take bytes from JavaScript, so the
 * preload only gets the host producing the first segments and hands that pipeline over.
 */
export async function planHlsPreload(info, {
  startSec = 0,
  quality = "auto",
  env = {},
  movieId = "",
  supportsVideoReason = false,
  supportsPreload = false,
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

  const copyDolby = canCopyDolby(audioTrack, env);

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
    copyDolby,
    nativeHls,
    audioTrackId,
    quality,
    info,
    videoFormat,
    audioFormat,
    videoReason: videoReason && supportsVideoReason ? (videoProbe || videoReason) : null,
  });
  // Lets real playback take this preload's conversion slot. Older gateways reject the key, so they never get it.
  return { warmOnly: nativeHls, query: supportsPreload ? `${query}&preload=1` : query };
}
