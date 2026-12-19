/**
 * Warms playback before Play, like the TV app's movie page: after a short dwell on a movie's detail
 * sheet a Player device asks the host to load the Drive file's head, tail and resume window into its
 * in-memory cache (POST /api/prefetch, reason "page"). Leaving cancels it; the host keeps its own
 * quota and rate limits for speculative prefetches.
 *
 * No Home hover prefetch (the TV's "hover"): the host's speculative quota (12 starts per 10 minutes)
 * is shared by page and hover, and a desktop mouse resting on cards would use it up before the user
 * opens the movie they want. Touch devices have no hover at all.
 *
 * No imports and no DOM: app.js injects the timers, the role and the POST, so Node tests load this directly.
 */

/** Same dwell as the TV (tv/tizen/js/app.js DETAIL_PREFETCH_DWELL_MS). */
export const DETAIL_PREFETCH_DWELL_MS = 350;
/**
 * The host drops an unclaimed HLS prewarm after 25 s (web-share-hls.ts PREWARM_LIVE_TTL_MS); an
 * identical body only re-arms that timer, so re-send it this often while the sheet stays open.
 */
export const HLS_PREWARM_KEEPALIVE_MS = 15_000;

const MOVIE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * @param {object} deps
 * @param {(body: object) => Promise<unknown>} deps.post  POST /api/prefetch with the page's CSRF header.
 * @param {() => string | undefined} deps.role  The paired session's role ("player" | "remote").
 * @param {() => boolean} [deps.hidden]  True while the page is in the background.
 * @param {(item: object) => Promise<object | null>} [deps.hlsParams]  The `hls` prewarm body the
 *   player will match on Play (hls-choice.js hlsPrewarmParams), or null for non-HLS movies.
 */
export function createPrefetcher({
  post,
  role,
  hidden = () => false,
  hlsParams = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setRepeat = setInterval,
  clearRepeat = clearInterval,
} = {}) {
  if (typeof post !== "function" || typeof role !== "function") throw new TypeError("createPrefetcher needs post and role");
  let timer = null;
  let pendingId = "";
  let activeId = ""; // the movie the host is warming for us (a prefetch was sent, not yet cancelled)
  let disabled = false; // the host refused (403/404): stop asking for this page load
  let keepalive = null; // re-sends the HLS prewarm body while activeId stays warm

  function stopKeepalive() {
    if (keepalive !== null) clearRepeat(keepalive);
    keepalive = null;
  }

  /** After the Drive warm-up: ask for the exact HLS pipeline too, and keep it alive. */
  function warmHls(item) {
    if (typeof hlsParams !== "function") return;
    let request;
    try {
      request = hlsParams(item);
    } catch {
      return;
    }
    Promise.resolve(request).then((hls) => {
      if (!hls || disabled || activeId !== item.id) return;
      const body = { movieId: item.id, reason: "page", hls };
      send(body);
      stopKeepalive();
      keepalive = setRepeat(() => {
        if (disabled || activeId !== item.id || hidden()) return stopKeepalive();
        send(body);
      }, HLS_PREWARM_KEEPALIVE_MS);
    }, () => {});
  }

  const eligible = (item) =>
    !disabled && role() === "player" && item && item.playable === true && typeof item.id === "string" && MOVIE_ID_RE.test(item.id);

  function send(body) {
    let request;
    try {
      request = post(body);
    } catch {
      return;
    }
    Promise.resolve(request).catch((err) => {
      if (err && (err.status === 403 || err.status === 404)) disabled = true;
    });
  }

  function clearPending() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    pendingId = "";
  }

  /** Stops warming the active movie unless it is `keepId`. */
  function cancelActive(keepId = "") {
    if (!activeId || activeId === keepId) return;
    const id = activeId;
    activeId = "";
    stopKeepalive();
    send({ movieId: id, cancel: true });
  }

  return {
    /** The detail sheet opened (or switched) to `item`; `isOpen()` says it is still showing it. */
    detailOpened(item, isOpen) {
      clearPending();
      if (!eligible(item)) return cancelActive();
      cancelActive(item.id);
      if (activeId === item.id) {
        // Already warming it (sheet re-rendered, reopened via history, or the tab came back):
        // restart the HLS keepalive a background tab stopped, so the host's prewarm doesn't expire.
        if (keepalive === null) warmHls(item);
        return;
      }
      pendingId = item.id;
      timer = setTimer(() => {
        timer = null;
        pendingId = "";
        if (hidden() || !eligible(item) || (isOpen && !isOpen())) return;
        activeId = item.id;
        send({ movieId: item.id, reason: "page" });
        warmHls(item);
      }, DETAIL_PREFETCH_DWELL_MS);
    },
    /** The detail sheet closed: drop a pending dwell and cancel what the host is warming. */
    detailClosed() {
      clearPending();
      cancelActive();
    },
    /** Play pressed: keep the host warming this movie (the player continues it); never cancel it. */
    playing(item) {
      clearPending();
      // The player claims the warm pipeline now; a later keepalive would only be skipped by the host.
      stopKeepalive();
      if (item && activeId === item.id) activeId = "";
      else cancelActive();
    },
    /** The page went to the background: background tabs throttle timers, so don't fire a stale dwell. */
    paused() {
      clearPending();
      stopKeepalive();
    },
    get activeId() {
      return activeId;
    },
    get pendingId() {
      return pendingId;
    },
  };
}
