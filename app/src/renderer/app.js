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
let driveSpace = null;
let totalBytes = 0;
let activeFilter = "all";
let moviePage = null;
/** { returnScrollY } while the Sharing page is open (sharing-page.js renders it). */
let sharingPage = null;
let sharingCtl = null;
const lastOpeningBackdropByPath = new Map();
let selectedIdx = -1;
let expandedPath = null;
let isQuitting = false;
let preferencesReady = false;
let cloudRefreshTimer = null;
let movieFolders = {};
let activeFolder = null;
let sidebarMoreExpanded = false;
let libraryExpanded = true;
let foldersExpanded = true;
let folderEditorMode = "create";
let folderEditorId = null;
let folderPickerTarget = null;
let folderDialogBusy = false;
let folderReturnFocus = null;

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
  currentMovie, refreshCloudState, loadLibrary, folderMovies,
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
  clone.querySelectorAll("[popover], .movie-page-backdrop-nav").forEach((node) => node.remove());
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

let legacyFavoritesMigrated = false;

async function migrateLegacyFavorites() {
  if (legacyFavoritesMigrated || !allMovies.length || !lumex.setMovieFavorite) return;
  let raw = null;
  try {
    raw = localStorage.getItem("lumex.favorites");
  } catch {
    legacyFavoritesMigrated = true;
    return;
  }
  if (raw === null) {
    legacyFavoritesMigrated = true;
    return;
  }
  let saved = null;
  try {
    saved = JSON.parse(raw);
  } catch {
    try { localStorage.removeItem("lumex.favorites"); } catch {}
    legacyFavoritesMigrated = true;
    return;
  }
  legacyFavoritesMigrated = true;
  if (!Array.isArray(saved) || saved.length === 0) {
    try { localStorage.removeItem("lumex.favorites"); } catch {}
    return;
  }
  const byPath = new Map(allMovies.map((m) => [m.path, m]));
  let changed = false;
  let failed = false;
  for (const moviePath of saved) {
    if (typeof moviePath !== "string") continue;
    const movie = byPath.get(moviePath);
    if (!movie || movie.favorite) continue;
    try {
      const data = await lumex.setMovieFavorite(moviePath, true);
      if (data && data.ok) {
        movie.favorite = true;
        movie.override = data.override || movie.override || { favorite: true };
        changed = true;
      } else {
        failed = true;
      }
    } catch {
      failed = true;
    }
  }
  if (!failed) {
    try { localStorage.removeItem("lumex.favorites"); } catch {}
  } else {
    legacyFavoritesMigrated = false;
  }
  if (changed) renderMovies({ keepContextMenu: true });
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
    const oldSort = $("sortSelect").value;
    movieFolders = state.folders || {};
    applyPreferences(state.preferences);
    const shelvesChanged = Boolean(window.LumexHomeShelves?.applySynced?.(state.preferences?.homeShelves));
    footerSync = state.sync;
    renderFooterStatus();
    if (reload) {
      await loadLibrary(false, { keepContextMenu: true });
      window.LumexDiscoverWatchlist?.onLibraryOrCloudChanged({ reload: true, watchlistChanged });
      return;
    }
    if (watchlistChanged) {
      window.LumexDiscoverWatchlist?.onLibraryOrCloudChanged({ reload: false, watchlistChanged: true });
    }
    const progressChanged = applyProgressPatch(progressPatch);
    // A status-only update (queue length, last sync time) leaves the library DOM alone.
    if (forceRender || progressChanged || shelvesChanged || oldFolders !== JSON.stringify(movieFolders) || oldSort !== $("sortSelect").value) {
      validateLibrarySelection();
      renderMovies({ keepContextMenu: true });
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

function sortedFolders() {
  return Object.entries(movieFolders).sort((a, b) => a[1].name.localeCompare(b[1].name, undefined, { numeric: true, sensitivity: "base" }));
}

function folderMovies() {
  if (activeFolder && !movieFolders[activeFolder]) activeFolder = null;
  if (!activeFolder) return allMovies;
  const paths = new Set(movieFolders[activeFolder].paths);
  return allMovies.filter((movie) => paths.has(movie.path));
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
  // Sharing gets its own group under the Home / Continue Watching block. Rendered here (not in
  // index.html) because folderNav is rebuilt on every render.
  const sharingHtml = `
    <div class="sidebar-group sidebar-sharing-group">
      <button class="sidebar-item sidebar-sharing-btn" id="sharingNavBtn" type="button" aria-pressed="false" title="Share your movies to browsers and TVs on your network">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="7" width="20" height="15" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg>
        <span class="sidebar-item-label">Sharing</span>
        <span class="chip-count" id="sharingNavPending" hidden></span>
        <span class="sidebar-sharing-live" id="sharingNavLive" hidden></span>
      </button>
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

  if (activeFolder) foldersExpanded = true;
  const folders = sortedFolders();
  const folderRowsHtml = folders.map(([id, folder]) => {
    const active = activeFolder === id;
    const count = folder.paths.filter((p) => knownPaths.has(p)).length;
    return `<button class="sidebar-item ${active ? "active" : ""}" type="button" data-folder-id="${escapeHtml(id)}" aria-pressed="${active}" title="${escapeHtml(folder.name)}">
      ${ICONS.folder}
      <span class="sidebar-item-label">${escapeHtml(folder.name)}</span>
      <span class="chip-count">${count}</span>
    </button>`;
  }).join("");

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

  $("folderNav").innerHTML = topHtml + sharingHtml + libraryHtml + foldersHtml;
  syncSharingNav();
  sharingCtl?.refreshNav();
  const moreWrap = $("sidebarMore");
  const moreItems = $("sidebarMoreItems");
  const moreFilters = $("sidebarMoreFilters");
  const moreToggle = $("sidebarMoreToggle");
  if (archivedCount > 0) {
    const isArchivedActive = !activeFolder && activeFilter === "archived";
    if (isArchivedActive) sidebarMoreExpanded = true;
    moreFilters.innerHTML = `
      <button class="sidebar-item ${isArchivedActive ? "active" : ""}" type="button" data-sidebar-filter="archived" aria-pressed="${isArchivedActive}">
        ${ICONS.archive}
        <span class="sidebar-item-label">Archived</span>
        <span class="chip-count">${archivedCount}</span>
      </button>
    `;
  } else {
    moreFilters.innerHTML = "";
  }
  // More only holds Archived now; hide it when there is nothing to show.
  moreWrap.hidden = archivedCount === 0;
  moreItems.hidden = !sidebarMoreExpanded;
  moreToggle.setAttribute("aria-expanded", String(sidebarMoreExpanded));
  $("folderToolbar").hidden = !activeFolder;
  $("activeFolderName").textContent = activeFolder ? movieFolders[activeFolder].name : "";
}

function acceptFolderResult(result) {
  if (!result || !result.ok) throw new Error(result?.error || "Could not save folder changes");
  movieFolders = result.folders || movieFolders;
  return result;
}

function refreshFolderLibrary() {
  selectedIdx = -1;
  validateLibrarySelection();
  renderMovies();
}

function openFolderEditor(mode = "create") {
  if (mode !== "create" && !movieFolders[activeFolder]) return;
  folderReturnFocus = document.activeElement;
  folderEditorMode = mode;
  folderEditorId = mode === "create" ? null : activeFolder;
  const deleting = mode === "delete";
  $("folderEditorHeading").textContent = deleting ? "Delete folder?" : mode === "rename" ? "Rename folder" : "New folder";
  $("folderNameInput").value = folderEditorId ? movieFolders[folderEditorId].name : "";
  $("folderNameInput").required = !deleting;
  $("folderNameField").hidden = deleting;
  $("folderEditorHint").textContent = deleting
    ? `Delete “${movieFolders[folderEditorId].name}”? Your movies will stay in your library and any other folders.`
    : "Organize your movies without moving any files.";
  $("folderEditorSaveBtn").textContent = deleting ? "Delete folder" : mode === "rename" ? "Save name" : "Create folder";
  $("folderEditorError").textContent = "";
  $("folderEditor").showModal();
  (deleting ? $("folderEditorSaveBtn") : $("folderNameInput")).focus();
}

/*
 * Deleting a folder never touches movies. It still asks for confirmation (the folder editor
 * in "delete" mode) because Undo is not a perfect restore: the cloud tombstones deleted
 * folder IDs, so the restored folder gets a new ID, and any movie deleted in the meantime
 * is left out. Undo is offered afterwards as a safety net.
 */
let folderDeleteBusy = false;
async function deleteActiveFolder() {
  const id = activeFolder;
  const folder = movieFolders[id];
  if (!folder || folderDeleteBusy) return;
  const snapshot = { name: folder.name, paths: [...folder.paths] };
  folderDeleteBusy = true;
  try {
    acceptFolderResult(await lumex.deleteFolder(id));
  } catch (err) {
    showToast(err.message || "Could not delete folder", "err");
    return;
  } finally { folderDeleteBusy = false; }
  // Leave the deleted folder for the library, unless the user already moved on.
  if (activeFolder === id) navigateHome();
  else refreshFolderLibrary();
  showUndoToast(`Deleted folder “${snapshot.name}”. Movies kept in your library.`, async () => {
    const result = acceptFolderResult(await lumex.restoreFolder(snapshot.name, snapshot.paths));
    if (!movieFolders[result.id]) return;
    navigateToView(result.id, "all");
    showToast(`Restored folder “${snapshot.name}”`, "ok");
  });
}

function pickerChoice(key, name, included, detail = "") {
  return `<label class="folder-choice" data-choice-name="${escapeHtml(`${name} ${detail}`.toLowerCase())}"><input type="checkbox" data-key="${escapeHtml(key)}" data-original="${included}" ${included ? "checked" : ""} /><span><strong>${escapeHtml(name)}</strong>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</span></label>`;
}

function openFolderPicker(target) {
  if (target.id && !movieFolders[target.id]) return;
  folderReturnFocus = document.activeElement;
  folderPickerTarget = target;
  const movieMode = Boolean(target.movie);
  $("folderPickerHeading").textContent = movieMode ? "Movie folders" : movieFolders[target.id].name;
  $("folderPickerHint").textContent = movieMode
    ? `Choose folders for “${target.movie._parsed.title}”.${isLocalMovie(target.movie) ? " Local movie membership stays on this computer." : " A movie can be in several folders."}`
    : "Choose movies from your library. Unchecking a movie only removes it from this folder.";
  $("folderChoices").innerHTML = movieMode
    ? sortedFolders().map(([id, folder]) => pickerChoice(id, folder.name, folder.paths.includes(target.movie.path))).join("")
    : [...allMovies].filter((movie) => movie.isVideo).sort((a, b) => a._parsed.title.localeCompare(b._parsed.title)).map((movie) =>
      pickerChoice(movie.path, movie._parsed.title, movieFolders[target.id].paths.includes(movie.path),
        [movie._parsed.year, movie.archived ? "Archived" : "", isLocalMovie(movie) ? "This computer" : "", movie.name].filter(Boolean).join(" · "))).join("");
  if (!$("folderChoices").children.length) $("folderChoices").innerHTML = `<p class="folder-hint">${movieMode ? "Create your first folder below." : "Add some movies to your library first."}</p>`;
  $("folderPickerCreateRow").hidden = !movieMode;
  $("folderPickerSearch").value = "";
  $("folderPickerNewName").value = "";
  $("folderPickerError").textContent = "";
  $("folderPickerSaveBtn").textContent = movieMode ? "Save folders" : "Save movies";
  $("folderPicker").showModal();
  $("folderPickerSearch").focus();
}

function setFolderBusy(dialog, busy) {
  folderDialogBusy = busy;
  dialog.querySelectorAll("button, input").forEach((el) => { el.disabled = busy; });
}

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

function showLibraryView(folder, filter, scrollTop = 0) {
  closeMoviePage(false);
  closeStoragePage(false);
  closeSharingPage(false);
  setSidebarOpen(false);
  activeFolder = folder;
  activeFilter = filter;
  searchOrigin = null;
  $("searchInput").value = "";
  updateSearchControls();
  refreshFolderLibrary();
  if (mainPane) mainPane.scrollTop = scrollTop;
}

function navigateToView(folder, filter) {
  folder = folder || null;
  if (!folder && filter === "all") return navigateHome();
  lastBack.at = -Infinity;
  const sameView = activeFolder === folder && activeFilter === filter;
  if (!sameView) viewHistory.push({ folder: activeFolder, filter: activeFilter, scrollTop: mainPane?.scrollTop || 0 });
  showLibraryView(folder, filter, sameView ? mainPane?.scrollTop || 0 : 0);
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
  showLibraryView(previous.folder, previous.filter, previous.scrollTop);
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
  if (button.hasAttribute("data-toggle-folders")) {
    foldersExpanded = !foldersExpanded;
    button.setAttribute("aria-expanded", String(foldersExpanded));
    const items = button.closest(".sidebar-section")?.querySelector(".sidebar-section-items");
    if (items) items.hidden = !foldersExpanded;
    return;
  }
  if (button.hasAttribute("data-new-folder")) return openFolderEditor();
  if (button.id === "toggleAddBtn") return setAddMovieDialog(!$("addMovieDialog").open);
  if (button.id === "sharingNavBtn") return sharingPage ? closeSharingPage() : openSharingPage();
  if (button.dataset.sidebarFilter) navigateToView(null, button.dataset.sidebarFilter);
  else navigateToView(button.dataset.folderId, "all");
});
$("folderAddMoviesBtn").addEventListener("click", () => openFolderPicker({ id: activeFolder }));
LumexShows.wire();
$("folderRenameBtn").addEventListener("click", () => openFolderEditor("rename"));
$("folderDeleteBtn").addEventListener("click", () => openFolderEditor("delete"));

for (const id of ["folderEditor", "folderPicker"]) {
  const dialog = $(id);
  dialog.querySelectorAll("[data-close-folder-dialog]").forEach((button) => button.addEventListener("click", () => {
    if (!folderDialogBusy) dialog.close();
  }));
  dialog.addEventListener("cancel", (event) => { if (folderDialogBusy) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    if (folderReturnFocus?.isConnected) folderReturnFocus.focus();
    else $("folderNav").querySelector("button")?.focus();
  });
}

$("folderEditorForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (folderDialogBusy) return;
  if (folderEditorMode === "delete") {
    $("folderEditor").close();
    await deleteActiveFolder();
    return;
  }
  setFolderBusy($("folderEditor"), true);
  try {
    const name = $("folderNameInput").value.trim();
    const result = acceptFolderResult(await (folderEditorMode === "create" ? lumex.createFolder(name)
      : lumex.renameFolder(folderEditorId, name)));
    if (folderEditorMode === "create") { activeFolder = result.id; activeFilter = "all"; }
    refreshFolderLibrary();
    $("folderEditor").close();
    showToast("Folder saved", "ok");
  } catch (err) { $("folderEditorError").textContent = err.message; }
  finally { setFolderBusy($("folderEditor"), false); }
});

function filterFolderChoices() {
  const query = $("folderPickerSearch").value.trim().toLowerCase();
  $("folderChoices").querySelectorAll(".folder-choice").forEach((row) => { row.hidden = !row.dataset.choiceName.includes(query); });
}
$("folderPickerSearch").addEventListener("input", filterFolderChoices);
$("folderPickerCreateBtn").addEventListener("click", async () => {
  if (folderDialogBusy) return;
  setFolderBusy($("folderPicker"), true);
  try {
    const result = acceptFolderResult(await lumex.createFolder($("folderPickerNewName").value.trim()));
    if (!$("folderChoices").querySelector(".folder-choice")) $("folderChoices").innerHTML = "";
    $("folderChoices").insertAdjacentHTML("beforeend", pickerChoice(result.id, movieFolders[result.id].name, false));
    const addedInput = Array.from($("folderChoices").querySelectorAll("input[data-key]"))
      .find((el) => el.dataset.key === String(result.id));
    if (addedInput) addedInput.checked = true;
    $("folderPickerNewName").value = "";
    $("folderPickerSearch").value = "";
    $("folderPickerError").textContent = "";
    filterFolderChoices();
    refreshFolderLibrary();
  } catch (err) { $("folderPickerError").textContent = err.message; }
  finally { setFolderBusy($("folderPicker"), false); }
});
$("folderPickerForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (folderDialogBusy || !folderPickerTarget) return;
  setFolderBusy($("folderPicker"), true);
  try {
    for (const input of $("folderChoices").querySelectorAll("input[data-key]")) {
      if (input.checked === (input.dataset.original === "true")) continue;
      const target = folderPickerTarget;
      acceptFolderResult(await lumex.setFolderMembership(target.movie ? input.dataset.key : target.id,
        target.movie ? target.movie.path : input.dataset.key, input.checked));
      input.dataset.original = String(input.checked);
    }
    refreshFolderLibrary();
    $("folderPicker").close();
    showToast("Movie folders saved", "ok");
  } catch (err) { $("folderPickerError").textContent = err.message; refreshFolderLibrary(); }
  finally { setFolderBusy($("folderPicker"), false); }
});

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
    if (LumexShows.isShowView(activeFilter) && LumexShows.buildShows(activeMovies).size > 0) validIds.push(activeFilter);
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
  $("statsBar").innerHTML = parts.join(`<span class="sep">·</span>`);
}

function getFilteredMovies(now) {
  const q = $("searchInput").value.trim().toLowerCase();
  const sortBy = $("sortSelect").value;
  const homeFilter = activeFilter === "all" ? ($("homeFilterSelect")?.value || "all") : "all";
  const listsEpisodes = LumexShows.listsEpisode(activeFilter, activeFolder, Boolean(q));
  const continuePaths = activeFilter === "continue"
    ? new Set(LumexShows.continueWatching(allMovies.filter((m) => !m.archived)).map((m) => m.path)) : null;

  const filtered = folderMovies().filter((m) => {
    if (!listsEpisodes && LumexShows.isEpisode(m)) return false;
    if (activeFilter === "archived") {
      if (!m.archived) return false;
    } else {
      if (m.archived) return false;
      if (activeFilter === "recent" && !isRecentMovie(m, now)) return false;
      if (activeFilter === "favorites" && !m.favorite) return false;
      if (continuePaths && !continuePaths.has(m.path)) return false;
      if (activeFilter === "cloud" && isLocalMovie(m)) return false;
      if (activeFilter === "local" && !isLocalMovie(m)) return false;
      if (activeFilter === "unwatched" && m.progress?.watched) return false;
      if (activeFilter === "watched" && !m.progress?.watched) return false;
      if (activeFilter === "history" && !(m.progress && m.progress.lastPlayedAt)) return false;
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
    const folderNames = Object.values(movieFolders).filter((folder) => folder.paths.includes(m.path)).map((folder) => folder.name).join(" ");
    const hay = `${m.originalTitle || ""} ${title} ${year || ""} ${m.path} ${metaText} ${isImax(m) ? "IMAX" : ""} ${folderNames} ${m.searchText || ""}`.toLowerCase();
    return q.split(/\s+/).every((tok) => hay.includes(tok));
  });

  filtered.sort((a, b) => {
    if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
    if (activeFilter === "recent") {
      return Date.parse(b.modTime) - Date.parse(a.modTime);
    }
    if (activeFilter === "continue") return (b._continueAt || "").localeCompare(a._continueAt || "");
    if (sortBy === "watched" || activeFilter === "history") {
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
    return (a.originalTitle || a._parsed.title).localeCompare(b.originalTitle || b._parsed.title, undefined, { sensitivity: "base", numeric: true });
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

let movieContextMenu = null;
let movieContextTarget = null;

function closeMovieContextMenu(restoreFocus = false) {
  if (!movieContextMenu) return;
  movieContextMenu.remove();
  movieContextMenu = null;
  if (restoreFocus && movieContextTarget?.isConnected) movieContextTarget.focus({ preventScroll: true });
  if (!restoreFocus) {
    selectedIdx = -1;
    movieContextTarget?.classList.remove("selected");
  }
  movieContextTarget = null;
}

function openCleanConfirmModal(movie) {
  document.querySelector(".movie-clean-dialog")?.remove();
  const dialog = document.createElement("dialog");
  dialog.className = "movie-clean-dialog";
  dialog.setAttribute("aria-labelledby", "movie-clean-title");
  const sizeText = humanSize(movie.size || 0);
  const alreadyRemuxed = isMovieCleaned(movie);
  dialog.innerHTML = `
    <div class="card-details-head"><h2 id="movie-clean-title">Clean movie (for TV/DLNA)</h2><button type="button" aria-label="Close" class="url-chip-btn">✕</button></div>
    <p style="margin:0 0 12px;color:var(--muted);line-height:1.45;">Clean <strong>${escapeHtml(movie._parsed?.title || movie.title || movie.name)}</strong> inside the sandbox, verify the result, and replace the cloud file. Standard cleaning rebuilds the container and preserves the encoded video and audio.</p>
    <div class="card-details-field"><span class="details-k">File size</span><span class="details-v">${escapeHtml(sizeText)}</span></div>
    <p style="margin:12px 0 16px;color:var(--muted);font-size:12.5px;line-height:1.45;">This will download <strong>${escapeHtml(sizeText)}</strong> and upload the cleaned copy through your encrypted cloud remote. Both count toward Drive quota. Progress and Cancel appear in Transfers.</p>
    <label class="confirm-check upload-move-check deep-clean-check" style="margin-bottom:16px;">
      <input type="checkbox" data-clean-deep ${alreadyRemuxed ? "checked disabled" : ""} />
      <span>Deep clean (re-encode). Runs in the background queue, one movie at a time, and may drop Dolby Vision or Atmos.</span>
    </label>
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
    deepCleanCheck.disabled = true;
    try {
      const result = await lumex.cleanMovie(movie.path, deepCleanCheck.checked);
      if (!result?.ok) throw new Error(result?.error || "Could not start cleaning job");
      close();
      showToast(result.queued ? "Deep Clean queued in Transfers" : "Cleaning started in Transfers", "ok");
      void pollJobs();
    } catch (err) {
      confirmBtn.disabled = false;
      deepCleanCheck.disabled = alreadyRemuxed;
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

/** Continue Watching cards resume playback directly (or raise the open player); every other card opens the movie page. */
function activateMovieItem(item, movie, idx) {
  // An "Up next" episode in Continue Watching starts playing, like a resumable card.
  if (isContinueWatchingItem(item) && (resumePosition(movie.progress) || (LumexShows.isEpisode(movie) && movie._upNext))) {
    if (playback.launchingMoviePath === movie.path || focusLivePlayback(movie)) return;
    // An external player we cannot raise: show the movie page rather than starting a second copy.
    if (playback.activePlayback.some((entry) => entry.path === movie.path)) { openMoviePage(movie, idx); return; }
    playMovie(movie, null, { resume: Boolean(resumePosition(movie.progress)), scope: movieItemScope(item) });
    return;
  }
  // A Watchlist card for a movie you don't have opens its TMDB page.
  openMoviePage(movie, idx, null, movie.discover || null);
}

/* Movie page (app/movie-page.js) */
const moviePageUi = window.LumexMoviePage.init({
  $, lumex, ICONS, LumexShows, mainPane, lastOpeningBackdropByPath,
  escapeHtml, formatDate, formatDuration, getMetaAudio, getMetaVideoCodec, hasResumeTimestamp, humanSize,
  imageLoadedClass, isDv, isImax, isLocalMovie, isMovieCleaned, isMovieMissing, movieLocation, movieResolutionLabel,
  playbackLabel, safeImageUrl,
  animateMoviePageExit, closeSharingPage, currentMovie, playEnter, renderMovies, syncHomeRowScrollButtons,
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
  openMoviePage, closeMoviePage, renderMoviePage, renderMovieFileDetails, moviePagePlayLabel, movieAverageBitrate, refreshDriveThroughput,
} = moviePageUi;
/* Backdrop rotation and ambient glow (app/ambient.js) */
const { reducedMotion, scheduleBackdropRotation, showBackdrop, updateAmbientGlow } = window.LumexAmbient.init({
  $, lumex, renderMovies,
  get moviePage() { return moviePage; },
  get activeFilter() { return activeFilter; },
  get activeFolder() { return activeFolder; },
});
reducedMotion?.addEventListener("change", () => { if (moviePage) scheduleBackdropRotation(moviePage); });

/** Whether navigateBack has somewhere to go; touchpad swipes only fire Back when it does. */
function hasBackTarget() {
  return Boolean(moviePage || storage.page || sharingPage || $("searchInput").value || activeFolder || activeFilter !== "all");
}

function navigateBack(source = "ui") {
  if (document.querySelector("dialog[open], .modal-backdrop.open")) return;
  // On Windows one mouse Back press arrives twice: as a DOM auxclick and as the
  // native app-command. Drop the echo from the other source; forward navigation resets this.
  const now = performance.now();
  if (lastBack.source !== source && now - lastBack.at < 150) return;
  lastBack = { source, at: now };
  if (moviePage) closeMoviePage();
  else if (storage.page) storageNavigateBack();
  else if (sharingPage) closeSharingPage();
  else if ($("searchInput").value) leaveSearch();
  else navigateViewBack();
}

/** Remembers the page and scroll position a search is leaving, once per search. */
function rememberSearchOrigin() {
  if (searchOrigin) return;
  searchOrigin = {
    scrollTop: moviePage
      ? moviePage.libraryScrollY
      : storage.page ? storage.page.returnScrollY : sharingPage ? sharingPage.returnScrollY : mainPane?.scrollTop || 0,
    movie: moviePage && !moviePage.jobKey ? { path: moviePage.path, returnIdx: moviePage.returnIdx } : null,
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
    const movie = allMovies.find((entry) => entry.path === origin.movie.path);
    if (movie) openMoviePage(movie, origin.movie.returnIdx);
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

/** A swipe that starts over something that can still scroll left scrolls it instead. */
function canScrollLeft(target) {
  for (let el = target instanceof Element ? target : null; el && el !== document.body; el = el.parentElement) {
    if (el.scrollLeft > 0 && el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

document.addEventListener("wheel", (event) => {
  // Ctrl is a pinch-zoom; Shift turns a mouse wheel horizontal.
  if (event.ctrlKey || event.shiftKey) return;
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? window.innerWidth : 1;
  if (!swipeGesture) {
    swipeGesture = {
      eligible: hasBackTarget() && !canScrollLeft(event.target),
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
function closeMoviePageOptions() {
  const options = $("moviePageOptions");
  if (!options?.matches(":popover-open")) return false;
  options.hidePopover();
  $("moviePageOptionsButton").focus({ preventScroll: true });
  return true;
}

$("moviePageContent").addEventListener("click", (event) => {
  const jobButton = event.target.closest("button[data-sj-action]");
  if (jobButton) {
    const entry = transfers.sidebarJobs.find((job) => job.key === jobButton.dataset.sjKey);
    if (entry && !jobButton.disabled) void runSidebarJobAction(jobButton.dataset.sjAction, entry, jobButton);
    return;
  }
  const scrollBtn = event.target.closest("button[data-row-scroll]");
  if (scrollBtn) {
    scrollRowStrip(scrollBtn);
    return;
  }
  const button = event.target.closest("[data-page-action]");
  const movie = moviePageMovie();
  if (button && moviePage && button.dataset.pageAction === "back") {
    navigateBack();
    return;
  }
  if (button && moviePage && button.dataset.pageAction.startsWith("backdrop-")) {
    const { pageAction, index } = button.dataset;
    if (pageAction === "backdrop-go") showBackdrop(moviePage, Number(index));
    return;
  }
  if (button && movie) {
    const action = button.dataset.pageAction;
    if (button.closest("#moviePageOptions")) closeMoviePageOptions();
    if (action === "toggle-synopsis") {
      moviePage.synopsisExpanded = !moviePage.synopsisExpanded;
      renderMoviePage();
      return;
    }
    if (action === "toggle-cast" || action === "toggle-studios") {
      const key = action === "toggle-cast" ? "castExpanded" : "studiosExpanded";
      moviePage[key] = !moviePage[key];
      renderMoviePage();
      return;
    }
    if (action === "open-similar") {
      const item = moviePage.similar?.find((entry) => entry.tmdbId === Number(button.dataset.tmdbId));
      const ownedMovie = item?.inLibrary && item.libraryPath ? allMovies.find((m) => m.path === item.libraryPath) : null;
      if (ownedMovie) openMoviePage(ownedMovie);
      else if (item) openDiscoverMoviePage({
        id: item.tmdbId,
        title: item.title,
        originalTitle: item.originalTitle,
        year: item.year,
        posterUrl: item.posterUrl,
        voteAverage: item.voteAverage,
        wellKnown: true,
      });
      return;
    }
    if (action === "search-person") {
      searchLibraryFor(button.dataset.person || "");
      return;
    }
    if (action === "toggle-details") {
      moviePage.fileDetailsExpanded = !moviePage.fileDetailsExpanded;
      renderMoviePage();
      return;
    }
    if (movie.discover) {
      if (action === "discover-watchlist") void window.LumexDiscoverWatchlist?.toggleWatchlistForDiscoverItem(movie.discover);
      else if (action === "find-index") void openMovieOnIndex(movie.discover);
      else if (action === "add-link") {
        setAddMode("url");
        setAddMovieDialog(true);
      }
      return;
    }
    // A transfer page only shows the synopsis and file details toggles; its path is not a library path.
    if (movie.transfer) return;
    runMovieAction(action, movie, action === "copy" ? null : button);
  }
});
$("moviePageContent").addEventListener("load", (event) => {
  if (event.target.matches?.("img")) markImageLoaded(event.target);
}, true);
$("moviePageContent").addEventListener("error", (event) => {
  if (event.target.matches(".movie-page-backdrop")) {
    // Drop only the broken image; the hero keeps rotating through the rest.
    const page = moviePage;
    if (!page) return;
    const index = page.backdrops.indexOf(event.target.getAttribute("src"));
    if (index < 0) return;
    page.backdrops.splice(index, 1);
    if (index < page.backdropIndex) page.backdropIndex--;
    page.backdropIndex = Math.min(page.backdropIndex, Math.max(0, page.backdrops.length - 1));
    if (index === 0 && page.backdrops.length) lastOpeningBackdropByPath.set(page.path, page.backdrops[0]);
    renderMoviePage();
    return;
  }
  if (event.target.matches("img")) event.target.hidden = true;
}, true);

async function toggleMovieWatched(movie, btn) {
  if (btn) btn.disabled = true;
  const watched = !movie.progress?.watched;
  try {
    const result = await lumex.setMovieWatched(movie.path, watched);
    if (!result.ok) throw new Error(result.error || "Could not save watched status");
    movie.progress = result.progress;
    const inContextMenu = Boolean(btn && movieContextMenu?.contains(btn));
    if (inContextMenu) {
      const label = watched ? "Mark as not watched" : "Mark as watched";
      btn.classList.toggle("is-watched", watched);
      btn.setAttribute("aria-pressed", watched ? "true" : "false");
      btn.title = label;
      btn.setAttribute("aria-label", label);
    }
    validateLibrarySelection();
    renderMovies({ keepContextMenu: inContextMenu });
    const path = movie.path;
    showUndoToast(watched ? "Marked as watched" : "Marked as not watched", () => undoMovieWatched(path, watched));
  } catch (err) { showToast(err.message || "Could not save watched status", "err"); }
  finally { if (btn) btn.disabled = false; }
}

/** Restore the watched flag; resume position and play count were never touched. */
async function undoMovieWatched(path, watched) {
  const movie = currentMovie(path);
  if (!movie || Boolean(movie.progress?.watched) !== watched) return;
  const result = await lumex.setMovieWatched(path, !watched);
  if (!result?.ok) throw new Error(result?.error || "Could not save watched status");
  (currentMovie(path) || movie).progress = result.progress;
  validateLibrarySelection();
  renderMovies();
  showToast(watched ? "Marked as not watched" : "Marked as watched", "ok");
}

async function resetMovieTimestamp(movie, btn, message = "Timestamp reset") {
  if (btn) btn.disabled = true;
  try {
    const result = await lumex.resetMovieProgress(movie.path);
    if (!result.ok) throw new Error(result.error || "Could not reset timestamp");
    movie.progress = result.progress;
    validateLibrarySelection();
    renderMovies();
    showToast(message, "ok");
  } catch (err) { showToast(err.message || "Could not reset timestamp", "err"); }
  finally { if (btn) btn.disabled = false; }
}

async function reprobeMovie(movie, btn) {
  if (btn) btn.disabled = true;
  try {
    const result = await lumex.reprobeMovie(movie.path);
    if (!result || !result.ok) throw new Error((result && result.error) || "Could not probe movie");
    const current = allMovies.find((entry) => entry.path === movie.path);
    for (const entry of new Set([movie, current, editModal.editingMovie])) {
      if (entry?.path !== movie.path) continue;
      entry.cacheKey = result.cacheKey;
      entry.meta = null;
      entry.probing = true;
    }
    if (editModal.editingMovie?.path === movie.path) $("editMovieBadges").innerHTML = renderBadges(editModal.editingMovie);
    validateLibrarySelection();
    renderMovies();
    clearTimeout(window._metaPollTimer);
    window._metaPollTimer = setTimeout(pollMeta, 800);
    showToast("Probing media labels…", "ok");
  } catch (err) { showToast(err.message || "Could not probe movie", "err"); }
  finally { if (btn) btn.disabled = false; }
}

async function toggleMovieFavorite(movie) {
  if (!movie) return;
  const nextFavorite = !movie.favorite;
  const path = movie.path;
  const label = movie._parsed ? movie._parsed.title : movie.name;
  if (!await setMovieFavoriteState(movie, nextFavorite)) return;
  showUndoToast(nextFavorite ? `Added "${label}" to Favorites` : `Removed "${label}" from Favorites`, async () => {
    const current = currentMovie(path);
    if (!current || Boolean(current.favorite) !== nextFavorite) return;
    if (await setMovieFavoriteState(current, !nextFavorite)) {
      showToast(nextFavorite ? `Removed "${label}" from Favorites` : `Added "${label}" to Favorites`, "ok");
    }
  });
}

/** Optimistically set the favorite flag, then save it. Resolves false (and reverts) on failure. */
async function setMovieFavoriteState(movie, nextFavorite) {
  const prevFavorite = Boolean(movie.favorite);
  const keyboardFocus = document.activeElement?.matches(".movie-card, .movie-row");
  movie.favorite = nextFavorite;
  renderMovies();
  if (nextFavorite && moviePage?.path === movie.path) {
    playEnter($("moviePageContent").querySelector('[data-page-action="favorite"]'), "pop");
  }
  if (keyboardFocus) {
    const index = window._renderedMovies.findIndex((entry) => entry.path === movie.path);
    const focusTarget = index >= 0
      ? $("movieList").querySelector(`:is(.movie-card, .movie-row)[data-idx="${index}"]`)
      : $("folderNav").querySelector('[data-sidebar-filter="favorites"]');
    focusTarget?.focus({ preventScroll: true });
  }
  try {
    const data = await lumex.setMovieFavorite(movie.path, nextFavorite);
    if (!data || !data.ok) throw new Error((data && data.error) || "Could not save favorites");
    movie.favorite = Boolean(data.favorite);
    movie.override = data.override || null;
    return true;
  } catch (err) {
    movie.favorite = prevFavorite;
    renderMovies();
    showToast(err.message || "Could not save favorites", "err");
    return false;
  }
}

function runMovieAction(action, movie, btn = null) {
  // Play on a movie that is already open raises its player instead of restarting it.
  if (action === "play") { if (!focusLivePlayback(movie)) playMovie(movie, btn); }
  else if (action === "share-tv") shareMovieToTv(movie, btn);
  else if (action === "toggle-tv-pick") toggleTvPickMovie(movie);
  else if (action === "clean") openCleanConfirmModal(movie);
  else if (action === "copy") copyUrl(movie, btn);
  else if (action === "download") downloadMovie(movie);
  else if (action === "edit") openEditModal(movie, Boolean(btn?.closest(".movie-page-file-details")));
  else if (action === "classify") LumexShows.openClassifyDialog([movie]);
  else if (action === "skip-markers") void skipMarkersEditor()?.open(movie);
  else if (action === "watched") toggleMovieWatched(movie, btn);
  else if (action === "favorite") toggleMovieFavorite(movie);
  else if (action === "watchlist") void window.LumexDiscoverWatchlist?.toggleWatchlistForLibraryMovie(movie);
  else if (action === "reset-progress") resetMovieTimestamp(movie, btn);
  else if (action === "reprobe") reprobeMovie(movie, btn);
  else if (action === "folders") openFolderPicker({ movie });
  else if (action === "archive") toggleArchiveMovie(movie, btn);
  else if (action === "delete") openDeleteModal(movie);
  else if (action === "remove-cache") removeFromCache(movie, btn);
  else if (action === "details") {
    if (moviePage?.path !== movie.path) openMoviePage(movie);
    if (moviePage?.path !== movie.path) return;
    if (!moviePage.fileDetailsExpanded) {
      moviePage.fileDetailsExpanded = true;
      renderMoviePage();
    }
    // Scroll to the heading after removing the entrance transform.
    $("moviePage").classList.remove("slide-in");
    requestAnimationFrame(() => {
      if (moviePage?.path !== movie.path) return;
      const heading = $("moviePageDetailsTitle");
      if (!heading) return;
      heading.focus({ preventScroll: true });
      // Scroll only the pane: scrollIntoView would also scroll the clipped
      // document and shift the page under the native window controls.
      const target = heading.closest(".movie-page-detail-section") || heading;
      const top = target.getBoundingClientRect().top - mainPane.getBoundingClientRect().top
        - mainPane.clientTop + mainPane.scrollTop;
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      mainPane.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? "auto" : "smooth" });
    });
  }
}

function openMovieContextMenu(item, x, y) {
  closeMovieContextMenu();
  const idx = Number(item.dataset.idx);
  const movie = (window._renderedMovies || [])[idx];
  // Not-owned Watchlist cards have no file to play, mark, or move.
  if (!movie || movie.discover) return;
  selectedIdx = idx;
  $("movieList").querySelectorAll(".movie-card, .movie-row").forEach((el) => {
    el.classList.toggle("selected", el === item);
  });
  movieContextTarget = item;
  const moviePath = movie.path;
  const isWatched = Boolean(movie.progress?.watched);
  const isFavorite = Boolean(movie.favorite);
  const resume = resumePosition(movie.progress);
  // A movie that is already open in a player can only be stopped, not started again.
  const liveSession = playback.activePlayback.slice().reverse().find((entry) => entry.path === moviePath);
  // Each inner array is one group; groups are split by a divider.
  const groups = [
    liveSession
      ? [{ action: "stop-playback", icon: ICONS.stop, label: "Stop playing" }]
      : resume
      ? [
        { action: "play", icon: ICONS.play, label: "Resume", hint: formatResumeClock(resume), cls: "primary", aria: `Resume from ${formatResumeClock(resume)}` },
        { action: "play-start", icon: ICONS.reset, label: "Play from start" },
      ]
      : [{ action: "play", icon: ICONS.play, label: "Play", cls: "primary" }],
    [
      { action: "watched", icon: ICONS.eye, label: isWatched ? "Mark as not watched" : "Mark as watched", cls: isWatched ? "is-watched" : "" },
      { action: "favorite", icon: ICONS.star, label: isFavorite ? "Remove from Favorites" : "Add to Favorites", cls: isFavorite ? "is-on" : "" },
      ...(window.LumexDiscoverWatchlist?.SVG ? [{
        action: "watchlist",
        icon: window.LumexDiscoverWatchlist.isMovieInWatchlist(movie)
          ? window.LumexDiscoverWatchlist.SVG.bookmarkFill
          : window.LumexDiscoverWatchlist.SVG.bookmark,
        label: window.LumexDiscoverWatchlist.isMovieInWatchlist(movie) ? "Remove from Watchlist" : "Add to Watchlist",
        cls: window.LumexDiscoverWatchlist.isMovieInWatchlist(movie) ? "is-on" : "",
      }] : []),
    ],
  ];
  if (movie.isVideo !== false) {
    groups.push([{ action: "classify", icon: LumexShows.TV_ICON, label: LumexShows.isEpisode(movie) ? "Edit episode info…" : "Movie or TV episode…" }]);
  }
  if (resume && !liveSession && isContinueWatchingItem(item)) {
    groups.push([{ action: "remove-continue", icon: ICONS.closeSm, label: "Remove from Continue Watching", cls: "subtle" }]);
  }
  const menu = document.createElement("div");
  menu.className = "movie-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `Actions for ${movie._parsed.title}`);
  menu.innerHTML = groups.map((group) => group.map(({ action, icon, label, hint, cls, aria }) => `
      <button type="button" role="menuitem" tabindex="-1" data-context-action="${action}" class="movie-menu-item${cls ? ` ${cls}` : ""}"${aria ? ` aria-label="${escapeHtml(aria)}"` : ""}>${icon}<span>${escapeHtml(label)}</span>${hint ? `<span class="movie-menu-hint">${escapeHtml(hint)}</span>` : ""}</button>
    `).join("")).join(`<div class="movie-menu-sep" role="separator"></div>`);
  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-context-action]");
    if (!btn) return;
    const action = btn.dataset.contextAction;
    const currentMovie = allMovies.find((m) => m.path === moviePath) || movie;
    closeMovieContextMenu(true);
    if (action === "stop-playback") {
      try {
        const result = await lumex.controlPlayback(liveSession.id, "stop");
        if (!result?.ok) throw new Error(result?.error || "Could not stop the player");
      } catch (err) {
        showToast(err.message || "Could not stop the player", "err");
      }
      refreshPlayback();
      return;
    }
    if (action === "remove-continue") {
      resetMovieTimestamp(currentMovie, null, "Removed from Continue Watching");
      return;
    }
    if (action === "play-start") {
      try {
        const result = await lumex.resetMovieProgress(currentMovie.path);
        if (!result?.ok) throw new Error(result?.error || "Could not reset timestamp");
        currentMovie.progress = result.progress;
      } catch (err) {
        showToast(err.message || "Could not reset timestamp", "err");
        return;
      }
      runMovieAction("play", currentMovie);
      return;
    }
    runMovieAction(action, currentMovie);
  });
  menu.addEventListener("contextmenu", (e) => e.preventDefault());
  document.body.appendChild(menu);
  movieContextMenu = menu;
  const margin = 8;
  menu.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - menu.offsetWidth - margin))}px`;
  menu.style.top = `${Math.max(margin, Math.min(y, window.innerHeight - menu.offsetHeight - margin))}px`;
  menu.querySelector("button").focus({ preventScroll: true });
}

for (const type of ["pointerover", "focusin"]) {
  $("movieList").addEventListener(type, (e) => {
    const btn = e.target.closest?.('button[data-action="play"][data-idx]');
    if (btn) {
      const movie = window._renderedMovies?.[Number(btn.dataset.idx)];
      prewarmStreamFor(movie);
      scheduleHoverPrefetch(movie);
      return;
    }
    const item = e.target.closest?.(".movie-card[data-idx], .movie-row[data-idx]");
    if (item && isContinueWatchingItem(item)) {
      const movie = window._renderedMovies?.[Number(item.dataset.idx)];
      prewarmStreamFor(movie);
      scheduleHoverPrefetch(movie);
    }
  });
}
for (const type of ["pointerout", "focusout"]) {
  $("movieList").addEventListener(type, (e) => {
    const target = e.target.closest?.('button[data-action="play"][data-idx], .movie-card[data-idx], .movie-row[data-idx]');
    if (!target) return;
    if (e.relatedTarget && target.contains(e.relatedTarget)) return;
    cancelHoverPrefetch();
  });
}

$("movieList").addEventListener("contextmenu", (e) => {
  const item = e.target.closest(".movie-card[data-idx], .movie-row[data-idx]");
  if (!item) return;
  e.preventDefault();
  const rect = item.getBoundingClientRect();
  openMovieContextMenu(item, e.clientX || rect.left + 16, e.clientY || rect.top + 16);
});
document.addEventListener("pointerdown", (e) => {
  if (!movieContextMenu || movieContextMenu.contains(e.target)) return;
  // Keep focus in the menu until the outside click can be consumed.
  if (e.button === 0) e.preventDefault();
  else closeMovieContextMenu();
}, true);
document.addEventListener("click", (e) => {
  if (!movieContextMenu || movieContextMenu.contains(e.target)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  closeMovieContextMenu();
}, true);
document.addEventListener("focusin", (e) => {
  if (movieContextMenu && !movieContextMenu.contains(e.target)) closeMovieContextMenu();
});
window.addEventListener("blur", () => closeMovieContextMenu());
window.addEventListener("resize", () => closeMovieContextMenu());
document.addEventListener("scroll", (e) => {
  if (movieContextMenu && !movieContextMenu.contains(e.target)) closeMovieContextMenu();
}, true);
document.addEventListener("keydown", (e) => {
  if (!movieContextMenu) {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      const item = e.target.closest(".movie-card[data-idx], .movie-row[data-idx]");
      if (item) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const rect = item.getBoundingClientRect();
        openMovieContextMenu(item, rect.left + 16, rect.top + 16);
      }
    }
    return;
  }
  e.stopImmediatePropagation();
  if (e.key === "Escape" || e.key === "Tab") {
    if (e.key === "Escape") e.preventDefault();
    closeMovieContextMenu(true);
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
    e.preventDefault();
    const items = [...movieContextMenu.querySelectorAll("button")];
    const current = items.indexOf(document.activeElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
      : (current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  } else if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    document.activeElement.click();
  } else {
    e.preventDefault();
  }
}, true);

function renderMovieCard(m, idx, opts = {}) {
  // Landscape episode cards show the show's art and name; the episode is on its own line.
  const title = opts.landscape && LumexShows.isEpisode(m) ? m.episode.show : m.originalTitle || m._parsed.title;
  const isExpanded = expandedPath === m.path;
  const isSelected = selectedIdx === idx;
  const streamUrl = movieLocation(m);
  const posterUrl = safeImageUrl(m.poster);
  const posterHtml = posterUrl
    ? `<img class="poster-img${imageLoadedClass(posterUrl)}" src="${escapeHtml(posterUrl)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
       <div class="poster-fallback" style="display:none;">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(title)}</span></div>`
    : (m.posterPending
      ? ""
      : `<div class="poster-fallback">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(title)}</span></div>`);

  const detailsOverlay = isExpanded ? `
    <div class="card-details-overlay" data-no-select="1">
      <div class="card-details-head">
        <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(title)}</span>
        <button class="url-chip-btn" type="button" data-action="details" data-idx="${idx}" title="Close details" aria-label="Close details">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>
      ${isImax(m) || (m.meta && !m.meta.error) ? `<div class="movie-specs" style="margin-top:0;">${renderBadges(m)}</div>` : ""}
      <div class="card-details-field"><span class="details-k">File</span><span class="details-v">${escapeHtml(m.localPath || m.path)}</span></div>
      <div class="card-details-field"><span class="details-k">Added</span><span class="details-v">${escapeHtml(formatDate(m.modTime))}</span></div>
      <div class="card-details-field"><span class="details-k">${isLocalMovie(m) ? "Location" : "Stream"}</span><span class="details-v">${escapeHtml(streamUrl)}</span></div>
    </div>` : "";

  if (opts.landscape) {
    const art = cardArtFor(m);
    const resume = resumePosition(m.progress);
    const total = Number(m.meta?.duration) || Number(m.progress?.durationSec) || 0;
    const progress = resume && total > resume ? resume / total : 0;
    const timeLeft = progress ? `${formatDuration(Math.max(60, total - resume))} left` : "";
    return `
    <div class="movie-card is-landscape ${isSelected ? "selected" : ""} ${isExpanded ? "expanded" : ""}" data-idx="${idx}" tabindex="0" aria-haspopup="menu">
      <div class="card-poster card-art${art.status === "pending" ? " is-loading" : ""}">
        <div class="card-art-media">${renderCardArtMedia(m, art)}</div>
        <div class="card-art-overlay">
          <div class="card-art-title">${renderCardArtTitle(art, title)}</div>
          ${LumexShows.landscapeMetaHtml(m)}
          ${timeLeft ? `<div class="card-art-row"><span class="card-art-meta">${escapeHtml(timeLeft)}</span></div>` : ""}
          ${progress ? `<div class="card-art-progress" role="progressbar" aria-label="Watched" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress * 100)}"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        </div>
        <div class="card-badges">${renderCardPills(m)}</div>
        ${resume ? `<button type="button" class="card-info-btn" data-action="open-page" data-idx="${idx}" title="Movie details" aria-label="Movie details for ${escapeHtml(title)}">${ICONS.info}</button>` : ""}
        <div class="poster-launch-spinner" aria-label="Opening movie" role="status"></div>
        ${detailsOverlay}
      </div>
    </div>`;
  }

  // Poster cards are art only: the poster carries the title, the movie page carries the details,
  // and a thin bar along the bottom edge marks a movie that is partly watched.
  const resume = resumePosition(m.progress);
  const total = Number(m.meta?.duration) || Number(m.progress?.durationSec) || 0;
  const progress = resume && total > resume ? resume / total : 0;

  return `
    <div class="movie-card ${isSelected ? "selected" : ""} ${isExpanded ? "expanded" : ""}" data-idx="${idx}" tabindex="0" aria-haspopup="menu">
      <div class="card-poster ${!posterUrl && m.posterPending ? "is-loading" : ""}${progress ? " has-progress" : ""}">
        ${posterHtml}
        ${!posterUrl && m.posterPending ? `<span class="sr-only">${escapeHtml(title)}</span>` : ""}
        <div class="card-badges">${renderCardPills(m)}</div>
        ${progress ? `<div class="card-poster-progress" role="progressbar" aria-label="Watched" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress * 100)}"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        <div class="poster-launch-spinner" aria-label="Opening movie" role="status"></div>
        ${detailsOverlay}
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
  document.querySelectorAll("#movieList .home-row, #moviePageContent .movie-page-similar").forEach((section) => {
    const strip = section.querySelector(".home-row-strip");
    const nav = section.querySelector(".home-row-nav");
    if (!strip || !nav) return;
    const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const hasOverflow = maxScroll > 2;
    nav.hidden = !hasOverflow;
    if (!hasOverflow) return;
    const prevBtn = nav.querySelector('[data-row-scroll="prev"]');
    const nextBtn = nav.querySelector('[data-row-scroll="next"]');
    if (prevBtn) prevBtn.disabled = strip.scrollLeft <= 1;
    if (nextBtn) nextBtn.disabled = strip.scrollLeft >= maxScroll - 1;
  });
}

window.addEventListener("resize", syncHomeRowScrollButtons);

/* Home shelf card art (app/card-art.js) */
const { cardArtFor, renderCardArtMedia, renderCardArtTitle, handleCardArtImageError } = window.LumexCardArt.init({
  $, lumex, ICONS, LumexShows, escapeHtml, imageLoadedClass, safeImageUrl,
});

function renderHomeRow(id, title, movies, rendered) {
  const cardsHtml = movies.map((m) => {
    const idx = rendered.length;
    rendered.push(m);
    return renderMovieCard(m, idx, { landscape: true });
  }).join("");
  return `
    <section class="home-row" data-home-row="${id}" aria-labelledby="homeRowTitle-${id}">
      <div class="home-section-head">
        <h2 class="home-row-title" id="homeRowTitle-${id}">${escapeHtml(title)}</h2>
        <div class="home-row-nav" hidden>
          <button class="home-row-scroll-btn" type="button" data-row-scroll="prev" aria-label="Scroll ${escapeHtml(title)} left" title="Scroll left">${ICONS.chevronLeft}</button>
          <button class="home-row-scroll-btn" type="button" data-row-scroll="next" aria-label="Scroll ${escapeHtml(title)} right" title="Scroll right">${ICONS.chevronRight}</button>
        </div>
      </div>
      <div class="home-row-strip is-landscape">${cardsHtml}</div>
    </section>`;
}

let renderedLibraryViewKey = null;

/** Fades the list in when the user switches what it shows (view, folder, search, filter, sort), not on polls. */
function animateLibraryViewChange() {
  const key = JSON.stringify([
    activeFolder, activeFilter, Boolean($("searchInput").value.trim()),
    $("homeFilterSelect")?.value, $("sortSelect")?.value,
  ]);
  if (key === renderedLibraryViewKey) return;
  renderedLibraryViewKey = key;
  const container = document.querySelector(".main-pane > .container");
  if (moviePage || container?.classList.contains("view-return")) return;
  playEnter($("movieList"));
}

function renderMovies(opts = {}) {
  const keepContextMenu = Boolean(opts.keepContextMenu && movieContextMenu);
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
    window._renderedMovies = [];
    renderMoviePage();
    updateStatsBar(allMovies.filter((m) => !m.archived).length);
    window.LumexDiscoverWatchlist.renderView(activeFilter);
    return;
  }
  window.LumexDiscoverWatchlist?.renderView(null);
  const isHome = !activeFolder && activeFilter === "all" && !hasSearch;

  if (!activeFolder && LumexShows.isShowView(activeFilter)) {
    const isShowPage = activeFilter !== LumexShows.SHOW_FILTER;
    if (isShowPage) topStrip.hidden = true;
    else dockLibraryControlsToHeader();
    filterWrap.hidden = true;
    list.classList.toggle("is-show-page", isShowPage);
    LumexShows.render(list);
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
      // One entry per show (its resumable or next episode) alongside movies with a resume point.
      const continueMovies = LumexShows.continueWatching(activeAll)
        .sort((a, b) => (livePaths.has(b.path) - livePaths.has(a.path))
          || (b._continueAt || "").localeCompare(a._continueAt || ""));
      const favoriteMovies = activeAll
        .filter((m) => m.favorite && !LumexShows.isEpisode(m))
        .sort((a, b) => (a.originalTitle || a._parsed.title).localeCompare(b.originalTitle || b._parsed.title, undefined, { sensitivity: "base", numeric: true }));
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
      if (showsRow) sections.push(showsRow);
      const onlyShows = showsRow && allFiltered.length === 0 && !activeAll.some((m) => !LumexShows.isEpisode(m));
      // Generated shelves (home-shelves.js): memoized, and never repeating Continue Watching or Favorites.
      // Their row ids are prefixed so none can match "continue", whose cards resume on click.
      for (const shelf of window.LumexHomeShelves?.compute(activeAll, [...continueMovies, ...favoriteMovies]) || []) {
        sections.push(renderHomeRow(`shelf-${shelf.id}`, shelf.title, shelf.items, rendered));
      }

      const allCardsHtml = allFiltered.length > 0
        ? allFiltered.map((m) => {
            const idx = rendered.length;
            rendered.push(m);
            return renderMovieCard(m, idx);
          }).join("")
        : `<div class="empty">
            <div class="empty-icon">${ICONS.film}</div>
            <strong>No matching movies</strong>
            <span>Try changing the filter.</span>
            <div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-action="clear-filter">Clear filter</button></div>
          </div>`;

      if (!onlyShows) sections.push(`
        <section class="home-section" data-home-row="all" aria-labelledby="homeRowTitle-all">
          <div class="home-section-head">
            <h2 class="home-row-title" id="homeRowTitle-all">All Movies</h2>
            <div class="home-section-controls" id="allMoviesControlsSlot"></div>
          </div>
          <div class="home-grid">${allCardsHtml}</div>
        </section>`);

      window._renderedMovies = rendered;
      renderMoviePage();
      updateStatsBar(allFiltered.length);
      if (selectedIdx >= rendered.length) selectedIdx = rendered.length - 1;

      list.classList.add("is-home");
      list.innerHTML = sections.join("");
      topStrip.hidden = true;
      filterWrap.hidden = false;
      const controlsSlot = $("allMoviesControlsSlot");
      if (controlsSlot && libraryControls) controlsSlot.appendChild(libraryControls);
      if (restoreControlFocus) $(focusedControlId)?.focus({ preventScroll: true });

      list.querySelectorAll(".home-row-strip").forEach((strip) => {
        strip.addEventListener("scroll", syncHomeRowScrollButtons, { passive: true });
      });
      queueMicrotask(syncHomeRowScrollButtons);

      if (keepContextMenu) {
        movieContextTarget = selectedIdx >= 0
          ? list.querySelector(`.movie-card[data-idx="${selectedIdx}"], .movie-row[data-idx="${selectedIdx}"]`)
          : null;
        if (movieContextTarget) movieContextTarget.classList.add("selected");
      }
      return;
    }
  }

  list.classList.remove("is-home");
  // The Continue Watching page uses the same landscape cards as the Home shelf.
  const isContinuePage = !activeFolder && activeFilter === "continue";
  list.classList.toggle("is-continue-page", isContinuePage);
  dockLibraryControlsToHeader();
  filterWrap.hidden = !(activeFolder || activeFilter === "all");
  if (restoreControlFocus) $(focusedControlId)?.focus({ preventScroll: true });

  const filtered = getFilteredMovies(now);
  window._renderedMovies = filtered;
  renderMoviePage();
  updateStatsBar(filtered.length);

  if (selectedIdx >= filtered.length) selectedIdx = filtered.length - 1;

  if (!filtered.length) {
    if (keepContextMenu) movieContextTarget = null;
    if (activeFilter === "favorites" && !hasSearch) {
      list.innerHTML = `<div class="empty"><div class="empty-icon">${ICONS.star}</div><strong>No favorites yet</strong><span>Open a movie and choose Add to Favorites.</span></div>`;
      return;
    }
    const hasHomeFilter = activeFilter === "all" && ($("homeFilterSelect")?.value || "all") !== "all";
    const isFiltered = hasSearch || activeFilter !== "all" || hasHomeFilter;
    // A plain search that misses is an answer ("you don't have it"), not a filter problem:
    // one quiet line, with the "Not in your library" row right below it.
    if (hasSearch && !activeFolder && activeFilter === "all" && !hasHomeFilter) {
      list.innerHTML = `<p class="search-no-match">No movies in your library match "${escapeHtml($("searchInput").value.trim())}"</p>`;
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

  list.innerHTML = filtered.map((m, idx) => renderMovieCard(m, idx, { landscape: isContinuePage })).join("");
  if (keepContextMenu) {
    movieContextTarget = selectedIdx >= 0
      ? list.querySelector(`.movie-card[data-idx="${selectedIdx}"], .movie-row[data-idx="${selectedIdx}"]`)
      : null;
    if (movieContextTarget) movieContextTarget.classList.add("selected");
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
});
const {
  summarizeUrl, setAddMode, setAddMovieDialog, addLocalMovies, addPathsToUploadQueue,
  pickLocalMovies, pickUploadFiles, renderUploadQueue, startLocalUpload,
} = addMovie;
/* Edit movie dialog (app/edit-modal.js) */
const editModal = window.LumexEditModal.init({
  $, lumex, ICONS,
  canCleanCloudMovie, escapeHtml, humanSize, isLocalMovie, isMovieMissing, parseTitle, renderBadges, resolveDisplay, safeImageUrl,
  showToast, openCleanConfirmModal, pollPosters, renderMovies, reprobeMovie,
  get expandedPath() { return expandedPath; },
  set expandedPath(value) { expandedPath = value; },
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
  if (!allMovies.length) renderSkeleton();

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

    const syncNote = lastSyncedAt
      ? `Last synced: ${formatDate(lastSyncedAt)}`
      : (seededFromMeta ? "Seeded from local cache — click Sync to refresh" : "Not synced yet");
    refreshBtn.title = `Sync library from cloud storage • ${syncNote}`;
    renderFooterStatus();

    validateLibrarySelection();
    renderMovies({ keepContextMenu: Boolean(opts.keepContextMenu) });
    window.LumexDiscoverWatchlist?.onLibraryOrCloudChanged({ reload: true });
    void migrateLegacyFavorites();

    if (!driveSpace) {
      refreshCachedSpace(false);
    }
    if (data.pendingProbes > 0) {
      window._metaPollTimer = setTimeout(pollMeta, 1200);
    }
    if (data.pendingPosters > 0) {
      window._posterPollTimer = setTimeout(pollPosters, 900);
    }
    lumex.prefetchContinueWatching?.().catch(() => {});
    if (refresh) {
      const driveCount = allMovies.filter((m) => !isLocalMovie(m)).length;
      showToast(`Synced ${driveCount} ${driveCount === 1 ? "file" : "files"} from cloud storage`, "ok");
    }
  } catch (err) {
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
    refreshBtn.classList.remove("spin");
    refreshBtn.disabled = false;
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
    if (expandedPath === movie.path) expandedPath = null;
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
  get expandedPath() { return expandedPath; },
  set expandedPath(value) { expandedPath = value; },
  set totalBytes(value) { totalBytes = value; },
});

/* Sharing page (sharing-page.js renders it; app.js owns navigation). */
function syncSharingNav() {
  const btn = $("sharingNavBtn");
  if (!btn) return;
  btn.classList.toggle("active", Boolean(sharingPage));
  btn.setAttribute("aria-pressed", String(Boolean(sharingPage)));
}

function openSharingPage() {
  if (!$("sharingPage")) return;
  if (sharingPage) {
    $("sharingPageTitle").focus({ preventScroll: true });
    return;
  }
  lastBack.at = -Infinity;
  const returnScrollY = storage.page ? storage.page.returnScrollY : mainPane.scrollTop;
  closeMoviePage(false);
  closeStoragePage(false);
  setSidebarOpen(false);
  sharingPage = { returnScrollY };
  $("sharingPage").hidden = false;
  playEnter($("sharingPage"));
  $("moviePageBack").disabled = false;
  $("railBackBtn").hidden = false;
  mainPane.scrollTop = 0;
  sharingCtl?.show();
  syncSharingNav();
  $("sharingPageTitle").focus({ preventScroll: true });
}

function closeSharingPage(restoreFocus = true) {
  if (!sharingPage) return;
  const { returnScrollY } = sharingPage;
  sharingPage = null;
  sharingCtl?.hide();
  $("sharingPage").hidden = true;
  $("moviePageBack").disabled = true;
  $("railBackBtn").hidden = true;
  syncSharingNav();
  playEnter(document.querySelector(".main-pane > .container"), "view-return");
  if (!restoreFocus) return;
  mainPane.scrollTop = returnScrollY;
  $("statsBar").focus({ preventScroll: true });
}

/* Cloud Storage page (app/storage-page.js) */
const storage = window.LumexStoragePage.init({
  $, lumex, ICONS, mainPane,
  escapeHtml, formatDate, humanSize, isLocalMovie, playEnter, showToast,
  closeMoviePage, closeSharingPage, setSidebarOpen,
  renderFooterStatus, renderMovies, updateStatsBar, validateLibrarySelection,
  get allMovies() { return allMovies; },
  set allMovies(value) { allMovies = value; },
  set totalBytes(value) { totalBytes = value; },
  get expandedPath() { return expandedPath; },
  set expandedPath(value) { expandedPath = value; },
  get driveSpace() { return driveSpace; },
  set driveSpace(value) { driveSpace = value; },
  get remoteName() { return remoteName; },
  get sharingPage() { return sharingPage; },
  get lastBack() { return lastBack; },
});
const { openStoragePage, closeStoragePage, storageNavigateBack, setStorageDir } = storage;
/* Playback (app/playback.js) */
const playback = window.LumexPlayback.init({
  $, lumex, ICONS, SIDEBAR_JOB_ICONS, LumexShows,
  escapeHtml, formatDuration, isLocalMovie, isMovieMissing, safeImageUrl, showToast,
  movieItemScope, moviePagePlayLabel, pollMeta, renderFooterStatus, renderMoviePage, renderMovies,
  // transfers.js is initialized further down, so resolve moviePageMovie when playback calls it.
  moviePageMovie: (page) => moviePageMovie(page),
  get allMovies() { return allMovies; },
  get isQuitting() { return isQuitting; },
  get moviePage() { return moviePage; },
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
  get moviePage() { return moviePage; },
});
const {
  pollJobs, refreshDeepCleanQueue, runSidebarJobAction, closeStopConfirm, moviePageMovie, patchMoviePageTransfer,
} = transfers;

/* Download dialog and stream URL copy (app/download-dialog.js) */
const { downloadMovie, copyUrl } = window.LumexDownloadDialog.init({
  $, lumex, ICONS,
  getMetaVideoCodec, humanSize, isLocalMovie, movieAverageBitrate, movieLocation,
  pollJobs, refreshDriveThroughput, renderFooterStatus, showToast,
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

  const ok = await startLocalUpload(videoPaths, dest, move, deepClean);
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

$("movieList").addEventListener("keydown", (e) => { LumexShows.handleListKeydown(e); }, true);
$("movieList").addEventListener("click", (e) => {
  if (LumexShows.handleListClick(e)) return;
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
    if (action === "open-page") {
      // Continue Watching cards resume on click; their info button opens the movie page instead.
      selectedIdx = Number(btn.dataset.idx);
      openMoviePage(movie, selectedIdx);
      return;
    }
    runMovieAction(action, movie, btn);
    return;
  }

  const item = e.target.closest(".movie-row[data-idx], .movie-card[data-idx]");
  if (item && !e.target.closest(".movie-details") && !e.target.closest(".card-details-overlay")) {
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
  closeSharingPage(false);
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
  closeSharingPage(false);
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
  syncDiscoverVisibility, discoverMovieFor, openDiscoverMoviePage,
} = window.LumexDiscoverSearch.init({
  $, lumex, ICONS, escapeHtml, imageLoadedClass, safeImageUrl, showToast, openMoviePage,
  get activeFilter() { return activeFilter; },
  get activeFolder() { return activeFolder; },
  get allMovies() { return allMovies; },
  get appInfo() { return appInfo; },
});

/* Keyboard Shortcuts */
document.addEventListener("keydown", (e) => {
  if ($("hdrDialog").open || $("downloadDialog").open) return;
  if ($("folderEditor").open || $("folderPicker").open || $("settingsDialog")?.open) return;
  const tag = document.activeElement ? document.activeElement.tagName : "";
  const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  const editModalOpen = $("editModalBackdrop").classList.contains("open");
  const stopModalOpen = $("stopModalBackdrop").classList.contains("open");
  const deleteModalOpen = $("deleteModalBackdrop").classList.contains("open");
  const modalOpen = editModalOpen || stopModalOpen || deleteModalOpen;
  if ($("addMovieDialog").open || ((moviePage || storage.page || sharingPage) && document.querySelector("dialog[open]"))) return;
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
      if (!closeMoviePageOptions()) closeMoviePage();
    } else if (storage.page) {
      storageNavigateBack();
    } else if (sharingPage) {
      closeSharingPage();
    } else if ($("searchInput").value) {
      searchOrigin = null;
      $("searchInput").value = "";
      updateSearchControls();
      renderMovies();
    } else if (expandedPath) {
      expandedPath = null;
      renderMovies();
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

  if (moviePage || storage.page || sharingPage) return;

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
    const focused = e.target.closest(".movie-card[data-idx], .movie-row[data-idx]");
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
    }
  });
}

/* Boot */
const { shareMovieToTv, toggleTvPickMovie } = window.LumexTvSettings.init({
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
  openSettingsToTab: (tabName) => {
    $("settingsBtn")?.click();
    setTimeout(() => $("settingsDialog")?.querySelector(`[data-settings-tab="${tabName}"]`)?.click(), 0);
  },
}) || null;
sharingCtl?.refreshNav();
$("settingsOpenSharingBtn")?.addEventListener("click", () => {
  $("settingsDialog")?.close();
  openSharingPage();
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
  openSettingsToTab: (tabName) => {
    $("settingsBtn")?.click();
    setTimeout(() => {
      const tab = $("settingsDialog")?.querySelector(`[data-settings-tab="${tabName}"]`);
      tab?.click();
    }, 0);
  },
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
setAddMode("url");
renderUploadQueue();
initAppInfo();
if (lumex && typeof lumex.getUpdateState === "function") {
  lumex.getUpdateState().then(renderUpdateState).catch(() => {});
}
loadLibrary(false).finally(() => {
  const splash = $("startupLoading");
  if (!splash) return;
  if (!motionAllowed()) return splash.remove();
  splash.style.pointerEvents = "none";
  // Hand off from the splash to the library rather than cutting to it.
  const fade = splash.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: "ease-out", fill: "forwards" });
  fade.finished.then(() => splash.remove(), () => splash.remove());
});
pollJobs();
pollDriveActivity();
refreshPlayback();
})();
