(() => {
"use strict";

const lumex = window.lumex;
const {
  humanSize, escapeHtml, safeImageUrl, basenameFromPath, parseTitle, formatDuration, formatDate,
  getMetaVideoCodec, getMetaAudio, isDv, isImax, isMovieCleaned,
  isPlaybackFinished, resumePosition, resumeStart, hasResumeTimestamp, formatResumeClock, playbackLabel,
  formatSpeed, formatTimeShort,
} = window.LumexFormat;

if (/Windows/i.test(navigator.userAgent)) {
  document.body.classList.add("platform-win32");
} else if (/Macintosh|Mac OS X/i.test(navigator.userAgent)) {
  document.body.classList.add("platform-darwin");
}

const mainPane = document.querySelector(".main-pane");

function updateTitlebarFade() {
  document.body.classList.toggle("page-scrolled", mainPane.scrollTop > 0);
}

mainPane.addEventListener("scroll", updateTitlebarFade, { passive: true });
updateTitlebarFade();
lumex?.onTitlebarHover?.((hovered) => {
  document.body.classList.toggle("titlebar-hovered", hovered);
});

const { ICONS, SIDEBAR_JOB_ICONS } = window.LumexIcons;
const { describeRemoteHost, isRemoteHostDown } = window.LumexRemoteHostStatus;

/** One collator for every title comparison: localeCompare with options builds a new one each time. */
const titleCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv|mpg|mpeg|flv|iso)$/i;

let appInfo = null;
let remoteName = "movies-crypt:";
let allMovies = [];
let streamBase = "";
let streamRunning = false;
let lastSyncedAt = null;
let seededFromMeta = false;
let hasMpv = true;
let footerSync = null;
/** Last RemoteHostState from the main process; its `enabled` is false when no host is set up. */
let remoteHostState = null;
let remoteHostRetrying = false;
/** Address of the host whose movies are shown, "" for this computer's own library, null before the first load. */
let libraryHost = null;
let libraryLoads = 0;
let driveSpace = null;
let totalBytes = 0;
let activeFilter = "all";
let moviePage = null;
/** { name, returnScrollY } while the Sharing or Cleanup page is open. */
let panePage = null;
let sharingCtl = null;
let cleanupCtl = null;
const lastOpeningBackdropByPath = new Map();
let selectedIdx = -1;
let isQuitting = false;
let preferencesReady = false;
let cloudRefreshTimer = null;
let movieFolders = {};
let folderRemotePaths = {};
let activeFolder = null;
let sidebarMoreExpanded = false;
let libraryExpanded = true;
let franchisesExpanded = false;
let foldersExpanded = false;

const $ = (id) => document.getElementById(id);

/* TV shows live in shows.js. This closure hands it state and helpers through getters, so it
   always sees current values without reaching into globals. */
const LumexShows = window.createLumexShows({
  get allMovies() { return allMovies; },
  get activeFilter() { return activeFilter; },
  get activeFolder() { return activeFolder; },
  get movieFolders() { return movieFolders; },
  get selectedIdx() { return selectedIdx; },
  setSelectedIdx(value) { selectedIdx = value; },
  get moviePage() { return moviePage; },
  get lumex() { return lumex; },
  get ICONS() { return ICONS; },
  $, escapeHtml, safeImageUrl, imageLoadedClass, hasResumeTimestamp, resumePosition, isPlaybackFinished, formatDuration,
  navigateToView, renderMovies, updateStatsBar, showToast, showUndoToast,
  currentMovie, refreshCloudState, loadLibrary, folderMovies, resolveDisplay,
  // playback.js is initialized further down, so these resolve when shows.js calls them.
  playMovie: (...args) => playMovie(...args),
  focusLivePlayback: (movie) => focusLivePlayback(movie),
});

/* Motion. Library and movie-page markup is rebuilt with innerHTML on every poll, so entry
   animations run only from navigation entry points, as one-shot classes on persistent
   containers. Images fade in on their first load only: URLs that have loaded once are
   rendered with `is-loaded` already set, so re-renders never flash. */
const motionQuery = window.matchMedia?.("(prefers-reduced-motion: reduce)");
const motionAllowed = () => !motionQuery?.matches;
const loadedImageUrls = new Set();

function imageLoadedClass(url) {
  return url && loadedImageUrls.has(url) ? " is-loaded" : "";
}

function markImageLoaded(img) {
  const url = img.getAttribute("src");
  if (url) loadedImageUrls.add(url);
  img.classList.add("is-loaded");
}

/** Replays a one-shot entry animation on an element that survives re-renders. */
function playEnter(el, className = "view-enter") {
  if (!el) return;
  el.classList.remove("view-enter", "view-return", "content-reveal");
  if (!motionAllowed()) return;
  void el.offsetWidth;
  el.classList.add(className);
}

document.addEventListener("toggle", (event) => {
  if (event.target.id === "moviePageOptions" && event.newState === "closed") event.target.classList.remove("no-enter");
}, true);

function clearOneShotMotion(event) {
  const el = event.target;
  // The rise on #movieList ends with its parent's fade; let the parent's own event clear it.
  if (!event.animationName.startsWith("motion-") || !el.classList || event.animationName === "motion-view-return-rise") return;
  el.classList.remove("view-enter", "view-return", "content-reveal", "pop");
}
document.addEventListener("animationend", clearOneShotMotion);
// A view hidden mid-animation (e.g. a card opened during a fade) cancels it; clear it so it can't replay later.
document.addEventListener("animationcancel", clearOneShotMotion);

/** Slides a snapshot of the movie page off to the right while the library returns beneath it. */
function animateMoviePageExit() {
  const page = $("moviePage");
  if (!motionAllowed() || !page || page.hidden || !$("moviePageContent").firstElementChild) return;
  document.querySelectorAll(".movie-page-ghost").forEach((ghost) => ghost.remove());
  const rect = mainPane.getBoundingClientRect();
  const style = getComputedStyle(mainPane);
  const ghost = document.createElement("div");
  ghost.className = "movie-page-ghost";
  ghost.setAttribute("aria-hidden", "true");
  ghost.inert = true;
  const top = rect.top + parseFloat(style.borderTopWidth);
  const left = rect.left + parseFloat(style.borderLeftWidth);
  Object.assign(ghost.style, {
    top: `${top}px`,
    left: `${left}px`,
    width: `${mainPane.clientWidth}px`,
    height: `${mainPane.clientHeight}px`,
  });
  const clone = page.cloneNode(true);
  clone.removeAttribute("id");
  clone.classList.remove("slide-in");
  clone.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
  // Hidden backdrops would only add full-size image layers to a 280 ms snapshot.
  clone.querySelectorAll("[popover], .movie-page-backdrop-nav, .movie-page-backdrop:not(.is-active)").forEach((node) => node.remove());
  clone.querySelectorAll("img").forEach((img) => img.removeAttribute("loading"));
  clone.style.transform = `translateY(${-mainPane.scrollTop}px)`;
  // The ghost clips to the pane; only the mover inside it travels, so nothing spills past the card.
  const mover = document.createElement("div");
  mover.className = "movie-page-ghost-mover";
  mover.append(clone);
  ghost.append(mover);
  document.body.append(ghost);
  const animation = mover.animate([
    { transform: "translateX(0)", opacity: 1 },
    { transform: "translateX(5%)", opacity: 0.85, offset: 0.55 },
    { transform: "translateX(14%)", opacity: 0 },
  ], { duration: 280, easing: "cubic-bezier(0.4, 0, 0.9, 0.6)", fill: "forwards" });
  const cleanup = () => ghost.remove();
  animation.finished.then(cleanup, cleanup);
}

const savedSort = localStorage.getItem("lumex.sort");
if (savedSort && ["title", "recent", "size", "duration", "watched"].includes(savedSort)) {
  $("sortSelect").value = savedSort;
}

function applyPreferences(preferences) {
  if (preferences.sort && ["title", "recent", "size", "duration", "watched"].includes(preferences.sort)) {
    $("sortSelect").value = preferences.sort;
    localStorage.setItem("lumex.sort", preferences.sort);
    syncSortDropdown();
  }
}

/** Applies per-movie progress from a cloud-state change; returns whether a movie's progress changed. */
function applyProgressPatch(patch) {
  if (!patch || typeof patch !== "object") return false;
  let changed = false;
  queueMicrotask(() => LumexShows.onProgressPatch(patch));
  for (const [path, progress] of Object.entries(patch)) {
    const movie = currentMovie(path);
    if (!movie) continue;
    const next = progress && typeof progress === "object" ? progress : null;
    if (JSON.stringify(movie.progress || null) === JSON.stringify(next)) continue;
    movie.progress = next;
    changed = true;
  }
  return changed;
}

async function refreshCloudState(reload = false, progressPatch = null, forceRender = false, watchlistChanged = false) {
  if (!lumex.getCloudState) return;
  try {
    const state = await lumex.getCloudState();
    const oldFolders = JSON.stringify(movieFolders);
    const oldRemotePaths = JSON.stringify(folderRemotePaths);
    const oldSort = $("sortSelect").value;
    movieFolders = state.folders || {};
    if (state.folderRemotePaths) folderRemotePaths = state.folderRemotePaths;
    applyPreferences(state.preferences);
    const shelvesChanged = Boolean(window.LumexHomeShelves?.applySynced?.(state.preferences?.homeShelves));
    footerSync = state.sync;
    renderFooterStatus();
    if (reload) {
      // A successful load already refreshes the Watchlist and Discover.
      if (!(await loadLibrary(false, { keepContextMenu: true }))) {
        window.LumexDiscoverWatchlist?.onLibraryOrCloudChanged({ reload: true, watchlistChanged });
      }
      return;
    }
    if (watchlistChanged) {
      window.LumexDiscoverWatchlist?.onLibraryOrCloudChanged({ reload: false, watchlistChanged: true });
    }
    const progressChanged = applyProgressPatch(progressPatch);
    // A status-only update (queue length, last sync time) leaves the library DOM alone.
    if (forceRender || progressChanged || shelvesChanged || oldFolders !== JSON.stringify(movieFolders) || oldRemotePaths !== JSON.stringify(folderRemotePaths) || oldSort !== $("sortSelect").value) {
      validateLibrarySelection();
      // Progress saves arrive every few seconds while a movie plays; they coalesce into one frame.
      if (forceRender) renderMovies({ keepContextMenu: true });
      else scheduleRenderMovies({ keepContextMenu: true });
    }
  } catch { /* Cached library remains usable offline. */ }
}

async function initPreferences() {
  preferencesReady = true;
  // The first call renders even when the cloud state matches the defaults.
  await refreshCloudState(false, null, true);
}

let cloudRefreshReload = false;
let cloudWatchlistChanged = false;
let cloudProgressPatch = {};
if (lumex.onCloudState) lumex.onCloudState((change) => {
  // A status-only update (queue length, last sync time) refreshes the footer, not the library.
  // Playback progress saves arrive as a per-movie patch instead of a full library reload.
  cloudRefreshReload ||= change?.reload !== false;
  cloudWatchlistChanged ||= change?.watchlistChanged === true;
  if (change?.progress && typeof change.progress === "object") Object.assign(cloudProgressPatch, change.progress);
  clearTimeout(cloudRefreshTimer);
  cloudRefreshTimer = setTimeout(() => {
    const reload = cloudRefreshReload;
    const wlChanged = cloudWatchlistChanged;
    const patch = cloudProgressPatch;
    cloudRefreshReload = false;
    cloudWatchlistChanged = false;
    cloudProgressPatch = {};
    refreshCloudState(reload, patch, false, wlChanged);
  }, 250);
});

/*
 * Toasts. `showToast(msg, tone, { actionLabel, onAction, duration })` adds one action button
 * (Undo). Actions only offer a way back from a change that is already saved, so a toast that
 * replaces or outlives an action simply drops it: nothing is pending, nothing is committed late.
 * The timer pauses while the pointer or focus is on the toast.
 */
const TOAST_MS = 3200;
const TOAST_ACTION_MS = 6000;
const toastState = { action: null, remaining: 0, startedAt: 0, timer: 0, returnFocus: null };

function toastHeld() {
  return Boolean($("toast").matches?.(":hover, :focus-within"));
}

function hideToast() {
  const t = $("toast");
  clearTimeout(toastState.timer);
  const hadFocus = Boolean(t.contains?.(document.activeElement));
  t.classList.remove("show");
  toastState.action = null;
  $("toastAction").hidden = true;
  if (hadFocus) {
    if (toastState.returnFocus?.isConnected) toastState.returnFocus.focus({ preventScroll: true });
    else document.activeElement?.blur?.();
  }
  toastState.returnFocus = null;
}

function runToastTimer() {
  clearTimeout(toastState.timer);
  toastState.startedAt = Date.now();
  toastState.timer = setTimeout(hideToast, toastState.remaining);
}

function pauseToastTimer() {
  if (!$("toast").classList.contains("show") || !toastState.startedAt) return;
  clearTimeout(toastState.timer);
  toastState.remaining = Math.max(0, toastState.remaining - (Date.now() - toastState.startedAt));
  toastState.startedAt = 0;
}

function resumeToastTimer() {
  if (!$("toast").classList.contains("show") || toastState.startedAt || toastHeld()) return;
  // Leave a moment to read the message again after the pointer or focus moves away.
  toastState.remaining = Math.max(toastState.remaining, 1500);
  runToastTimer();
}

function showToast(msg, tone = "info", options = {}) {
  const t = $("toast");
  const actionBtn = $("toastAction");
  const action = typeof options.onAction === "function" ? options.onAction : null;
  const focusInToast = Boolean(t.contains?.(document.activeElement));
  $("toastText").textContent = msg;
  toastState.action = action;
  if (!action && focusInToast) {
    // The old action button had focus; hand focus back before the button hides.
    if (toastState.returnFocus?.isConnected) toastState.returnFocus.focus({ preventScroll: true });
    else document.activeElement?.blur?.();
  }
  actionBtn.hidden = !action;
  actionBtn.textContent = action ? (options.actionLabel || "Undo") : "";
  if (!focusInToast) toastState.returnFocus = document.activeElement;
  t.className = `toast show ${tone}${action ? " has-action" : ""}`;
  toastState.remaining = Number(options.duration) > 0 ? Number(options.duration) : (action ? TOAST_ACTION_MS : TOAST_MS);
  toastState.startedAt = 0;
  clearTimeout(toastState.timer);
  if (!toastHeld()) runToastTimer();
}

$("toastAction").addEventListener("click", () => {
  const action = toastState.action;
  hideToast();
  if (action) action();
});
$("toast").addEventListener("pointerenter", pauseToastTimer);
$("toast").addEventListener("pointerleave", () => setTimeout(resumeToastTimer));
$("toast").addEventListener("focusin", pauseToastTimer);
$("toast").addEventListener("focusout", () => setTimeout(resumeToastTimer));

/**
 * Show a success toast with Undo. `undo` runs at most once; it should re-check the current
 * state and show its own toast for the result.
 */
function showUndoToast(msg, undo) {
  let used = false;
  showToast(msg, "ok", {
    actionLabel: "Undo",
    onAction: () => {
      if (used) return;
      used = true;
      Promise.resolve().then(undo).catch((err) => showToast(err?.message || "Could not undo", "err"));
    },
  });
}

function currentMovie(path) {
  return allMovies.find((entry) => entry.path === path) || null;
}

let driveActivityTimer;
$("driveActivityToggle").addEventListener("click", () => {
  const details = $("driveActivityDetails");
  const expanded = details.hidden;
  details.hidden = !expanded;
  const toggle = $("driveActivityToggle");
  toggle.setAttribute("aria-expanded", String(expanded));
  toggle.setAttribute("aria-label", expanded ? "Hide cloud activity" : "Show cloud activity");
  toggle.title = expanded ? "Hide cloud activity" : "Show cloud activity";
  if (expanded) pollDriveActivity();
  else clearTimeout(driveActivityTimer);
});

/** The rates only show while the details are expanded and the window is visible; one call at startup reveals the meter. */
function driveActivityVisible() {
  return !document.hidden && !$("driveActivityDetails").hidden;
}

document.addEventListener("visibilitychange", () => {
  if (isQuitting || document.hidden) return;
  refreshPlayback();
  if (driveActivityVisible()) pollDriveActivity();
});

async function pollDriveActivity() {
  clearTimeout(driveActivityTimer);
  if (!lumex?.getDriveActivity || isQuitting) return;
  try {
    const activity = await lumex.getDriveActivity();
    const meter = $("driveActivity");
    $("driveRate").textContent =
      `Cloud ↓ ${humanSize(Math.round(activity.readPerSecond))}/s  ↑ ${humanSize(Math.round(activity.uploadPerSecond))}/s`;
    $("driveTotal").textContent =
      `24h ↓ ${humanSize(activity.read24h)}  ↑ ${humanSize(activity.upload24h)}`;
    meter.hidden = false;
  } catch {
    $("driveActivity").hidden = true;
  } finally {
    if (!isQuitting && driveActivityVisible()) driveActivityTimer = setTimeout(pollDriveActivity, 2000);
  }
}

function canCleanCloudMovie(movie) {
  return !isLocalMovie(movie) && !isMovieMissing(movie) &&
    !(isMovieCleaned(movie) && movie.meta.sanitized.mode === "reencode");
}

function renderBadges(m) {
  const badges = [];
  if (isMovieMissing(m)) {
    badges.push({ text: isLocalMovie(m) ? "Missing on disk" : "Missing in cloud", cls: "missing" });
  }
  if (m.archived) {
    badges.push({ text: "Archived", cls: "archived" });
  }
  if (isMovieCleaned(m)) {
    const deep = m?.meta?.sanitized?.mode === "reencode";
    badges.push(deep
      ? { text: "Deep Cleaned", cls: "cleaned", title: "Re-encoded locally for maximum safety" }
      : { text: "Cleaned", cls: "cleaned", title: "Container cleaned for TV/DLNA" });
  }
  if (isImax(m)) {
    badges.push({ text: "IMAX", cls: "" });
  }
  const meta = m.meta;
  if (!meta) {
    if (m.probing) {
      return badges.map((b) => `<span class="badge ${b.cls}"${b.title ? ` title="${escapeHtml(b.title)}"` : ""}>${escapeHtml(b.text)}</span>`).join("") +
        `<span class="badge probing"><span class="pulse-dot"></span>Analyzing</span>`;
    }
    return badges.map((b) => `<span class="badge ${b.cls}"${b.title ? ` title="${escapeHtml(b.title)}"` : ""}>${escapeHtml(b.text)}</span>`).join("");
  }
  if (!meta.error) {
    if (meta.resolution) {
      badges.push({ text: meta.resolution, cls: meta.resolution === "4K" ? "uhd" : "" });
    }
    if (meta.hdr) {
      const cls = isDv(m) ? "dv" : (meta.hdr === "SDR" ? "sdr" : "hdr");
      badges.push({ text: meta.hdr, cls });
    }
    const audioText = getMetaAudio(meta);
    if (audioText) {
      badges.push({ text: audioText, cls: "audio" });
    }
    const vcodecText = getMetaVideoCodec(meta);
    if (vcodecText) {
      badges.push({ text: vcodecText, cls: "codec" });
    }
  }
  return badges.map((b) => `<span class="badge ${b.cls}"${b.title ? ` title="${escapeHtml(b.title)}"` : ""}>${escapeHtml(b.text)}</span>`).join("");
}

function isFranchiseFolder(folder) {
  return folder?.kind === "franchise";
}

function sortedFolders() {
  return Object.entries(movieFolders).sort((a, b) => a[1].name.localeCompare(b[1].name, undefined, { numeric: true, sensitivity: "base" }));
}

function folderPathSet(folder) {
  const set = new Set();
  for (const p of folder?.paths || []) {
    set.add(p);
    const remote = folderRemotePaths[p];
    if (remote) set.add(remote);
  }
  return set;
}

function movieInFolder(movie, folder) {
  const paths = folderPathSet(folder);
  return paths.has(movie.path) || Boolean(movie.cloudPath && paths.has(movie.cloudPath));
}

function folderMovies() {
  if (activeFolder && !movieFolders[activeFolder]) activeFolder = null;
  if (!activeFolder) return allMovies;
  const paths = folderPathSet(movieFolders[activeFolder]);
  return allMovies.filter((movie) => paths.has(movie.path) || Boolean(movie.cloudPath && paths.has(movie.cloudPath)));
}

const RECENT_MOVIE_DAYS = 5;

function isRecentMovie(movie, now) {
  const fileTime = Date.parse(movie.modTime);
  return fileTime >= now - RECENT_MOVIE_DAYS * 24 * 60 * 60 * 1000 && fileTime <= now;
}

function renderFolders(now) {
  folderMovies();
  const knownPaths = new Set(allMovies.map((movie) => movie.path));
  const activeAll = allMovies.filter((m) => !m.archived);
  const archivedCount = allMovies.filter((m) => m.archived).length;
  const continueCount = LumexShows.continueWatching(activeAll).length;
  const localCount = activeAll.filter((m) => isLocalMovie(m)).length;
  const unwatchedCount = activeAll.filter((m) => !m.progress?.watched && !LumexShows.isEpisode(m)).length;
  const localLabel = appInfo?.platform === "darwin" ? "On This Mac" : appInfo?.platform === "win32" ? "On This PC" : "Local Files";

  const isHomeActive = !activeFolder && activeFilter === "all";
  const isContinueActive = !activeFolder && activeFilter === "continue";
  const isDiscoverActive = !activeFolder && activeFilter === "discover";
  const watchlistCount = window.LumexDiscoverWatchlist?.getWatchlistCount?.() || 0;
  const dwIcons = window.LumexDiscoverWatchlist?.SVG;
  const continueHtml = continueCount > 0 ? `
      <button class="sidebar-item ${isContinueActive ? "active" : ""}" type="button" data-sidebar-filter="continue" aria-pressed="${isContinueActive}" title="Movies with saved resume progress">
        ${ICONS.playCircle}
        <span class="sidebar-item-label">Continue Watching</span>
        <span class="chip-count">${continueCount}</span>
      </button>` : "";
  const showDiscoverNav = Boolean(window.LumexDiscoverWatchlist?.isDiscoverEnabled?.());
  const discoverNavHtml = dwIcons && showDiscoverNav ? `
      <button class="sidebar-item ${isDiscoverActive ? "active" : ""}" type="button" data-sidebar-filter="discover" aria-pressed="${isDiscoverActive}" title="Recommendations for movies not in your library">
        ${dwIcons.compass}
        <span class="sidebar-item-label">Discover</span>
      </button>` : "";
  const topHtml = `
    <div class="sidebar-group">
      <button class="sidebar-item ${isHomeActive ? "active" : ""}" type="button" data-folder-id="" aria-pressed="${isHomeActive}" title="Home">
        ${ICONS.home}
        <span class="sidebar-item-label">Home</span>
        <span class="chip-count">${activeAll.filter((m) => !LumexShows.isEpisode(m)).length}</span>
      </button>${continueHtml}${LumexShows.sidebarItemHtml()}${discoverNavHtml}
    </div>
  `;

  const libraryItems = [
    { id: "favorites", label: "Favorites", icon: ICONS.star,
      count: activeAll.filter((m) => m.favorite && !LumexShows.isEpisode(m)).length },
    // Watchlist is a hand-ordered "watch next" queue; drag on its page to reorder.
    ...(dwIcons ? [{ id: "watchlist", label: "Watchlist", icon: dwIcons.bookmark, count: watchlistCount,
      title: "Movies to watch next, in your order" }] : []),
    { id: "recent", label: "Recently Added", icon: ICONS.clock,
      count: activeAll.filter((m) => isRecentMovie(m, now) && !LumexShows.isEpisode(m)).length,
      title: `Movies with file dates in the past ${RECENT_MOVIE_DAYS} days` },
    { id: "local", label: localLabel, icon: ICONS.local, count: localCount },
    { id: "unwatched", label: "Unwatched", icon: ICONS.eye, count: unwatchedCount },
  ].filter((item) => item.id === "favorites" || item.id === "watchlist" || item.count > 0 || (item.id === "recent" && !activeFolder && activeFilter === item.id));

  if (!activeFolder && libraryItems.some((item) => activeFilter === item.id)) libraryExpanded = true;
  // Cleanup only shows while something there needs the user, and until they leave the page.
  const cleanupWaiting = cleanupCtl?.waiting() || 0;
  const cleanupOpen = panePage?.name === "cleanup";
  const cleanupHtml = cleanupWaiting || cleanupOpen ? `
      <button class="sidebar-item ${cleanupOpen ? "active" : ""}" id="cleanupNavBtn" type="button" aria-pressed="${cleanupOpen}" title="Tracks, file names and collections to review">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h10M4 12h7M4 18h5"/><path d="m14 16 2.5 2.5L21 13"/></svg>
        <span class="sidebar-item-label">Cleanup</span>
        ${cleanupWaiting ? `<span class="chip-count is-waiting">${cleanupWaiting}</span>` : ""}
      </button>` : "";

  // Sharing gets its own group under the Home / Continue Watching block. Rendered here (not in
  // index.html) because folderNav is rebuilt whenever its markup changes.
  const sharingHtml = `
    <div class="sidebar-group sidebar-sharing-group">
      <button class="sidebar-item sidebar-sharing-btn" id="sharingNavBtn" type="button" aria-pressed="false" title="Share your movies to browsers and TVs on your network">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="7" width="20" height="15" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg>
        <span class="sidebar-item-label">Sharing</span>
        <span class="chip-count" id="sharingNavPending" hidden></span>
        <span class="sidebar-sharing-live" id="sharingNavLive" hidden></span>
      </button>${cleanupHtml}
    </div>
  `;

  const libraryHtml = libraryItems.length > 0 ? `
    <div class="sidebar-section">
      <div class="sidebar-section-head">
        <button class="sidebar-section-toggle" type="button" data-toggle-library aria-expanded="${libraryExpanded}" aria-label="Toggle Library">
          <svg class="sidebar-section-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
          <span>Library</span>
        </button>
        <button class="sidebar-add-btn" id="toggleAddBtn" type="button" aria-haspopup="dialog" aria-controls="addMovieDialog" aria-expanded="${$("addMovieDialog").open}" title="Add movie from URL or local files (N)" aria-label="Add movie">
          ${ICONS.plus}
        </button>
      </div>
      <div class="sidebar-section-items"${libraryExpanded ? "" : " hidden"}>
        ${libraryItems.map((item) => {
          const active = !activeFolder && activeFilter === item.id;
          return `<button class="sidebar-item ${active ? "active" : ""}" type="button" data-sidebar-filter="${item.id}" aria-pressed="${active}"${item.title ? ` title="${escapeHtml(item.title)}"` : ""}>
            ${item.icon}
            <span class="sidebar-item-label">${item.label}</span>
            <span class="chip-count">${item.count}</span>
          </button>`;
        }).join("")}
      </div>
    </div>
  ` : "";

  if (activeFolder) {
    if (isFranchiseFolder(movieFolders[activeFolder])) franchisesExpanded = true;
    else foldersExpanded = true;
  }
  const folders = sortedFolders();
  const franchiseFolders = folders.filter(([, folder]) => isFranchiseFolder(folder));
  const userFolders = folders.filter(([, folder]) => !isFranchiseFolder(folder));

  const renderFolderRow = ([id, folder], icon) => {
    const active = activeFolder === id;
    const count = folder.paths.filter((p) => knownPaths.has(p) || Boolean(folderRemotePaths[p] && knownPaths.has(folderRemotePaths[p]))).length;
    return `<button class="sidebar-item ${active ? "active" : ""}" type="button" data-folder-id="${escapeHtml(id)}" aria-pressed="${active}" title="${escapeHtml(folder.name)}">
      ${icon}
      <span class="sidebar-item-label">${escapeHtml(folder.name)}</span>
      <span class="chip-count">${count}</span>
    </button>`;
  };

  const franchisesHtml = franchiseFolders.length > 0 ? `
    <div class="sidebar-section">
      <div class="sidebar-section-head">
        <button class="sidebar-section-toggle" type="button" data-toggle-franchises aria-expanded="${franchisesExpanded}" aria-label="Toggle Franchises">
          <svg class="sidebar-section-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
          <span>Franchises</span>
        </button>
      </div>
      <div class="sidebar-section-items"${franchisesExpanded ? "" : " hidden"}>
        ${franchiseFolders.map((entry) => renderFolderRow(entry, ICONS.franchise)).join("")}
      </div>
    </div>
  ` : "";

  const folderRowsHtml = userFolders.map((entry) => renderFolderRow(entry, ICONS.folder)).join("");

  const foldersHtml = `
    <div class="sidebar-section">
      <div class="sidebar-section-head">
        <button class="sidebar-section-toggle" type="button" data-toggle-folders aria-expanded="${foldersExpanded}" aria-label="Toggle Folders">
          <svg class="sidebar-section-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>
          <span>Folders</span>
        </button>
        <button class="sidebar-add-btn" type="button" data-new-folder title="New folder" aria-label="New folder">
          ${ICONS.plus}
        </button>
      </div>
      <div class="sidebar-section-items"${foldersExpanded ? "" : " hidden"}>
        ${folderRowsHtml || `<div class="sidebar-empty">No folders yet</div>`}
      </div>
    </div>
  `;

  setHtmlIfChanged($("folderNav"), topHtml + sharingHtml + libraryHtml + franchisesHtml + foldersHtml);
  syncSharingNav();
  sharingCtl?.refreshNav();
  const moreWrap = $("sidebarMore");
  const moreItems = $("sidebarMoreItems");
  const moreFilters = $("sidebarMoreFilters");
  const moreToggle = $("sidebarMoreToggle");
  if (archivedCount > 0) {
    const isArchivedActive = !activeFolder && activeFilter === "archived";
    if (isArchivedActive) sidebarMoreExpanded = true;
    setHtmlIfChanged(moreFilters, `
      <button class="sidebar-item ${isArchivedActive ? "active" : ""}" type="button" data-sidebar-filter="archived" aria-pressed="${isArchivedActive}">
        ${ICONS.archive}
        <span class="sidebar-item-label">Archived</span>
        <span class="chip-count">${archivedCount}</span>
      </button>
    `);
  } else {
    setHtmlIfChanged(moreFilters, "");
  }
  // More only holds Archived now; hide it when there is nothing to show.
  moreWrap.hidden = archivedCount === 0;
  moreItems.hidden = !sidebarMoreExpanded;
  moreToggle.setAttribute("aria-expanded", String(sidebarMoreExpanded));
  $("folderToolbar").hidden = true;
  $("activeFolderName").textContent = activeFolder ? movieFolders[activeFolder].name : "";
}

const folderCollectionCache = new Map();
function ensureFolderCollection(folderId) {
  if (!folderId || typeof lumex.getFolderCollection !== "function") return null;
  const cached = folderCollectionCache.get(folderId);
  if (cached) return cached.data || null;
  folderCollectionCache.set(folderId, { loading: true, data: null });
  lumex.getFolderCollection(folderId)
    .then((data) => {
      folderCollectionCache.set(folderId, { loading: false, data: data || null });
      if (activeFolder === folderId && data) renderMovies({ keepContextMenu: true });
    })
    .catch(() => {
      folderCollectionCache.set(folderId, { loading: false, data: null });
    });
  return null;
}

function normalizeMatchTitle(raw) {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findCollectionPartIndex(movie, parts) {
  if (!parts?.length) return -1;
  const title = normalizeMatchTitle(movie.originalTitle || movie._parsed?.title || movie.name);
  const altTitle = normalizeMatchTitle(movie._parsed?.title || "");
  const year = String(movie._parsed?.year || "");
  let idx = parts.findIndex((p) => {
    const pt = normalizeMatchTitle(p.title);
    const po = normalizeMatchTitle(p.originalTitle);
    const sameTitle = (title && (title === pt || title === po)) || (altTitle && (altTitle === pt || altTitle === po));
    return sameTitle && (!year || !p.year || year === p.year);
  });
  if (idx === -1) {
    idx = parts.findIndex((p) => {
      const pt = normalizeMatchTitle(p.title);
      const po = normalizeMatchTitle(p.originalTitle);
      return (title && (title === pt || title === po)) || (altTitle && (altTitle === pt || altTitle === po));
    });
  }
  return idx;
}

function folderMissingCardHtml(part) {
  const poster = safeImageUrl(part.posterUrl);
  const title = escapeHtml(part.title);
  const year = part.year ? escapeHtml(part.year) : "";
  const aria = escapeHtml(`${part.title}${part.year ? ` (${part.year})` : ""}, not in your library`);
  return `
    <div class="movie-card is-missing" data-missing-tmdb-id="${part.tmdbId}" role="button" tabindex="0" aria-label="${aria}">
      <div class="card-poster">
        ${poster ? `<img class="poster-img${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : `<div class="poster-fallback"><span>${title}</span></div>`}
        <span class="card-pill missing">Missing</span>
      </div>
      <div class="card-info">
        <div class="card-title">${title}</div>
        ${year ? `<div class="card-meta">${year}</div>` : ""}
      </div>
    </div>`;
}

/* Library folder dialogs (app/folder-dialogs.js) */
const { acceptFolderResult, refreshFolderLibrary, openFolderEditor, openFolderPicker } = window.LumexFolderDialogs.init({
  $, lumex, escapeHtml, isLocalMovie, showToast, showUndoToast,
  navigateHome, navigateToView, renderMovies, sortedFolders, validateLibrarySelection,
  get activeFolder() { return activeFolder; },
  set activeFolder(value) { activeFolder = value; },
  set activeFilter(value) { activeFilter = value; },
  get allMovies() { return allMovies; },
  get movieFolders() { return movieFolders; },
  set movieFolders(value) { movieFolders = value; },
  get folderRemotePaths() { return folderRemotePaths; },
  set folderRemotePaths(value) { folderRemotePaths = value || {}; },
  movieInFolder,
  set selectedIdx(value) { selectedIdx = value; },
});
let sidebarMoreCloseTimer = 0;
$("sidebarMoreToggle").addEventListener("click", () => {
  sidebarMoreExpanded = !sidebarMoreExpanded;
  const items = $("sidebarMoreItems");
  clearTimeout(sidebarMoreCloseTimer);
  if (sidebarMoreExpanded) {
    items.classList.remove("is-closing");
    items.hidden = false;
  } else {
    // Play the close animation, then hide once it has finished.
    items.classList.add("is-closing");
    sidebarMoreCloseTimer = setTimeout(() => {
      items.hidden = true;
      items.classList.remove("is-closing");
    }, 180);
  }
  $("sidebarMoreToggle").setAttribute("aria-expanded", String(sidebarMoreExpanded));
});

$("sidebarMoreItems").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-sidebar-filter]");
  if (!button) return;
  navigateToView(null, button.dataset.sidebarFilter);
});

/**
 * Sidebar views visited since Home, oldest first. The mouse Back button walks
 * this route in reverse and always ends at Home, which empties it.
 */
const viewHistory = [];
let lastBack = { source: "", at: -Infinity };
/** Where the user was when the current search started; Back clears the search and returns there. */
let searchOrigin = null;
/**
 * Movie pages the open one was reached from (a "More like this" card, say), oldest first.
 * Back steps through them before leaving for the library; closing the page outright empties it.
 */
let moviePageTrail = [];

/** The library's scroll position, also while another page covers it. */
function libraryScrollTop() {
  if (moviePage) return moviePage.libraryScrollY;
  if (storage.page) return storage.page.returnScrollY;
  if (panePage) return panePage.returnScrollY;
  return mainPane?.scrollTop || 0;
}

function showLibraryView(folder, filter, scrollTop = 0) {
  closeMoviePage(false);
  closeStoragePage(false);
  closePanePage(false);
  setSidebarOpen(false);
  activeFolder = folder;
  activeFilter = filter;
  searchOrigin = null;
  $("searchInput").value = "";
  updateSearchControls();
  refreshFolderLibrary();
  if (mainPane) mainPane.scrollTop = scrollTop;
}

function navigateToView(folder, filter, { keepSearch = false } = {}) {
  folder = folder || null;
  if (!folder && filter === "all") return navigateHome();
  lastBack.at = -Infinity;
  const sameView = activeFolder === folder && activeFilter === filter;
  const scrollTop = libraryScrollTop();
  if (!sameView) {
    const search = keepSearch ? $("searchInput").value.trim() : "";
    viewHistory.push({ folder: activeFolder, filter: activeFilter, scrollTop, search });
  }
  showLibraryView(folder, filter, sameView ? scrollTop : 0);
}

function navigateHome() {
  lastBack.at = -Infinity;
  viewHistory.length = 0;
  showLibraryView(null, "all");
}

/** Steps back one sidebar view; returns false when already Home. */
function navigateViewBack() {
  if (!activeFolder && activeFilter === "all") {
    viewHistory.length = 0;
    return false;
  }
  const previous = viewHistory.pop() || { folder: null, filter: "all", scrollTop: 0 };
  showLibraryView(previous.folder, previous.filter, previous.search ? 0 : previous.scrollTop);
  if (previous.search) {
    $("searchInput").value = previous.search;
    $("searchInput").dispatchEvent(new Event("input"));
    if (mainPane) mainPane.scrollTop = previous.scrollTop;
  }
  return true;
}

$("sidebarHomeBtn")?.addEventListener("click", navigateHome);

$("folderNav").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.hasAttribute("data-toggle-library")) {
    libraryExpanded = !libraryExpanded;
    button.setAttribute("aria-expanded", String(libraryExpanded));
    const items = button.closest(".sidebar-section")?.querySelector(".sidebar-section-items");
    if (items) items.hidden = !libraryExpanded;
    return;
  }
  if (button.hasAttribute("data-toggle-franchises")) {
    franchisesExpanded = !franchisesExpanded;
    button.setAttribute("aria-expanded", String(franchisesExpanded));
    const items = button.closest(".sidebar-section")?.querySelector(".sidebar-section-items");
    if (items) items.hidden = !franchisesExpanded;
    return;
  }
  if (button.hasAttribute("data-toggle-folders")) {
    foldersExpanded = !foldersExpanded;
    button.setAttribute("aria-expanded", String(foldersExpanded));
    const items = button.closest(".sidebar-section")?.querySelector(".sidebar-section-items");
    if (items) items.hidden = !foldersExpanded;
    return;
  }
  if (button.hasAttribute("data-new-folder")) return openFolderEditor();
  if (button.id === "toggleAddBtn") return setAddMovieDialog(!$("addMovieDialog").open);
  if (button.id === "sharingNavBtn") return panePage?.name === "sharing" ? closePanePage() : openPanePage("sharing");
  if (button.id === "cleanupNavBtn") return panePage?.name === "cleanup" ? closePanePage() : openPanePage("cleanup");
  if (button.dataset.sidebarFilter) navigateToView(null, button.dataset.sidebarFilter);
  else navigateToView(button.dataset.folderId, "all");
});
LumexShows.wire();
function validateLibrarySelection() {
  const validIds = ["all"];
  if (!activeFolder) {
    const scoped = folderMovies();
    const activeMovies = scoped.filter((movie) => !movie.archived);
    if (LumexShows.continueWatching(activeMovies).length > 0) validIds.push("continue");
    validIds.push("recent", "favorites");
    if (activeMovies.some((m) => isLocalMovie(m))) validIds.push("local");
    if (activeMovies.some((m) => !m.progress?.watched)) validIds.push("unwatched");
    if (scoped.some((movie) => movie.archived)) validIds.push("archived");
    if (activeFilter === "watchlist" || (activeFilter === "discover" && window.LumexDiscoverWatchlist?.isDiscoverEnabled?.())) {
      validIds.push(activeFilter);
    }
    if (LumexShows.isShowView(activeFilter) && LumexShows.hasView(activeFilter)) validIds.push(activeFilter);
  }
  if (!validIds.includes(activeFilter)) activeFilter = "all";
}

function renderDriveMeter() {
  if (!driveSpace || driveSpace.free == null) return "";
  const freeText = humanSize(driveSpace.free);
  const total = Number(driveSpace.total) || 0;
  const used = driveSpace.used != null ? Number(driveSpace.used) : (total > 0 ? Math.max(0, total - Number(driveSpace.free)) : null);
  if (total > 0 && used != null) {
    const pct = Math.min(100, Math.max(0, (used / total) * 100));
    const tone = pct >= 92 ? "crit" : (pct >= 80 ? "warn" : "");
    const title = `Cloud storage: ${humanSize(used)} used of ${humanSize(total)} (${freeText} free${driveSpace.trashed ? ` · ${humanSize(driveSpace.trashed)} in Trash` : ""})`;
    return `<span class="drive-meter" title="${escapeHtml(title)}">
      <span class="drive-meter-bar" aria-hidden="true"><span class="drive-meter-fill ${tone}" style="width:${pct.toFixed(1)}%"></span></span>
      <span><strong>${freeText}</strong> free</span>
    </span>`;
  }
  return `<span><strong>${freeText}</strong> free</span>`;
}

function updateStatsBar(shownCount) {
  const inArchived = activeFilter === "archived";
  const scopeMovies = folderMovies().filter((m) => (inArchived ? Boolean(m.archived) : !m.archived));
  const scopeBytes = scopeMovies.reduce((acc, m) => acc + (m.size || 0), 0);
  const parts = [];
  if (shownCount !== scopeMovies.length) {
    parts.push(`<span><strong>${shownCount}</strong> of ${scopeMovies.length}${inArchived ? " archived" : ""}</span>`);
  } else if (inArchived) {
    parts.push(`<span><strong>${scopeMovies.length}</strong> archived</span>`);
  } else {
    parts.push(`<span><strong>${scopeMovies.length}</strong> ${scopeMovies.length === 1 ? "movie" : "movies"}</span>`);
  }
  parts.push(`<span><strong>${humanSize(scopeBytes)}</strong></span>`);
  const meterHtml = renderDriveMeter();
  if (meterHtml) parts.push(meterHtml);
  setHtmlIfChanged($("statsBar"), parts.join(`<span class="sep">·</span>`));
}

/** Background renders repeat the same sidebar and stats markup; rewriting it would repaint them for nothing. */
const lastHtmlWrites = new WeakMap();
function setHtmlIfChanged(el, html) {
  if (!el) return;
  const last = lastHtmlWrites.get(el);
  // The first node shows whether anything else replaced the content since (e.g. "Failed to load").
  if (last && last.html === html && last.first === el.firstChild && last.count === el.childNodes?.length) return;
  el.innerHTML = html;
  lastHtmlWrites.set(el, { html, first: el.firstChild, count: el.childNodes?.length });
}

/** A search of the whole library, where the All / Movies / Shows switch applies. */
function isLibrarySearch() {
  return !activeFolder && Boolean($("searchInput").value.trim()) && (activeFilter === "all" || LumexShows.isShowPage(activeFilter));
}

/** Shows whose name matches the library search; each gets one card in place of its episodes. */
function matchingShows() {
  if (!isLibrarySearch() || getSearchType() === "movies" || ($("homeFilterSelect")?.value || "all") !== "all") return [];
  return LumexShows.searchShows($("searchInput").value);
}

function getFilteredMovies(now) {
  const q = $("searchInput").value.trim().toLowerCase();
  const sortBy = $("sortSelect").value;
  const homeFilter = activeFilter === "all" ? ($("homeFilterSelect")?.value || "all") : "all";
  const listsEpisodes = LumexShows.listsEpisode(activeFilter, activeFolder, Boolean(q));
  const continuePaths = activeFilter === "continue"
    ? new Set(LumexShows.continueWatching(allMovies.filter((m) => !m.archived)).map((m) => m.path)) : null;

  const searchType = isLibrarySearch() ? getSearchType() : "all";
  const showEpisodes = new Set(matchingShows().flatMap((show) => show.episodes));

  const filtered = folderMovies().filter((m) => {
    if (!listsEpisodes && LumexShows.isEpisode(m)) return false;
    if (searchType !== "all" && LumexShows.isEpisode(m) !== (searchType === "shows")) return false;
    if (showEpisodes.has(m)) return false;
    if (activeFilter === "archived") {
      if (!m.archived) return false;
    } else {
      if (m.archived) return false;
      if (activeFilter === "recent" && !isRecentMovie(m, now)) return false;
      if (activeFilter === "favorites" && !m.favorite) return false;
      if (continuePaths && !continuePaths.has(m.path)) return false;
      if (activeFilter === "local" && !isLocalMovie(m)) return false;
      if (activeFilter === "unwatched" && m.progress?.watched) return false;
      if (homeFilter === "unwatched" && m.progress?.watched) return false;
      if (homeFilter === "watched" && !m.progress?.watched) return false;
      if (homeFilter === "4k" && m.meta?.resolution !== "4K") return false;
      if (homeFilter === "hdr" && (!m.meta?.hdr || m.meta.hdr === "SDR")) return false;
    }

    if (!q) return true;
    const { title, year } = m._parsed;
    const metaText = m.meta
      ? [m.meta.resolution, m.meta.hdr, getMetaVideoCodec(m.meta), getMetaAudio(m.meta)].filter(Boolean).join(" ").toLowerCase()
      : "";
    const folderNames = Object.values(movieFolders).filter((folder) => movieInFolder(m, folder)).map((folder) => folder.name).join(" ");
    const hay = `${m.originalTitle || ""} ${title} ${year || ""} ${m.path} ${metaText} ${isImax(m) ? "IMAX" : ""} ${folderNames} ${m.searchText || ""}`.toLowerCase();
    return q.split(/\s+/).every((tok) => hay.includes(tok));
  });

  const folderParts = activeFolder ? (ensureFolderCollection(activeFolder)?.parts || null) : null;
  filtered.sort((a, b) => {
    if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
    if (activeFilter === "recent") {
      return Date.parse(b.modTime) - Date.parse(a.modTime);
    }
    if (activeFilter === "continue") return (b._continueAt || "").localeCompare(a._continueAt || "");
    // Folders / franchises always default to standard release order.
    if (activeFolder) {
      if (folderParts?.length) {
        const ai = findCollectionPartIndex(a, folderParts);
        const bi = findCollectionPartIndex(b, folderParts);
        if (ai !== -1 && bi !== -1 && ai !== bi) return ai - bi;
        if (ai !== -1 && bi === -1) return -1;
        if (ai === -1 && bi !== -1) return 1;
      }
      const ay = Number(a._parsed?.year) || Number.POSITIVE_INFINITY;
      const by = Number(b._parsed?.year) || Number.POSITIVE_INFINITY;
      if (ay !== by) return ay - by;
      return titleCollator.compare(a.originalTitle || a._parsed.title, b.originalTitle || b._parsed.title);
    }
    if (sortBy === "watched") {
      return ((b.progress && b.progress.lastPlayedAt) || "").localeCompare((a.progress && a.progress.lastPlayedAt) || "");
    }
    if (sortBy === "recent") {
      return (b.modTime || "").localeCompare(a.modTime || "");
    }
    if (sortBy === "size") {
      return (b.size || 0) - (a.size || 0);
    }
    if (sortBy === "duration") {
      return ((b.meta && b.meta.duration) || 0) - ((a.meta && a.meta.duration) || 0);
    }
    return titleCollator.compare(a.originalTitle || a._parsed.title, b.originalTitle || b._parsed.title);
  });

  return filtered;
}

function dockLibraryControlsToTop() {
  const controls = $("libraryControls");
  const topStrip = $("topControlsStrip");
  if (controls && topStrip && controls.parentElement !== topStrip) {
    topStrip.appendChild(controls);
  }
}

// Non-Home list pages keep Sort/Filter in the header row beside Sync, so content starts higher.
function dockLibraryControlsToHeader() {
  const controls = $("libraryControls");
  const slot = $("headerControlsSlot");
  if (controls && slot && controls.parentElement !== slot) slot.appendChild(controls);
  $("topControlsStrip").hidden = true;
}

const LIBRARY_PAGE_TITLES = {
  continue: "Continue Watching",
  favorites: "Favorites",
  recent: "Recently Added",
  unwatched: "Unwatched",
  archived: "Archived",
  discover: "Discover",
  watchlist: "Watchlist",
};

function libraryPageTitle() {
  if (activeFolder) return movieFolders[activeFolder]?.name || "";
  if (activeFilter === "local") return appInfo?.platform === "darwin" ? "On This Mac" : appInfo?.platform === "win32" ? "On This PC" : "Local Files";
  if (activeFilter === LumexShows.SHOW_FILTER) return "TV Shows";
  return LIBRARY_PAGE_TITLES[activeFilter] || "";
}

function renderSkeleton() {
  libraryCommit = null;
  dockLibraryControlsToTop();
  $("movieList").classList.remove("is-home");
  $("movieList").innerHTML = Array.from({ length: 10 }, () => `
    <div class="movie-card" style="pointer-events:none;">
      <div class="card-poster is-loading"></div>
      <div class="skel" style="height:14px; width:78%; margin-top:2px;"></div>
      <div class="skel" style="height:11px; width:48%;"></div>
    </div>
  `).join("");
}

function resolveDisplay(m) {
  if (LumexShows.isEpisode(m)) {
    const custom = typeof m.override?.title === "string" ? m.override.title.trim() : "";
    const title = custom || LumexShows.episodeDisplayTitle(m.episode);
    return { title, year: null, isCustom: Boolean(custom), auto: { title: LumexShows.episodeDisplayTitle(m.episode), year: null } };
  }
  const auto = parseTitle(m.name);
  const ov = m.override || null;
  if (!ov) return { title: auto.title, year: auto.year, isCustom: false, auto };
  const hasTitle = typeof ov.title === "string" && ov.title.trim().length > 0;
  const hasYear = typeof ov.year === "string";
  const title = hasTitle ? ov.title.trim() : auto.title;
  const year = hasYear ? (ov.year.trim() || null) : auto.year;
  return { title, year, isCustom: hasTitle || hasYear, auto };
}

// Capture-phase image error listeners (no inline onerror handlers — strict CSP safe)
$("movieList").addEventListener("load", (e) => {
  if (e.target?.tagName === "IMG") markImageLoaded(e.target);
}, true);
$("discoverResults").addEventListener("load", (e) => {
  if (e.target?.tagName === "IMG") markImageLoaded(e.target);
}, true);
$("discoverResults").addEventListener("error", (e) => {
  if (e.target?.tagName === "IMG") e.target.classList.add("is-failed");
}, true);

$("movieList").addEventListener("error", (e) => {
  const img = e.target;
  if (!img || img.tagName !== "IMG") return;
  if (img.closest(".card-art")) {
    handleCardArtImageError(img);
    return;
  }
  img.classList.add("is-failed");
  img.style.display = "none";
  const fallback = img.nextElementSibling;
  if (fallback && fallback.classList.contains("poster-fallback")) {
    fallback.style.display = "flex";
  }
}, true);

$("editPosterPreview").addEventListener("error", (e) => {
  const img = e.target;
  if (!img || img.tagName !== "IMG") return;
  $("editPosterPreview").innerHTML = ICONS.film;
}, true);

function isLocalMovie(movie) {
  return movie.source === "local";
}

function isRemoteMovie(movie) {
  return movie?.source === "remote";
}

function isMovieMissing(movie) {
  return isLocalMovie(movie) ? movie.missingOnDisk : movie.missingOnDrive;
}

function movieLocation(movie) {
  if (isLocalMovie(movie)) return movie.localPath || "(local file unavailable)";
  return streamBase ? `${streamBase}/${movie.path.split("/").map(encodeURIComponent).join("/")}` : "(starts on demand)";
}

function renderCardPills(m) {
  const pills = [];
  if (isMovieMissing(m)) {
    pills.push(`<span class="card-pill missing" title="${isLocalMovie(m) ? "Local file not found on disk" : "Not found in cloud storage"}">Missing</span>`);
  }
  if (m.archived) {
    pills.push(`<span class="card-pill archived" title="Archived movie">Archived</span>`);
  }
  return pills.join("");
}

function movieResolutionLabel(movie) {
  const meta = movie?.meta;
  if (!meta || meta.error) return "";
  if (meta.resolution === "4K") return "4K";
  return meta.resolution === "1080p" || meta.resolution === "720p" ? "HD" : "";
}

function openCleanConfirmModal(movie) {
  document.querySelector(".movie-clean-dialog")?.remove();
  const dialog = document.createElement("dialog");
  dialog.className = "movie-clean-dialog";
  dialog.setAttribute("aria-labelledby", "movie-clean-title");
  const sizeText = humanSize(movie.size || 0);
  const alreadyRemuxed = isMovieCleaned(movie);
  const deepCleanEnabled = !window.LumexLabs || window.LumexLabs.isEnabled("deepCleanTools");
  const deepCleanHtml = deepCleanEnabled ? `
    <label class="confirm-check upload-move-check deep-clean-check" style="margin-bottom:16px;">
      <input type="checkbox" data-clean-deep ${alreadyRemuxed ? "checked disabled" : ""} />
      <span>Deep clean (re-encode). Runs in the background queue, one movie at a time, and may drop Dolby Vision or Atmos.</span>
    </label>` : "";
  dialog.innerHTML = `
    <div class="card-details-head"><h2 id="movie-clean-title">Clean movie (for TV/DLNA)</h2><button type="button" aria-label="Close" class="url-chip-btn">✕</button></div>
    <p style="margin:0 0 12px;color:var(--muted);line-height:1.45;">Clean <strong>${escapeHtml(movie._parsed?.title || movie.title || movie.name)}</strong> inside the sandbox, verify the result, and replace the cloud file. Standard cleaning rebuilds the container and preserves the encoded video and audio.</p>
    <div class="card-details-field"><span class="details-k">File size</span><span class="details-v">${escapeHtml(sizeText)}</span></div>
    <p style="margin:12px 0 16px;color:var(--muted);font-size:12.5px;line-height:1.45;">This will download <strong>${escapeHtml(sizeText)}</strong> and upload the cleaned copy through your encrypted cloud remote. Both count toward Drive quota. Progress and Cancel appear in Transfers.</p>
    ${deepCleanHtml}
    <div style="display:flex;justify-content:flex-end;gap:8px;">
      <button type="button" class="btn" data-clean-cancel>Cancel</button>
      <button type="button" class="btn btn-primary" data-clean-confirm>Clean movie</button>
    </div>`;
  const close = () => dialog.close();
  const deepCleanCheck = dialog.querySelector("[data-clean-deep]");
  dialog.querySelector(".url-chip-btn").onclick = close;
  dialog.querySelector("[data-clean-cancel]").onclick = close;
  dialog.querySelector("[data-clean-confirm]").onclick = async (e) => {
    const confirmBtn = e.currentTarget;
    confirmBtn.disabled = true;
    if (deepCleanCheck) deepCleanCheck.disabled = true;
    try {
      const result = await lumex.cleanMovie(movie.path, Boolean(deepCleanEnabled && deepCleanCheck?.checked));
      if (!result?.ok) throw new Error(result?.error || "Could not start cleaning job");
      close();
      showToast(result.queued ? "Deep Clean queued in Transfers" : "Cleaning started in Transfers", "ok");
      void pollJobs();
    } catch (err) {
      confirmBtn.disabled = false;
      if (deepCleanCheck) deepCleanCheck.disabled = alreadyRemuxed;
      showToast(err.message || "Could not start cleaning job", "err");
    }
  };
  dialog.addEventListener("click", (event) => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); } });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.appendChild(dialog);
  dialog.showModal();
}

/** A card in the Home Continue Watching shelf or on the Continue Watching page. */
function isContinueWatchingItem(item) {
  return Boolean(item?.closest('[data-home-row="continue"], #movieList.is-continue-page'));
}

/** Which shelf a card sits in, so a launch spinner stays on the card that was pressed. */
function movieItemScope(item) {
  return item?.closest("[data-home-row]")?.dataset.homeRow || "list";
}

/**
 * Continue Watching cards and a show page's episodes play directly (or raise the open player); every
 * other card opens its page: the movie's, or the episode's show.
 */
function activateMovieItem(item, movie, idx) {
  // Enter on an arrow-key selection has no focused card.
  const onShowPage = Boolean((item || $("movieList").querySelector(`[data-idx="${idx}"]`))?.matches(".episode-card"));
  if (onShowPage || (isContinueWatchingItem(item) && resumePosition(movie.progress))) {
    if (playback.launchingMoviePath === movie.path || focusLivePlayback(movie)) return;
    // An external player we cannot raise: show the movie page rather than starting a second copy.
    if (playback.activePlayback.some((entry) => entry.path === movie.path)) {
      if (onShowPage) showToast("Already playing in another player", "info");
      else openMoviePage(movie, idx);
      return;
    }
    playMovie(movie, null, { resume: Boolean(resumePosition(movie.progress)), scope: movieItemScope(item) });
    return;
  }
  // A Watchlist card for a movie you don't have opens its TMDB page.
  openMoviePage(movie, idx, null, movie.discover || null);
}

/* Movie page (app/movie-page.js) */
const moviePageUi = window.LumexMoviePage.init({
  libraryScrollTop,
  get moviePageTrail() { return moviePageTrail; },
  set moviePageTrail(value) { moviePageTrail = value; },
  $, lumex, ICONS, LumexShows, mainPane, lastOpeningBackdropByPath,
  escapeHtml, formatDate, formatDuration, getMetaAudio, getMetaVideoCodec, hasResumeTimestamp, humanSize,
  imageLoadedClass, isDv, isImax, isLocalMovie, isRemoteMovie, isMovieCleaned, isMovieMissing, movieLocation, movieResolutionLabel,
  playbackLabel, safeImageUrl,
  animateMoviePageExit, closePanePage, currentMovie, playEnter, renderMovies, syncHomeRowScrollButtons,
  get moviePage() { return moviePage; },
  set moviePage(value) { moviePage = value; },
  get allMovies() { return allMovies; },
  get lastBack() { return lastBack; },
  get streamBase() { return streamBase; },
  // Initialized further down in app.js; read when the page needs them.
  get closeStoragePage() { return closeStoragePage; },
  get cancelHoverPrefetch() { return cancelHoverPrefetch; },
  get cancelPagePrefetch() { return cancelPagePrefetch; },
  get liveControllablePlayback() { return liveControllablePlayback; },
  get moviePageMovie() { return moviePageMovie; },
  get patchMoviePageTransfer() { return patchMoviePageTransfer; },
  get playback() { return playback; },
  get prewarmStreamFor() { return prewarmStreamFor; },
  get schedulePagePrefetch() { return schedulePagePrefetch; },
  get scheduleBackdropRotation() { return scheduleBackdropRotation; },
  get updateAmbientGlow() { return updateAmbientGlow; },
  get updatePlaybackIndicators() { return updatePlaybackIndicators; },
});
const {
  moviePageBack, moviePageSnapshot, movieOptionGroups, openMoviePage, closeMoviePage, renderMoviePage, renderMovieFileDetails, moviePagePlayLabel, movieAverageBitrate, refreshDriveThroughput,
} = moviePageUi;
/* Backdrop rotation and ambient glow (app/ambient.js) */
const { reducedMotion, scheduleBackdropRotation, showBackdrop, updateAmbientGlow } = window.LumexAmbient.init({
  $, renderMovies,
  get moviePage() { return moviePage; },
  get activeFilter() { return activeFilter; },
  get activeFolder() { return activeFolder; },
});
reducedMotion?.addEventListener("change", () => { if (moviePage) scheduleBackdropRotation(moviePage); });

/** Whether navigateBack has somewhere to go; touchpad swipes only fire Back when it does. */
function hasBackTarget() {
  return Boolean(moviePage || storage.page || panePage || $("searchInput").value || activeFolder || activeFilter !== "all");
}

function navigateBack(source = "ui") {
  if (document.querySelector("dialog[open], .modal-backdrop.open")) return;
  // On Windows one mouse Back press arrives twice: as a DOM auxclick and as the
  // native app-command. Drop the echo from the other source; forward navigation resets this.
  const now = performance.now();
  if (lastBack.source !== source && now - lastBack.at < 150) return;
  if (moviePage) moviePageBack();
  else if (storage.page) storageNavigateBack();
  else if (panePage) closePanePage();
  else if ($("searchInput").value) leaveSearch();
  else navigateViewBack();
  // Stamp after the step: returning to a page counts as forward navigation and would clear it.
  lastBack = { source, at: now };
}

/** Remembers the page and scroll position a search is leaving, once per search. */
function rememberSearchOrigin() {
  if (searchOrigin) return;
  searchOrigin = {
    scrollTop: libraryScrollTop(),
    movie: moviePage ? moviePageSnapshot(moviePage) : null,
    movieTrail: moviePage ? [...moviePageTrail] : [],
    storageDir: storage.page ? storage.page.dir : null,
  };
}

/** Clears the search and returns to the view, movie page or storage folder it started from. */
function leaveSearch() {
  const origin = searchOrigin;
  searchOrigin = null;
  $("searchInput").value = "";
  updateSearchControls();
  selectedIdx = -1;
  renderMovies();
  if (mainPane) mainPane.scrollTop = origin?.scrollTop || 0;
  if (document.activeElement === $("searchInput")) $("searchInput").blur();
  if (origin?.movie) {
    // Back from the restored page keeps walking the pages that led to it.
    moviePageTrail = [...origin.movieTrail, origin.movie];
    moviePageBack();
  } else if (origin && origin.storageDir !== null) {
    openStoragePage();
    if (origin.storageDir) setStorageDir(origin.storageDir);
  }
}

$("moviePageBack").addEventListener("click", () => navigateBack());

/* Collapsible sidebar */
const sidebarCollapseQuery = window.matchMedia("(max-width: 959px)");

function isSidebarCollapsed() {
  return document.body.classList.contains("sidebar-collapsed");
}

function isSidebarOverlayOpen() {
  return document.body.classList.contains("sidebar-open");
}

function setSidebarOpen(open, { restoreFocus = true } = {}) {
  const collapsed = isSidebarCollapsed();
  const nextOpen = Boolean(open) && collapsed;
  const wasOpen = isSidebarOverlayOpen();
  const sidebar = $("sidebar");
  document.body.classList.toggle("sidebar-open", nextOpen);
  $("sidebarOpenBtn").setAttribute("aria-expanded", String(nextOpen));
  $("sidebarCloseBtn").tabIndex = nextOpen ? 0 : -1;
  sidebar.inert = collapsed && !nextOpen;
  if (nextOpen && !wasOpen) {
    (sidebar.querySelector(".sidebar-item.active") || $("sidebarCloseBtn")).focus({ preventScroll: true });
  } else if (!nextOpen && wasOpen && restoreFocus && (!document.activeElement || document.activeElement === document.body || sidebar.contains(document.activeElement))) {
    $("sidebarOpenBtn").focus({ preventScroll: true });
  }
}

function applySidebarCollapse() {
  document.body.classList.toggle("sidebar-collapsed", sidebarCollapseQuery.matches);
  setSidebarOpen(false, { restoreFocus: false });
}

function focusSearch() {
  if (isSidebarCollapsed()) setSidebarOpen(true);
  $("searchInput").focus();
  $("searchInput").select();
}

document.body.classList.add("sidebar-instant");
applySidebarCollapse();
requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove("sidebar-instant")));
sidebarCollapseQuery.addEventListener("change", applySidebarCollapse);
$("sidebarOpenBtn").addEventListener("click", () => setSidebarOpen(true));
$("sidebarCloseBtn").addEventListener("click", () => setSidebarOpen(false));
$("sidebarScrim").addEventListener("click", () => setSidebarOpen(false));
$("railBackBtn").addEventListener("click", () => navigateBack());
lumex.onNavigateBack?.(() => navigateBack("app-command"));
document.addEventListener("auxclick", (event) => {
  if (event.button !== 3) return;
  event.preventDefault();
  navigateBack("mouse");
});

/* Two-finger touchpad swipe right = Back. Touchpads report it as horizontal wheel
   deltas (negative deltaX) on both Windows and macOS. */
const SWIPE_BACK_DISTANCE = 150;
let swipeGesture = null;

/** A swipe that starts over a sideways-scrolling row only scrolls it, even once the row is at its start. */
function scrollsSideways(target) {
  for (let el = target instanceof Element ? target : null; el && el !== document.body; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

document.addEventListener("wheel", (event) => {
  // Ctrl is a pinch-zoom; Shift turns a mouse wheel horizontal.
  if (event.ctrlKey || event.shiftKey) return;
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerWidth : 1;
  if (!swipeGesture) {
    swipeGesture = {
      eligible: hasBackTarget() && !scrollsSideways(event.target),
      dx: 0, dy: 0, done: false, timer: 0,
    };
  }
  const gesture = swipeGesture;
  // A pause ends the gesture, including any momentum that follows the fingers lifting.
  clearTimeout(gesture.timer);
  gesture.timer = setTimeout(() => { if (swipeGesture === gesture) swipeGesture = null; }, 220);
  gesture.dx += event.deltaX * scale;
  gesture.dy += Math.abs(event.deltaY * scale);
  if (!gesture.eligible || gesture.done) return;
  if (-gesture.dx >= SWIPE_BACK_DISTANCE && -gesture.dx > gesture.dy * 2) {
    gesture.done = true;
    navigateBack("swipe");
  }
}, { passive: true });
/* Movie page clicks, the card menu and movie actions (app/movie-actions.js) */
const movieActions = window.LumexMovieActions.init({
  $, lumex, ICONS, LumexShows, mainPane, lastOpeningBackdropByPath,
  escapeHtml, formatResumeClock, resumePosition,
  currentMovie, isContinueWatchingItem, isLocalMovie, isMovieMissing, isRemoteMovie, markImageLoaded, movieOptionGroups, navigateBack, openCleanConfirmModal, openFolderPicker,
  playEnter, pollMeta, removeFromCache, renderBadges, renderMovies, scrollRowStrip, searchLibraryFor,
  showToast, showUndoToast, toggleArchiveMovie, validateLibrarySelection,
  get allMovies() { return allMovies; },
  get moviePage() { return moviePage; },
  set selectedIdx(value) { selectedIdx = value; },
  // Some of these initialize further down in app.js; read when an action runs.
  get cancelHoverPrefetch() { return cancelHoverPrefetch; },
  get copyUrl() { return copyUrl; },
  get downloadMovie() { return downloadMovie; },
  get editModal() { return editModal; },
  get focusLivePlayback() { return focusLivePlayback; },
  get moviePageMovie() { return moviePageMovie; },
  get openDeleteModal() { return openDeleteModal; },
  get openDiscoverMoviePage() { return openDiscoverMoviePage; },
  get openEditModal() { return openEditModal; },
  get openMovieOnIndex() { return openMovieOnIndex; },
  get openMoviePage() { return openMoviePage; },
  get playMovie() { return playMovie; },
  get playback() { return playback; },
  get prewarmStreamFor() { return prewarmStreamFor; },
  get refreshPlayback() { return refreshPlayback; },
  get renderMoviePage() { return renderMoviePage; },
  get runSidebarJobAction() { return runSidebarJobAction; },
  get scheduleHoverPrefetch() { return scheduleHoverPrefetch; },
  get setAddMode() { return setAddMode; },
  get setAddMovieDialog() { return setAddMovieDialog; },
  get shareMovieToTv() { return shareMovieToTv; },
  get showBackdrop() { return showBackdrop; },
  get skipMarkersEditor() { return skipMarkersEditor; },
  get transfers() { return transfers; },
});
const { closeMovieContextMenu, closeMoviePageOptions, reprobeMovie, runMovieAction } = movieActions;

function renderMovieCard(m, idx, opts = {}) {
  // Landscape episode cards show the show's art and name; the episode is on its own line.
  const title = opts.landscape && LumexShows.isEpisode(m) ? m.episode.show : m.originalTitle || m._parsed.title;
  const isSelected = selectedIdx === idx;
  const posterUrl = safeImageUrl(m.poster);
  const posterHtml = posterUrl
    ? `<img class="poster-img${imageLoadedClass(posterUrl)}" src="${escapeHtml(posterUrl)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
       <div class="poster-fallback" style="display:none;">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(title)}</span></div>`
    : (m.posterPending
      ? ""
      : `<div class="poster-fallback">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(title)}</span></div>`);

  if (opts.landscape) {
    const art = cardArtFor(m);
    const resume = resumePosition(m.progress);
    const total = Number(m.meta?.duration) || Number(m.progress?.durationSec) || 0;
    const progress = resume && total > resume ? resume / total : 0;
    const timeLeft = progress ? `${formatDuration(Math.max(60, total - resume))} left` : "";
    return `
    <div class="movie-card is-landscape ${isSelected ? "selected" : ""}" data-idx="${idx}" tabindex="0" aria-haspopup="menu">
      <div class="card-poster card-art${art.status === "pending" ? " is-loading" : ""}">
        <div class="card-art-media">${renderCardArtMedia(m, art)}</div>
        <div class="card-art-overlay">
          <div class="card-art-title">${renderCardArtTitle(art, title)}</div>
          ${LumexShows.landscapeMetaHtml(m)}
          ${timeLeft ? `<div class="card-art-row"><span class="card-art-meta">${escapeHtml(timeLeft)}</span></div>` : ""}
          ${progress ? `<div class="card-art-progress" role="progressbar" aria-label="Watched" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress * 100)}"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        </div>
        <div class="card-badges">${renderCardPills(m)}</div>
        <div class="poster-launch-spinner" aria-label="Opening movie" role="status"></div>
      </div>
    </div>`;
  }

  // Poster cards are art only: the poster carries the title, the movie page carries the details,
  // and a thin bar along the bottom edge marks a movie that is partly watched.
  const resume = resumePosition(m.progress);
  const total = Number(m.meta?.duration) || Number(m.progress?.durationSec) || 0;
  const progress = resume && total > resume ? resume / total : 0;

  return `
    <div class="movie-card ${isSelected ? "selected" : ""}" data-idx="${idx}" tabindex="0" aria-haspopup="menu">
      <div class="card-poster ${!posterUrl && m.posterPending ? "is-loading" : ""}${progress ? " has-progress" : ""}">
        ${posterHtml}
        ${!posterUrl && m.posterPending ? `<span class="sr-only">${escapeHtml(title)}</span>` : ""}
        <div class="card-badges">${renderCardPills(m)}</div>
        ${progress ? `<div class="card-poster-progress" role="progressbar" aria-label="Watched" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress * 100)}"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        <div class="poster-launch-spinner" aria-label="Opening movie" role="status"></div>
      </div>
    </div>`;
}

/** Pages a shelf strip by most of its visible width; shared by Home rows and the movie page's More like this. */
function scrollRowStrip(scrollBtn) {
  const strip = scrollBtn.closest(".home-row, .movie-page-similar")?.querySelector(".home-row-strip");
  if (!strip) return;
  const delta = Math.max(240, Math.round(strip.clientWidth * 0.8));
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  strip.scrollBy({ left: scrollBtn.dataset.rowScroll === "next" ? delta : -delta, behavior: reducedMotion ? "auto" : "smooth" });
}

function syncHomeRowScrollButtons() {
  // Measure every shelf before changing any: a write between reads lays out the whole page again.
  const rows = [];
  document.querySelectorAll("#movieList .home-row, #moviePageContent .movie-page-similar").forEach((section) => {
    const strip = section.querySelector(".home-row-strip");
    const nav = section.querySelector(".home-row-nav");
    if (!strip || !nav) return;
    rows.push({ nav, maxScroll: Math.max(0, strip.scrollWidth - strip.clientWidth), scrollLeft: strip.scrollLeft });
  });
  rows.forEach(({ nav, maxScroll, scrollLeft }) => {
    const hasOverflow = maxScroll > 2;
    nav.hidden = !hasOverflow;
    if (!hasOverflow) return;
    const prevBtn = nav.querySelector('[data-row-scroll="prev"]');
    const nextBtn = nav.querySelector('[data-row-scroll="next"]');
    if (prevBtn) prevBtn.disabled = scrollLeft <= 1;
    if (nextBtn) nextBtn.disabled = scrollLeft >= maxScroll - 1;
  });
}

window.addEventListener("resize", syncHomeRowScrollButtons);

/** Keeps the scroll buttons of freshly rendered shelves in step with their position. */
function wireRowStrips(list) {
  list.querySelectorAll(".home-row-strip").forEach((strip) => {
    strip.addEventListener("scroll", syncHomeRowScrollButtons, { passive: true });
  });
  queueMicrotask(syncHomeRowScrollButtons);
}

/* Home shelf card art (app/card-art.js) */
const { cardArtFor, renderCardArtMedia, renderCardArtTitle, handleCardArtImageError } = window.LumexCardArt.init({
  $, lumex, ICONS, LumexShows, escapeHtml, imageLoadedClass, safeImageUrl,
});

/** A Home shelf as a library unit (see commitLibraryList). */
function renderHomeRow(id, title, movies, rendered) {
  const cards = movies.map((m) => {
    const idx = rendered.length;
    rendered.push(m);
    return renderMovieCard(m, idx, { landscape: true });
  });
  return libraryUnit(`
    <section class="home-row" data-home-row="${id}" aria-labelledby="homeRowTitle-${id}">
      <div class="home-section-head">
        <h2 class="home-row-title" id="homeRowTitle-${id}">${escapeHtml(title)}</h2>
        <div class="home-row-nav" hidden>
          <button class="home-row-scroll-btn" type="button" data-row-scroll="prev" aria-label="Scroll ${escapeHtml(title)} left" title="Scroll left">${ICONS.chevronLeft}</button>
          <button class="home-row-scroll-btn" type="button" data-row-scroll="next" aria-label="Scroll ${escapeHtml(title)} right" title="Scroll right">${ICONS.chevronRight}</button>
        </div>
      </div>
      <div class="home-row-strip is-landscape">`, cards, `</div>
    </section>`);
}

let renderedLibraryViewKey = null;
/** What commitLibraryList last wrote into #movieList; null when anything else wrote it. */
let libraryCommit = null;

/** Fades the list in when the user switches what it shows (view, folder, search, filter, sort), not on polls. */
function animateLibraryViewChange() {
  const key = JSON.stringify([
    activeFolder, activeFilter, Boolean($("searchInput").value.trim()),
    $("homeFilterSelect")?.value, $("sortSelect")?.value,
  ]);
  if (key === renderedLibraryViewKey) return;
  renderedLibraryViewKey = key;
  libraryCommit = null;
  const container = document.querySelector(".main-pane > .container");
  if (moviePage || container?.classList.contains("view-return")) return;
  playEnter($("movieList"));
}

/*
 * Incremental library commits. Background renders (a progress save, a player opening or closing, a
 * cloud exchange, Home's hourly refresh) used to replace every shelf and the whole poster grid, so
 * each one re-created, re-decoded and re-rastered every poster. On Windows that landed as a
 * multi-second CPU/GPU burst behind the translucent window right after the player closed. When the
 * same view renders the same sections with the same card counts, only the sections and cards whose
 * markup changed are swapped; card indices (data-idx) stay valid because each slot keeps its index.
 * Anything else (another view, a different layout of sections) is a full innerHTML write as before.
 */
/** `shell` is the unit's markup without its cards; image load state is not part of the comparison. */
function libraryUnit(before, cards, after = "") {
  return { html: before + cards.join("") + after, shell: before + "\u0000" + after, cards };
}

const commitMarkup = (html) => html.replace(/ is-loaded\b/g, "");

function parseLibraryElement(html) {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content?.firstElementChild || null;
}

/** Cards in a unit's element, in render order. */
function libraryUnitCards(el, grid) {
  return grid ? [...el.children] : [...el.querySelectorAll(".movie-card[data-idx]")];
}

function canPatchLibrary(list, prev, units, mode) {
  if (!prev || prev.mode !== mode || prev.viewKey !== renderedLibraryViewKey || prev.units.length !== units.length) return false;
  if (typeof document.createElement !== "function" || !list.children || typeof list.querySelectorAll !== "function") return false;
  if (!("content" in document.createElement("template"))) return false;
  const grid = mode === "grid";
  if (!grid && list.children.length !== units.length) return false;
  return units.every((unit, i) => {
    const old = prev.units[i];
    if (old.cards.length !== unit.cards.length) return false;
    if (grid) return old.shell === unit.shell && list.children.length === unit.cards.length;
    const el = list.children[i];
    // A changed shell replaces the whole section, so its cards need no checking.
    return old.shell !== unit.shell || libraryUnitCards(el, false).length === unit.cards.length;
  });
}

/** Writes the library list, replacing only what changed since the last commit of the same view. */
function commitLibraryList(list, units, mode) {
  const prev = libraryCommit;
  libraryCommit = null;
  const next = { mode, viewKey: renderedLibraryViewKey, units: units.map((unit) => ({
    shell: commitMarkup(unit.shell), cards: unit.cards.map(commitMarkup),
  })) };
  if (!canPatchLibrary(list, prev, next.units, mode)) {
    list.innerHTML = units.map((unit) => unit.html).join("");
    libraryCommit = next;
    return;
  }
  const grid = mode === "grid";
  let patched = true;
  next.units.forEach((unit, i) => {
    if (!patched) return;
    const old = prev.units[i];
    let el = grid ? list : list.children[i];
    if (unit.shell !== old.shell) {
      const fresh = parseLibraryElement(units[i].html);
      if (!fresh) { patched = false; return; }
      el.replaceWith(fresh);
      return;
    }
    let cardEls = null;
    unit.cards.forEach((card, j) => {
      if (!patched || card === old.cards[j]) return;
      cardEls ||= libraryUnitCards(el, grid);
      const fresh = parseLibraryElement(units[i].cards[j]);
      if (!fresh || !cardEls[j]) { patched = false; return; }
      cardEls[j].replaceWith(fresh);
      // A new first card (e.g. the movie just played moving to the front) shows the row from its start.
      if (j === 0 && !grid) {
        const strip = fresh.closest(".home-row-strip");
        if (strip) strip.scrollLeft = 0;
      }
    });
  });
  if (!patched) list.innerHTML = units.map((unit) => unit.html).join("");
  libraryCommit = next;
}

/*
 * Background updates (progress saves, players opening or closing, cloud exchanges) render once per
 * frame however many arrive together, and not at all while the window is hidden or occluded: the
 * frame callback runs as soon as the window is visible again. User actions keep calling renderMovies.
 */
let libraryRenderFrame = 0;
let libraryRenderFrameIsTimer = false;
let libraryRenderKeepsMenu = true;
function scheduleRenderMovies(opts = {}) {
  libraryRenderKeepsMenu &&= Boolean(opts.keepContextMenu);
  if (libraryRenderFrame) return;
  const run = () => {
    libraryRenderFrame = 0;
    const keepContextMenu = libraryRenderKeepsMenu;
    libraryRenderKeepsMenu = true;
    renderMovies({ keepContextMenu });
  };
  libraryRenderFrameIsTimer = typeof requestAnimationFrame !== "function";
  libraryRenderFrame = libraryRenderFrameIsTimer ? setTimeout(run, 16) : requestAnimationFrame(run);
}

function cancelScheduledRenderMovies() {
  if (!libraryRenderFrame) return;
  if (libraryRenderFrameIsTimer) clearTimeout(libraryRenderFrame);
  else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(libraryRenderFrame);
  libraryRenderFrame = 0;
  libraryRenderKeepsMenu = true;
}

/* Remote host connection: header chip, banner and the disconnected library */
function remoteHostView() {
  return describeRemoteHost(remoteHostState, { hasMovies: allMovies.length > 0 });
}

function renderRemoteHostStatus() {
  const view = remoteHostView();
  const down = isRemoteHostDown(remoteHostState);
  document.body.classList.toggle("remote-host-down", down);
  const chip = $("remoteHostChip");
  chip.hidden = !view;
  if (view) {
    chip.title = view.chip.title;
    chip.setAttribute("aria-label", `${view.settings.title}. Open Remote host settings`);
    $("remoteHostChipText").textContent = view.chip.text;
    const tone = { ok: " is-ok", warn: " is-warn", error: " is-error" }[view.chip.tone] || "";
    $("remoteHostChipDot").className = `remote-host-dot${tone}`;
  }
  const banner = $("remoteHostBanner");
  const text = view?.banner || "";
  if ($("remoteHostBannerText").textContent !== text) $("remoteHostBannerText").textContent = text;
  banner.classList.toggle("is-neutral", !down);
  banner.hidden = !text;
  const button = $("remoteHostBannerBtn");
  button.hidden = !view?.action;
  button.disabled = remoteHostRetrying;
  button.textContent = view?.action === "sign-in" ? "Sign in" : remoteHostRetrying ? "Retrying…" : "Retry now";
}

const hostAddress = (state) => (state?.enabled ? state.url : "");

/** Lumex chose another computer by itself: show its movies once they are there. */
function followRemoteHost() {
  const state = remoteHostState;
  if (!state?.auto?.enabled || libraryLoads || libraryHost === null || libraryHost === hostAddress(state)) return false;
  if (state.enabled && state.status !== "connected") return false;
  void loadLibrary(false, { keepContextMenu: true }).then((loaded) => {
    if (loaded) showToast(state.enabled ? `Now streaming from ${state.hostLabel}` : "Now using this computer's library", "ok");
  });
  return true;
}

function applyRemoteHostState(state, fromLibrary = false) {
  const previous = remoteHostState;
  remoteHostState = state || null;
  renderRemoteHostStatus();
  renderFooterStatus();
  addMovie?.syncRemoteHostOption();
  if (fromLibrary || followRemoteHost()) return;
  if (isRemoteHostDown(previous) && state?.status === "connected" && previous.url === state.url) {
    void loadLibrary(false, { keepContextMenu: true }).then(() => showToast(`Reconnected to ${state.hostLabel}`, "ok"));
  } else if (!allMovies.length && !libraryLoads) {
    renderMovies({ keepContextMenu: true });
  }
}

/** The library while it has nothing to show because of the host. Returns false when that is not the case. */
function renderRemoteHostEmpty(list) {
  const view = remoteHostView();
  const connecting = remoteHostState?.status === "connecting" && !allMovies.length;
  if (!view?.empty && !connecting) return false;
  libraryCommit = null;
  window._renderedMovies = [];
  renderMoviePage();
  if (connecting) {
    renderSkeleton();
    return true;
  }
  $("statsBar").textContent = "Not connected";
  dockLibraryControlsToTop();
  $("topControlsStrip").hidden = true;
  list.classList.remove("is-home", "is-show-page", "is-continue-page");
  const main = view.action === "sign-in" ? "" : `<button class="btn btn-primary" type="button" data-action="remote-host-retry"${remoteHostRetrying ? " disabled" : ""}>${remoteHostRetrying ? "Retrying…" : "Retry"}</button>`;
  const html = `<div class="empty"><div class="empty-icon">${ICONS.film}</div><strong>${escapeHtml(view.empty.title)}</strong><span>${escapeHtml(view.empty.text)}</span>
    <div class="remote-host-empty-actions">${main}<button class="btn${main ? "" : " btn-primary"}" type="button" data-action="remote-host-settings">${main ? "Open settings" : "Sign in"}</button></div></div>`;
  setHtmlIfChanged(list, html);
  return true;
}

function openRemoteHostSettings() {
  $("settingsBtn")?.click();
  setTimeout(() => $("settingsTabRemoteHost")?.click(), 0);
}

async function retryRemoteHost() {
  if (remoteHostRetrying) return;
  remoteHostRetrying = true;
  const refresh = () => {
    renderRemoteHostStatus();
    if (!allMovies.length && !libraryLoads) renderMovies({ keepContextMenu: true });
  };
  refresh();
  // Success and failure both arrive as state events.
  try { await lumex.testRemoteHost(); } catch { /* the banner still tells */ }
  remoteHostRetrying = false;
  refresh();
}

$("remoteHostChip").addEventListener("click", openRemoteHostSettings);
$("remoteHostBannerBtn").addEventListener("click", () => {
  if (remoteHostView()?.action === "sign-in") openRemoteHostSettings();
  else void retryRemoteHost();
});
lumex.onRemoteHostState?.((state) => applyRemoteHostState(state));

function renderMovies(opts = {}) {
  cancelScheduledRenderMovies();
  const keepContextMenu = Boolean((opts.keepContextMenu || movieActions.holdContextMenu) && movieActions.movieContextMenu);
  if (!keepContextMenu) closeMovieContextMenu();
  if (customSelect.openCustomSelect && $("libraryControls")?.contains?.(customSelect.openCustomSelect.trigger)) {
    closeCustomSelect(false);
  }
  const focusedControlId = document.activeElement?.id;
  const restoreControlFocus = focusedControlId === "sortSelect"
    || focusedControlId === "homeFilterSelect"
    || focusedControlId === "sortSelectTrigger"
    || focusedControlId === "homeFilterTrigger";
  dockLibraryControlsToTop();
  animateLibraryViewChange();
  syncDiscoverVisibility();
  // Progress and override edits change movies in place; regroup shows on every render.
  LumexShows.invalidate();
  playback.syncShowPrefetch(!activeFolder && !isLibrarySearch() ? LumexShows.pageEpisode(activeFilter) : null);

  const now = Date.now();
  renderFolders(now);
  queueMicrotask(updatePlaybackIndicators);
  const list = $("movieList");
  const topStrip = $("topControlsStrip");
  const libraryControls = $("libraryControls");
  const filterWrap = $("homeFilterWrap");
  const hasSearch = Boolean($("searchInput").value.trim());
  // Library stats and cloud activity belong to the Home page only; other pages show their title there.
  document.body.classList.toggle("library-home", !activeFolder && activeFilter === "all");
  $("pageTitle").textContent = libraryPageTitle();
  if (!activeFolder && !hasSearch && window.LumexDiscoverWatchlist?.isCustomView(activeFilter)) {
    libraryCommit = null;
    window._renderedMovies = [];
    renderMoviePage();
    updateStatsBar(allMovies.filter((m) => !m.archived).length);
    window.LumexDiscoverWatchlist.renderView(activeFilter);
    return;
  }
  window.LumexDiscoverWatchlist?.renderView(null);
  if (renderRemoteHostEmpty(list)) return;
  const isHome = !activeFolder && activeFilter === "all" && !hasSearch;

  if (!activeFolder && LumexShows.isShowView(activeFilter) && !isLibrarySearch()) {
    libraryCommit = null;
    const isShowPage = activeFilter !== LumexShows.SHOW_FILTER;
    if (isShowPage) topStrip.hidden = true;
    else dockLibraryControlsToHeader();
    filterWrap.hidden = true;
    list.classList.toggle("is-show-page", isShowPage);
    LumexShows.render(list);
    if (isShowPage) wireRowStrips(list);
    renderMoviePage();
    if (selectedIdx >= (window._renderedMovies || []).length) selectedIdx = -1;
    if (restoreControlFocus && !isShowPage) $(focusedControlId)?.focus({ preventScroll: true });
    return;
  }
  list.classList.remove("is-show-page");

  if (isHome) {
    const activeAll = allMovies.filter((m) => !m.archived);
    if (activeAll.length > 0) {
      const livePaths = new Set(playback.activePlayback.map((session) => session.path));
      // The movie in the player leads the shelf; the rest follow the last time they played.
      // One entry per show (its resumable episode) alongside movies with a resume point.
      const continueMovies = LumexShows.continueWatching(activeAll)
        .sort((a, b) => (livePaths.has(b.path) - livePaths.has(a.path))
          || (b._continueAt || "").localeCompare(a._continueAt || ""));
      const favoriteMovies = activeAll
        .filter((m) => m.favorite && !LumexShows.isEpisode(m))
        .sort((a, b) => titleCollator.compare(a.originalTitle || a._parsed.title, b.originalTitle || b._parsed.title));
      // The watchlist in the order set on its page; movies you don't have open their TMDB page.
      const activeByPath = new Map(activeAll.map((m) => [m.path, m]));
      const watchlistMovies = (window.LumexDiscoverWatchlist?.getWatchlistHomeEntries?.() || [])
        .map((entry) => (entry.path ? activeByPath.get(entry.path) : discoverMovieFor(entry.discover)))
        .filter((m, i, all) => m && !LumexShows.isEpisode(m) && all.indexOf(m) === i);
      const allFiltered = getFilteredMovies(now);
      const rendered = [];
      const sections = [];

      if (continueMovies.length > 0) {
        sections.push(renderHomeRow("continue", "Continue Watching", continueMovies, rendered));
      }
      if (favoriteMovies.length > 0) {
        sections.push(renderHomeRow("favorites", "Favorites", favoriteMovies, rendered));
      }
      if (watchlistMovies.length > 0) {
        sections.push(renderHomeRow("watchlist", "Watchlist", watchlistMovies, rendered));
      }
      const showsRow = LumexShows.homeRowHtml();
      if (showsRow) sections.push(libraryUnit(showsRow, []));
      const onlyShows = showsRow && allFiltered.length === 0 && !activeAll.some((m) => !LumexShows.isEpisode(m));
      // Generated shelves (home-shelves.js): memoized, and never repeating Continue Watching or Favorites.
      // Their row ids are prefixed so none can match "continue", whose cards resume on click.
      for (const shelf of window.LumexHomeShelves?.compute(activeAll, [...continueMovies, ...favoriteMovies]) || []) {
        sections.push(renderHomeRow(`shelf-${shelf.id}`, shelf.title, shelf.items, rendered));
      }

      const allCards = allFiltered.map((m) => {
        const idx = rendered.length;
        rendered.push(m);
        return renderMovieCard(m, idx);
      });
      const allEmptyHtml = allFiltered.length > 0 ? "" : `<div class="empty">
            <div class="empty-icon">${ICONS.film}</div>
            <strong>No matching movies</strong>
            <span>Try changing the filter.</span>
            <div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-action="clear-filter">Clear filter</button></div>
          </div>`;

      if (!onlyShows) sections.push(libraryUnit(`
        <section class="home-section" data-home-row="all" aria-labelledby="homeRowTitle-all">
          <div class="home-section-head">
            <h2 class="home-row-title" id="homeRowTitle-all">All Movies</h2>
            <div class="home-section-controls" id="allMoviesControlsSlot"></div>
          </div>
          <div class="home-grid">${allEmptyHtml}`, allCards, `</div>
        </section>`));

      window._renderedMovies = rendered;
      renderMoviePage();
      updateStatsBar(allFiltered.length);
      if (selectedIdx >= rendered.length) selectedIdx = rendered.length - 1;

      list.classList.add("is-home");
      commitLibraryList(list, sections, "home");
      topStrip.hidden = true;
      filterWrap.hidden = false;
      const controlsSlot = $("allMoviesControlsSlot");
      if (controlsSlot && libraryControls) controlsSlot.appendChild(libraryControls);
      if (restoreControlFocus) $(focusedControlId)?.focus({ preventScroll: true });

      wireRowStrips(list);

      if (keepContextMenu) {
        movieActions.movieContextTarget = selectedIdx >= 0
          ? list.querySelector(`.movie-card[data-idx="${selectedIdx}"]`)
          : null;
        if (movieActions.movieContextTarget) movieActions.movieContextTarget.classList.add("selected");
      }
      return;
    }
  }

  list.classList.remove("is-home");
  // Folder / franchise page: quiet hero with backdrop, overview, standard release order, and greyed-out missing parts.
  if (activeFolder && !hasSearch) {
    const folder = movieFolders[activeFolder];
    const collection = ensureFolderCollection(activeFolder);
    const parts = collection?.parts || [];
    const filtered = getFilteredMovies(now);
    const matchedPartIndices = new Set();
    const cards = [];

    const ownedWithOrder = filtered.map((m, idx) => {
      const partIdx = findCollectionPartIndex(m, parts);
      if (partIdx !== -1) matchedPartIndices.add(partIdx);
      return {
        sortKey: partIdx !== -1 ? partIdx : parts.length + idx,
        html: renderMovieCard(m, idx),
      };
    });
    const missingCards = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (matchedPartIndices.has(i)) continue;
      missingCards.push({ sortKey: i, html: folderMissingCardHtml(parts[i]) });
    }
    const orderedCards = [...ownedWithOrder, ...missingCards]
      .sort((a, b) => a.sortKey - b.sortKey)
      .map((entry) => entry.html);

    window._renderedMovies = filtered;
    renderMoviePage();
    updateStatsBar(filtered.length);
    if (selectedIdx >= filtered.length) selectedIdx = filtered.length - 1;

    topStrip.hidden = true;
    filterWrap.hidden = true;
    list.classList.add("is-show-page");

    const backdrop = safeImageUrl(
      collection?.backdropUrl
      || filtered.find((m) => m.backdropUrl)?.backdropUrl
      || "",
    );
    const years = [
      ...filtered.map((m) => Number(m._parsed?.year)).filter(Boolean),
      ...parts.map((p) => Number(p.year)).filter(Boolean),
    ].sort((a, b) => a - b);
    const span = years.length >= 2 && years[0] !== years[years.length - 1]
      ? `${years[0]}–${years[years.length - 1]}`
      : years[0] ? String(years[0]) : "";
    const countText = parts.length > filtered.length
      ? `${filtered.length} of ${parts.length} movies`
      : `${filtered.length} ${filtered.length === 1 ? "movie" : "movies"}`;
    const facts = [countText, span].filter(Boolean).join(" · ");
    const overview = collection?.overview || "";
    const folderTitle = folder?.name || collection?.name || "Folder";

    const actionsHtml = `
      <button class="folder-hero-action" type="button" data-folder-action="add-movies">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>
        <span>Add / remove</span>
      </button>
      <button class="folder-hero-action" type="button" data-folder-action="set-show" title="Treat this folder's files as episodes of one TV show">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="14" x="2" y="6" rx="2"/><path d="m8 2 4 4 4-4"/></svg>
        <span>Set as TV show</span>
      </button>
      <button class="folder-hero-action" type="button" data-folder-action="rename">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
        <span>Rename</span>
      </button>
      <button class="folder-hero-action is-danger" type="button" data-folder-action="delete">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
        <span>Delete</span>
      </button>`;

    const bodyHtml = orderedCards.length
      ? `<div class="home-grid folder-grid">${orderedCards.join("")}</div>`
      : `<div class="empty"><div class="empty-icon">${ICONS.film}</div><strong>This folder is empty</strong><span>Use Add / remove above to choose movies from your library.</span></div>`;

    const markup = `
      <section class="show-page folder-page" aria-labelledby="folderPageTitle">
        <div class="show-hero${backdrop ? "" : " is-plain"}">
          ${backdrop ? `<div class="show-hero-art" aria-hidden="true"><img class="${imageLoadedClass(backdrop).trim()}" src="${escapeHtml(backdrop)}" alt="" decoding="async" referrerpolicy="no-referrer" /></div>` : ""}
          <div class="show-hero-info">
            <h2 class="show-title" id="folderPageTitle" tabindex="-1">${escapeHtml(folderTitle)}</h2>
            ${facts ? `<p class="movie-page-facts">${escapeHtml(facts)}</p>` : ""}
            ${overview ? `<p class="show-overview">${escapeHtml(overview)}</p>` : ""}
            <div class="folder-hero-actions">${actionsHtml}</div>
          </div>
        </div>
        ${bodyHtml}
      </section>`;

    libraryCommit = null;
    setHtmlIfChanged(list, markup);
    return;
  }

  // The Continue Watching page uses the same landscape cards as the Home shelf.
  const isContinuePage = !activeFolder && activeFilter === "continue";
  list.classList.toggle("is-continue-page", isContinuePage);
  dockLibraryControlsToHeader();
  filterWrap.hidden = !(activeFolder || activeFilter === "all");
  if (restoreControlFocus) $(focusedControlId)?.focus({ preventScroll: true });

  const filtered = getFilteredMovies(now);
  const showCards = matchingShows().map((show) => LumexShows.showCardHtml(show));
  window._renderedMovies = filtered;
  renderMoviePage();
  updateStatsBar(filtered.length + showCards.length);

  if (selectedIdx >= filtered.length) selectedIdx = filtered.length - 1;

  if (!filtered.length && !showCards.length) {
    libraryCommit = null;
    if (keepContextMenu) movieActions.movieContextTarget = null;
    if (activeFilter === "favorites" && !hasSearch) {
      list.innerHTML = `<div class="empty"><div class="empty-icon">${ICONS.star}</div><strong>No favorites yet</strong><span>Open a movie and choose Add to Favorites.</span></div>`;
      return;
    }
    const hasHomeFilter = activeFilter === "all" && ($("homeFilterSelect")?.value || "all") !== "all";
    const isFiltered = hasSearch || activeFilter !== "all" || hasHomeFilter;
    // A plain search that misses is an answer ("you don't have it"), not a filter problem:
    // one quiet line, with the "Not in your library" row right below it.
    if (isLibrarySearch() && !hasHomeFilter) {
      const missed = { all: "Nothing in your library matches", movies: "No movies in your library match", shows: "No shows in your library match" }[getSearchType()];
      list.innerHTML = `<p class="search-no-match">${missed} "${escapeHtml($("searchInput").value.trim())}"</p>`;
      return;
    }
    const clearLabel = hasSearch && (hasHomeFilter || activeFilter !== "all") ? "Clear filters" : "Clear filter";
    const scoped = folderMovies();
    const archivedCount = scoped.filter((m) => m.archived).length;
    const allArchived = !isFiltered && scoped.length > 0 && archivedCount === scoped.length;
    const emptyFolder = activeFolder && !scoped.length;
    const needsFirstSync = !isFiltered && !allArchived && !lastSyncedAt && !seededFromMeta;
    list.innerHTML = `
      <div class="empty">
        <div class="empty-icon">${allArchived ? ICONS.archive : ICONS.film}</div>
        <strong>${emptyFolder ? "This folder is empty" : isFiltered ? "No matching movies" : (allArchived ? "All movies are archived" : (needsFirstSync ? "Local cache is empty" : "Your encrypted library is empty"))}</strong>
        <span>${isFiltered
          ? "Try clearing your search or switching filters."
          : emptyFolder ? "Use Add / remove movies above to choose movies from your library."
          : (allArchived
            ? "Switch to Archived to view or restore them to your library."
            : (needsFirstSync
              ? "Add local movies with Add → Keep Local, or sync your encrypted cloud library."
              : "Click Add above or drop video files onto this window to keep them local."))}</span>
        ${isFiltered ? `<div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-action="clear-filter">${clearLabel}</button></div>` : ""}
        ${allArchived ? `<div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-action="view-archived">View Archived (${archivedCount})</button></div>` : ""}
        ${!isFiltered && !allArchived && !emptyFolder ? `<div style="margin-top:14px; display:flex; gap:8px; justify-content:center;">
          <button class="btn btn-primary" type="button" data-action="add-movie">Add movie</button>
          ${needsFirstSync && !activeFolder ? `<button class="btn" type="button" data-action="sync-now">Sync from Cloud</button>` : ""}
        </div>` : ""}
      </div>`;
    return;
  }

  commitLibraryList(list, [libraryUnit("", [...showCards, ...filtered.map((m, idx) => renderMovieCard(m, idx, { landscape: isContinuePage }))])], "grid");
  if (keepContextMenu) {
    movieActions.movieContextTarget = selectedIdx >= 0
      ? list.querySelector(`.movie-card[data-idx="${selectedIdx}"]`)
      : null;
    if (movieActions.movieContextTarget) movieActions.movieContextTarget.classList.add("selected");
  }
}

/* Custom select menus (app/custom-select.js) */
const customSelect = window.LumexCustomSelect.init({ $ });
const { closeCustomSelect, wireCustomSelect, syncSelectDropdown } = customSelect;

/* Home filter and sort dropdowns */
function syncHomeFilterDropdown() {
  syncSelectDropdown("homeFilterSelect", "homeFilterTrigger", "homeFilterTriggerText", "homeFilterMenu");
  const select = $("homeFilterSelect");
  const chip = $("homeFilterChip");
  if (!select || !chip) return;
  const active = select.value !== "all";
  chip.hidden = !active;
  if (active) $("homeFilterChipText").textContent = select.options?.[select.selectedIndex]?.textContent || select.value;
}

function syncSortDropdown() {
  syncSelectDropdown("sortSelect", "sortSelectTrigger", "sortSelectTriggerText", "sortSelectMenu");
}

/* Add Movie folder pickers (app/folder-pickers.js) */
const folderPickers = window.LumexFolderPickers.init({
  $, lumex,
  acceptFolderResult, closeCustomSelect, isLocalMovie, refreshFolderLibrary, showToast, wireCustomSelect,
  get allMovies() { return allMovies; },
  get movieFolders() { return movieFolders; },
});
const {
  APP_FOLDER_INPUT, ALL_FOLDER_PICKER_IDS, renderDestPickers, selectedAddFolderId, setNewFolderMode, wireDestPicker,
} = folderPickers;
/* Add Movie drawer (app/add-movie.js) */
const addMovie = window.LumexAddMovie.init({
  $, lumex, ICONS, VIDEO_EXT_RE, customSelect, folderPickers,
  basenameFromPath, escapeHtml, humanSize, showToast,
  acceptFolderResult, closeCustomSelect, closeMoviePage, loadLibrary, syncSelectDropdown, wireCustomSelect,
  APP_FOLDER_INPUT, ALL_FOLDER_PICKER_IDS, renderDestPickers, selectedAddFolderId, setNewFolderMode, wireDestPicker,
  // transfers.js is initialized further down, so resolve pollJobs when the drawer calls it.
  pollJobs: () => pollJobs(),
  get activeFolder() { return activeFolder; },
  get movieFolders() { return movieFolders; },
  get remoteName() { return remoteName; },
  get remoteHostState() { return remoteHostState; },
});
const {
  summarizeUrl, setAddMode, setAddMovieDialog, addLocalMovies, addPathsToUploadQueue,
  pickLocalMovies, pickUploadFiles, renderUploadQueue, selectedMovieCopies, startLocalUpload,
} = addMovie;
/* Edit movie dialog (app/edit-modal.js) */
const editModal = window.LumexEditModal.init({
  get moviePageTrail() { return moviePageTrail; },
  get searchOrigin() { return searchOrigin; },
  $, lumex, ICONS,
  canCleanCloudMovie, escapeHtml, humanSize, isLocalMovie, isMovieMissing, parseTitle, renderBadges, resolveDisplay, safeImageUrl,
  showToast, openCleanConfirmModal, pollPosters, renderMovies, reprobeMovie,
  get moviePage() { return moviePage; },
});
const { openEditModal, closeEditModal, updateEditPosterHints } = editModal;

/* Polling: Posters & Metadata */
async function pollPosters() {
  clearTimeout(window._posterPollTimer);
  if (isQuitting) return;
  try {
    const data = await lumex.getPosters();
    const cache = (data && data.posters) || {};
    let changed = false;
    for (const m of allMovies) {
      const hasCustom = m.override && typeof m.override.poster === "string" && m.override.poster.trim();
      if (hasCustom) continue;
      const entry = cache[m.posterKey];
      if (entry) {
        const nextUrl = entry.posterUrl ?? entry.url ?? null;
        if (m.poster !== nextUrl || m.posterPending) {
          m.poster = nextUrl;
          m.posterPending = false;
          if (m === editModal.editingMovie && !editModal.editPosterTouched) updateEditPosterHints();
          changed = true;
        }
      }
    }
    if (changed) {
      renderMovies();
    }
    if (data && data.pending > 0 && !isQuitting) {
      window._posterPollTimer = setTimeout(pollPosters, 1200);
    }
  } catch {}
}

async function pollMeta() {
  clearTimeout(window._metaPollTimer);
  if (isQuitting) return;
  try {
    const data = await lumex.getMeta();
    const cache = (data && data.meta) || {};
    let changed = false;
    const pending = new Set(data.pendingKeys);
    for (const m of new Set([...allMovies, editModal.editingMovie])) {
      if (!m || pending.has(m.cacheKey)) continue;
      const nextMeta = cache[m.cacheKey];
      if (m.probing || (nextMeta && !m.meta)) {
        m.meta = nextMeta || m.meta;
        m.probing = false;
        changed = true;
      }
    }
    if (changed) {
      if (editModal.editingMovie) $("editMovieBadges").innerHTML = renderBadges(editModal.editingMovie);
      validateLibrarySelection();
      renderMovies();
    }
    if (data && data.pending > 0 && !isQuitting) {
      window._metaPollTimer = setTimeout(pollMeta, 1500);
    }
  } catch {
    if (!isQuitting && (editModal.editingMovie?.probing || allMovies.some((movie) => movie.probing))) {
      window._metaPollTimer = setTimeout(pollMeta, 1500);
    }
  }
}

/** Footer status: one short label and a tone dot; engine details live in the tooltip. */
function renderFooterStatus() {
  const sync = footerSync;
  let label = "Cloud sync";
  let tone = "idle";
  let syncDetail = "Sync shared state across devices";
  if (sync) {
    if (!sync.enabled) {
      label = sync.error ? "Sync unavailable" : "Sync off";
      tone = sync.error ? "warn" : "idle";
    } else if (sync.pending) {
      label = `${sync.connected ? "Syncing" : "Offline"} · ${sync.pending} pending`;
      tone = "warn";
    } else {
      label = sync.connected ? "Synced" : "Offline";
      tone = sync.connected ? "ok" : "warn";
    }
    syncDetail = sync.error || (sync.lastSyncAt ? `Last cloud sync: ${formatDate(sync.lastSyncAt)}` : syncDetail);
  }
  if (!hasMpv) {
    label = "mpv not found";
    tone = "error";
  }
  // With a remote host this is still the sync of folders and progress, not where the library comes from.
  if (remoteHostState?.enabled && hasMpv && label !== "Cloud sync") label = `Cloud sync: ${label.toLowerCase()}`;
  const localCount = allMovies.filter(isLocalMovie).length;
  if (localCount) label += ` · ${localCount} local`;
  const streamText = streamRunning && streamBase ? `Streaming on ${streamBase.replace(/^https?:\/\//, "")}` : "Streaming on demand";
  const status = $("cloudSyncStatus");
  $("footerStatusText").textContent = label;
  status.dataset.tone = tone;
  status.title = [syncDetail, streamText, hasMpv ? "mpv ready" : "mpv not found", "Click to sync now"].join("\n");
}

async function refreshCachedSpace(force = false) {
  try {
    const space = await lumex.getSpace(force);
    if (space && space.free != null) {
      driveSpace = space;
      updateStatsBar((window._renderedMovies || []).length);
    }
  } catch {}
}

async function loadLibrary(refresh = false, opts = {}) {
  const refreshBtn = $("refreshBtn");
  refreshBtn.classList.add("spin");
  refreshBtn.disabled = true;
  libraryLoads += 1;
  // A host known to be away answers from memory at once, so its message stays instead of a skeleton flash.
  if (!allMovies.length && !isRemoteHostDown(remoteHostState)) renderSkeleton();
  const previousSyncedAt = lastSyncedAt;

  try {
    const data = refresh ? await lumex.syncDrive() : await lumex.getLibrary();
    if (!data || data.error) throw new Error((data && data.error) || "Failed to load library");

    allMovies = (data.files || []).map((m) => ({
      ...m,
      archived: Boolean(m.archived || (m.override && m.override.archived)),
      favorite: Boolean(m.favorite || (m.override && m.override.favorite)),
      _parsed: resolveDisplay(m),
    }));
    totalBytes = data.totalBytes || 0;
    streamBase = data.streamBase || "";
    streamRunning = Boolean(data.streamRunning);
    lastSyncedAt = data.syncedAt || null;
    seededFromMeta = Boolean(data.seededFromMeta);
    hasMpv = Boolean(data.hasMpv);
    if (data.space && data.space.free != null) {
      driveSpace = data.space;
    }

    remoteName = data.remote || remoteName || "movies-crypt:";
    const remoteHost = data.remoteHost || null;

    const syncNote = lastSyncedAt
      ? `Last synced: ${formatDate(lastSyncedAt)}`
      : (seededFromMeta ? "Seeded from local cache — click Sync to refresh" : "Not synced yet");
    refreshBtn.title = remoteHost?.enabled
      ? `Refresh library from ${remoteHost.hostLabel} • ${syncNote}`
      : `Sync library from cloud storage • ${syncNote}`;
    applyRemoteHostState(remoteHost, true);
    libraryHost = hostAddress(remoteHost);

    validateLibrarySelection();
    renderMovies({ keepContextMenu: Boolean(opts.keepContextMenu) });
    window.LumexDiscoverWatchlist?.onLibraryOrCloudChanged({ reload: true });

    if (!driveSpace && !remoteHost?.enabled) {
      refreshCachedSpace(false);
    }
    if (data.pendingProbes > 0) {
      window._metaPollTimer = setTimeout(pollMeta, 1200);
    }
    if (data.pendingPosters > 0) {
      window._posterPollTimer = setTimeout(pollPosters, 900);
    }
    // The other computer may still be fetching artwork, for example right after it started.
    if (remoteHost?.enabled && !opts.artworkReload && transfers.remoteArtworkMissing()) transfers.followRemoteArtwork();
    if (!remoteHost?.enabled) {
      lumex.prefetchContinueWatching?.().catch(() => {});
    }
    if (refresh) {
      if (remoteHost?.enabled) {
        // The banner covers a host that is away; only a real reload counts as synced.
        if (!remoteHost.connected || lastSyncedAt === previousSyncedAt) return;
        const remoteCount = allMovies.filter((m) => isRemoteMovie(m)).length;
        showToast(`Synced ${remoteCount} ${remoteCount === 1 ? "movie" : "movies"} from ${remoteHost.hostLabel}`, "ok");
      } else {
        const driveCount = allMovies.filter((m) => !isLocalMovie(m)).length;
        showToast(`Synced ${driveCount} ${driveCount === 1 ? "file" : "files"} from cloud storage`, "ok");
      }
    }
    return true;
  } catch (err) {
    libraryHost = hostAddress(remoteHostState); // The Retry button takes it from here.
    libraryCommit = null;
    dockLibraryControlsToTop();
    $("movieList").classList.remove("is-home");
    $("statsBar").textContent = "Failed to load";
    $("movieList").innerHTML = `
      <div class="empty">
        <div class="empty-icon">${ICONS.film}</div>
        <strong>Couldn't load library</strong>
        <span>${escapeHtml(err.message || "Unexpected error")}</span>
        <div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-action="retry-load">Retry</button></div>
      </div>`;
  } finally {
    libraryLoads -= 1;
    refreshBtn.classList.remove("spin");
    refreshBtn.disabled = false;
    followRemoteHost();
  }
}

async function removeFromCache(movie, btnEl) {
  if (!movie) return;
  if (btnEl) btnEl.disabled = true;
  try {
    const data = await lumex.removeFromCache(movie.path);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to remove from cache");
    allMovies = allMovies.filter((m) => m.path !== movie.path);
    totalBytes = allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
    renderFooterStatus();
    validateLibrarySelection();
    renderMovies();
    showToast("Removed from local cache", "ok");
  } catch (err) {
    showToast(err.message || "Failed to remove from cache", "err");
    if (btnEl) btnEl.disabled = false;
  }
}

async function toggleArchiveMovie(movie, btnEl) {
  if (!movie) return;
  const nextArchived = !Boolean(movie.archived);
  const label = movie._parsed ? movie._parsed.title : movie.name;
  const path = movie.path;
  if (btnEl) btnEl.disabled = true;
  if (!await setMovieArchivedState(movie, nextArchived)) {
    if (btnEl) btnEl.disabled = false;
    return;
  }
  showUndoToast(nextArchived ? `Archived "${label}"` : `Restored "${label}" to library`, async () => {
    const current = currentMovie(path);
    if (!current || Boolean(current.archived) !== nextArchived) return;
    if (await setMovieArchivedState(current, !nextArchived)) {
      showToast(nextArchived ? `Restored "${label}" to library` : `Archived "${label}"`, "ok");
    }
  });
}

/** Save the archive flag through the override store (synced via /api/overrides). */
async function setMovieArchivedState(movie, archived) {
  try {
    const data = await lumex.archiveMovie(movie.path, archived);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to update archive state");
    movie.archived = Boolean(data.archived);
    movie.override = data.override || null;
    validateLibrarySelection();
    renderMovies();
    return true;
  } catch (err) {
    showToast(err.message || "Failed to update archive state", "err");
    return false;
  }
}

/* Delete movie dialog (app/delete-modal.js) */
const { openDeleteModal, closeDeleteModal } = window.LumexDeleteModal.init({
  $, lumex,
  formatDuration, humanSize, isLocalMovie, resolveDisplay, showToast,
  renderFooterStatus, renderMovies, validateLibrarySelection,
  get allMovies() { return allMovies; },
  set allMovies(value) { allMovies = value; },
  set totalBytes(value) { totalBytes = value; },
});

/* The Sharing and Cleanup pages (sharing-page.js and cleanup-page.js render them; app.js owns navigation). */
const panePageCtl = (name) => name === "sharing" ? sharingCtl : cleanupCtl;

function syncSharingNav() {
  const btn = $("sharingNavBtn");
  if (!btn) return;
  const open = panePage?.name === "sharing";
  btn.classList.toggle("active", open);
  btn.setAttribute("aria-pressed", String(open));
}

function openPanePage(name) {
  const page = $(`${name}Page`);
  if (panePage?.name === name) {
    $(`${name}PageTitle`).focus({ preventScroll: true });
    return;
  }
  lastBack.at = -Infinity;
  const returnScrollY = libraryScrollTop();
  closeMoviePage(false);
  closeStoragePage(false);
  closePanePage(false);
  setSidebarOpen(false);
  panePage = { name, returnScrollY };
  page.hidden = false;
  playEnter(page);
  $("moviePageBack").disabled = false;
  $("railBackBtn").hidden = false;
  mainPane.scrollTop = 0;
  panePageCtl(name)?.show();
  renderFolders(Date.now());
  $(`${name}PageTitle`).focus({ preventScroll: true });
}

function closePanePage(restoreFocus = true) {
  if (!panePage) return;
  const { name, returnScrollY } = panePage;
  panePage = null;
  panePageCtl(name)?.hide();
  $(`${name}Page`).hidden = true;
  $("moviePageBack").disabled = true;
  $("railBackBtn").hidden = true;
  renderFolders(Date.now());
  playEnter(document.querySelector(".main-pane > .container"), "view-return");
  if (!restoreFocus) return;
  mainPane.scrollTop = returnScrollY;
  $("statsBar").focus({ preventScroll: true });
}

function openSettingsToTab(tabName) {
  $("settingsBtn").click();
  setTimeout(() => $("settingsDialog").querySelector(`[data-settings-tab="${tabName}"]`)?.click(), 0);
}

/* Cloud Storage page (app/storage-page.js) */
const storage = window.LumexStoragePage.init({
  $, lumex, ICONS, mainPane,
  escapeHtml, formatDate, humanSize, isLocalMovie, playEnter, showToast,
  closeMoviePage, closePanePage, setSidebarOpen,
  renderFooterStatus, renderMovies, updateStatsBar, validateLibrarySelection,
  get allMovies() { return allMovies; },
  set allMovies(value) { allMovies = value; },
  set totalBytes(value) { totalBytes = value; },
  get driveSpace() { return driveSpace; },
  set driveSpace(value) { driveSpace = value; },
  get remoteName() { return remoteName; },
  libraryScrollTop,
  get lastBack() { return lastBack; },
});
const { openStoragePage, closeStoragePage, storageNavigateBack, setStorageDir } = storage;
/* Playback (app/playback.js) */
const playback = window.LumexPlayback.init({
  $, lumex, ICONS, SIDEBAR_JOB_ICONS, LumexShows,
  escapeHtml, formatDuration, isLocalMovie, isRemoteMovie, isMovieMissing, safeImageUrl, showToast,
  movieItemScope, moviePagePlayLabel, pollMeta, renderFooterStatus, renderMoviePage, renderMovies, scheduleRenderMovies,
  // transfers.js is initialized further down, so resolve moviePageMovie when playback calls it.
  moviePageMovie: (page) => moviePageMovie(page),
  get allMovies() { return allMovies; },
  get isQuitting() { return isQuitting; },
  get moviePage() { return moviePage; },
  /** Why the remote host's movies cannot play right now, or "". */
  remoteHostProblem: () => remoteHostView()?.problem || "",
  set streamBase(value) { streamBase = value; },
  set streamRunning(value) { streamRunning = value; },
  set totalBytes(value) { totalBytes = value; },
});
const {
  playMovie, refreshPlayback, stopPlaybackPolling, updatePlaybackIndicators, skipMarkersEditor,
  focusLivePlayback, liveControllablePlayback, prewarmStreamFor,
  schedulePagePrefetch, cancelPagePrefetch, scheduleHoverPrefetch, cancelHoverPrefetch,
} = playback;
/* Transfers and the Deep Clean queue (app/transfers.js) */
const transfers = window.LumexTransfers.init({
  $, lumex, ICONS, SIDEBAR_JOB_ICONS,
  basenameFromPath, escapeHtml, formatSpeed, formatTimeShort, humanSize, parseTitle, safeImageUrl, summarizeUrl,
  showToast, loadLibrary, openMoviePage, playMovie, refreshCloudState, renderMoviePage,
  get allMovies() { return allMovies; },
  get isQuitting() { return isQuitting; },
  get remoteHostState() { return remoteHostState; },
  get moviePage() { return moviePage; },
});
const {
  pollJobs, refreshDeepCleanQueue, runSidebarJobAction, closeStopConfirm, moviePageMovie, patchMoviePageTransfer,
} = transfers;

/* Download dialog and stream URL copy (app/download-dialog.js) */
const { downloadMovie, copyUrl } = window.LumexDownloadDialog.init({
  $, lumex, ICONS,
  getMetaVideoCodec, humanSize, isLocalMovie, movieAverageBitrate, movieLocation,
  escapeHtml, isRemoteMovie, loadLibrary, pollJobs, refreshDriveThroughput, renderFooterStatus, showToast,
  get allMovies() { return allMovies; },
  get queueItems() { return transfers.deepCleanItems; },
  get appInfo() { return appInfo; },
  get driveThroughput() { return moviePageUi.driveThroughput; },
  set streamBase(value) { streamBase = value; },
  set streamRunning(value) { streamRunning = value; },
});
/* Missing Tool Setup Banner & Platform Init */
function showMissingToolBanner(info) {
  const missing = [];
  if (!info.rcloneBin) missing.push("rclone");
  if (!info.mpvBin) missing.push("mpv");
  if (!missing.length) return;

  const isMac = info.platform === "darwin";
  const isWin = info.platform === "win32";

  $("setupBannerTitle").textContent = missing.length === 2
    ? "rclone and mpv were not found"
    : `${missing[0]} was not found`;

  let hintHtml = "";
  if (isMac) {
    hintHtml = `Install via Homebrew: <code>brew install ${missing.join(" ")}</code> (or install IINA for playback), then restart Lumex.`;
  } else if (isWin) {
    const cmds = [];
    if (!info.rcloneBin) cmds.push("winget install Rclone.Rclone");
    if (!info.mpvBin) cmds.push("scoop install mpv");
    hintHtml = `Install missing tools via <code>${cmds.join(" && ")}</code> (or place <code>mpv.exe</code> in your Lumex folder), then restart Lumex.`;
  } else {
    hintHtml = `Install <code>${missing.join(" ")}</code> with your package manager and ensure it is on <code>PATH</code>, then restart Lumex.`;
  }

  $("setupBannerText").innerHTML = hintHtml;
  $("setupBanner").hidden = false;
}

async function initAppInfo() {
  try {
    const info = await lumex.getAppInfo();
    if (!info) return;
    appInfo = info;
    document.body.classList.toggle("platform-darwin", info.platform === "darwin");
    document.body.classList.toggle("platform-win32", info.platform === "win32");
    const verBtn = $("versionBtn");
    const verLabel = $("versionLabel");
    if (verBtn && info.version) {
      if (verLabel) verLabel.textContent = `v${info.version}`;
      verBtn.hidden = false;
    }
    if (info.remote) {
      remoteName = info.remote;
    }
    hasMpv = Boolean(info.mpvBin);
    showMissingToolBanner(info);
    renderFooterStatus();
  } catch {}
}

/* Drag-and-drop keeps files local unless the Upload tab is open. */
let dragDepth = 0;

function hasFileDrag(e) {
  const types = e.dataTransfer && e.dataTransfer.types;
  if (!types) return false;
  return Array.from(types).includes("Files");
}

function setDropOverlay(visible) {
  const upload = $("addMovieDialog").open && addMovie.addMode === "upload";
  $("dropHeading").textContent = upload ? `Drop movies to encrypt & upload to ${remoteName}` : "Drop movies to add to your local library";
  $("dropHint").textContent = upload ? "Encrypted on the fly via rclone directly to your cloud storage" : "Files stay on this computer. No cloud upload.";
  const el = $("dropOverlay");
  el.classList.toggle("visible", visible);
  el.setAttribute("aria-hidden", String(!visible));
}

function extractDroppedFilePaths(fileList) {
  const resolved = [];
  for (const file of Array.from(fileList || [])) {
    let p = "";
    try {
      if (lumex && typeof lumex.getPathForFile === "function") {
        p = lumex.getPathForFile(file) || "";
      }
    } catch {}
    if (!p && typeof file.path === "string") {
      p = file.path;
    }
    if (p) resolved.push(p);
  }
  return resolved;
}

// Posters and other in-page images/links are not draggable. Chromium's default
// image drag carries "Files", which would otherwise open the local-file drop overlay.
// Watchlist cards in Custom order are the exception: dragging them reorders the list.
window.addEventListener("dragstart", (e) => {
  if (e.target?.closest?.(".dw-poster-card[draggable='true']")) return;
  e.preventDefault();
});

window.addEventListener("dragenter", (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  dragDepth++;
  setDropOverlay(true);
});

window.addEventListener("dragover", (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
});

window.addEventListener("dragleave", (e) => {
  if (!hasFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) setDropOverlay(false);
});

window.addEventListener("drop", async (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  setDropOverlay(false);

  const rawFiles = e.dataTransfer && e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
  if (!rawFiles.length) return;

  const allPaths = extractDroppedFilePaths(rawFiles);
  if (!allPaths.length) {
    setAddMode("local");
    setAddMovieDialog(true);
    showToast("Could not read dropped file paths — use Choose local movie files", "info");
    return;
  }

  const uploadPaneActive = $("addMovieDialog").open && addMovie.addMode === "upload";
  if (!uploadPaneActive) {
    await addLocalMovies(allPaths);
    return;
  }

  const videoPaths = allPaths.filter((p) => VIDEO_EXT_RE.test(p));
  if (!videoPaths.length) {
    showToast("No supported video files detected (.mkv, .mp4, .mov, .avi…)", "err");
    return;
  }

  const skipped = allPaths.length - videoPaths.length;
  const dest = uploadPaneActive ? $("uploadDestInput").value.trim() : "";
  const move = uploadPaneActive ? $("uploadMoveCheck").checked : false;
  const deepClean = uploadPaneActive ? Boolean($("uploadDeepCleanCheck")?.checked) : false;

  const ok = await startLocalUpload(videoPaths, dest, move, deepClean, uploadPaneActive ? selectedMovieCopies("upload") : []);
  if (ok && skipped > 0) {
    showToast(`Queued ${videoPaths.length} video(s) (${skipped} non-video skipped)`, "ok");
  }
});

/* Event Listeners */
document.addEventListener("visibilitychange", () => {
  if (!isQuitting && document.visibilityState === "visible") pollJobs();
});

$("dismissSetupBannerBtn").addEventListener("click", () => {
  $("setupBanner").hidden = true;
});

$("setupOpenDataBtn").addEventListener("click", () => {
  lumex.openDataDir().catch(() => {});
});

function openShortcutsDialog() {
  const dialog = $("shortcutsDialog");
  if (dialog.open) return;
  if (document.body.classList.contains("platform-darwin")) {
    dialog.querySelectorAll("kbd").forEach((key) => { if (key.textContent === "Ctrl") key.textContent = "⌘"; });
  }
  dialog.showModal();
}
$("shortcutsBtn").addEventListener("click", openShortcutsDialog);
$("shortcutsCloseBtn").addEventListener("click", () => $("shortcutsDialog").close());
$("shortcutsDialog").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) event.currentTarget.close();
});

