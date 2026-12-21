/**
 * Chooses the HLS `?sound=` format (WebShareAudioFormat) for this browser and audio track.
 *
 * "flac" asks the host for the track as lossless FLAC in fMP4, every channel kept. It is requested when:
 *   - the host marked the track `lossless` (TrueHD, DTS-HD MA, FLAC, ALAC or PCM source, and the
 *     host's FFmpeg can encode FLAC),
 *   - the viewer picked "Original" quality, or uncapped "Auto" outside iPhone native HLS
 *     (a cap means the link is slow; FLAC 7.1 adds several Mbps), and
 *   - the browser says it can decode FLAC in MP4 through the player it will use.
 * Otherwise "auto": today's delivery (AAC, AC-3, E-AC-3 copied, the rest AAC).
 * Unlike video-format.js, an unknown answer counts as "no": AAC always plays.
 * Pure apart from the browser APIs passed in `env`, so it can be tested without a DOM.
 */

/** Sample entry names browsers accept for FLAC in MP4 ("fLaC" per the spec, "flac" in older engines). */
const FLAC_TYPES = ['audio/mp4; codecs="fLaC"', 'audio/mp4; codecs="flac"'];
const FLAC_MAX_CHANNELS = 8;

function saysYes(fn) {
  return FLAC_TYPES.some((type) => {
    try {
      const answer = fn(type);
      return answer === true || answer === "maybe" || answer === "probably";
    } catch {
      return false;
    }
  });
}

/** Can this browser decode FLAC in fragmented MP4 with `channels` channels? */
export async function canDecodeFlac(channels, env) {
  let yes = false;
  if (env.nativeHls) {
    // Safari's native HLS player: canPlayType is the closest question it answers synchronously.
    if (typeof env.canPlayType === "function") yes = saysYes(env.canPlayType);
  } else {
    const MS = env.MediaSource;
    if (MS && typeof MS.isTypeSupported === "function") yes = saysYes((t) => MS.isTypeSupported(t));
  }
  if (!yes) return false;
  const mc = env.mediaCapabilities;
  if (mc && typeof mc.decodingInfo === "function") {
    try {
      const result = await mc.decodingInfo({
        type: env.nativeHls ? "file" : "media-source",
        audio: {
          contentType: FLAC_TYPES[0],
          channels: String(Math.min(FLAC_MAX_CHANNELS, Math.max(1, Number(channels) || 2))),
          bitrate: 6_000_000,
          samplerate: 48000,
        },
      });
      if (result && result.supported === false) return false;
    } catch {
      // Older engines reject unknown fields; keep the answer from the checks above.
    }
  }
  return true;
}

/**
 * @param {object|undefined} track WebShareAudioTrack
 * @param {string} quality WebShareQuality chosen in the player
 * @param {{ capped?: boolean }} host capped: the host applies a TV Sharing bitrate/resolution cap
 * @param {object} env { nativeHls, canPlayType, MediaSource, mediaCapabilities }
 * @returns {Promise<"auto" | "flac">}
 */
export async function chooseAudioFormat(track, quality, host, env) {
  if (!track || track.lossless !== true) return "auto";
  // iPhone Safari can advertise FLAC yet retry a resumed segment for tens of
  // seconds. Use the host's AAC rendition unless the viewer chose Original.
  if (env.iphoneHls && quality === "auto") return "auto";
  if (quality !== "original" && !(quality === "auto" && !(host && host.capped))) return "auto";
  return (await canDecodeFlac(track.channels, env)) ? "flac" : "auto";
}

// The host can copy Dolby or supply AAC. Probe the actual playback path.
export function dolbyCodec(track) {
  return /^E-AC-3( Atmos)?$/.test(track?.codec) ? "ec-3"
    : /^AC-3( Atmos)?$/.test(track?.codec) ? "ac-3" : null;
}

export function canCopyDolby(track, env) {
  const codec = dolbyCodec(track);
  if (!codec || track.delivered !== "copy") return false;
  const type = `audio/mp4; codecs="${codec}"`;
  try {
    return env.nativeHls ? env.canPlayType(type) === "probably"
      : env.MediaSource.isTypeSupported(type) === true;
  } catch {
    return false;
  }
}

// Only try a file when the browser affirms the entire combination. Native
// track ordering is not portable, so multiple audio tracks stay on HLS.
export function canPlayOriginalFile(info, quality, videoFormat, audioId, env) {
  const p = info?.playback;
  const v = info?.sourceVideo;
  if (info?.delivery !== "hls" || p?.mode !== "compatible" || p.capped ||
      !["auto", "original"].includes(quality) || videoFormat !== "auto" ||
      !v || v.is10Bit || (v.range && v.range !== "SDR") || (p.hdr && p.hdr !== "SDR") ||
      info.audioTracks?.length !== 1) return false;
  const track = info.audioTracks[0];
  if (!track.id || track.id !== audioId) return false;
  const mime = p.container === "MKV" ? "video/x-matroska" : p.container === "WebM" ? "video/webm" : null;
  const video = new Map([["h264", "avc1.640028"], ["av1", "av01.0.08M.08"], ["vp9", "vp9"]]).get(v.codec);
  const audio = new Map([["AAC", "mp4a.40.2"], ["Opus", "opus"], ["FLAC", "flac"]]).get(track.codec) || dolbyCodec(track);
  if (!mime || !video || !audio || (p.container === "WebM" && (v.codec === "h264" || audio !== "opus"))) return false;
  try {
    return env.canPlayType(`${mime}; codecs="${video}, ${audio}"`) === "probably";
  } catch {
    return false;
  }
}
