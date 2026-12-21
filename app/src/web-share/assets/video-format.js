/**
 * Chooses the HLS `?video=` format (WebShareVideoFormat) for this browser and display.
 *
 * "auto" keeps the source codec (HEVC is copied when no quality cap applies). "h264" asks the host
 * for an 8-bit H.264 transcode, tone-mapped to SDR when the source is HDR. It is requested when:
 *   - the browser cannot decode the source codec (Firefox, Chrome/Edge without HEVC hardware), or
 *   - the source is HDR, the display is not, and the viewer picked 1080p or 720p. The H.264 stream is
 *     at most 1080p, so every other quality keeps the source resolution and lets the browser convert HDR.
 * Pure apart from the browser APIs passed in `env`, so it can be tested without a DOM.
 */

/** RFC 6381 string that stands for a source codec in capability queries (not the exact stream). */
export function probeCodecString(source) {
  if (!source || !source.codec) return null;
  const tenBit = Boolean(source.is10Bit);
  const height = Number(source.height) || 0;
  switch (String(source.codec).toLowerCase()) {
    case "hevc":
    case "h265":
      // Main / Main 10, level 4.1 up to 1080p, 5.1 above.
      return `${tenBit ? "hvc1.2.4" : "hvc1.1.6"}.L${height > 1080 ? 153 : 123}.B0`;
    case "h264":
    case "avc":
      // High (8-bit) or High 10, level 4.1 / 5.1.
      return `${tenBit ? "avc1.6E00" : "avc1.6400"}${height > 1080 ? "33" : "29"}`;
    case "av1":
      return `av01.0.${height > 1080 ? "12" : "08"}M.${tenBit ? "10" : "08"}`;
    case "vp9":
      return `vp09.00.${height > 1080 ? "51" : "41"}.${tenBit ? "10" : "08"}`;
    default:
      return null;
  }
}

function isHdr(source) {
  return Boolean(source) && (source.range === "PQ" || source.range === "HLG");
}

/**
 * Can this browser decode `codec` in fragmented MP4 through the player it will use?
 * Unknown answers count as "yes": the runtime fallback in player.js still catches a decode error.
 */
export async function canDecode(codec, source, env) {
  const type = `video/mp4; codecs="${codec}"`;
  if (env.nativeHls) {
    // Safari's native HLS player: canPlayType is the closest question it answers synchronously.
    if (typeof env.canPlayType === "function") {
      const answer = env.canPlayType(type);
      if (answer === "") {
        env.onVideoRejection?.("canplaytype");
        return false;
      }
    }
  } else {
    const MS = env.MediaSource;
    if (MS && typeof MS.isTypeSupported === "function") {
      try {
        if (!MS.isTypeSupported(type)) {
          env.onVideoRejection?.("mse");
          return false;
        }
      } catch {
        // Treat a throwing check as unknown.
      }
    }
  }
  const mc = env.mediaCapabilities;
  if (mc && typeof mc.decodingInfo === "function") {
    try {
      const result = await mc.decodingInfo({
        type: env.nativeHls ? "file" : "media-source",
        video: {
          contentType: type,
          width: Number(source.width) || 1920,
          height: Number(source.height) || 1080,
          bitrate: 20_000_000,
          framerate: Number(source.frameRate) || 24,
        },
      });
      if (result && result.supported === false) {
        env.onVideoRejection?.("capabilities");
        return false;
      }
    } catch {
      // Older engines reject unknown fields; keep the answer from the checks above.
    }
  }
  return true;
}

/** True only when the browser says the screen shows high dynamic range. */
export function displaySupportsHdr(env) {
  if (typeof env.matchMedia !== "function") return false;
  try {
    return Boolean(env.matchMedia("(dynamic-range: high)").matches);
  } catch {
    return false;
  }
}

/**
 * @param {object|undefined} source WebShareMovieInfo.sourceVideo
 * @param {string} quality WebShareQuality chosen in the player
 * @param {object} env { nativeHls, canPlayType, MediaSource, mediaCapabilities, matchMedia }
 * @returns {Promise<{ format: "auto" | "h264", reason: "codec" | "hdr" | null }>}
 */
export async function chooseVideoFormat(source, quality, env) {
  if (!source) return { format: "auto", reason: null };
  const codec = probeCodecString(source);
  if (codec && !(await canDecode(codec, source, env))) return { format: "h264", reason: "codec" };
  const reduced = quality === "1080p" || quality === "720p";
  if (isHdr(source) && reduced && !displaySupportsHdr(env)) return { format: "h264", reason: "hdr" };
  return { format: "auto", reason: null };
}

/** Text for the Playback information "Delivered video" row while H.264 is in use. */
export function h264DeliveryLabel(source) {
  return isHdr(source) ? "H.264 (HDR → SDR)" : "H.264";
}

/** Text for the Playback information "Reason" row while H.264 is in use. */
export function h264ReasonText(reason, source) {
  const name = source && String(source.codec || "").toLowerCase() === "hevc" ? "HEVC" : "the source video";
  if (reason === "hdr") return "Converted to H.264 SDR: this display does not show HDR";
  if (reason === "error") return `Converted to H.264: this browser could not decode ${name}`;
  return `Converted to H.264: this browser cannot play ${name}`;
}