$("openDataDirBtn").addEventListener("click", () => {
  lumex.openDataDir().catch(() => {});
});

function updateSearchControls() {
  const hasText = Boolean($("searchInput").value);
  $("clearSearchBtn").classList.toggle("visible", hasText);
  $("searchKbd").style.display = hasText ? "none" : "";
}

$("movieList").addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    const missingCard = e.target.closest?.(".movie-card.is-missing[data-missing-tmdb-id]");
    if (missingCard) {
      e.preventDefault();
      missingCard.click();
      return;
    }
  }
  LumexShows.handleListKeydown(e);
}, true);
$("movieList").addEventListener("click", (e) => {
  if (LumexShows.handleListClick(e)) return;
  const folderBtn = e.target.closest("button[data-folder-action]");
  if (folderBtn) {
    const targetMap = {
      "add-movies": "folderAddMoviesBtn",
      "set-show": "folderShowBtn",
      rename: "folderRenameBtn",
      delete: "folderDeleteBtn",
    };
    const targetId = targetMap[folderBtn.dataset.folderAction];
    if (targetId) $(targetId)?.click();
    return;
  }
  const missingCard = e.target.closest(".movie-card.is-missing[data-missing-tmdb-id]");
  if (missingCard && activeFolder) {
    const tmdbId = Number(missingCard.dataset.missingTmdbId);
    const part = folderCollectionCache.get(activeFolder)?.data?.parts?.find((p) => p.tmdbId === tmdbId);
    if (part) {
      openDiscoverMoviePage({
        id: part.tmdbId,
        tmdbId: part.tmdbId,
        kind: "movie",
        title: part.title,
        originalTitle: part.originalTitle || part.title,
        year: part.year || "",
        posterUrl: part.posterUrl || "",
        backdropUrl: part.backdropUrl || "",
        overview: part.overview || "",
        voteAverage: part.voteAverage || 0,
      });
    }
    return;
  }
  const scrollBtn = e.target.closest("button[data-row-scroll]");
  if (scrollBtn) {
    scrollRowStrip(scrollBtn);
    return;
  }

  const btn = e.target.closest("button[data-action]");
  if (btn) {
    const action = btn.dataset.action;
    if (action === "sync-now") {
      loadLibrary(true);
      return;
    }
    if (action === "remote-host-retry") {
      void retryRemoteHost();
      return;
    }
    if (action === "remote-host-settings") {
      openRemoteHostSettings();
      return;
    }
    if (action === "retry-load") {
      loadLibrary(true);
      return;
    }
    if (action === "add-movie") {
      setAddMovieDialog(true);
      return;
    }
    if (action === "clear-filter") {
      searchOrigin = null;
      $("searchInput").value = "";
      updateSearchControls();
      if ($("homeFilterSelect")) $("homeFilterSelect").value = "all";
      try { localStorage.setItem("lumex.homeFilter", "all"); } catch {}
      syncHomeFilterDropdown();
      selectedIdx = -1;
      if (activeFilter !== "all") navigateToView(activeFolder, "all");
      else renderMovies();
      return;
    }
    if (action === "view-archived") {
      navigateToView(activeFolder, "archived");
      return;
    }
    const movie = (window._renderedMovies || [])[Number(btn.dataset.idx)];
    if (!movie) return;
    runMovieAction(action, movie, btn);
    return;
  }

  const item = e.target.closest(".movie-card[data-idx]");
  if (item) {
    selectedIdx = Number(item.dataset.idx);
    const movie = (window._renderedMovies || [])[selectedIdx];
    if (movie) activateMovieItem(item, movie, selectedIdx);
  }
});

