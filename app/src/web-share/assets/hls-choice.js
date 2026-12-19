/**
 * The HLS stream a player will ask for when it starts a movie: audio track, quality, ?video= and
 * ?sound=. Shared by the player (player.js startMovie) and the home page, which sends the same
 * choice ahead of Play in POST /api/prefetch { hls } so the host can start that exact pipeline
 * early (web-share-hls.ts prewarmHls). If the two ever disagreed the host would discard the prewarm
 * and start cold, so both sides must use these helpers.
 */
import { chooseAudioFormat } from "/assets/audio-format.js";
import { isNativeHlsPreferred } from "/assets/hls-loader.js";
import { chooseVideoFormat } from "/assets/video-format.js";

export const QUALITY_KEY = "lumex.webShare.quality";
export const QUALITY_VALUES = Object.freeze(["auto", "original", "1080p", "720p"]);

/** The player's saved quality choice (per browser), "auto" when unset or unknown. */
export function loadQuality(storage = globalThis.localStorage) {
  let stored = null;
  try {
    stored = storage ? storage.getItem(QUALITY_KEY) : null;
  } catch {
    stored = null;
  }
  return QUALITY_VALUES.includes(stored) ? stored : "auto";
}

/** The audio track a player starts with: the host's default, else the first. */
export function pickDefaultAudio(info) {
  const tracks = (info && info.audioTracks) || [];
  const chosen = tracks.find((t) => t.default) || tracks[0];
  return chosen ? chosen.id : null;
}

/** Capability probes for chooseVideoFormat / chooseAudioFormat, from a <video> element. */
export function mediaEnv(video, win = globalThis.window) {
  return {
    nativeHls: isNativeHlsPreferred(video),
    canPlayType: (type) => video.canPlayType(type),
    MediaSource: win && (win.MediaSource || win.ManagedMediaSource),
    mediaCapabilities: globalThis.navigator && globalThis.navigator.mediaCapabilities,
    matchMedia: win && typeof win.matchMedia === "function" ? (query) => win.matchMedia(query) : null,
  };
}

/**
 * The /api/prefetch `hls` body for a fresh start of `info` at `startSec`, exactly as startMovie
 * would request it, or null when the movie isn't delivered over HLS.
 */
export async function hlsPrewarmParams(info, startSec, quality, env) {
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
    sound = await chooseAudioFormat(track, quality, { capped }, env);
  } catch {
    sound = "auto";
  }
  const start = Number.isFinite(startSec) && startSec > 0 ? Math.min(86400, startSec) : 0;
  return { start, ...(!env.nativeHls ? { aacOnly: true } : {}), ...(audio ? { audio } : {}), quality, video, sound };
}
