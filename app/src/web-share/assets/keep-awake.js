/**
 * Lumex Web Sharing: keep the screen on, and lock-screen media controls for the phone remote.
 *
 * Screen Wake Lock (navigator.wakeLock) is only exposed in secure contexts, so it works through the
 * optional HTTPS domain but not on plain-HTTP lumex.local. There the phone remote falls back to a
 * tiny muted, looping video, which mobile browsers treat as active
 * playback; it must start inside a tap. The clip is embedded and played from a blob: URL because the
 * static file server does not answer byte-range requests, which Safari requires for video. The Media Session API needs this page to be playing audio
 * before the phone shows lock-screen controls, so the remote plays a generated silent loop while
 * the user has them turned on.
 */

// 4 s of 32x32 black H.264 (baseline, no audio), 1.5 KB. Generated with:
// ffmpeg -f lavfi -i color=c=black:s=32x32:r=1:d=4 -c:v libx264 -profile:v baseline -pix_fmt yuv420p
//   -x264-params keyint=4:bframes=0 -an -movflags +faststart -map_metadata -1 keep-awake.mp4
const FALLBACK_VIDEO_BASE64 =
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMObW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAD6AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAl10cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAD6AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAA+gAAAAAAABAAAAAAHVbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAABAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABgG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUBzdGJsAAAAuHN0c2QAAAAAAAAAAQAAAKhhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAALmF2Y0MBQsAe/+EAFmdCwB7ZCWwEQAAAAwBAAAADAIPFi5IBAAVoy4PLIAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAAVGAAAFRgAAABhzdHRzAAAAAAAAAAEAAAAEAABAAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAEAAAAAQAAACRzdHN6AAAAAAAAAAAAAAAEAAAChQAAAAoAAAAKAAAACgAAABRzdGNvAAAAAAAAAAEAAAM+AAAAPXVkdGEAAAA1bWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAIaWxzdAAAAAhmcmVlAAACq21kYXQAAAJtBgX//2ncRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY0IHIzMTA4IDMxZTE5ZjkgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDIzIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD00IGtleWludF9taW49MSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAEGWIhAX///8PRQABV58nXXgAAAAGQZo4C/lgAAAABkGaVALeWAAAAAZBmmAV8sA=";

let fallbackVideoUrl = "";
function fallbackVideoSrc() {
  if (!fallbackVideoUrl) {
    const bytes = Uint8Array.from(atob(FALLBACK_VIDEO_BASE64), (c) => c.charCodeAt(0));
    fallbackVideoUrl = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
  }
  return fallbackVideoUrl;
}

/**
 * Keep the screen on while `wanted()` is true. Call `refresh()` after any change (and from a tap, so
 * the video fallback may start). Native wake locks are released by the browser whenever the page is
 * hidden; this re-requests one when the page comes back.
 */
export function createKeepAwake({ wanted = () => true, allowVideoFallback = false } = {}) {
  let sentinel = null;
  let requesting = false;
  let video = null;
  const nativeSupported = typeof navigator !== "undefined" && "wakeLock" in navigator && window.isSecureContext;

  async function requestNative() {
    if (sentinel || requesting) return;
    requesting = true;
    try {
      const lock = await navigator.wakeLock.request("screen");
      if (!wanted() || document.visibilityState !== "visible") {
        lock.release().catch(() => {});
        return;
      }
      sentinel = lock;
      lock.addEventListener("release", () => {
        if (sentinel === lock) sentinel = null;
      });
    } catch {
      // Denied (battery saver, permissions policy, not visible). The next refresh tries again.
    } finally {
      requesting = false;
    }
  }

  function releaseNative() {
    const lock = sentinel;
    sentinel = null;
    lock?.release().catch(() => {});
  }

  function ensureVideo() {
    if (video) return video;
    video = document.createElement("video");
    video.src = fallbackVideoSrc();
    video.muted = true;
    video.defaultMuted = true;
    video.loop = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.setAttribute("muted", "");
    video.setAttribute("aria-hidden", "true");
    video.disablePictureInPicture = true;
    video.tabIndex = -1;
    video.className = "keep-awake-video";
    document.body.append(video);
    return video;
  }

  function refresh() {
    const want = wanted() && document.visibilityState === "visible";
    if (nativeSupported) {
      if (want) void requestNative();
      else releaseNative();
      return;
    }
    if (!allowVideoFallback) return;
    if (want) {
      const v = ensureVideo();
      if (v.paused) v.play()?.catch?.(() => {});
    } else if (video && !video.paused) {
      video.pause();
    }
  }

  document.addEventListener("visibilitychange", refresh);
  return {
    refresh,
    get active() {
      return Boolean(sentinel) || Boolean(video && !video.paused);
    },
    get nativeSupported() {
      return nativeSupported;
    },
  };
}

/** A silent 8 kHz mono WAV of `seconds` length as a blob: URL (CSP media-src allows blob:). */
export function silentWavUrl(seconds = 10) {
  const rate = 8000;
  const samples = Math.max(1, Math.round(rate * seconds));
  const buf = new ArrayBuffer(44 + samples);
  const v = new DataView(buf);
  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) v.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  v.setUint32(4, 36 + samples, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate, true); // byte rate
  v.setUint16(32, 1, true); // block align
  v.setUint16(34, 8, true); // 8-bit
  ascii(36, "data");
  v.setUint32(40, samples, true);
  new Uint8Array(buf, 44).fill(0x80); // unsigned 8-bit silence
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

export function mediaSessionSupported() {
  return typeof navigator !== "undefined" && "mediaSession" in navigator && typeof window.MediaMetadata === "function";
}

/** Set a Media Session action handler, ignoring actions this browser does not know. */
export function setMediaAction(action, handler) {
  try {
    navigator.mediaSession.setActionHandler(action, handler);
  } catch {
    // Unsupported action (older Safari / Firefox).
  }
}

/** Update metadata only when it changed, so artwork is not refetched on every state tick. */
export function createMediaMetadataSetter() {
  let lastKey = "";
  return (meta) => {
    if (!mediaSessionSupported()) return;
    const key = meta ? JSON.stringify(meta) : "";
    if (key === lastKey) return;
    lastKey = key;
    if (!meta) {
      navigator.mediaSession.metadata = null;
      return;
    }
    const artwork = meta.artworkUrl
      ? [{ src: new URL(meta.artworkUrl, window.location.origin).href, sizes: "512x768" }]
      : [];
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: meta.title || "Lumex",
        artist: meta.artist || "",
        album: meta.album || "Lumex",
        artwork,
      });
    } catch {
      // Ignore malformed artwork in older engines.
    }
  };
}

/** setPositionState with guards: browsers throw when position > duration or values are not finite. */
export function setMediaPosition(durationSec, positionSec, playbackRate = 1) {
  if (!mediaSessionSupported() || typeof navigator.mediaSession.setPositionState !== "function") return;
  try {
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      navigator.mediaSession.setPositionState();
      return;
    }
    const position = Math.min(durationSec, Math.max(0, Number(positionSec) || 0));
    navigator.mediaSession.setPositionState({ duration: durationSec, position, playbackRate });
  } catch {
    // Some engines reject an empty call; nothing to do.
  }
}