// Focus rings and the card selection ring only show after Tab or arrow-key
// navigation. Chromium otherwise marks focus as :focus-visible after any key
// press (shortcuts, Escape closing a dialog), leaving stray outlines behind.
document.addEventListener("pointerdown", () => document.body.classList.remove("keyboard-nav"), true);
document.addEventListener("keydown", (e) => {
  if (e.key === "Tab") document.body.classList.add("keyboard-nav");
}, true);

$("searchInput").addEventListener("input", () => {
  if ($("searchInput").value) rememberSearchOrigin();
  else searchOrigin = null;
  closeMoviePage(false);
  closeStoragePage(false);
  closePanePage(false);
  updateSearchControls();
  selectedIdx = -1;
  renderMovies();
});

/** Shows library movies that mention a name (cast and crew are part of each movie's search text). */
function searchLibraryFor(text) {
  if (!text) return;
  $("searchInput").value = text;
  $("searchInput").dispatchEvent(new Event("input"));
  $("searchInput").focus({ preventScroll: true });
}

$("clearSearchBtn").addEventListener("click", () => {
  closeMoviePage(false);
  closeStoragePage(false);
  closePanePage(false);
  searchOrigin = null;
  $("searchInput").value = "";
  updateSearchControls();
  selectedIdx = -1;
  renderMovies();
  $("searchInput").focus();
});

