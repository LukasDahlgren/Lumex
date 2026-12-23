/**
 * Playback: launching a movie, polling the open players for the mini player and the playing and
 * opening markers on cards, mini player controls, skip markers on the movie page, and the stream
 * prewarm and page and hover prefetches that make Play start faster. Extracted from app.js;
 * app.js calls `window.LumexPlayback.init(host)` where the playback code used to run. Library
 * state is read and written through `host` getters and setters.
 */
(() => {
"use strict";

function initPlayback(host) {
const {
  $, lumex, ICONS, SIDEBAR_JOB_ICONS, LumexShows,
  escapeHtml, formatDuration, isLocalMovie, isRemoteMovie = () => false, isMovieMissing, safeImageUrl, showToast,
  movieItemScope, moviePageMovie, moviePagePlayLabel, pollMeta, renderFooterStatus, renderMoviePage, renderMovies,
  scheduleRenderMovies = renderMovies,
} = host;

let activePlayback = [];
// The paths with a live player at the last poll, so Home re-sorts when one starts or ends.
let livePlaybackKey = "";
let playbackPollTimer = null;
let selectedPlaybackId = null;
let playbackControlInFlight = false;
let playbackPollInFlight = false;
let playbackSeeking = false;

// Start the stream server when a Drive play looks likely, so Play skips rclone's ~1 s start-up.
const STREAM_PREWARM_INTERVAL_MS = 15_000;
const PAGE_PREFETCH_DWELL_MS = 350;
const HOVER_PREFETCH_DWELL_MS = 350;
let streamPrewarmedAt = 0;
let pagePrefetchTimer = 0;
let pagePrefetchPath = "";
let hoverPrefetchTimer = 0;
let hoverPrefetchPath = "";
function isPrefetchableDriveMovie(movie) {
  return Boolean(movie && movie.isVideo && !isLocalMovie(movie) && movie.source !== "remote" && !isMovieMissing(movie) && !movie.discover);
}
function prewarmStreamFor(movie) {
  if (!isPrefetchableDriveMovie(movie)) return;
  const now = Date.now();
  if (now - streamPrewarmedAt < STREAM_PREWARM_INTERVAL_MS) return;
  streamPrewarmedAt = now;
  lumex.prewarmStream?.().catch(() => {});
}
function schedulePagePrefetch(movie) {
  clearTimeout(pagePrefetchTimer);
  pagePrefetchTimer = 0;
  pagePrefetchPath = "";
  if (!isPrefetchableDriveMovie(movie)) return;
  const targetPath = movie.path;
  pagePrefetchPath = targetPath;
  pagePrefetchTimer = setTimeout(() => {
    pagePrefetchTimer = 0;
    if (host.moviePage?.path === targetPath) {
      lumex.prefetchMovie?.(targetPath, "page").catch(() => {});
    }
  }, PAGE_PREFETCH_DWELL_MS);
}
/** Drops a pending page prefetch; a prefetch already sent for `path` may be sent again on its next visit. */
function cancelPagePrefetch(path) {
  clearTimeout(pagePrefetchTimer);
  pagePrefetchTimer = 0;
  if (pagePrefetchPath === path) pagePrefetchPath = "";
}

let showPrefetch = null;
/** An open show preloads the episode its Play button starts. Called on every render, with null when no show is open. */
function syncShowPrefetch(movie) {
  const path = isPrefetchableDriveMovie(movie) ? movie.path : "";
  if (path === (showPrefetch?.path || "")) return;
  if (showPrefetch) {
    clearTimeout(showPrefetch.timer);
    if (Date.now() - showPrefetch.openedAt < 1500) lumex.cancelMoviePrefetch?.(showPrefetch.path).catch(() => {});
  }
  if (!path) { showPrefetch = null; return; }
  prewarmStreamFor(movie);
  const timer = setTimeout(() => lumex.prefetchMovie?.(path, "page").catch(() => {}), PAGE_PREFETCH_DWELL_MS);
  showPrefetch = { path, timer, openedAt: Date.now() };
}

function cancelHoverPrefetch() {
  clearTimeout(hoverPrefetchTimer);
  hoverPrefetchTimer = 0;
  hoverPrefetchPath = "";
}
/** `reason` is "peek" for a show page's episodes: browsing a season should cost little. */
function scheduleHoverPrefetch(movie, reason = "hover") {
  if (!isPrefetchableDriveMovie(movie)) { cancelHoverPrefetch(); return; }
  if (hoverPrefetchPath === movie.path) return;
  cancelHoverPrefetch();
  const targetPath = movie.path;
  hoverPrefetchPath = targetPath;
  hoverPrefetchTimer = setTimeout(() => {
    hoverPrefetchTimer = 0;
    lumex.prefetchMovie?.(targetPath, reason).catch(() => {});
  }, HOVER_PREFETCH_DWELL_MS);
}

function liveControllablePlayback(movie) {
  const session = activePlayback.slice().reverse().find((entry) => entry.path === movie?.path);
  return session?.controllable ? session : null;
}

/** Brings an already-open player for `movie` to the front. Returns false when none is live. */
function focusLivePlayback(movie) {
  const session = liveControllablePlayback(movie);
  if (!session) return false;
  lumex.controlPlayback(session.id, "focus")
    .then((result) => { if (!result?.ok) throw new Error(result?.error || "Could not show the player"); })
    .catch((err) => showToast(err.message || "Could not show the player", "err"));
  return true;
}

/* Playback & Stream URL Copy */
function currentPlayback() {
  return activePlayback.find((item) => item.id === selectedPlaybackId) || activePlayback[activePlayback.length - 1];
}

function livePlaybackLabel(item) {
  return item.status === "paused" ? "Paused" : item.status === "opening" ? "Opening…" : "Now playing";
}

function playbackTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  return `${hours ? `${hours}:` : ""}${hours ? String(minutes).padStart(2, "0") : minutes}:${String(total % 60).padStart(2, "0")}`;
}

let playbackIndicatorsLive = false;
function updatePlaybackIndicators() {
  const pagePlay = host.moviePage && $("moviePageContent").querySelector('[data-page-action="play"]');
  if (pagePlay) {
    const opening = playbackLaunchInFlight || activePlayback.some((session) =>
      session.path === host.moviePage?.path && session.status === "opening"
    );
    pagePlay.disabled = opening;
    pagePlay.setAttribute("aria-busy", String(opening));
    if (opening) pagePlay.querySelector("span").textContent = "Opening…";
    else {
      const movie = host.allMovies.find((entry) => entry.path === host.moviePage?.path);
      if (movie) pagePlay.querySelector("span").textContent = moviePagePlayLabel(movie);
    }
  }
  if (launchScope && !playbackLaunchInFlight && launchingMoviePath !== launchScope.path
    && !activePlayback.some((session) => session.path === launchScope.path && session.status === "opening")) {
    launchScope = null;
  }
  // With nothing playing or launching now or on the last pass, every card is already idle.
  const live = activePlayback.length > 0 || Boolean(launchingMoviePath) || Boolean(playbackLaunchInFlight) || Boolean(launchScope);
  if (!live && !playbackIndicatorsLive) return;
  playbackIndicatorsLive = live;
  const movies = window._renderedMovies || [];
  $("movieList").querySelectorAll(".movie-card[data-idx], .movie-row[data-idx]").forEach((el) => {
    const movie = movies[Number(el.dataset.idx)];
    const item = activePlayback.slice().reverse().find((session) => session.path === movie?.path);
    const launching = launchingMoviePath === movie?.path || item?.status === "opening";
    // A card launch spins only that card, not the same movie in other rows.
    const opening = launching && (launchScope?.path !== movie?.path || movieItemScope(el) === launchScope.scope);
    el.classList.toggle("is-launching", opening);
    for (const button of el.querySelectorAll(".card-play-btn, .btn-play")) {
      button.classList.toggle("launching", opening);
      button.disabled = opening;
      button.setAttribute("aria-busy", String(opening));
    }
    const playing = Boolean(item) && !launching;
    el.classList.toggle("is-playing", playing);
    syncLiveCard(el, movie, playing ? item : null);
  });
}

/**
 * Marks the card of a movie that is open in the player: a Now Playing pill, and the
 * player's position in place of the saved progress (which only updates on save).
 * Elements are added once and then updated in place, so the 1s poll never rebuilds the card.
 */
function syncLiveCard(el, movie, session) {
  const frame = el.querySelector(".card-poster");
  if (!frame) return;
  let pill = frame.querySelector(".card-live-pill");
  let live = frame.querySelector(".card-live-progress");
  if (!session) {
    pill?.remove();
    live?.remove();
    frame.querySelector(".card-art-live")?.remove();
    el.classList.remove("is-paused");
    return;
  }
  const paused = session.status === "paused";
  el.classList.toggle("is-paused", paused);
  const label = paused ? "Paused" : "Playing";
  const landscape = el.classList.contains("is-landscape");
  // Wide cards carry the status in their bottom row; narrow posters get a bars-only badge.
  if (landscape) pill?.remove();
  else if (!pill) {
    pill = document.createElement("span");
    pill.className = "card-live-pill";
    pill.setAttribute("role", "status");
    pill.innerHTML = '<span class="card-live-bars" aria-hidden="true"><i></i><i></i><i></i></span><span class="card-live-label"></span>';
    frame.appendChild(pill);
  }
  if (!landscape) {
    pill.classList.toggle("is-paused", paused);
    const labelEl = pill.querySelector(".card-live-label");
    if (labelEl.textContent !== label) labelEl.textContent = label;
  }

  const total = Number(session.durationSec) || Number(movie?.meta?.duration) || Number(movie?.progress?.durationSec) || 0;
  const position = Math.max(0, Number(session.positionSec) || 0);
  const progress = total > 0 ? Math.min(1, position / total) : 0;
  const width = `${(progress * 100).toFixed(1)}%`;

  if (landscape) {
    const overlay = frame.querySelector(".card-art-overlay");
    if (!overlay) return;
    let block = overlay.querySelector(".card-art-live");
    if (!block) {
      block = document.createElement("div");
      block.className = "card-art-live";
      block.innerHTML = '<div class="card-art-row"><span class="card-live-status" role="status">'
        + '<span class="card-live-bars" aria-hidden="true"><i></i><i></i><i></i></span><span class="card-live-label"></span></span>'
        + '<span class="card-art-meta"></span></div>'
        + '<div class="card-art-progress" role="progressbar" aria-label="Playback position" aria-valuemin="0" aria-valuemax="100"><span></span></div>';
      overlay.appendChild(block);
    }
    const left = total > position ? formatDuration(Math.max(60, total - position)) : "";
    const labelEl = block.querySelector(".card-live-label");
    if (labelEl.textContent !== label) labelEl.textContent = label;
    const text = left ? `· ${left} left` : "";
    const meta = block.querySelector(".card-art-meta");
    if (meta.textContent !== text) meta.textContent = text;
    const bar = block.querySelector(".card-art-progress");
    const valueNow = String(Math.round(progress * 100));
    if (bar.getAttribute("aria-valuenow") !== valueNow) bar.setAttribute("aria-valuenow", valueNow);
    if (bar.firstElementChild.style.width !== width) bar.firstElementChild.style.width = width;
    return;
  }
  if (!live) {
    live = document.createElement("div");
    live.className = "card-poster-progress card-live-progress";
    live.setAttribute("role", "progressbar");
    live.setAttribute("aria-label", "Playback position");
    live.setAttribute("aria-valuemin", "0");
    live.setAttribute("aria-valuemax", "100");
    live.innerHTML = "<span></span>";
    frame.appendChild(live);
  }
  const valueNow = String(Math.round(progress * 100));
  if (live.getAttribute("aria-valuenow") !== valueNow) live.setAttribute("aria-valuenow", valueNow);
  if (live.firstElementChild.style.width !== width) live.firstElementChild.style.width = width;
}

function renderMiniPlayer() {
  const item = currentPlayback();
  const card = $("miniPlayer");
  card.hidden = !item;
  document.body.classList.toggle("has-now-playing", Boolean(item));
  globalThis.LumexAmbient?.setPlaybackActive?.(Boolean(item));
  const railLabel = item ? "Show sidebar (movie playing)" : "Show sidebar";
  if ($("sidebarOpenBtn").title !== railLabel) {
    $("sidebarOpenBtn").title = railLabel;
    $("sidebarOpenBtn").setAttribute("aria-label", railLabel);
  }
  if (!item) { selectedPlaybackId = null; card.dataset.playbackId = ""; return; }
  selectedPlaybackId = item.id;
  // Animate in only for a new session, never on the 1s poll.
  if (card.dataset.playbackId !== item.id) {
    card.dataset.playbackId = item.id;
    card.classList.remove("is-entering");
    void card.offsetWidth;
    card.classList.add("is-entering");
  }
  const movie = host.allMovies.find((movie) => movie.path === item.path);
  const title = movie?._parsed?.title || item.title;
  const poster = $("miniPlayerPoster");
  const posterKey = safeImageUrl(movie?.poster || "");
  if (poster.dataset.poster !== posterKey) {
    poster.dataset.poster = posterKey;
    poster.innerHTML = posterKey ? `<img src="${escapeHtml(posterKey)}" alt="" referrerpolicy="no-referrer" />` : ICONS.film;
  }
  if ($("miniPlayerTitle").textContent !== title) $("miniPlayerTitle").textContent = title;
  $("miniPlayerOpen").title = `Show player: ${title}`;
  const status = livePlaybackLabel(item);
  if ($("miniPlayerStatus").textContent !== status) $("miniPlayerStatus").textContent = status;
  const paused = item.status === "paused";
  card.classList.toggle("is-paused", paused);
  card.classList.toggle("is-live", item.status === "playing");
  const pauseBtn = $("miniPlayerPauseBtn");
  const pauseLabel = paused ? "Resume" : "Pause";
  if (pauseBtn.title !== pauseLabel) {
    pauseBtn.title = pauseLabel;
    pauseBtn.setAttribute("aria-label", pauseLabel);
    pauseBtn.innerHTML = paused ? SIDEBAR_JOB_ICONS.resume : SIDEBAR_JOB_ICONS.pause;
  }
  const controllable = Boolean(item.controllable);
  pauseBtn.disabled = playbackControlInFlight || !controllable || item.status === "opening";
  $("miniPlayerStopBtn").disabled = playbackControlInFlight || !controllable;
  const progress = item.durationSec > 0 ? item.positionSec / item.durationSec : 0;
  const width = `${(Math.min(1, Math.max(0, progress || 0)) * 100).toFixed(1)}%`;
  const progressBar = $("miniPlayerProgress");
  if (progressBar.style.width !== width) progressBar.style.width = width;
  const elapsed = playbackTime(item.positionSec);
  if ($("miniPlayerElapsed").textContent !== elapsed) $("miniPlayerElapsed").textContent = elapsed;
  const duration = item.durationSec ? playbackTime(item.durationSec) : "--:--";
  if ($("miniPlayerDuration").textContent !== duration) $("miniPlayerDuration").textContent = duration;
}

async function refreshPlayback() {
  if (!lumex?.getActivePlayback || playbackPollInFlight || host.isQuitting) return;
  playbackPollInFlight = true;
  clearTimeout(playbackPollTimer);
  try {
    activePlayback = await lumex.getActivePlayback();
    LumexShows.onPlaybackSessions(activePlayback);
    globalThis.LumexAmbient?.setPlaybackActive?.(activePlayback.length > 0);
    renderMiniPlayer();
    const liveKey = [...new Set(activePlayback.map((session) => session.path))].sort().join("|");
    const liveChanged = liveKey !== livePlaybackKey;
    // Markers set in the player ([ and ]) are saved by Lumex; pick them up once the movie closes.
    if (liveChanged) {
      // A page opened during playback could not prefetch. Retry only if it is still
      // visible when the last player closes, and skip the movie we just watched.
      if (!liveKey && host.moviePage && !host.moviePage.discover && !host.moviePage.jobKey &&
          !livePlaybackKey.split("|").includes(host.moviePage.path)) {
        schedulePagePrefetch(moviePageMovie());
      }
      const live = new Set(activePlayback.map((session) => session.path));
      for (const path of livePlaybackKey.split("|").filter((path) => path && !live.has(path))) void refreshMovieMarkers(path);
    }
    livePlaybackKey = liveKey;
    // A player opening or closing moves its movie to or from the front of Continue Watching. The
    // render coalesces with the progress save that arrives at the same moment, and only the cards
    // that changed are replaced.
    if (liveChanged && $("movieList").querySelector('[data-home-row="continue"]')) scheduleRenderMovies();
    updatePlaybackIndicators();
  } catch { /* Retain the last known state during a transient IPC failure. */ }
  finally {
    playbackPollInFlight = false;
    // A hidden window does not poll; visibilitychange refreshes it at once.
    if (!host.isQuitting && !document.hidden) playbackPollTimer = setTimeout(refreshPlayback, 1000);
  }
}

function stopPlaybackPolling() {
  clearTimeout(playbackPollTimer);
}

async function sendPlaybackControl(action, positionSec) {
  const item = currentPlayback();
  if (!item || playbackControlInFlight) return;
  playbackControlInFlight = true;
  renderMiniPlayer();
  try {
    const result = await lumex.controlPlayback(item.id, action, positionSec);
    if (!result?.ok) throw new Error(result?.error || "Player control failed");
  } catch (err) { showToast(err.message || "Player control failed", "err"); }
  finally { playbackControlInFlight = false; await refreshPlayback(); }
}

async function refreshMovieMarkers(path) {
  const movie = host.allMovies.find((entry) => entry.path === path);
  if (!movie || !lumex.getMovieMarkers) return;
  try {
    const markers = await lumex.getMovieMarkers(path);
    const next = { ...(movie.override || {}) };
    if (markers) next.markers = markers; else delete next.markers;
    movie.override = Object.keys(next).length ? next : null;
    if (host.moviePage?.path === path) renderMoviePage();
  } catch { /* The next library load brings them. */ }
}

/** The movie page's skip marker editor (skip-markers-ui.js). */
function skipMarkersEditor() {
  if (skipMarkersEditor.instance !== undefined) return skipMarkersEditor.instance;
  skipMarkersEditor.instance = window.LumexSkipMarkers?.createEditor({
    getMarkers: (path) => lumex.getMovieMarkers(path),
    setMarkers: (path, markers) => lumex.setMovieMarkers(path, markers),
    control: (id, action) => lumex.controlPlayback(id, action),
    getActivePlayback: () => lumex.getActivePlayback(),
    escapeHtml,
    onSaved: (movie, override) => {
      movie.override = override;
      if (host.moviePage?.path === movie.path) renderMoviePage();
      showToast("Skip markers saved");
    },
  }) || null;
  return skipMarkersEditor.instance;
}

$("miniPlayerOpen").addEventListener("click", () => sendPlaybackControl("focus"));
$("miniPlayerPauseBtn").addEventListener("click", () => sendPlaybackControl("toggle-pause"));
$("miniPlayerStopBtn").addEventListener("click", () => sendPlaybackControl("stop"));

/**
 * Play returns the file's current details. They almost always match what the library already
 * shows; re-rendering the library then only repainted it while the player window opened.
 */
function playbackFileChanged(movie, data) {
  const file = data.file;
  return movie.size !== file.size || movie.modTime !== file.modTime || movie.cacheKey !== file.cacheKey
    || Boolean(movie.probing) !== Boolean(data.probing)
    || (file.meta != null && JSON.stringify(movie.meta ?? null) !== JSON.stringify(file.meta));
}

let playbackLaunchInFlight = false;
let launchingMoviePath = null;
/** `{ path, scope }` of the card that started the current launch, if a card did. */
let launchScope = null;
lumex.onPlaybackOpening?.((path) => {
  launchingMoviePath = path;
  updatePlaybackIndicators();
});
async function playMovie(movie, btnEl, opts = {}) {
  if (playbackLaunchInFlight) return;
  const problem = isRemoteMovie(movie) ? host.remoteHostProblem?.() : "";
  if (problem) {
    // Say so at once rather than waiting for the host to time out; a recheck runs meanwhile.
    showToast(problem, "warn");
    lumex.testRemoteHost?.().catch(() => {});
    return;
  }
  playbackLaunchInFlight = true;
  launchScope = opts.scope ? { path: movie.path, scope: opts.scope } : null;
  updatePlaybackIndicators();
  try {
    const data = await lumex.playMovie(movie.path, opts.resume ? { resume: true } : undefined);
    if (data?.cancelled) return;
    if (!data || !data.ok) {
      if (data && data.missing) {
        if (isLocalMovie(movie)) movie.missingOnDisk = true;
        else movie.missingOnDrive = true;
        renderMovies();
      }
      throw new Error((data && data.error) || "Failed to launch player");
    }
    movie.missingOnDrive = false;
    movie.missingOnDisk = false;
    LumexShows.noteLaunch(movie.path);
    if (data.streamBase) host.streamBase = data.streamBase;
    if (!isLocalMovie(movie)) host.streamRunning = true;
    renderFooterStatus();
    if (data.file && playbackFileChanged(movie, data)) {
      movie.size = data.file.size;
      movie.modTime = data.file.modTime;
      movie.cacheKey = data.file.cacheKey;
      movie.meta = data.file.meta || movie.meta;
      movie.probing = Boolean(data.probing);
      host.totalBytes = host.allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
      // The player window is opening over the library; one coalesced frame is enough.
      scheduleRenderMovies();
    }
    if (data.probing) {
      window._metaPollTimer = setTimeout(pollMeta, 1500);
    }
    await refreshPlayback();
  } catch (err) {
    window.alert(err.message || "Failed to launch player");
  } finally {
    playbackLaunchInFlight = false;
    launchingMoviePath = null;
    updatePlaybackIndicators();
  }
}


return {
  /** Open players from the last poll, oldest first. */
  get activePlayback() { return activePlayback; },
  /** The movie whose player is starting, until the player reports it is open. */
  get launchingMoviePath() { return launchingMoviePath; },
  playMovie,
  refreshPlayback,
  stopPlaybackPolling,
  updatePlaybackIndicators,
  skipMarkersEditor,
  focusLivePlayback,
  liveControllablePlayback,
  prewarmStreamFor,
  schedulePagePrefetch,
  cancelPagePrefetch,
  scheduleHoverPrefetch,
  cancelHoverPrefetch,
  syncShowPrefetch,
};
}

window.LumexPlayback = { init: initPlayback };
})();
