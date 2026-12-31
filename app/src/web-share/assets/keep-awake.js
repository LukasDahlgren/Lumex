/**
 * Lumex Web Sharing: keep the screen on while a movie plays, and media keys and overlays.
 *
 * Screen Wake Lock (navigator.wakeLock) is only exposed in secure contexts, so it works through the
 * HTTPS domain but not on a plain-HTTP address.
 */

/**
 * Keep the screen on while `wanted()` is true. Call `refresh()` after any change. Wake locks are released by the browser whenever the page is
 * hidden; this re-requests one when the page comes back.
 */
export function createKeepAwake({ wanted = () => true } = {}) {
  let sentinel = null;
  let requesting = false;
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

  function refresh() {
    if (!nativeSupported) return;
    if (wanted() && document.visibilityState === "visible") void requestNative();
    else releaseNative();
  }

  document.addEventListener("visibilitychange", refresh);
  return {
    refresh,
    get active() {
      return Boolean(sentinel);
    },
    get nativeSupported() {
      return nativeSupported;
    },
  };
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