$("sortSelect").addEventListener("change", () => {
  syncSortDropdown();
  localStorage.setItem("lumex.sort", $("sortSelect").value);
  if (lumex.setPreferences) lumex.setPreferences({ sort: $("sortSelect").value }).catch(() => showToast("Could not save sort order", "err"));
  selectedIdx = -1;
  renderMovies();
});

$("homeFilterChip").addEventListener("click", () => {
  $("homeFilterSelect").value = "all";
  $("homeFilterSelect").dispatchEvent(new Event("change", { bubbles: true }));
});

$("homeFilterSelect").addEventListener("change", () => {
  try { localStorage.setItem("lumex.homeFilter", $("homeFilterSelect").value); } catch {}
  syncHomeFilterDropdown();
  selectedIdx = -1;
  renderMovies();
});

wireCustomSelect({
  triggerId: "homeFilterTrigger",
  menuId: "homeFilterMenu",
  onSelect: (value) => {
    const select = $("homeFilterSelect");
    if (!select) return;
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      syncHomeFilterDropdown();
    }
  },
});

wireCustomSelect({
  triggerId: "sortSelectTrigger",
  menuId: "sortSelectMenu",
  onSelect: (value) => {
    const select = $("sortSelect");
    if (!select) return;
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      syncSortDropdown();
    }
  },
});
try {
  const savedHomeFilter = localStorage.getItem("lumex.homeFilter");
  const filterSelect = $("homeFilterSelect");
  if (savedHomeFilter && [...filterSelect.options].some((o) => o.value === savedHomeFilter)) filterSelect.value = savedHomeFilter;
} catch {}
syncHomeFilterDropdown();
syncSortDropdown();



$("refreshBtn").addEventListener("click", () => loadLibrary(true));
document.addEventListener("pointerdown", (e) => {
  if (!customSelect.openCustomSelect) return;
  const { trigger, menu } = customSelect.openCustomSelect;
  if (trigger.contains?.(e.target) || menu.contains?.(e.target)) return;
  closeCustomSelect(false);
}, true);
window.addEventListener("resize", () => closeCustomSelect(false));
document.querySelector(".add-movie-body")?.addEventListener("scroll", () => closeCustomSelect(false), { passive: true });
document.querySelector(".main-pane")?.addEventListener("scroll", () => closeCustomSelect(false), { passive: true });

/* Index search and "Not in your library" results (app/discover-search.js) */
const {
  indexSearchUrlKey, getIndexSearchTemplate, isValidIndexTemplate, openMovieOnIndex,
  syncDiscoverVisibility, discoverMovieFor, openDiscoverMoviePage, getSearchType,
} = window.LumexDiscoverSearch.init({
  $, lumex, ICONS, LumexShows, escapeHtml, imageLoadedClass, safeImageUrl, showToast, openMoviePage, renderMovies, isLibrarySearch,
  get activeFilter() { return activeFilter; },
  get activeFolder() { return activeFolder; },
  get allMovies() { return allMovies; },
  get appInfo() { return appInfo; },
});

/* Keyboard Shortcuts */
document.addEventListener("keydown", (e) => {
  if ($("hdrDialog").open || $("downloadDialog").open || $("classifyDialog").open || $("episodeFileDialog").open) return;
  if ($("folderEditor").open || $("folderPicker").open || $("settingsDialog")?.open) return;
  const tag = document.activeElement ? document.activeElement.tagName : "";
  const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  const editModalOpen = $("editModalBackdrop").classList.contains("open");
  const stopModalOpen = $("stopModalBackdrop").classList.contains("open");
  const deleteModalOpen = $("deleteModalBackdrop").classList.contains("open");
  const modalOpen = editModalOpen || stopModalOpen || deleteModalOpen;
  if ($("addMovieDialog").open || ((moviePage || storage.page || panePage) && document.querySelector("dialog[open]"))) return;
  // Keys on the toast's Undo button belong to it, not to the selected movie (A would re-archive).
  if (e.target?.closest?.("#toast")) {
    if (e.key === "Escape") {
      e.preventDefault();
      hideToast();
    }
    return;
  }

  if (e.key === "BrowserBack") {
    e.preventDefault();
    navigateBack("key");
    return;
  }

  if ((e.metaKey || e.ctrlKey) && (e.key === "f" || e.key === "F" || e.key === "k" || e.key === "K") && !modalOpen) {
    e.preventDefault();
    focusSearch();
    return;
  }

  if (e.key === "Escape") {
    if (customSelect.openCustomSelect) {
      e.preventDefault();
      closeCustomSelect(true);
    } else if (deleteModalOpen) {
      closeDeleteModal();
    } else if (stopModalOpen) {
      closeStopConfirm();
    } else if (editModalOpen) {
      closeEditModal();
    } else if (isSidebarOverlayOpen()) {
      setSidebarOpen(false);
    } else if (moviePage) {
      if (!closeMoviePageOptions()) moviePageBack();
    } else if (storage.page) {
      storageNavigateBack();
    } else if (panePage) {
      closePanePage();
    } else if ($("searchInput").value) {
      // Like Back: a search started from a movie page (a cast name, say) returns to that page.
      leaveSearch();
    } else if (inInput) {
      document.activeElement.blur();
    }
    return;
  }

  if (modalOpen || customSelect.openCustomSelect) return;

  if (e.key === "/" && !inInput && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    focusSearch();
    return;
  }

  if (e.key === "?" && !inInput && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    openShortcutsDialog();
    return;
  }

  if ((e.key === "n" || e.key === "N") && !inInput && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    setAddMovieDialog(Boolean(moviePage) || !$("addMovieDialog").open);
    return;
  }

  if (moviePage && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !inInput && !e.metaKey && !e.ctrlKey && !e.altKey &&
      !document.querySelector(":popover-open") && showBackdrop(moviePage, moviePage.backdropIndex + (e.key === "ArrowRight" ? 1 : -1))) {
    e.preventDefault();
    return;
  }

  if (moviePage || storage.page || panePage) return;

  const list = window._renderedMovies || [];
  if (!list.length) return;

  if ((e.key === "e" || e.key === "E") && !inInput && !e.metaKey && !e.ctrlKey && selectedIdx >= 0) {
    e.preventDefault();
    const movie = list[selectedIdx];
    if (movie && !movie.discover) openEditModal(movie);
    return;
  }

  if ((e.key === "a" || e.key === "A") && !inInput && !e.metaKey && !e.ctrlKey && selectedIdx >= 0) {
    e.preventDefault();
    const movie = list[selectedIdx];
    if (movie && !movie.discover) toggleArchiveMovie(movie, null);
    return;
  }

  const navNext = (e.key === "ArrowDown" || (e.key === "ArrowRight" && !inInput));
  const navPrev = (e.key === "ArrowUp" || (e.key === "ArrowLeft" && !inInput));
  if (navNext && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    document.body.classList.add("keyboard-nav");
    selectedIdx = Math.min(list.length - 1, selectedIdx + 1);
    renderMovies();
    const el = $("movieList").querySelector(`[data-idx="${selectedIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  } else if (navPrev && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    document.body.classList.add("keyboard-nav");
    selectedIdx = Math.max(0, selectedIdx - 1);
    renderMovies();
    const el = $("movieList").querySelector(`[data-idx="${selectedIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && (!inInput || document.activeElement === $("searchInput"))) {
    if (e.target.closest("button, a")) return;
    const focused = e.target.closest(".movie-card[data-idx]");
    const idx = focused ? Number(focused.dataset.idx) : selectedIdx;
    const movie = list[idx];
    if (!movie) return;
    e.preventDefault();
    activateMovieItem(focused, movie, idx);
  }
});

window.addEventListener("beforeunload", () => {
  isQuitting = true;
  clearTimeout(driveActivityTimer);
  clearTimeout(window._jobsPollTimer);
  clearTimeout(window._metaPollTimer);
  clearTimeout(window._posterPollTimer);
  stopPlaybackPolling();
});

/* App updates and the quit confirmation (app/lifecycle.js) */
const { renderUpdateState } = window.LumexAppLifecycle.init({ $, lumex, showToast });

/* Native App Menu & Tray Actions */
if (lumex && typeof lumex.onMenuAction === "function") {
  lumex.onMenuAction((action) => {
    if ($("hdrDialog").open || $("downloadDialog").open) return;
    if (action === "refresh") {
      loadLibrary(true);
    } else if (action === "add-url") {
      setAddMode("url");
      setAddMovieDialog(true);
    } else if (action === "add-local") {
      setAddMode("local");
      setAddMovieDialog(true);
      pickLocalMovies();
    } else if (action === "upload-files") {
      setAddMode("upload");
      setAddMovieDialog(true);
      pickUploadFiles();
    } else if (action === "focus-search") {
      focusSearch();
    } else if (action === "check-updates") {
      showToast("Checking for updates...");
      lumex.checkForUpdates().then(renderUpdateState).catch(() => {});
    } else if (action === "open-sharing") {
      openPanePage("sharing");
    }
  });
}

/* Boot */
const { shareMovieToTv } = window.LumexTvSettings.init({
  $,
  lumex,
  showToast,
  isLocalMovie,
  getAllMovies: () => allMovies,
  resumePosition,
  isMovieCleaned,
  resumeStart,
  refreshDeepCleanQueue,
  getDeepCleanIdleOnly: () => transfers.deepCleanIdleOnly,
  setDeepCleanIdleOnly: (value) => { transfers.deepCleanIdleOnly = value; },
  getMovieCopyTempDisk: () => transfers.movieCopyTempDisk,
  setMovieCopyTempDisk: (value) => { transfers.movieCopyTempDisk = value; },
  getIndexSearchTemplate,
  isValidIndexTemplate,
  indexSearchUrlKey,
  renderMovies,
});

sharingCtl = window.LumexSharingPage?.init({
  $,
  lumex,
  showToast,
  showUndoToast,
  getAllMovies: () => allMovies,
  posterUrl: (movie) => safeImageUrl(movie?.poster || ""),
  openSettingsToTab,
}) || null;
sharingCtl?.refreshNav();
window.LumexRemoteHostSettings?.init({ $, lumex, showToast, loadLibrary });
cleanupCtl = window.LumexCleanup?.init({
  $, lumex, showToast, openSettingsToTab,
  openPage: () => { $("settingsDialog").close(); openPanePage("cleanup"); },
  onWaitingChange: () => renderFolders(Date.now()),
  onFolders: (result) => { acceptFolderResult(result); renderFolders(Date.now()); },
}) || null;
if (window.LumexHomeShelves) window.LumexHomeShelves.onChange = () => renderMovies();
$("settingsOpenSharingBtn")?.addEventListener("click", () => {
  $("settingsDialog")?.close();
  openPanePage("sharing");
});

// The setup assistant (setup-wizard.js) hands off its final choice here.
window.addEventListener("lumex:setup-action", (event) => {
  const action = event.detail?.action;
  if (action === "sync") loadLibrary(true);
  else if (action === "add-local") { setAddMode("local"); setAddMovieDialog(true); }
});
$("cloudSyncStatus").addEventListener("click", async () => {
  if (lumex.syncNow) await lumex.syncNow();
  await refreshCloudState(true);
});
window.LumexDiscoverWatchlist?.init({
  showToast,
  showUndoToast,
  hasTmdbKey: () => Boolean(appInfo?.hasTmdbKey),
  openDiscoverMoviePage,
  openMovieOnIndex,
  openLibraryMovieByPath: (relPath) => {
    const movie = allMovies.find((m) => m.path === relPath);
    if (movie) openMoviePage(movie);
  },
  playMovieByPath: (relPath, btn) => {
    const movie = allMovies.find((m) => m.path === relPath);
    if (movie) runMovieAction("play", movie, btn);
  },
  openSettingsToTab,
  onDiscoverSettingsChanged: () => {
    validateLibrarySelection();
    renderMovies();
  },
  onWatchlistChanged: () => {
    // Home shows a Watchlist row, so it re-renders; other views only need the sidebar count.
    if (!activeFolder && activeFilter === "all" && !moviePage) renderMovies();
    else renderFolders(Date.now());
    if (moviePage) renderMoviePage();
  },
});
initPreferences();
function syncLabsSettingsUi(features) {
  const f = features || window.LumexLabs?.get?.() || {};
  const keys = window.LumexLabs?.KEYS || [];
  let enabledCount = 0;
  for (const key of keys) {
    const input = document.querySelector(`[data-lab-toggle="${key}"]`);
    const on = Boolean(f[key]);
    if (on) enabledCount++;
    if (input) input.checked = on;
  }
  const allCheck = $("labsEnableAllCheck");
  if (allCheck) {
    allCheck.checked = keys.length > 0 && enabledCount === keys.length;
    allCheck.indeterminate = enabledCount > 0 && enabledCount < keys.length;
  }
  const hint = $("labsSummaryHint");
  if (hint) {
    hint.textContent = enabledCount === 0
      ? "All Labs are off."
      : enabledCount === keys.length
        ? "All 8 Labs are on."
        : `${enabledCount} of ${keys.length} Labs on.`;
  }
  // If the currently active settings tab was hidden by turning off its Lab, fall back to Labs.
  const activeTab = document.querySelector('#settingsNav [role="tab"][aria-selected="true"]');
  if (activeTab && activeTab.hidden) {
    $("settingsTabLabs")?.click();
  }
}
if (window.LumexLabs) {
  const allCheck = $("labsEnableAllCheck");
  allCheck?.addEventListener("change", () => {
    void window.LumexLabs.setAll(Boolean(allCheck.checked)).then((f) => syncLabsSettingsUi(f));
  });
  for (const input of document.querySelectorAll("[data-lab-toggle]")) {
    input.addEventListener("change", () => {
      const key = input.getAttribute("data-lab-toggle");
      if (!key) return;
      void window.LumexLabs.set({ [key]: Boolean(input.checked) }).then((f) => syncLabsSettingsUi(f));
    });
  }
  window.LumexLabs.onChange((features, _state, changed) => {
    syncLabsSettingsUi(features);
    if (panePage?.name === "cleanup" && !features.deepCleanTools && !features.localAi) {
      closePanePage();
    }
    if (changed.includes("remoteHost")) renderRemoteHostStatus();
    if (changed.includes("cloudSync")) void refreshCloudState(false);
    if (changed.includes("deepCleanTools")) void pollJobs();
    if (changed.includes("deepCleanTools") || changed.includes("localAi")) renderFolders(Date.now());
  });
  void window.LumexLabs.load().then((f) => syncLabsSettingsUi(f));
}
setAddMode("url");
renderUploadQueue();
initAppInfo();
if (lumex && typeof lumex.getUpdateState === "function") {
  lumex.getUpdateState().then(renderUpdateState).catch(() => {});
}
function dismissStartupSplash() {
  const splash = $("startupLoading");
  if (!splash || splash.style.pointerEvents === "none") return;
  if (!motionAllowed()) return splash.remove();
  splash.style.pointerEvents = "none";
  // Hand off from the splash to the library rather than cutting to it.
  const fade = splash.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: "ease-out", fill: "forwards" });
  fade.finished.then(() => splash.remove(), () => splash.remove());
}
lumex.getRemoteHostState?.().then((state) => {
  if (!remoteHostState) {
    applyRemoteHostState(state, true);
    // Preferences may have rendered the generic empty library before the host was known.
    if (state?.enabled && !allMovies.length) renderMovies({ keepContextMenu: true });
  }
  // A slow host should not hold the splash: show the window with "Connecting to …" instead.
  if (state?.enabled) setTimeout(dismissStartupSplash, 900);
}).catch(() => {});
loadLibrary(false).finally(dismissStartupSplash);
pollJobs();
pollDriveActivity();
refreshPlayback();
})();
