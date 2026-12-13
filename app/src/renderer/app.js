(() => {
"use strict";

const lumex = window.lumex;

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

const ICONS = {
  cloud: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a5 5 0 1 1 .8-9.94A7 7 0 0 1 21 11a3.5 3.5 0 0 1-1.5 7Z"/></svg>`,
  local: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>`,
  play: `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>`,
  copy: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  download: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M4 21h16"/></svg>`,
  edit: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`,
  archive: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>`,
  unarchive: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M12 17v-5"/><path d="m9.5 14.5 2.5-2.5 2.5 2.5"/></svg>`,
  trash: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
  check: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
  eye: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
  info: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`,
  folder: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  film: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/></svg>`,
  tv: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="7" width="20" height="15" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg>`,
  reset: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`,
  stop: `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>`,
  closeSm: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
  chevronLeft: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`,
  chevronRight: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`,
  home: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
  playCircle: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polygon points="10 8 16 12 10 16 10 8" fill="currentColor" stroke="none"/></svg>`,
  clock: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>`,
  star: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9Z"/></svg>`,
  plus: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`,
  external: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>`,
  warning: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
  link: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
};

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
// Cloud Storage page. Drive is listed once per session when the page first opens; Refresh lists it again. Never polled.
let storagePage = null;
let storageCache = null;
let storageListing = null;
const lastOpeningBackdropByPath = new Map();
let selectedIdx = -1;
let expandedPath = null;
let pendingUrl = "";
let addMode = "url";
let queuedUploadPaths = [];
let editingMovie = null;
let editDisplayTouched = false;
let editPosterTouched = false;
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
let activePlayback = [];
// The paths with a live player at the last poll, so Home re-sorts when one starts or ends.
let livePlaybackKey = "";
let playbackPollTimer = null;
let selectedPlaybackId = null;
let playbackControlInFlight = false;
let playbackPollInFlight = false;
let playbackSeeking = false;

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
  navigateToView, renderMovies, updateStatsBar, playMovie, focusLivePlayback, showToast, showUndoToast,
  currentMovie, refreshCloudState, loadLibrary, folderMovies,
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

function humanSize(bytes) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let b = Number(bytes) || 0;
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  if (i === 0) return `${b} ${u[i]}`;
  return `${b >= 100 ? b.toFixed(1) : b.toFixed(2)} ${u[i]}`;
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

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function safeImageUrl(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {}
  return "";
}

function basenameFromPath(filePath) {
  const clean = String(filePath || "").replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function parseTitle(filename) {
  let s = filename.replace(/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i, "");
  s = s.replace(/[._]/g, " ").replace(/\s+/g, " ").trim();

  let year = null;
  let cutIdx = s.length;

  const parenYear = s.match(/\(\s*((?:19|20)\d{2})\s*\)/);
  if (parenYear && parenYear.index > 0) {
    year = parenYear[1];
    cutIdx = Math.min(cutIdx, parenYear.index);
  } else {
    const yearRe = /\b((?:19\d{2}|20[0-3]\d))\b/g;
    let m;
    while ((m = yearRe.exec(s)) !== null) {
      if (m.index > 0) {
        year = m[1];
        cutIdx = Math.min(cutIdx, m.index);
        break;
      }
    }
  }

  const tagRe = /(?:^|\s)(?:2160p|1080p|720p|480p|4K|UHD|HDR10\+?P?|HDR|DV|Dolby|BluRay|Blu-Ray|BDRip|BRRip|WEB-DL|WEBRip|HDTV|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|10bit|8bit|HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|FLAC|AAC|EAC3|AC3|7\.1|5\.1|2\.0|7 1|5 1|2 0|Multi|FRENCH|GERMAN|SPANISH|HINDI|ESub|MSubs|\[)/i;
  const tagMatch = s.match(tagRe);
  if (tagMatch && tagMatch.index > 0) {
    cutIdx = Math.min(cutIdx, tagMatch.index);
  }

  let title = s.slice(0, cutIdx).replace(/[\s\-–—._([{~]+$/, "").trim();
  if (!title) title = s;
  return { title, year };
}

function formatDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function getMetaVideoCodec(meta) {
  if (!meta) return "";
  return meta.vcodec || meta.videoCodec || "";
}

function getMetaAudio(meta) {
  if (!meta) return "";
  if (meta.audio) return meta.audio;
  const parts = [];
  if (meta.audioCodec) parts.push(meta.audioCodec);
  if (meta.audioLayout) parts.push(meta.audioLayout);
  else if (meta.audioChannels) parts.push(`${meta.audioChannels}ch`);
  return parts.join(" ");
}

function isDv(m) {
  return Boolean(m.meta && m.meta.hdr && (m.meta.hdr.includes("DV") || m.meta.hdr.includes("Dolby")));
}

function isImax(m) {
  const imaxTag = /(?:^|[^a-z0-9])imax(?=$|[^a-z0-9])/i;
  return m.meta?.imax === true || imaxTag.test(m.name || "") || imaxTag.test(m.override?.title || "");
}

function isMovieCleaned(m) {
  return Boolean(m?.meta?.sanitized?.cleanedAt);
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

  $("folderNav").innerHTML = topHtml + libraryHtml + foldersHtml;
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
  moreWrap.hidden = false;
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

function summarizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    const segs = u.pathname.split("/").filter(Boolean);
    let tail = "";
    let detectedFile = "";
    if (segs.length) {
      let last = segs[segs.length - 1];
      try { last = decodeURIComponent(last); } catch {}
      tail = segs.length > 1 ? `/…/${last}` : `/${last}`;
      if (VIDEO_EXT_RE.test(last)) {
        detectedFile = last;
      }
    }
    const meta = u.search
      ? (rawUrl.length > 100 ? `signed · ${rawUrl.length} chars` : "query hidden")
      : (rawUrl.length > 70 ? `${rawUrl.length} chars` : "");
    return { host, tail, meta, detectedFile, label: `${host}${tail}` };
  } catch {
    return null;
  }
}

function setUrlChip(rawUrl) {
  const clean = (rawUrl || "").trim();
  const info = summarizeUrl(clean);
  if (!info || !/^https?:\/\//i.test(clean)) return false;

  pendingUrl = clean;
  $("urlInput").value = clean;
  $("urlChipHost").textContent = info.host;
  $("urlChipPath").textContent = info.tail || "/";
  $("urlChipMeta").textContent = info.meta;
  $("urlChipMeta").style.display = info.meta ? "" : "none";
  $("urlChipTitle").title = `${info.host}${info.tail || "/"} (${clean.length} characters)`;
  $("urlFieldBox").classList.add("has-chip");
  $("nameInput").placeholder = info.detectedFile ? `Auto: ${info.detectedFile}` : "Auto-detect from URL";
  return true;
}

function clearUrlChip(focusInput = true) {
  pendingUrl = "";
  $("urlInput").value = "";
  $("urlFieldBox").classList.remove("has-chip");
  $("nameInput").placeholder = "Auto-detect from URL";
  if (focusInput) $("urlInput").focus();
}

function revealRawUrl() {
  $("urlFieldBox").classList.remove("has-chip");
  $("urlInput").value = pendingUrl;
  $("urlInput").focus();
  $("urlInput").select();
}

function getActiveUrl() {
  return ($("urlFieldBox").classList.contains("has-chip") ? pendingUrl : $("urlInput").value).trim();
}

// Mirrors src/main/resume-position.ts; keep the two in sync. The credits window is the
// last 6% of the file, at least 5 s and at most 8 min.
function isPlaybackFinished(positionSec, durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || !Number.isFinite(positionSec)) return false;
  return durationSec - positionSec <= Math.min(480, Math.max(5, durationSec * 0.06));
}

/** Where the viewer stopped, or 0 when there is nothing worth resuming. */
function resumePosition(progress) {
  if (!progress || !Number.isFinite(progress.positionSec) || progress.positionSec <= 5) return 0;
  if (isPlaybackFinished(progress.positionSec, progress.durationSec)) return 0;
  return progress.positionSec;
}

/** Where resumed playback starts: 10 s before the saved point, never below 0. */
function resumeStart(progress) {
  const point = resumePosition(progress);
  return point > 0 ? Math.max(0, point - 10) : 0;
}

function hasResumeTimestamp(movie) {
  return resumePosition(movie?.progress) > 0;
}

function formatResumeClock(sec) {
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function playbackLabel(movie) {
  const progress = movie.progress;
  const resume = resumePosition(progress);
  if (resume) {
    const minutes = Math.floor(resume / 60);
    const seconds = Math.floor(resume % 60).toString().padStart(2, "0");
    return `Resume ${minutes}:${seconds}`;
  }
  if (progress?.watched) return "Watched";
  return progress?.lastPlayedAt ? `Played ${formatDate(progress.lastPlayedAt)}` : "";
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
  return Boolean(movie && movie.isVideo && !isLocalMovie(movie) && !isMovieMissing(movie) && !movie.discover);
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
    if (moviePage?.path === targetPath) {
      lumex.prefetchMovie?.(targetPath, "page").catch(() => {});
    }
  }, PAGE_PREFETCH_DWELL_MS);
}
function cancelHoverPrefetch() {
  clearTimeout(hoverPrefetchTimer);
  hoverPrefetchTimer = 0;
  hoverPrefetchPath = "";
}
function scheduleHoverPrefetch(movie) {
  if (!isPrefetchableDriveMovie(movie)) { cancelHoverPrefetch(); return; }
  if (hoverPrefetchPath === movie.path && hoverPrefetchTimer) return;
  cancelHoverPrefetch();
  const targetPath = movie.path;
  hoverPrefetchPath = targetPath;
  hoverPrefetchTimer = setTimeout(() => {
    hoverPrefetchTimer = 0;
    lumex.prefetchMovie?.(targetPath, "hover").catch(() => {});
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
    if (launchingMoviePath === movie.path || focusLivePlayback(movie)) return;
    // An external player we cannot raise: show the movie page rather than starting a second copy.
    if (activePlayback.some((entry) => entry.path === movie.path)) { openMoviePage(movie, idx); return; }
    playMovie(movie, null, { resume: Boolean(resumePosition(movie.progress)), scope: movieItemScope(item) });
    return;
  }
  // A Watchlist card for a movie you don't have opens its TMDB page.
  openMoviePage(movie, idx, null, movie.discover || null);
}

/** `returnIdx` is the card that opened the page; Home can show one movie in several rows. */
function openMoviePage(movie, returnIdx = -1, transfer = null, discover = null) {
  lastBack.at = -Infinity;
  closeStoragePage(false);
  cancelHoverPrefetch();
  prewarmStreamFor(movie);
  moviePage = {
    path: movie.path,
    openedAt: Date.now(),
    // Set while the page shows a TMDB search result the user does not own (see openDiscoverMoviePage).
    discover,
    discoverMovie: discover ? movie : null,
    // Set while the page shows a transfer that has no library movie yet.
    jobKey: transfer?.jobKey || null,
    jobPoster: transfer?.jobPoster || "",
    lastJobEntry: null,
    returnIdx,
    libraryScrollX: mainPane.scrollLeft,
    libraryScrollY: mainPane.scrollTop,
    metadataKey: null,
    description: null,
    synopsisExpanded: false,
    fileDetailsExpanded: false,
    castExpanded: false,
    studiosExpanded: false,
    markup: "",
    backdropIndex: 0,
    backdrops: [],
    backdropPaused: false,
    backdropTimer: 0,
  };
  $("moviePage").classList.add("slide-in");
  $("moviePage").hidden = false;
  $("moviePageBack").disabled = false;
  $("railBackBtn").hidden = false;
  renderMoviePage();
  if (!discover && !transfer) {
    schedulePagePrefetch(movie);
    if (!isLocalMovie(movie)) {
      // The page prefetch itself usually produces a fresh sample a few seconds later.
      refreshDriveThroughput();
      const page = moviePage;
      // Fast links finish the window in seconds; slow ones are sampled when the 30 s fill times out.
      for (const delay of [8_000, 35_000]) setTimeout(() => { if (moviePage === page) refreshDriveThroughput(); }, delay);
    }
  }
  $("moviePageTitle").focus({ preventScroll: true });
  mainPane.scrollTo(0, 0);
}

// Passive single-stream Drive speed measured from prefetch fills (null until one has run).
// Warn when it leaves less than ~30% headroom over the movie's average bitrate.
const BANDWIDTH_HEADROOM = 1.3;
let driveThroughput = null;
function refreshDriveThroughput() {
  lumex.getDriveThroughput?.().then((estimate) => {
    const prev = driveThroughput?.bitsPerSecond ?? null;
    driveThroughput = estimate || null;
    if ($("downloadDialog").open) $("downloadCloudSpeed").dispatchEvent(new Event("input"));
    if ((driveThroughput?.bitsPerSecond ?? null) !== prev && moviePage) renderMoviePage();
  }).catch(() => {});
}

function movieAverageBitrate(movie) {
  const meta = movie.meta?.error ? {} : (movie.meta || {});
  if (meta.bitrate > 0) return meta.bitrate;
  const duration = Number(meta.duration);
  return movie.size > 0 && duration > 0 ? (movie.size * 8) / duration : 0;
}

function renderBandwidthWarning(movie) {
  const speed = driveThroughput?.bitsPerSecond;
  const bitrate = movieAverageBitrate(movie);
  if (!(speed > 0) || !(bitrate > 0) || speed >= bitrate * BANDWIDTH_HEADROOM) return "";
  const mbps = (bps) => Math.max(1, Math.round(bps / 1e6));
  return `<p class="movie-page-meta movie-page-bandwidth-warning" role="note">${ICONS.warning}<span>Streaming from your cloud drive measured about ${mbps(speed)} Mb/s, but this movie averages ${mbps(bitrate)} Mb/s, so it may pause to buffer. This is most likely your internet connection, though the cloud host can also be slow at times.</span></p>`;
}

function moviePagePlayLabel(movie) {
  if (liveControllablePlayback(movie)) return "Show player";
  return hasResumeTimestamp(movie) ? playbackLabel(movie) : "Play";
}

const MOVIE_CAST_PREVIEW = 8;
const MOVIE_STUDIOS_PREVIEW = 2;

/** "(voice)" and "(uncredited)" become a muted tag so the character name scans cleanly. */
function splitCastCharacter(character = "") {
  const notes = [];
  const name = character.replace(/\s*\(([^()]{1,24})\)/g, (_, note) => { notes.push(note.trim()); return ""; }).trim();
  return { name, notes: notes.filter(Boolean) };
}

function castInitials(name) {
  const words = name.split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] || "") + (words.length > 1 ? words.at(-1)[0] : "")).toUpperCase();
}

function renderMovieCast(roles, expanded) {
  const shown = expanded ? roles : roles.slice(0, MOVIE_CAST_PREVIEW);
  const people = shown.map(({ name, character, photoUrl }) => {
    const photo = safeImageUrl(photoUrl);
    const role = splitCastCharacter(character);
    return `<li class="movie-cast-person">
      <button class="movie-cast-link" type="button" data-page-action="search-person" data-person="${escapeHtml(name)}" title="Find ${escapeHtml(name)} in your library">
        <span class="movie-cast-photo" aria-hidden="true">
          <span class="movie-cast-initials">${escapeHtml(castInitials(name))}</span>
          ${photo ? `<img class="${imageLoadedClass(photo).trim()}" src="${escapeHtml(photo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}
        </span>
        <span class="movie-cast-name">${escapeHtml(name)}</span>
        ${role.name ? `<span class="movie-cast-role">${escapeHtml(role.name)}</span>` : ""}
        ${role.notes.map((note) => `<span class="movie-cast-note">${escapeHtml(note)}</span>`).join("")}
      </button>
    </li>`;
  }).join("");
  const more = roles.length > MOVIE_CAST_PREVIEW
    ? `<button class="btn movie-about-more" type="button" data-page-action="toggle-cast" aria-expanded="${Boolean(expanded)}" aria-controls="moviePageCast">${expanded ? "Show less" : `Show all ${roles.length}`}</button>`
    : "";
  return `<div class="movie-about-cast">
    <div class="movie-about-subheading"><h3>Cast</h3>${more}</div>
    <ul id="moviePageCast" class="movie-cast-list">${people}</ul>
  </div>`;
}

function renderMovieAbout(description, imdbRating, reveal = "", { castExpanded = false, studiosExpanded = false } = {}) {
  const { directors, writers, roles, releaseDate, swedishCertification, studios, originalLanguage } = description?.details || {};
  const hasImdbRating = Number.isFinite(imdbRating);
  const language = originalLanguage && new Intl.DisplayNames(undefined, { type: "language", fallback: "none" }).of(originalLanguage);
  const released = releaseDate && new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" })
    .format(new Date(releaseDate));
  const castRoles = roles?.length ? roles : (description?.cast || []).map((name) => ({ name, character: "" }));
  const studioList = studios || [];
  const hiddenStudios = studiosExpanded ? 0 : Math.max(0, studioList.length - MOVIE_STUDIOS_PREVIEW);
  const studioText = escapeHtml(studioList.slice(0, studioList.length - hiddenStudios).join(", "));
  const studiosValue = studioList.length && `${studioText}${hiddenStudios || studioList.length > MOVIE_STUDIOS_PREVIEW
    ? ` <button class="btn movie-about-more is-inline" type="button" data-page-action="toggle-studios" aria-expanded="${Boolean(studiosExpanded)}">${hiddenStudios ? `+${hiddenStudios} more` : "Less"}</button>`
    : ""}`;
  const rating = hasImdbRating
    ? `<span class="movie-about-rating"><span class="movie-rating-star" aria-hidden="true">★</span><strong>${imdbRating.toFixed(1)}</strong><span class="movie-about-rating-scale">/ 10</span></span>`
    : "";
  const facts = [
    [directors?.length > 1 ? "Directors" : "Director", escapeHtml(directors?.join(", ") || "")],
    ["Writers", escapeHtml(writers?.join(", ") || "")],
    ["Released", escapeHtml(released || "")],
    ["Age rating (Sweden)", swedishCertification ? `<span class="movie-age-rating">${escapeHtml(swedishCertification)}</span>` : ""],
    ["IMDb rating", rating],
    ["Original language", escapeHtml(language || "")],
    [studioList.length > 1 ? "Studios" : "Studio", studiosValue],
  ].filter(([, html]) => html);
  if (!castRoles.length && !facts.length) return "";
  const attribution = [
    hasImdbRating ? "Information courtesy of IMDb (https://www.imdb.com). Used with permission." : "",
    description?.source === "TMDB" ? "Cast, credits and photos from TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB." : "",
  ].filter(Boolean);
  return `<section class="movie-page-about movie-page-detail-section${reveal}" aria-labelledby="moviePageAboutTitle">
    <div class="movie-page-detail-heading"><h2 id="moviePageAboutTitle">About the movie</h2></div>
    ${castRoles.length ? renderMovieCast(castRoles, castExpanded) : ""}
    ${facts.length ? `<dl class="movie-about-facts">${facts.map(([label, html]) => `<div class="movie-about-fact"><dt>${label}</dt><dd>${html}</dd></div>`).join("")}</dl>` : ""}
    ${attribution.map((line) => `<p class="movie-page-attribution">${line}</p>`).join("")}
  </section>`;
}

/** "More like this": TMDB recommendations + similar for the open movie, minus what the library already has. */
function loadSimilarMovies(page, tmdbId) {
  if (page.similarFor === tmdbId) return;
  page.similarFor = tmdbId;
  page.similar = null;
  lumex.getSimilarMovies?.(tmdbId).then((res) => {
    if (moviePage !== page || page.similarFor !== tmdbId) return;
    page.similar = res?.ok ? res.items : [];
    if (page.similar.length) renderMoviePage();
  }).catch(() => {});
}

function renderSimilarMovies(items) {
  if (!items?.length) return "";
  const cards = items.map((item) => {
    const poster = safeImageUrl(item.posterUrl || "");
    const label = item.year ? `${item.title} (${item.year})` : item.title;
    return `<li><button class="movie-card discover-card movie-similar-card" type="button" data-page-action="open-similar" data-tmdb-id="${item.tmdbId}" title="${escapeHtml(label)}" aria-label="${escapeHtml(`${label}, not in your library`)}">
      <div class="card-poster">
        ${poster
          ? `<img class="poster-img${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
          : `<div class="poster-fallback">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(label)}</span></div>`}
      </div>
    </button></li>`;
  }).join("");
  return `<section class="movie-page-similar movie-page-detail-section" aria-labelledby="moviePageSimilarTitle">
    <div class="movie-page-detail-heading">
      <h2 id="moviePageSimilarTitle">More like this</h2>
      <div class="home-row-nav" hidden>
        <button class="home-row-scroll-btn" type="button" data-row-scroll="prev" aria-label="Scroll More like this left" title="Scroll left">${ICONS.chevronLeft}</button>
        <button class="home-row-scroll-btn" type="button" data-row-scroll="next" aria-label="Scroll More like this right" title="Scroll right">${ICONS.chevronRight}</button>
      </div>
    </div>
    <ul class="movie-similar-list home-row-strip">${cards}</ul>
  </section>`;
}

// File details is a collapsible spec sheet: a one-line format summary at rest,
// compact label/value rows when expanded. Movie facts (year, runtime, genres)
// live in the hero and About the movie, so they are not repeated here.
function renderMovieFileDetails(movie, expanded, action) {
  const meta = movie.meta?.error ? {} : (movie.meta || {});
  const local = isLocalMovie(movie);
  const transfer = movie.transfer;
  const fps = Number(meta.fps);
  const resolution = [meta.resolution, meta.width && meta.height ? `${meta.width} × ${meta.height}` : ""]
    .filter(Boolean).join(" · ");
  const size = movie.size > 0 ? humanSize(movie.size) : "";
  const copyButton = `<button class="btn btn-icon movie-spec-copy" type="button" data-page-action="copy" aria-label="${local ? "Copy local file path" : "Copy stream URL"}" title="${local ? "Copy local file path" : "Copy stream URL"}">${ICONS.copy}</button>`;
  const streamUrl = !local && !transfer && streamBase ? movieLocation(movie) : "";
  const summary = [meta.resolution, meta.hdr, getMetaVideoCodec(meta), getMetaAudio(meta), size, transfer ? transfer.type.label : local ? "Local" : "Cloud"]
    .filter(Boolean);
  const groups = [
    ["Video", [
      ["Resolution", resolution],
      ["Presentation", isImax(movie) ? "IMAX" : ""],
      ["Dynamic range", meta.hdr],
      ["Video codec", getMetaVideoCodec(meta)],
      ["Frame rate", Number.isFinite(fps) && fps > 0 ? `${Number(fps.toFixed(2))} fps` : ""],
      ["Bit depth", meta.bitDepth > 0 ? `${meta.bitDepth}-bit` : ""],
      ["Bitrate", meta.bitrate > 0 ? `${(meta.bitrate / 1e6).toFixed(1)} Mb/s` : ""],
    ]],
    ["Audio & subtitles", [
      ["Audio format", getMetaAudio(meta)],
      ["Audio tracks", meta.audioTracks],
      ["Subtitle tracks", meta.subtitleTracks],
      ["TV compatibility", isMovieCleaned(movie) ? (movie.meta.sanitized.mode === "reencode" ? "Deep Cleaned" : "Cleaned") : ""],
    ]],
    ["Skip markers", transfer || !window.LumexSkipMarkers ? []
      : window.LumexSkipMarkers.summaryRows(movie, activePlayback.slice().reverse().find((entry) => entry.path === movie.path))],
    ["File", [
      ...(transfer ? [
        ["Source", { text: transfer.job.localPath || transfer.job.url || movie.name, mono: true }],
        ["Destination", { text: transfer.job.dest || "", mono: true }],
      ] : [
        ["Location", { text: movie.localPath || movie.path, mono: true, extra: local ? copyButton : "" }],
        ["Storage", local ? "On this computer" : "Cloud storage"],
      ]),
      ["Size", size],
      ["Modified", movie.modTime && formatDate(movie.modTime)],
      ["File analysis", movie.probing ? "Analyzing…" : ""],
      ["Last probed", meta.probedAt > 0 ? formatDate(meta.probedAt) : ""],
      ["Stream URL", streamUrl && { text: streamUrl, mono: true, extra: copyButton }],
    ]],
  ];
  const specs = groups.map(([heading, fields]) => {
    const rows = fields.filter(([, value]) => value != null && value !== "" && value.text !== "");
    if (!rows.length) return "";
    return `<div class="movie-spec-group">
      <h3>${heading}</h3>
      <dl>${rows.map(([label, value]) => {
        const { text, mono, extra = "" } = typeof value === "object" ? value : { text: value };
        return `<div class="movie-spec-row"><dt>${label}</dt><dd><span class="movie-spec-value${mono ? " is-mono" : ""}"${mono ? ` title="${escapeHtml(text)}"` : ""}>${escapeHtml(text)}</span>${extra}</dd></div>`;
      }).join("")}</dl>
    </div>`;
  }).join("");
  return `<section class="movie-page-file-details movie-page-detail-section${expanded ? " is-expanded" : ""}" aria-labelledby="moviePageDetailsTitle">
    <h2 class="movie-page-file-heading">
      <button id="moviePageDetailsTitle" class="movie-page-file-toggle" type="button" data-page-action="toggle-details" aria-expanded="${Boolean(expanded)}" aria-controls="moviePageFileSpecs">
        <span class="movie-page-file-label">File details</span>
        <span class="movie-page-file-summary">${summary.map((item) => `<span>${escapeHtml(item)}</span>`).join("")}</span>
        <span class="movie-page-file-chevron" aria-hidden="true">${ICONS.chevronRight}</span>
      </button>
    </h2>
    <div id="moviePageFileSpecs" class="movie-page-file-body"${expanded ? "" : " hidden"}>
      <div class="movie-spec-grid">${specs}</div>
      ${transfer ? "" : `<div class="movie-page-file-footer">${action("edit", "Edit movie", ICONS.edit)}${movie.isVideo && window.LumexSkipMarkers ? action("skip-markers", "Skip markers", ICONS.clock) : ""}</div>`}
    </div>
  </section>`;
}

function closeMoviePage(restoreFocus = true) {
  if (!moviePage) return;
  const { path, openedAt, returnIdx, libraryScrollX, libraryScrollY } = moviePage;
  clearTimeout(pagePrefetchTimer);
  pagePrefetchTimer = 0;
  if (pagePrefetchPath === path) pagePrefetchPath = "";
  if (openedAt && Date.now() - openedAt < 1500) {
    lumex.cancelMoviePrefetch?.(path).catch(() => {});
  }
  const rendered = window._renderedMovies || [];
  const index = rendered[returnIdx]?.path === path ? returnIdx : rendered.findIndex((movie) => movie.path === path);
  clearTimeout(moviePage.backdropTimer);
  animateMoviePageExit();
  moviePage = null;
  $("moviePage").hidden = true;
  updateAmbientGlow();
  playEnter(document.querySelector(".main-pane > .container"), "view-return");
  $("moviePageBack").disabled = true;
  $("railBackBtn").hidden = true;
  $("moviePageContent").replaceChildren();
  if (!restoreFocus) return;
  const card = $("movieList").querySelector(`:is(.movie-card, .movie-row)[data-idx="${index}"]`);
  (card || $("searchInput")).focus({ preventScroll: true });
  mainPane.scrollTo(libraryScrollX, libraryScrollY);
}

function renderMoviePage() {
  const page = moviePage;
  if (!page) return;
  const movie = moviePageMovie(page);
  if (!movie) return closeMoviePage();
  const transfer = movie.transfer || null;
  const { title, year } = movie._parsed;
  const poster = safeImageUrl(movie.poster);
  const metadataKey = JSON.stringify([title, year, poster]);
  if (page.metadataKey !== metadataKey) {
    page.metadataKey = metadataKey;
    page.description = null;
    page.imdbRating = null;
    page.backdrops = [];
    page.backdropIndex = 0;
    // Movies the user doesn't own are only browsed: their description stays in memory, never on disk.
    // An episode page describes its show; episode titles never go to the movie lookup.
    const descriptionRequest = LumexShows.isEpisode(movie)
      ? lumex.getShowDescription?.(movie.episode.show, movie.episode.showYear)
      : lumex.getMovieDescription?.(title, year, poster, Boolean(page.discover));
    page.descriptionPending = Boolean(descriptionRequest);
    descriptionRequest?.catch(() => null).then((description) => {
      if (moviePage !== page || page.metadataKey !== metadataKey) return;
      page.descriptionPending = false;
      page.description = description;
      page.revealDescription = true;
      if (description?.tmdbId && !LumexShows.isEpisode(movie) && !movie.transfer) loadSimilarMovies(page, description.tmdbId);
      const urls = description?.backdropUrls?.length ? description.backdropUrls : [description?.backdropUrl];
      const backdrops = [...new Set(urls.map(safeImageUrl).filter(Boolean))];
      for (let i = backdrops.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [backdrops[i], backdrops[j]] = [backdrops[j], backdrops[i]];
      }
      if (backdrops.length > 1 && backdrops[0] === lastOpeningBackdropByPath.get(page.path)) {
        const j = 1 + Math.floor(Math.random() * (backdrops.length - 1));
        [backdrops[0], backdrops[j]] = [backdrops[j], backdrops[0]];
      }
      page.backdrops = backdrops;
      if (backdrops.length) lastOpeningBackdropByPath.set(page.path, backdrops[0]);
      const currentMovie = allMovies.find((entry) => entry.path === page.path);
      if (currentMovie && description) {
        const nextSearchText = [
          description.overview,
          ...(description.genres || []),
          ...(description.cast || []),
          description.imdbId,
          ...(description.details?.directors || []),
          ...(description.details?.writers || []),
          ...(description.details?.roles || []).flatMap((r) => [r.name, r.character]),
          ...(description.details?.studios || []),
          description.details?.originalLanguage,
          description.details?.swedishCertification,
          description.details?.releaseDate,
        ].filter(Boolean).join(" ").toLowerCase();
        if (nextSearchText) currentMovie.searchText = nextSearchText;
      }
      if (currentMovie && description?.originalTitle && currentMovie.originalTitle !== description.originalTitle) {
        currentMovie.originalTitle = description.originalTitle;
        renderMovies();
      } else {
        renderMoviePage();
      }
      if (description?.imdbId) {
        lumex.getImdbRating?.(description.imdbId, Boolean(page.discover)).then((rating) => {
          if (moviePage !== page || page.metadataKey !== metadataKey) return;
          page.imdbRating = rating;
          renderMoviePage();
        }).catch(() => {});
      }
    }).catch(() => {});
  }
  const description = page.description;
  const backdrops = page.backdrops;
  // Fade the description in on the one render where it arrives; later renders show it at rest.
  const reveal = page.revealDescription ? " content-reveal" : "";
  page.revealDescription = false;
  const pendingCopy = page.descriptionPending
    ? `<div class="movie-page-skeleton" aria-hidden="true"><span class="skel skel-genres"></span><span class="skel skel-line"></span><span class="skel skel-line"></span><span class="skel skel-line skel-short"></span></div>`
    : "";
  const useBackdropLayout = page.descriptionPending || backdrops.length > 0;
  const duration = movie.meta?.duration || description?.runtime;
  const genres = description?.genres.join(" · ");
  const overview = description?.overview.trim() || "";
  const excerptLimit = 235;
  const hasMore = overview.length > excerptLimit;
  const excerpt = hasMore ? overview.slice(0, excerptLimit).replace(/\s+\S*$/, "").trimEnd() + "…" : overview;
  const synopsis = page.synopsisExpanded ? overview : excerpt;
  const resolution = movieResolutionLabel(movie);
  const hdr = movie.meta?.error ? "" : movie.meta?.hdr;
  const dynamicRange = hdr && (isDv(movie)
    ? '<img class="movie-page-format-logo" src="format-logos/dolby-vision.png" alt="Dolby Vision">'
    : /^(HDR|HLG)/i.test(hdr) ? '<img class="movie-page-format-logo" src="format-logos/hdr.svg" alt="HDR">' : "");
  const resolutionText = resolution === "4K" ? '<span class="movie-page-uhd">4K</span>' : resolution;
  const certification = description?.details?.swedishCertification;
  const heroRating = Number.isFinite(page.imdbRating)
    ? `<span class="movie-page-imdb" title="IMDb rating"><span class="movie-rating-star" aria-hidden="true">★</span> ${page.imdbRating.toFixed(1)} <span class="movie-page-imdb-label">IMDb</span></span>`
    : "";
  const facts = [heroRating, escapeHtml(year || description?.year || ""), formatDuration(duration),
    certification ? `<span class="movie-age-rating" title="Age rating (Sweden)">${escapeHtml(certification)}</span>` : "",
    resolutionText, dynamicRange]
    .filter(Boolean).join(" · ");
  const played = Boolean(movie.progress?.watched);
  const favorite = Boolean(movie.favorite);
  const inWatchlist = Boolean(window.LumexDiscoverWatchlist?.isMovieInWatchlist?.(movie));
  const dwSvg = window.LumexDiscoverWatchlist?.SVG;
  const local = isLocalMovie(movie);
  const missing = isMovieMissing(movie);
  const action = (name, label, icon, variant = "", pressed) =>
    `<button class="btn ${variant}" type="button" data-page-action="${name}"${pressed === undefined ? "" : ` aria-pressed="${pressed}"`}>${icon}<span>${escapeHtml(label)}</span></button>`;
  // A divider goes before each of these: organize / info / progress / destructive.
  const PAGE_OPTION_GROUP_STARTS = new Set(["details", "watched", "delete"]);
  const options = [
    ["folders", "Manage folders", ICONS.folder],
    ["edit", "Edit movie", ICONS.edit],
    ["details", "File details", ICONS.info],
    ["copy", local ? "Copy local file path" : "Copy stream URL", ICONS.copy],
    ...(!local && !missing ? [["download", "Download", ICONS.download]] : []),
    ["watched", played ? "Mark as not watched" : "Mark as watched", ICONS.eye],
    ...(hasResumeTimestamp(movie) ? [["reset-progress", "Reset timestamp", ICONS.reset]] : []),
    ["archive", movie.archived ? "Restore from archive" : "Archive", movie.archived ? ICONS.unarchive : ICONS.archive],
    ["delete", local ? "Remove local movie" : "Delete from cloud storage", ICONS.trash],
    ...(missing ? [["remove-cache", "Remove missing entry", ICONS.trash]] : []),
  ];
  const markup = `
    <div class="movie-page-overview">
    <div class="movie-page-hero${useBackdropLayout ? " has-backdrop" : ""}${page.descriptionPending ? " is-pending" : ""}" aria-busy="${Boolean(page.descriptionPending)}">
      ${backdrops.map((url, i) => `<img class="movie-page-backdrop${i === page.backdropIndex ? " is-active" : ""}${imageLoadedClass(url)}" src="${escapeHtml(url)}" alt="" referrerpolicy="no-referrer">`).join("")}
      ${backdrops.length > 1 ? `<div class="movie-page-backdrop-nav" role="group" aria-label="Backdrops">${backdrops.map((_, i) => `<button class="movie-page-backdrop-dot${i === page.backdropIndex ? " is-active" : ""}" type="button" data-page-action="backdrop-go" data-index="${i}" aria-label="Show backdrop ${i + 1} of ${backdrops.length}"${i === page.backdropIndex ? ' aria-current="true"' : ""}></button>`).join("")}</div>` : ""}
      <button class="btn movie-page-back-button" type="button" data-page-action="back" aria-label="Back to library" title="Back to library">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>
      </button>
      ${transfer || page.discover ? "" : `<div id="moviePageOptions" class="movie-page-options" popover="auto" role="group" aria-label="More movie actions">
        ${options.map(([name, label, icon]) => `${PAGE_OPTION_GROUP_STARTS.has(name) && name !== options[0][0] ? `<div class="movie-menu-sep" role="separator"></div>` : ""}<button type="button" class="movie-menu-item${(name === "delete" || name === "remove-cache") ? " danger" : ""}" data-page-action="${name}"${name === "folders" ? " autofocus" : ""}${name === "watched" ? ` aria-pressed="${played}"` : ""}>${icon}${escapeHtml(label)}</button>`).join("")}
      </div>`}
      <div class="movie-page-intro">
        ${poster ? `<img class="movie-page-poster${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" referrerpolicy="no-referrer">` : ""}
        <div class="movie-page-copy">
          <div class="movie-page-summary">
            <h1 id="moviePageTitle" tabindex="-1">${escapeHtml(description?.originalTitle || movie.originalTitle || title)}</h1>
            ${pendingCopy}
            ${genres ? `<p class="movie-page-genres${reveal}">${escapeHtml(genres)}</p>` : ""}
            ${overview ? `<p class="movie-page-synopsis${reveal}"><span id="moviePageSynopsis">${escapeHtml(synopsis)}</span>${hasMore ? ` <button class="btn movie-page-more" type="button" data-page-action="toggle-synopsis" aria-controls="moviePageSynopsis" aria-expanded="${Boolean(page.synopsisExpanded)}">${page.synopsisExpanded ? "Less" : "More"}</button>` : ""}</p>` : ""}
            ${facts ? `<p class="movie-page-facts">${facts}</p>` : ""}
            <div class="movie-page-actions movie-page-hero-actions">
              ${movie.isVideo && !missing ? action("play", moviePagePlayLabel(movie), ICONS.play, "btn-primary") : ""}
              ${page.discover ? action("find-index", "Find on index", ICONS.external, "btn-primary") + action("add-link", "Add link…", ICONS.link) : ""}
              ${transfer || page.discover ? "" : `<button class="btn movie-page-favorite" type="button" data-page-action="favorite" aria-label="Favorite" aria-pressed="${favorite}" title="${favorite ? "Remove from Favorites" : "Add to Favorites"}">${ICONS.star}</button>`}
              ${!transfer && dwSvg ? `<button class="btn movie-page-favorite" type="button" data-page-action="${page.discover ? "discover-watchlist" : "watchlist"}" aria-label="${inWatchlist ? "Remove from Watchlist" : "Add to Watchlist"}" aria-pressed="${inWatchlist}" title="${inWatchlist ? "Remove from Watchlist" : "Add to Watchlist"}">${inWatchlist ? dwSvg.bookmarkFill : dwSvg.bookmark}</button>` : ""}
              ${!local && !missing && !transfer && !page.discover ? action("share-tv", "Share to TV", ICONS.tv) : ""}
              ${description?.imdbUrl ? `<a class="btn" href="${escapeHtml(description.imdbUrl)}" target="_blank" rel="noopener noreferrer">View on IMDb</a>` : ""}
              ${transfer || page.discover ? "" : `<button id="moviePageOptionsButton" class="btn movie-page-icon-button movie-page-options-button" type="button" popovertarget="moviePageOptions" aria-label="More movie actions" title="More movie actions">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>
              </button>`}
            </div>
            ${transfer ? `<section id="moviePageTransfer" class="movie-page-transfer" aria-label="${escapeHtml(`${transfer.type.label} progress`)}">
              <div class="movie-page-transfer-head"></div>
              <div class="movie-page-transfer-progress"></div>
              <div class="movie-page-transfer-rest"></div>
              <div class="movie-page-actions movie-page-transfer-actions"></div>
            </section>` : ""}
            ${!local && !missing && !transfer && !page.discover && movie.isVideo ? renderBandwidthWarning(movie) : ""}
            ${page.discover ? '<p class="movie-page-meta">Not in your library</p>' : ""}
            ${missing ? '<p class="movie-page-meta">This file is missing.</p>' : ""}
            ${movie.progress?.lastPlayedAt ? `<p class="movie-page-meta movie-page-last-played">Last played ${escapeHtml(formatDate(movie.progress.lastPlayedAt))}</p>` : ""}
          </div>
          ${description?.cast.length ? `<p class="movie-page-starring${reveal}">Starring ${escapeHtml(description.cast.join(", "))}</p>` : ""}
        </div>
      </div>
    </div>
    ${renderMovieAbout(description, page.imdbRating, reveal, page)}
    </div>
    ${page.discover ? "" : renderMovieFileDetails(movie, page.fileDetailsExpanded, action)}
    ${renderSimilarMovies(page.similar)}`;
  updateAmbientGlow();
  if (markup === page.markup) {
    patchMoviePageTransfer();
    return;
  }
  const content = $("moviePageContent");
  const focused = document.activeElement;
  const focusedAction = focused?.dataset.pageAction;
  const focusedDetails = focused?.id === "moviePageDetailsTitle";
  const focusedOptionsButton = focused?.id === "moviePageOptionsButton";
  const optionsOpen = $("moviePageOptions")?.matches(":popover-open");
  const restoreFocus = content.contains(focused);
  page.markup = markup;
  content.innerHTML = markup;
  patchMoviePageTransfer();
  if (optionsOpen) {
    // Reopen the rebuilt menu in place, without replaying its entrance.
    $("moviePageOptions").classList.add("no-enter");
    $("moviePageOptions").showPopover();
  }
  if (restoreFocus) {
    const focusScope = focused?.closest(".movie-page-file-details")
      ? content.querySelector(".movie-page-file-details") : content;
    const target = (focusedDetails || focusedOptionsButton ? $(focused.id)
      : focusScope?.querySelector(`[data-page-action="${focusedAction}"]`)) || $("moviePageTitle");
    target.focus({ preventScroll: true });
    if (focusedDetails) {
      // Keep it visible by scrolling the pane only, never the clipped document.
      const paneRect = mainPane.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      if (rect.top < paneRect.top) mainPane.scrollTop += rect.top - paneRect.top;
      else if (rect.bottom > paneRect.bottom) mainPane.scrollTop += rect.bottom - paneRect.bottom;
    }
  }
  updatePlaybackIndicators();
  scheduleBackdropRotation(page);
  const similarStrip = content.querySelector(".movie-page-similar .home-row-strip");
  if (similarStrip) {
    similarStrip.addEventListener("scroll", syncHomeRowScrollButtons, { passive: true });
    queueMicrotask(syncHomeRowScrollButtons);
  }
}

const BACKDROP_INTERVAL_MS = 8000;
const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");

/** Rotates on a timer that restarts after every change, so a manual step gets a full interval. */
function scheduleBackdropRotation(page) {
  clearTimeout(page.backdropTimer);
  if (moviePage !== page || page.backdrops.length < 2 || page.backdropPaused || document.hidden || reducedMotion?.matches) return;
  page.backdropTimer = setTimeout(() => {
    if (moviePage === page) showBackdrop(page, page.backdropIndex + 1);
  }, BACKDROP_INTERVAL_MS);
}

function showBackdrop(page, index) {
  const count = page.backdrops.length;
  if (count < 2) return false;
  page.backdropIndex = ((index % count) + count) % count;
  const content = $("moviePageContent");
  content.querySelectorAll(".movie-page-backdrop").forEach((img, i) => img.classList.toggle("is-active", i === page.backdropIndex));
  content.querySelectorAll(".movie-page-backdrop-dot").forEach((dot, i) => {
    dot.classList.toggle("is-active", i === page.backdropIndex);
    if (i === page.backdropIndex) dot.setAttribute("aria-current", "true"); else dot.removeAttribute("aria-current");
  });
  scheduleBackdropRotation(page);
  updateAmbientGlow();
  return true;
}

/* Ambient base-layer glow: tinted by the visible backdrop on a movie page, Gemini-like tones elsewhere. */
const ambientColorCache = new Map();

function ambientSampleUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === "image.tmdb.org") parsed.pathname = parsed.pathname.replace(/^\/t\/p\/[^/]+\//, "/t/p/w300/");
    return parsed.href;
  } catch { return url; }
}

/** Lifts a sampled color to a glow-friendly saturation and lightness, keeping its hue. */
function ambientTone([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  let h = 0;
  if (delta) h = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  const l = (max + min) / 2;
  const s = delta ? delta / (1 - Math.abs(2 * l - 1)) : 0;
  const sat = Math.min(0.9, s * 1.35);
  return `hsl(${Math.round(((h * 60) + 360) % 360)} ${Math.round(sat * 100)}% ${Math.round(Math.min(0.62, Math.max(0.46, l)) * 100)}%)`;
}

function sampleAmbientColors(url) {
  if (ambientColorCache.has(url)) return ambientColorCache.get(url);
  const request = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.referrerPolicy = "no-referrer";
    img.onload = () => {
      try {
        const w = 24, h = 14;
        const ctx = Object.assign(document.createElement("canvas"), { width: w, height: h }).getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, w, h);
        const data = ctx.getImageData(0, 0, w, h).data;
        const regions = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
        let vivid = null, vividScore = -1;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4, px = [data[i], data[i + 1], data[i + 2]];
            const region = x < w / 2 && y >= h / 2 ? 0 : y < h / 2 ? 2 : 1;
            regions[region][0] += px[0]; regions[region][1] += px[1]; regions[region][2] += px[2]; regions[region][3]++;
            const score = (Math.max(...px) - Math.min(...px)) * (Math.max(...px) > 40 ? 1 : 0.2);
            if (score > vividScore) { vividScore = score; vivid = px; }
          }
        }
        const [lowerLeft, rest, top] = regions.map(([r, g, b, n]) => [r / n, g / n, b / n]);
        // The vivid accent sits in the middle blob so the artwork's signature color always shows.
        resolve([ambientTone(lowerLeft), ambientTone(vivid || rest), ambientTone(top)]);
      } catch (error) { reject(error); }
    };
    img.onerror = reject;
    img.src = ambientSampleUrl(url);
  });
  request.catch(() => ambientColorCache.delete(url));
  ambientColorCache.set(url, request);
  return request;
}

function updateAmbientGlow() {
  const glow = $("ambientGlow");
  const url = moviePage?.backdrops[moviePage.backdropIndex];
  if (glow.dataset.source === (url || "")) return;
  glow.dataset.source = url || "";
  if (!url) {
    glow.classList.remove("is-artwork");
    ["--ambient-1", "--ambient-2", "--ambient-3"].forEach((name) => glow.style.removeProperty(name));
    return;
  }
  sampleAmbientColors(url).then((colors) => {
    if (glow.dataset.source !== url) return;
    colors.forEach((color, i) => glow.style.setProperty(`--ambient-${i + 1}`, color));
    glow.classList.add("is-artwork");
  }).catch(() => {});
}

/** Fills the grain layer with a 128px tile of random black and white speckles (see .ambient-grain). */
function paintAmbientGrain() {
  const size = 128;
  const canvas = Object.assign(document.createElement("canvas"), { width: size, height: size });
  const ctx = canvas.getContext?.("2d");
  const grain = $("ambientGrain");
  if (!ctx || !grain) return;
  const image = ctx.createImageData(size, size);
  for (let i = 0; i < image.data.length; i += 4) {
    const value = Math.random() < 0.5 ? 0 : 255;
    image.data[i] = image.data[i + 1] = image.data[i + 2] = value;
    image.data[i + 3] = Math.round(Math.random() * 255);
  }
  ctx.putImageData(image, 0, 0);
  grain.style.backgroundImage = `url(${canvas.toDataURL("image/png")})`;
}
paintAmbientGrain();

document.addEventListener("visibilitychange", () => document.body.classList.toggle("window-hidden", document.hidden));

// Home's Spotlight shelf changes theme every hour. Rather than swapping a row while someone is browsing,
// refresh Home when the window comes back (focus or unhide) in a new hour.
let homeHourKey = window.LumexShelves?.localHourKey(Date.now());
function refreshHomeForNewHour() {
  const key = window.LumexShelves?.localHourKey(Date.now());
  if (!key || key === homeHourKey || document.hidden) return;
  homeHourKey = key;
  if (!activeFolder && activeFilter === "all" && !moviePage && !$("searchInput").value.trim()) renderMovies();
}
window.addEventListener("focus", refreshHomeForNewHour);
document.addEventListener("visibilitychange", refreshHomeForNewHour);
lumex.onWindowMoving?.((moving) => document.body.classList.toggle("window-moving", moving));

function setBackdropPaused(paused) {
  if (!moviePage || moviePage.backdropPaused === paused) return;
  moviePage.backdropPaused = paused;
  scheduleBackdropRotation(moviePage);
}

// Hold the image still while the viewer is aiming at, or focused on, its controls.
$("moviePageContent").addEventListener("pointerover", (event) => setBackdropPaused(Boolean(event.target.closest(".movie-page-backdrop-nav"))));
$("moviePageContent").addEventListener("focusin", (event) => setBackdropPaused(Boolean(event.target.closest(".movie-page-backdrop-nav"))));
$("moviePageContent").addEventListener("focusout", (event) => {
  if (!event.relatedTarget?.closest?.(".movie-page-backdrop-nav")) setBackdropPaused(false);
});
document.addEventListener("visibilitychange", () => { if (moviePage) scheduleBackdropRotation(moviePage); });
reducedMotion?.addEventListener("change", () => { if (moviePage) scheduleBackdropRotation(moviePage); });

/** Whether navigateBack has somewhere to go; touchpad swipes only fire Back when it does. */
function hasBackTarget() {
  return Boolean(moviePage || storagePage || $("searchInput").value || activeFolder || activeFilter !== "all");
}

function navigateBack(source = "ui") {
  if (document.querySelector("dialog[open], .modal-backdrop.open")) return;
  // On Windows one mouse Back press arrives twice: as a DOM auxclick and as the
  // native app-command. Drop the echo from the other source; forward navigation resets this.
  const now = performance.now();
  if (lastBack.source !== source && now - lastBack.at < 150) return;
  lastBack = { source, at: now };
  if (moviePage) closeMoviePage();
  else if (storagePage) storageNavigateBack();
  else if ($("searchInput").value) leaveSearch();
  else navigateViewBack();
}

/** Remembers the page and scroll position a search is leaving, once per search. */
function rememberSearchOrigin() {
  if (searchOrigin) return;
  searchOrigin = {
    scrollTop: moviePage ? moviePage.libraryScrollY : storagePage ? storagePage.returnScrollY : mainPane?.scrollTop || 0,
    movie: moviePage && !moviePage.jobKey ? { path: moviePage.path, returnIdx: moviePage.returnIdx } : null,
    storageDir: storagePage ? storagePage.dir : null,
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
    const entry = sidebarJobs.find((job) => job.key === jobButton.dataset.sjKey);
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
      if (item) openDiscoverMoviePage({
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
    for (const entry of new Set([movie, current, editingMovie])) {
      if (entry?.path !== movie.path) continue;
      entry.cacheKey = result.cacheKey;
      entry.meta = null;
      entry.probing = true;
    }
    if (editingMovie?.path === movie.path) $("editMovieBadges").innerHTML = renderBadges(editingMovie);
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
  const liveSession = activePlayback.slice().reverse().find((entry) => entry.path === moviePath);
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

/* Landscape card art for the Home shelves: TMDB's 16:9 card backdrop and title logo.
   Lookups are queued (a few at a time) and patch the card in place when they finish,
   so a strip keeps its scroll position and focus. */
const CARD_ART_CONCURRENCY = 3;
const cardArtByPath = new Map();
const cardArtQueue = [];
let cardArtActive = 0;

function cardArtFor(m) {
  // Episodes use their show's art, which the main process looks up by show, not by file.
  const episode = LumexShows.isEpisode(m) ? m.episode : null;
  const title = episode ? episode.show : m._parsed.title;
  const year = episode ? "" : m._parsed.year;
  const poster = safeImageUrl(m.poster);
  const key = JSON.stringify([title, year, poster]);
  const existing = cardArtByPath.get(m.path);
  if (existing && existing.key === key) return existing;
  const canLookUp = typeof lumex.getMovieDescription === "function";
  const entry = { key, status: canLookUp ? "pending" : "ready", backdrop: "", logo: "", posterFailed: false };
  // A poster that is still being matched changes the key, so wait for it before looking up art.
  if (!canLookUp || m.posterPending) return entry;
  cardArtByPath.set(m.path, entry);
  // The library payload carries art already in the description cache for this exact title, year, and poster.
  const seeded = m.cardArt;
  if (seeded && seeded.title === title && seeded.year === (/^\d{4}$/.test(year || "") ? year : "")
    && safeImageUrl(seeded.poster) === poster) {
    entry.status = "ready";
    entry.backdrop = safeImageUrl(seeded.backdrop);
    entry.logo = safeImageUrl(seeded.logo);
    return entry;
  }
  cardArtQueue.push({ path: m.path, entry, title, year, poster, episode });
  pumpCardArt();
  return entry;
}

function pumpCardArt() {
  while (cardArtActive < CARD_ART_CONCURRENCY && cardArtQueue.length) {
    const job = cardArtQueue.shift();
    if (cardArtByPath.get(job.path) !== job.entry) continue;
    cardArtActive++;
    Promise.resolve()
      .then(() => (job.episode
        ? lumex.getShowDescription?.(job.episode.show, job.episode.showYear)
        : lumex.getMovieDescription(job.title, job.year, job.poster || undefined)))
      .catch(() => null)
      .then((description) => {
        cardArtActive--;
        if (cardArtByPath.get(job.path) === job.entry) {
          job.entry.status = "ready";
          job.entry.backdrop = safeImageUrl(description?.cardBackdropUrl);
          job.entry.logo = safeImageUrl(description?.logoUrl);
          patchLandscapeCards(job.path);
        }
        pumpCardArt();
      });
  }
}

function renderCardArtMedia(m, art) {
  if (art.status === "pending") return "";
  if (art.backdrop) {
    return `<img class="card-art-backdrop poster-img${imageLoadedClass(art.backdrop)}" src="${escapeHtml(art.backdrop)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`;
  }
  const poster = art.posterFailed ? "" : safeImageUrl(m.poster);
  if (!poster) return `<div class="card-art-placeholder">${ICONS.film}</div>`;
  // No landscape art: frame the poster over a blurred, darkened copy of itself.
  return `<img class="card-art-poster-blur" src="${escapeHtml(poster)}" alt="" aria-hidden="true" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
    <img class="card-art-poster poster-img${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`;
}

function renderCardArtTitle(art, title) {
  if (art.status === "pending") return `<span class="sr-only">${escapeHtml(title)}</span>`;
  if (art.logo) {
    return `<img class="card-art-logo" src="${escapeHtml(art.logo)}" alt="${escapeHtml(title)}" decoding="async" referrerpolicy="no-referrer" />`;
  }
  return `<span class="card-art-title-text">${escapeHtml(title)}</span>`;
}

/** Updates only the artwork layers so focus, selection, and buttons in the card survive. */
function patchLandscapeCards(path) {
  const movies = window._renderedMovies || [];
  $("movieList").querySelectorAll(".movie-card.is-landscape[data-idx]").forEach((card) => {
    const m = movies[Number(card.dataset.idx)];
    if (!m || m.path !== path) return;
    const art = cardArtByPath.get(path);
    if (!art) return;
    const frame = card.querySelector(".card-art");
    const media = card.querySelector(".card-art-media");
    const titleSlot = card.querySelector(".card-art-title");
    frame?.classList.toggle("is-loading", art.status === "pending");
    if (media) media.innerHTML = renderCardArtMedia(m, art);
    if (titleSlot) titleSlot.innerHTML = renderCardArtTitle(art, LumexShows.isEpisode(m) ? m.episode.show : m.originalTitle || m._parsed.title);
  });
}

/** Falls back from a failed card backdrop to the poster, from a poster to the placeholder, and from a logo to text. */
function handleCardArtImageError(img) {
  const card = img.closest(".movie-card.is-landscape");
  const m = card && (window._renderedMovies || [])[Number(card.dataset.idx)];
  const art = m && cardArtByPath.get(m.path);
  if (!art) return;
  if (img.classList.contains("card-art-backdrop")) art.backdrop = "";
  else if (img.classList.contains("card-art-logo")) art.logo = "";
  else art.posterFailed = true;
  patchLandscapeCards(m.path);
}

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
  if (openCustomSelect && $("libraryControls")?.contains?.(openCustomSelect.trigger)) {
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
      const livePaths = new Set(activePlayback.map((session) => session.path));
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

/* Add Drawer: Direct URL, local library, local uploads, and cloud-to-cloud encryption */
let cloudImportFiles = [];
let cloudImportSelected = new Set();
let cloudImportRemotesLoaded = false;
let openCustomSelect = null;

function closeCustomSelect(restoreFocus = false) {
  if (!openCustomSelect) return;
  const { trigger, menu } = openCustomSelect;
  openCustomSelect = null;
  menu.hidden = true;
  trigger.setAttribute("aria-expanded", "false");
  if (restoreFocus && typeof trigger.focus === "function") {
    trigger.focus({ preventScroll: true });
  }
}

function positionCustomSelectMenu(trigger, menu) {
  if (typeof trigger.getBoundingClientRect !== "function") return;
  const rect = trigger.getBoundingClientRect();
  const margin = 8;
  const gap = 6;
  const minWidth = Number(menu.dataset?.minWidth) || 0;
  const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - margin * 2);
  const preferredLeft = menu.dataset?.align === "end" ? rect.right - width : rect.left;
  const left = Math.max(margin, Math.min(preferredLeft, window.innerWidth - width - margin));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.width = `${Math.round(width)}px`;
  const menuHeight = menu.offsetHeight || 220;
  const spaceBelow = window.innerHeight - rect.bottom - margin - gap;
  const spaceAbove = rect.top - margin - gap;
  if (spaceBelow < menuHeight && spaceAbove > spaceBelow) {
    const top = Math.max(margin, rect.top - gap - Math.min(menuHeight, spaceAbove));
    menu.style.top = `${Math.round(top)}px`;
    menu.style.maxHeight = `${Math.max(120, Math.floor(spaceAbove))}px`;
  } else {
    menu.style.top = `${Math.round(rect.bottom + gap)}px`;
    menu.style.maxHeight = `${Math.max(120, Math.min(280, Math.floor(spaceBelow)))}px`;
  }
}

function openCustomSelectMenu(trigger, menu, focusMode = "selected") {
  if (trigger.disabled) return;
  if (openCustomSelect && openCustomSelect.menu !== menu) {
    closeCustomSelect(false);
  }
  const options = [...menu.querySelectorAll('[role="option"]:not(:disabled)')];
  if (!options.length) return;
  menu.hidden = false;
  trigger.setAttribute("aria-expanded", "true");
  positionCustomSelectMenu(trigger, menu);
  openCustomSelect = { trigger, menu };
  let target = options.find((opt) => opt.getAttribute("aria-selected") === "true") || options[0];
  if (focusMode === "first") target = options[0];
  else if (focusMode === "last") target = options[options.length - 1];
  target?.focus({ preventScroll: true });
}

function wireCustomSelect({ triggerId, menuId, onSelect }) {
  const trigger = $(triggerId);
  const menu = $(menuId);
  if (!trigger || !menu) return;

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    if (openCustomSelect?.menu === menu) closeCustomSelect(false);
    else openCustomSelectMenu(trigger, menu, "selected");
  });

  trigger.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      openCustomSelectMenu(trigger, menu, "selected");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      openCustomSelectMenu(trigger, menu, "last");
    } else if (e.key === "Escape" && openCustomSelect?.menu === menu) {
      e.preventDefault();
      e.stopPropagation();
      closeCustomSelect(true);
    }
  });

  menu.addEventListener("click", (e) => {
    const option = e.target.closest?.('[role="option"]');
    if (!option || option.disabled) return;
    const value = option.dataset.value ?? "";
    closeCustomSelect(true);
    onSelect(value);
  });

  menu.addEventListener("keydown", (e) => {
    const options = [...menu.querySelectorAll('[role="option"]:not(:disabled)')];
    if (!options.length) return;
    const currentIdx = options.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      options[(currentIdx + 1 + options.length) % options.length].focus({ preventScroll: true });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      options[(currentIdx - 1 + options.length) % options.length].focus({ preventScroll: true });
    } else if (e.key === "Home") {
      e.preventDefault();
      e.stopPropagation();
      options[0].focus({ preventScroll: true });
    } else if (e.key === "End") {
      e.preventDefault();
      e.stopPropagation();
      options[options.length - 1].focus({ preventScroll: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeCustomSelect(true);
    } else if (e.key === "Tab") {
      closeCustomSelect(false);
    } else if (e.key === "Enter" || e.key === " ") {
      const focused = options[currentIdx];
      if (focused) {
        e.preventDefault();
        e.stopPropagation();
        focused.click();
      }
    }
  });
}

function syncAddModeDropdown() {
  const menu = $("addModeMenu");
  const triggerText = $("addModeTriggerText");
  const triggerIcon = $("addModeTriggerIcon");
  if (!menu || !triggerText || !triggerIcon) return;
  const options = [...menu.querySelectorAll('[role="option"]')];
  for (const opt of options) {
    const active = opt.dataset?.value === addMode;
    opt.setAttribute("aria-selected", String(active));
    if (active) {
      const titleEl = opt.querySelector?.(".custom-select-option-title");
      const iconEl = opt.querySelector?.(".custom-select-option-icon");
      if (titleEl) triggerText.textContent = titleEl.textContent;
      if (iconEl) triggerIcon.innerHTML = iconEl.innerHTML;
    }
  }
}

function syncSelectDropdown(selectId, triggerId, triggerTextId, menuId) {
  const select = $(selectId);
  const trigger = $(triggerId);
  const triggerText = $(triggerTextId);
  const menu = $(menuId);
  if (!select || !trigger || !triggerText || !menu) return;
  const options = Array.from(select.options || []);
  const selected = options.find((opt) => opt.value === select.value) || options[0];
  if (selected) triggerText.textContent = selected.textContent;
  trigger.disabled = Boolean(select.disabled || !options.length);
  if (typeof menu.replaceChildren !== "function") return;
  menu.replaceChildren();
  for (const opt of options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "custom-select-option";
    btn.setAttribute("role", "option");
    btn.dataset.value = opt.value;
    btn.setAttribute("aria-selected", String(opt.value === select.value));
    const title = document.createElement("span");
    title.className = "custom-select-option-title";
    title.textContent = opt.textContent;
    btn.appendChild(title);
    btn.insertAdjacentHTML("beforeend", '<svg class="custom-select-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>');
    menu.appendChild(btn);
  }
}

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

function syncCloudRemoteDropdown() {
  const select = $("cloudImportRemote");
  const trigger = $("cloudImportRemoteTrigger");
  const triggerText = $("cloudImportRemoteTriggerText");
  const menu = $("cloudImportRemoteMenu");
  if (!select || !trigger || !triggerText || !menu) return;
  const options = Array.from(select.options || []);
  const selected = options.find((opt) => opt.value === select.value) || options[0];
  triggerText.textContent = selected ? selected.textContent : "Select remote";
  const hasChoices = options.some((opt) => opt.value);
  trigger.disabled = Boolean(select.disabled || !hasChoices);
  if (typeof menu.replaceChildren !== "function") return;
  menu.replaceChildren();
  for (const opt of options) {
    if (!opt.value) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "custom-select-option";
    btn.setAttribute("role", "option");
    btn.dataset.value = opt.value;
    btn.setAttribute("aria-selected", String(opt.value === select.value));
    const title = document.createElement("span");
    title.className = "custom-select-option-title";
    title.textContent = opt.textContent;
    btn.appendChild(title);
    btn.insertAdjacentHTML("beforeend", '<svg class="custom-select-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>');
    menu.appendChild(btn);
  }
}

/* Folder pickers. "Add to folder" (footer) picks one of the app's own library folders,
   the sidebar collections; the movie joins it once the transfer finishes. "Drive location"
   (Transfer options) picks a real cloud directory, derived from the library snapshot so
   opening the dialog never scans Drive, plus directories created in this session. */
const APP_FOLDER_INPUT = "addFolderInput";
const DEST_PICKER_IDS = ["destInput", "uploadDestInput", "cloudImportDestInput"];
const ALL_FOLDER_PICKER_IDS = [APP_FOLDER_INPUT, ...DEST_PICKER_IDS];
const sessionDestFolders = new Set();
let activeNewFolderPicker = null;
const DEST_NONE_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></svg>';
const DEST_ROOT_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a5 5 0 1 1 .8-9.94A7 7 0 0 1 21 11a3.5 3.5 0 0 1-1.5 7Z"/></svg>';
const DEST_FOLDER_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';

function normalizeDestFolder(raw) {
  const s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "";
  const parts = s.split("/").map((part) => part.trim());
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) return null;
  return parts.join("/");
}

function compareDestFolders(a, b) {
  const aParts = a.split("/");
  const bParts = b.split("/");
  for (let i = 0; i < Math.min(aParts.length, bParts.length); i++) {
    const diff = aParts[i].localeCompare(bParts[i], undefined, { sensitivity: "base", numeric: true });
    if (diff) return diff;
  }
  return aParts.length - bParts.length;
}

function cloudLibraryFolders() {
  const folders = new Set(sessionDestFolders);
  for (const movie of allMovies) {
    if (isLocalMovie(movie) || typeof movie.path !== "string") continue;
    const parts = movie.path.replace(/^\/+/, "").split("/");
    parts.pop();
    // Register every ancestor so nested folders always have a visible parent.
    for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }
  folders.delete("");
  return [...folders].sort(compareDestFolders);
}

function destPickerParts(inputId) {
  const input = $(inputId);
  const root = input?.closest?.("[data-dest-picker]");
  if (!input || !root) return null;
  return {
    input,
    root,
    trigger: $(inputId.replace(/Input$/, "Trigger")),
    triggerText: $(inputId.replace(/Input$/, "TriggerText")),
    menu: $(inputId.replace(/Input$/, "Menu")),
    select: root.querySelector("[data-dest-select]"),
    form: root.querySelector("[data-new-folder-form]"),
    nameInput: root.querySelector("[data-new-folder-input]"),
    newBtn: root.querySelector("[data-new-folder-btn]"),
  };
}

function appFolderEntries() {
  return Object.entries(movieFolders)
    .map(([id, folder]) => [id, folder.name])
    .sort((a, b) => a[1].localeCompare(b[1], undefined, { sensitivity: "base", numeric: true }));
}

function renderDestPicker(inputId) {
  const parts = destPickerParts(inputId);
  if (!parts || !parts.menu) return;
  if (inputId === APP_FOLDER_INPUT) {
    renderAppFolderPicker(parts);
    return;
  }
  const current = parts.input.value;
  const folders = cloudLibraryFolders();
  if (current && !folders.includes(current)) folders.push(current);
  parts.triggerText.textContent = current ? current.split("/").join(" / ") : "Top level";
  parts.trigger.title = current ? `Drive: ${current}` : "Save at the top level of your cloud library";
  if (typeof parts.menu.replaceChildren !== "function") return;
  parts.menu.replaceChildren();
  const addOption = (value, label, depth, meta = "") => appendFolderOption(parts.menu, current, value, label, depth, meta);
  addOption("", "Top level", 0);
  for (const folder of folders.sort(compareDestFolders)) {
    const segments = folder.split("/");
    addOption(folder, segments[segments.length - 1], segments.length, sessionDestFolders.has(folder) ? "New" : "");
  }
}

function renderAppFolderPicker(parts) {
  const entries = appFolderEntries();
  if (parts.input.value && !Object.hasOwn(movieFolders, parts.input.value)) parts.input.value = "";
  const current = parts.input.value;
  const name = current ? movieFolders[current].name : "";
  parts.triggerText.textContent = name || "No folder";
  parts.trigger.title = name ? `Add to folder: ${name}` : "Add to one of your folders";
  parts.root.classList.toggle("has-value", Boolean(current));
  if (typeof parts.menu.replaceChildren !== "function") return;
  parts.menu.replaceChildren();
  appendFolderOption(parts.menu, current, "", "No folder", 0, "", DEST_NONE_ICON);
  for (const [id, folderName] of entries) appendFolderOption(parts.menu, current, id, folderName, 0);
}

function appendFolderOption(menu, current, value, label, depth, meta = "", iconHtml = "") {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "custom-select-option dest-option";
  btn.setAttribute("role", "option");
  btn.dataset.value = value;
  btn.setAttribute("aria-selected", String(value === current));
  btn.title = label;
  btn.style.setProperty("--dest-depth", String(depth));
  const icon = document.createElement("span");
  icon.className = "dest-option-icon";
  icon.innerHTML = iconHtml || (value ? DEST_FOLDER_ICON : DEST_ROOT_ICON);
  const title = document.createElement("span");
  title.className = "custom-select-option-title";
  title.textContent = label;
  btn.append(icon, title);
  if (meta) {
    const tag = document.createElement("span");
    tag.className = "dest-option-meta";
    tag.textContent = meta;
    btn.appendChild(tag);
  }
  btn.insertAdjacentHTML("beforeend", '<svg class="custom-select-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>');
  menu.appendChild(btn);
}

function renderDestPickers() {
  for (const id of ALL_FOLDER_PICKER_IDS) renderDestPicker(id);
}

/** App folder chosen in the Add Movie footer, or "" for none. */
function selectedAddFolderId() {
  const id = $(APP_FOLDER_INPUT)?.value || "";
  return Object.hasOwn(movieFolders, id) ? id : "";
}

function setDestFolder(inputId, value) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  parts.input.value = value;
  renderDestPicker(inputId);
}

function setNewFolderMode(inputId, active, restoreFocus = true) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  closeCustomSelect(false);
  parts.form.hidden = !active;
  parts.select.hidden = active;
  parts.newBtn.hidden = active;
  parts.root.classList.toggle("is-creating", active);
  if (active) {
    activeNewFolderPicker = inputId;
    const parent = inputId === APP_FOLDER_INPUT ? "" : parts.input.value;
    parts.nameInput.value = "";
    parts.nameInput.placeholder = parent ? `New folder in ${parent.split("/").join(" / ")}` : "New folder name";
    parts.nameInput.removeAttribute("aria-invalid");
    parts.nameInput.focus({ preventScroll: true });
  } else {
    if (activeNewFolderPicker === inputId) activeNewFolderPicker = null;
    if (restoreFocus) parts.trigger.focus({ preventScroll: true });
  }
}

async function confirmNewAppFolder(parts) {
  const name = parts.nameInput.value.trim();
  if (!name) {
    parts.nameInput.setAttribute("aria-invalid", "true");
    parts.nameInput.focus({ preventScroll: true });
    return;
  }
  const existing = appFolderEntries().find(([, folderName]) => folderName.toLowerCase() === name.toLowerCase());
  if (existing) {
    setNewFolderMode(APP_FOLDER_INPUT, false);
    setDestFolder(APP_FOLDER_INPUT, existing[0]);
    return;
  }
  parts.form.setAttribute("aria-busy", "true");
  try {
    const result = acceptFolderResult(await lumex.createFolder(name));
    setNewFolderMode(APP_FOLDER_INPUT, false);
    setDestFolder(APP_FOLDER_INPUT, result.id);
    refreshFolderLibrary();
  } catch (err) {
    parts.nameInput.setAttribute("aria-invalid", "true");
    showToast(err.message || "Could not create folder", "err");
    parts.nameInput.focus({ preventScroll: true });
  } finally {
    parts.form.removeAttribute("aria-busy");
  }
}

function confirmNewFolder(inputId) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  if (inputId === APP_FOLDER_INPUT) {
    void confirmNewAppFolder(parts);
    return;
  }
  const name = normalizeDestFolder(parts.nameInput.value);
  if (!name) {
    parts.nameInput.setAttribute("aria-invalid", "true");
    if (name === null) showToast("Folder names can't be empty, “.” or “..”", "err");
    parts.nameInput.focus({ preventScroll: true });
    return;
  }
  const full = normalizeDestFolder(parts.input.value ? `${parts.input.value}/${name}` : name);
  if (!full) return;
  const existing = cloudLibraryFolders().find((folder) => folder.toLowerCase() === full.toLowerCase());
  if (!existing) sessionDestFolders.add(full);
  setNewFolderMode(inputId, false);
  // New folders become available in every pane; rclone creates them on the first transfer.
  renderDestPickers();
  setDestFolder(inputId, existing || full);
}

function wireDestPicker(inputId) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  parts.trigger.addEventListener("click", () => renderDestPicker(inputId));
  wireCustomSelect({
    triggerId: parts.trigger.id,
    menuId: parts.menu.id,
    onSelect: (value) => setDestFolder(inputId, value),
  });
  parts.newBtn.addEventListener("click", () => setNewFolderMode(inputId, true));
  parts.root.querySelector("[data-new-folder-confirm]").addEventListener("click", () => confirmNewFolder(inputId));
  parts.root.querySelector("[data-new-folder-cancel]").addEventListener("click", () => setNewFolderMode(inputId, false));
  parts.nameInput.addEventListener("input", () => parts.nameInput.removeAttribute("aria-invalid"));
  parts.nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      confirmNewFolder(inputId);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setNewFolderMode(inputId, false);
    }
  });
  renderDestPicker(inputId);
}

/* Animated Transfer options disclosure */
function setAddOptionsOpen(toggleId, panelId, open) {
  const toggle = $(toggleId);
  const panel = $(panelId);
  if (!toggle || !panel) return;
  if (!open && activeNewFolderPicker && panel.contains(document.activeElement)) {
    setNewFolderMode(activeNewFolderPicker, false, false);
    toggle.focus({ preventScroll: true });
  }
  toggle.setAttribute("aria-expanded", String(open));
  panel.classList.toggle("is-open", open);
  panel.inert = !open;
  if (panel._revealOnOpen) panel.removeEventListener("transitionend", panel._revealOnOpen);
  panel._revealOnOpen = null;
  if (open && typeof panel.scrollIntoView === "function") {
    const reveal = () => {
      if (panel.classList.contains("is-open")) panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
    };
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      reveal();
    } else {
      panel._revealOnOpen = (e) => {
        if (e.target !== panel || e.propertyName !== "grid-template-rows") return;
        panel.removeEventListener("transitionend", panel._revealOnOpen);
        panel._revealOnOpen = null;
        reveal();
      };
      panel.addEventListener("transitionend", panel._revealOnOpen);
    }
  }
}

function wireAddOptions(toggleId, panelId) {
  $(toggleId)?.addEventListener("click", () => {
    setAddOptionsOpen(toggleId, panelId, $(toggleId).getAttribute("aria-expanded") !== "true");
  });
}

function setAddMode(mode) {
  addMode = ["url", "local", "upload", "cloud"].includes(mode) ? mode : "url";
  closeCustomSelect(false);
  if (activeNewFolderPicker) setNewFolderMode(activeNewFolderPicker, false, false);
  for (const [key, suffix] of [["url", "Url"], ["local", "Local"], ["upload", "Upload"], ["cloud", "Cloud"]]) {
    const active = key === addMode;
    $(`addPane${suffix}`).hidden = !active;
  }
  $("addModeSelect").value = addMode;
  syncAddModeDropdown();
  $("startCopyBtn").hidden = addMode !== "url";
  $("startUploadBtn").hidden = addMode !== "upload";
  $("startCloudImportBtn").hidden = addMode !== "cloud";
  if (addMode === "cloud" && !cloudImportRemotesLoaded) {
    void loadCloudImportRemotes();
  }
}

async function loadCloudImportRemotes() {
  const select = $("cloudImportRemote");
  if (!select || !lumex?.listSourceRemotes) return;
  select.disabled = true;
  select.replaceChildren();
  const loadingOpt = document.createElement("option");
  loadingOpt.value = "";
  loadingOpt.textContent = "Loading remotes…";
  select.appendChild(loadingOpt);
  syncCloudRemoteDropdown();
  try {
    const res = await lumex.listSourceRemotes();
    select.replaceChildren();
    const remotes = res?.ok && Array.isArray(res.remotes) ? res.remotes : [];
    if (!remotes.length) {
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = res?.error ? "Could not list remotes" : "No other remotes found";
      select.appendChild(emptyOpt);
      cloudImportRemotesLoaded = false;
      return;
    }
    for (const r of remotes) {
      const opt = document.createElement("option");
      opt.value = r;
      opt.textContent = r;
      select.appendChild(opt);
    }
    cloudImportRemotesLoaded = true;
  } catch {
    select.replaceChildren();
    const errOpt = document.createElement("option");
    errOpt.value = "";
    errOpt.textContent = "Could not list remotes";
    select.appendChild(errOpt);
  } finally {
    select.disabled = false;
    syncCloudRemoteDropdown();
  }
}

function updateCloudImportButton() {
  const btn = $("startCloudImportBtn");
  const label = $("startCloudImportBtnLabel");
  const count = cloudImportSelected.size;
  if (btn) btn.disabled = count === 0;
  if (label) label.textContent = count > 0 ? `Encrypt & Import (${count})` : "Encrypt & Import";
}

function renderCloudImportList(statusMessage = "") {
  const box = $("cloudImportList");
  if (!box) return;
  box.replaceChildren();
  if (statusMessage) {
    box.hidden = false;
    const msg = document.createElement("div");
    msg.style.padding = "8px 10px";
    msg.style.color = "var(--muted)";
    msg.style.fontSize = "12.5px";
    msg.textContent = statusMessage;
    box.appendChild(msg);
    updateCloudImportButton();
    return;
  }
  if (!cloudImportFiles.length) {
    box.hidden = true;
    updateCloudImportButton();
    return;
  }
  box.hidden = false;
  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.justifyContent = "space-between";
  header.style.alignItems = "center";
  header.style.padding = "4px 6px 8px";
  header.style.fontSize = "12px";
  header.style.color = "var(--muted)";
  const summary = document.createElement("span");
  summary.textContent = `${cloudImportFiles.length} video ${cloudImportFiles.length === 1 ? "file" : "files"} found`;
  const actions = document.createElement("span");
  actions.style.display = "flex";
  actions.style.gap = "8px";
  const selectAllBtn = document.createElement("button");
  selectAllBtn.type = "button";
  selectAllBtn.className = "btn";
  selectAllBtn.style.padding = "2px 8px";
  selectAllBtn.style.fontSize = "11.5px";
  selectAllBtn.textContent = cloudImportSelected.size === cloudImportFiles.length ? "Clear selection" : "Select all";
  selectAllBtn.onclick = () => {
    if (cloudImportSelected.size === cloudImportFiles.length) cloudImportSelected.clear();
    else cloudImportFiles.forEach((f) => cloudImportSelected.add(f.path));
    renderCloudImportList();
  };
  actions.appendChild(selectAllBtn);
  header.append(summary, actions);
  box.appendChild(header);

  const listWrap = document.createElement("div");
  listWrap.style.maxHeight = "200px";
  listWrap.style.overflowY = "auto";
  listWrap.style.display = "flex";
  listWrap.style.flexDirection = "column";
  listWrap.style.gap = "4px";
  for (const file of cloudImportFiles) {
    const row = document.createElement("label");
    row.style.display = "flex";
    row.style.alignItems = "center";
    row.style.gap = "8px";
    row.style.padding = "5px 8px";
    row.style.borderRadius = "6px";
    row.style.cursor = "default";
    row.style.fontSize = "12.5px";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = cloudImportSelected.has(file.path);
    cb.onchange = () => {
      if (cb.checked) cloudImportSelected.add(file.path);
      else cloudImportSelected.delete(file.path);
      updateCloudImportButton();
    };
    const nameEl = document.createElement("span");
    nameEl.style.flex = "1";
    nameEl.style.overflow = "hidden";
    nameEl.style.textOverflow = "ellipsis";
    nameEl.style.whiteSpace = "nowrap";
    nameEl.title = file.path;
    nameEl.textContent = file.path;
    const sizeEl = document.createElement("span");
    sizeEl.style.color = "var(--muted)";
    sizeEl.style.fontSize = "11.5px";
    sizeEl.textContent = humanSize(file.size || 0);
    row.append(cb, nameEl, sizeEl);
    listWrap.appendChild(row);
  }
  box.appendChild(listWrap);
  updateCloudImportButton();
}

async function scanCloudImportRemote() {
  const remote = $("cloudImportRemote")?.value?.trim();
  const subpath = $("cloudImportSubpath")?.value?.trim() || "";
  if (!remote) {
    showToast("Select a source cloud remote first", "err");
    return;
  }
  const scanBtn = $("scanCloudRemoteBtn");
  scanBtn.disabled = true;
  cloudImportFiles = [];
  cloudImportSelected.clear();
  renderCloudImportList(`Scanning ${remote}${subpath}…`);
  try {
    const res = await lumex.listSourceRemoteVideos(remote, subpath);
    if (!res?.ok) throw new Error(res?.error || `Could not scan ${remote}`);
    cloudImportFiles = Array.isArray(res.files) ? res.files : [];
    if (!cloudImportFiles.length) {
      renderCloudImportList(`No unencrypted video files found in ${remote}${subpath}.`);
    } else {
      renderCloudImportList();
    }
  } catch (err) {
    renderCloudImportList(err.message || `Could not scan ${remote}`);
  } finally {
    scanBtn.disabled = false;
  }
}

async function startCloudImport() {
  const sourceRemote = $("cloudImportRemote")?.value?.trim();
  const paths = [...cloudImportSelected];
  if (!sourceRemote || !paths.length) return false;
  const dest = $("cloudImportDestInput")?.value?.trim() || "";
  const removeSource = Boolean($("cloudImportRemoveCheck")?.checked);
  const deepClean = Boolean($("cloudImportDeepCleanCheck")?.checked);
  const btn = $("startCloudImportBtn");
  btn.disabled = true;
  try {
    const res = await lumex.importFromCloud({ sourceRemote, paths, dest, removeSource, deepClean, folderId: selectedAddFolderId() });
    if (!res?.ok) throw new Error(res?.error || "Could not start cloud import");
    showToast(`Queued ${paths.length} ${paths.length === 1 ? "video" : "videos"} to encrypt into ${remoteName}`, "ok");
    cloudImportFiles = cloudImportFiles.filter((f) => !cloudImportSelected.has(f.path));
    cloudImportSelected.clear();
    renderCloudImportList();
    setAddMovieDialog(false);
    pollJobs();
    return true;
  } catch (err) {
    showToast(err.message || "Could not start cloud import", "err");
    updateCloudImportButton();
    return false;
  }
}

function setAddMovieDialog(open) {
  const dialog = $("addMovieDialog");
  if (dialog.open === open) return;
  closeCustomSelect(false);
  if (activeNewFolderPicker) setNewFolderMode(activeNewFolderPicker, false, false);
  if (open) {
    $(APP_FOLDER_INPUT).value = activeFolder && Object.hasOwn(movieFolders, activeFolder) ? activeFolder : "";
    renderDestPickers();
    closeMoviePage();
    dialog.append($("dropOverlay"), $("toast"));
    dialog.showModal();
    const focusTarget = addMode === "url" && !$("urlFieldBox").classList.contains("has-chip")
      ? $("urlInput")
      : $("addModeTrigger");
    focusTarget.focus();
  } else {
    dialog.close();
    dialog.after($("dropOverlay"), $("toast"));
    // The add trigger lives in the re-rendered sidebar nav, so look it up fresh.
    const trigger = $("sidebar").inert ? $("sidebarOpenBtn") : $("toggleAddBtn");
    trigger?.focus({ preventScroll: true });
  }
  $("toggleAddBtn")?.setAttribute("aria-expanded", String(open));
}

async function addLocalMovies(paths) {
  if (!paths || !paths.length) return;
  try {
    const data = await lumex.addLocalMovies({ paths });
    if (!data || !data.ok) throw new Error((data && data.error) || "Could not add local movies");
    const folderId = selectedAddFolderId();
    if (folderId) {
      let failed = 0;
      for (const file of data.files || []) {
        try { acceptFolderResult(await lumex.setFolderMembership(folderId, file.path, true)); }
        catch { failed += 1; }
      }
      if (failed) showToast(`Added, but ${failed} could not be put in “${movieFolders[folderId]?.name || "the folder"}”`, "err");
    }
    await loadLibrary(false);
    const count = data.added || 0;
    const updated = data.updated || 0;
    const parts = [`Added ${count} local ${count === 1 ? "movie" : "movies"}`];
    if (updated) parts.push(`${updated} already in library`);
    if (data.skipped) parts.push(`${data.skipped} skipped`);
    showToast(parts.join(" · "), "ok");
  } catch (err) {
    showToast(err.message || "Could not add local movies", "err");
  }
}

async function pickLocalMovies(folder = false) {
  const btn = $(folder ? "pickLocalFolderBtn" : "pickLocalFilesBtn");
  btn.disabled = true;
  try {
    const paths = await (folder ? lumex.pickLocalFolder() : lumex.pickLocalFiles());
    await addLocalMovies(paths);
  } catch (err) {
    showToast(err.message || "Could not open file picker", "err");
  } finally {
    btn.disabled = false;
  }
}

function renderUploadQueue() {
  const queueEl = $("uploadFileQueue");
  const startBtn = $("startUploadBtn");
  const labelEl = $("startUploadBtnLabel");
  const uploadPane = $("addPaneUpload");

  if (!queuedUploadPaths.length) {
    uploadPane?.classList.remove("has-files");
    queueEl.hidden = true;
    queueEl.innerHTML = "";
    startBtn.disabled = true;
    labelEl.textContent = "Encrypt & Upload";
    return;
  }

  uploadPane?.classList.add("has-files");
  queueEl.hidden = false;
  startBtn.disabled = false;
  labelEl.textContent = queuedUploadPaths.length === 1
    ? "Encrypt & Upload"
    : `Upload ${queuedUploadPaths.length} files`;

  const chips = queuedUploadPaths.map((p, idx) => `
    <span class="upload-file-chip" title="${escapeHtml(p)}">
      <span class="upload-file-chip-name">${escapeHtml(basenameFromPath(p))}</span>
      <button class="url-chip-btn" type="button" data-remove-upload-idx="${idx}" title="Remove file" aria-label="Remove file">
        ${ICONS.closeSm}
      </button>
    </span>
  `).join("");

  queueEl.innerHTML = `
    <div class="upload-queue-head">
      <span>${queuedUploadPaths.length} ${queuedUploadPaths.length === 1 ? "file" : "files"} selected</span>
      <button class="link-btn" type="button" data-clear-upload-queue="1">Clear all</button>
    </div>
    <div class="upload-queue-items">${chips}</div>
  `;
}

function addPathsToUploadQueue(paths) {
  if (!Array.isArray(paths) || !paths.length) return 0;
  const existing = new Set(queuedUploadPaths);
  let added = 0;
  for (const p of paths) {
    if (typeof p === "string" && p.trim() && !existing.has(p)) {
      queuedUploadPaths.push(p);
      existing.add(p);
      added++;
    }
  }
  renderUploadQueue();
  return added;
}

async function pickUploadFiles() {
  try {
    const picked = await lumex.pickFilesToUpload();
    if (Array.isArray(picked) && picked.length) {
      addPathsToUploadQueue(picked);
    }
  } catch (err) {
    showToast(err.message || "Could not open file picker", "err");
  }
}

async function startLocalUpload(paths, dest = "", move = false, deepClean = false) {
  if (!paths || !paths.length) {
    showToast("Select at least one video file first", "err");
    return false;
  }
  try {
    const data = await lumex.uploadFiles({ paths, dest, move, deepClean, folderId: selectedAddFolderId() });
    if (!data || !data.ok) {
      throw new Error((data && data.error) || "Failed to start upload");
    }
    const count = (data.jobIds && data.jobIds.length) || paths.length;
    showToast(
      `Queued ${count} ${count === 1 ? "movie" : "movies"} for encrypted upload`,
      "ok"
    );
    pollJobs();
    return true;
  } catch (err) {
    showToast(err.message || "Failed to start upload", "err");
    return false;
  }
}

/* Edit Modal */
const editFields = ["editTitleInput", "editYearInput", "editPosterInput", "editRawInput"];
const editToggles = $("editModalBackdrop").querySelectorAll("button[aria-controls]");

function setEditFieldsOpen(button, open) {
  const panel = $(button.getAttribute("aria-controls"));
  panel.hidden = !open;
  editToggles.forEach((trigger) => {
    if (trigger.getAttribute("aria-controls") === panel.id) {
      trigger.setAttribute("aria-expanded", String(open));
    }
  });
  if (open) {
    const input = button.dataset.editFocus ? $(button.dataset.editFocus) : panel.querySelector("input");
    input.focus();
  }
}

function updateEditSaveState() {
  $("editMovieFooter").hidden = !editFields.some((id) => {
    const input = $(id);
    return input.value.trim() !== input.defaultValue;
  });
}

function updateEditModalHints() {
  if (!editingMovie) return;
  const rawVal = $("editRawInput").value.trim();
  const auto = parseTitle(rawVal || editingMovie.name);
  const rawChanged = Boolean(rawVal && rawVal !== editingMovie.name);
  $("editRenameNotice").classList.toggle("visible", rawChanged);

  if (!editDisplayTouched) {
    $("editTitleInput").value = auto.title;
    $("editYearInput").value = auto.year || "";
  }

  const titleVal = $("editTitleInput").value.trim();
  const yearVal = $("editYearInput").value.trim();
  const isCustom = editDisplayTouched && (titleVal !== auto.title || yearVal !== (auto.year || ""));
  $("resetDisplayBtn").style.display = isCustom ? "" : "none";
  $("editDisplayHint").textContent = isCustom
    ? `From filename: ${auto.title}${auto.year ? " " + auto.year : ""}`
    : "Title and year are taken from the filename.";
  $("editMovieTitle").textContent = titleVal || auto.title;
  $("editMovieYear").textContent = yearVal || "Set year";
  $("editMovieSize").textContent = humanSize(editingMovie.size);
  $("editMovieFilename").textContent = rawVal || editingMovie.name;
  updateEditSaveState();
}

function renderEditPosterPreview(url) {
  const box = $("editPosterPreview");
  const safeUrl = safeImageUrl(url);
  if (safeUrl) {
    box.innerHTML = `<img src="${escapeHtml(safeUrl)}" alt="Poster preview" referrerpolicy="no-referrer" />`;
  } else {
    box.innerHTML = ICONS.film;
  }
}

function updateEditPosterHints() {
  if (!editingMovie) return;
  const customVal = $("editPosterInput").value.trim();
  const hasCustom = editPosterTouched && Boolean(customVal);
  $("resetPosterBtn").style.display = hasCustom ? "" : "none";
  $("editPosterHint").textContent = hasCustom
    ? "Using a custom poster."
    : "Search by title and year or paste an image URL.";
  renderEditPosterPreview(hasCustom ? customVal : (editingMovie.poster || ""));

  $("posterPickerGrid").querySelectorAll(".poster-choice").forEach((el) => {
    el.classList.toggle("active", Boolean(customVal) && el.dataset.url === customVal);
  });
  updateEditSaveState();
}

async function searchPostersForModal() {
  const title = $("editTitleInput").value.trim() || (editingMovie ? editingMovie._parsed.title : "");
  const year = $("editYearInput").value.trim();
  if (!title) {
    showToast("Enter a movie title first", "err");
    return;
  }
  const picker = $("posterPicker");
  const grid = $("posterPickerGrid");
  const btn = $("findPostersBtn");
  picker.classList.add("open");
  grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">Searching TMDB, IMDb &amp; iTunes…</div>`;
  btn.disabled = true;
  try {
    const data = await lumex.searchPosters(title, year);
    if (data && data.error) throw new Error(data.error);
    const items = ((data && data.results) || []).filter((item) => Boolean(safeImageUrl(item?.posterUrl || item?.url || "")));
    if (!items.length) {
      grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">No posters found for "${escapeHtml(title)}". Try tweaking the title or pasting an image URL.</div>`;
      return;
    }
    const currentUrl = $("editPosterInput").value.trim();
    grid.innerHTML = items.map((item) => {
      const fullUrl = safeImageUrl(item.posterUrl || item.url || "");
      const thumbUrl = safeImageUrl(item.thumb || "") || fullUrl;
      const label = [item.title, item.year].filter(Boolean).join(" · ");
      const isAct = currentUrl && currentUrl === fullUrl;
      return `
        <button class="poster-choice ${isAct ? "active" : ""}" type="button" data-url="${escapeHtml(fullUrl)}" title="${escapeHtml(label)} (${escapeHtml(item.source || "")})">
          <img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(item.title || "")}" loading="lazy" referrerpolicy="no-referrer" />
          <div class="poster-choice-meta">${escapeHtml(item.year || item.source || "")} ${escapeHtml(item.title || "")}</div>
        </button>`;
    }).join("");
  } catch (err) {
    grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">${escapeHtml(err.message || "Poster search failed")}</div>`;
  } finally {
    btn.disabled = false;
  }
}

let editFromFileDetails = false;

function openEditModal(movie, fromFileDetails = false) {
  editFromFileDetails = fromFileDetails;
  editingMovie = movie;
  const display = resolveDisplay(movie);
  editDisplayTouched = display.isCustom;
  const ovPoster = (movie.override && typeof movie.override.poster === "string") ? movie.override.poster.trim() : "";
  editPosterTouched = Boolean(ovPoster);
  $("editReprobeBtn").hidden = !movie.isVideo || isMovieMissing(movie);
  $("editCleanBtn").hidden = !canCleanCloudMovie(movie);

  const filePath = (movie.localPath || movie.path).replace(/\\/g, "/");
  const folder = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/") + 1) : "";
  $("editFolderPrefix").textContent = folder;
  $("editFolderPrefix").title = folder;
  const local = isLocalMovie(movie);
  $("editMovieFileLabel").textContent = local ? "Local file" : "Cloud file";
  $("editMovieBadges").innerHTML = renderBadges(movie);
  $("editRenameNotice").textContent = local ? "Renames local file" : "Renames in cloud";
  $("editFilenameHint").textContent = local
    ? "Renames the original file on this computer."
    : "Renames the cloud file without transferring it.";
  const initialValues = [display.title, display.year || "", ovPoster, movie.name];
  editFields.forEach((id, index) => {
    $(id).value = $(id).defaultValue = initialValues[index];
  });
  editToggles.forEach((button) => setEditFieldsOpen(button, false));
  $("posterPicker").classList.remove("open");
  $("posterPickerGrid").innerHTML = "";
  updateEditModalHints();
  updateEditPosterHints();

  const backdrop = $("editModalBackdrop");
  backdrop.inert = false;
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  backdrop.querySelector(".modal-body").scrollTop = 0;
  $("closeEditModalBtn").focus();
}

function closeEditModal() {
  if ($("saveEditBtn").disabled) return;
  const fromMoviePage = moviePage && moviePage.path === editingMovie?.path;
  editingMovie = null;
  const backdrop = $("editModalBackdrop");
  backdrop.inert = true;
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
  if (fromMoviePage) {
    const edit = $("moviePageContent").querySelector('.movie-page-file-details [data-page-action="edit"]');
    (editFromFileDetails && edit ? edit : $("moviePageOptionsButton")).focus({ preventScroll: true });
  }
}

async function saveEditModal() {
  const saveBtn = $("saveEditBtn");
  if (!editingMovie || saveBtn.disabled || $("editMovieFooter").hidden) return;
  const newName = $("editRawInput").value.trim();
  if (!newName) {
    showToast("Raw filename cannot be empty", "err");
    setEditFieldsOpen($("editFilenameToggle"), true);
    return;
  }
  if (newName.includes("/") || newName.includes("\\") || newName === "." || newName === "..") {
    showToast("Filename cannot contain slashes", "err");
    setEditFieldsOpen($("editFilenameToggle"), true);
    return;
  }

  const posterVal = $("editPosterInput").value.trim();
  if (editPosterTouched && posterVal && !/^https:\/\//i.test(posterVal)) {
    showToast("Poster URL must start with https://", "err");
    setEditFieldsOpen($("editPosterToggle"), true);
    return;
  }

  const auto = parseTitle(newName);
  const titleVal = $("editTitleInput").value.trim();
  const yearVal = $("editYearInput").value.trim();
  const rawChanged = newName !== editingMovie.name;
  const shouldClearDisplay = !editDisplayTouched || (titleVal === auto.title && yearVal === (auto.year || ""));
  const shouldClearPoster = !editPosterTouched || !posterVal;

  const payload = {
    path: editingMovie.path,
    newName: rawChanged ? newName : "",
    clearDisplay: shouldClearDisplay,
    displayTitle: shouldClearDisplay ? "" : (titleVal || auto.title),
    displayYear: shouldClearDisplay ? "" : yearVal,
    clearPoster: shouldClearPoster,
    posterUrl: shouldClearPoster ? "" : posterVal,
  };

  const prevText = saveBtn.textContent;
  const modalBody = $("editModalBackdrop").querySelector(".modal-body");
  modalBody.inert = true;
  saveBtn.disabled = true;
  const local = isLocalMovie(editingMovie);
  saveBtn.textContent = rawChanged ? (local ? "Renaming local file…" : "Renaming in cloud…") : "Saving…";

  try {
    const data = await lumex.renameMovie(payload);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to save changes");

    const oldPath = editingMovie.path;
    if (data.path) editingMovie.path = data.path;
    if (moviePage?.path === oldPath) moviePage.path = editingMovie.path;
    if (data.name) editingMovie.name = data.name;
    if (data.localPath) editingMovie.localPath = data.localPath;
    editingMovie.override = data.override || null;
    editingMovie.archived = Boolean(editingMovie.override && editingMovie.override.archived);
    editingMovie.favorite = Boolean(editingMovie.override && editingMovie.override.favorite);
    editingMovie.posterKey = data.posterKey || editingMovie.posterKey;
    editingMovie.poster = data.poster || null;
    editingMovie.posterPending = Boolean(data.posterPending);
    editingMovie.originalTitle = data.originalTitle;
    editingMovie._parsed = resolveDisplay(editingMovie);
    if (expandedPath === oldPath) expandedPath = editingMovie.path;

    saveBtn.disabled = false;
    closeEditModal();
    renderMovies();
    if (data.posterPending) {
      setTimeout(pollPosters, 1000);
    }
    showToast(rawChanged ? (local ? "Renamed local file" : "Renamed in cloud storage") : "Movie updated", "ok");
  } catch (err) {
    showToast(err.message || "Failed to save changes", "err");
  } finally {
    modalBody.inert = false;
    saveBtn.disabled = false;
    saveBtn.textContent = prevText;
  }
}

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
          if (m === editingMovie && !editPosterTouched) updateEditPosterHints();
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
    for (const m of new Set([...allMovies, editingMovie])) {
      if (!m || pending.has(m.cacheKey)) continue;
      const nextMeta = cache[m.cacheKey];
      if (m.probing || (nextMeta && !m.meta)) {
        m.meta = nextMeta || m.meta;
        m.probing = false;
        changed = true;
      }
    }
    if (changed) {
      if (editingMovie) $("editMovieBadges").innerHTML = renderBadges(editingMovie);
      validateLibrarySelection();
      renderMovies();
    }
    if (data && data.pending > 0 && !isQuitting) {
      window._metaPollTimer = setTimeout(pollMeta, 1500);
    }
  } catch {
    if (!isQuitting && (editingMovie?.probing || allMovies.some((movie) => movie.probing))) {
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

/* Delete Modal */
let pendingDeleteMovie = null;
let deleteInFlight = false;

function updateDeleteModalUI() {
  const permanent = $("deletePermanentCheck").checked;
  if (pendingDeleteMovie && isLocalMovie(pendingDeleteMovie)) {
    $("deleteModalHeading").textContent = "Remove local movie?";
    $("deletePermanentLabel").textContent = "Also move the original local file to this computer’s Trash / Recycle Bin";
    $("deleteModalHint").textContent = permanent
      ? "Removes the movie from Lumex and moves the original file to Trash / Recycle Bin."
      : "Removes the movie from Lumex. The original file stays on this computer.";
    if (!deleteInFlight) $("confirmDeleteBtn").textContent = permanent ? "Move to Trash" : "Remove from library";
    return;
  }
  $("deleteModalHeading").textContent = "Delete movie from cloud storage?";
  $("deletePermanentLabel").textContent = "Permanently delete (skip Trash where supported & free space immediately)";
  $("deleteModalHint").textContent = permanent
    ? "Warning: Permanently deletes the encrypted file from your cloud storage immediately. This cannot be undone."
    : "Deletes the encrypted file from your cloud storage (moving it to Trash when supported by your provider) and removes it from Lumex.";
  if (!deleteInFlight) {
    $("confirmDeleteBtn").textContent = permanent ? "Delete permanently" : "Delete movie";
  }
}

function openDeleteModal(movie) {
  if (!movie) return;
  pendingDeleteMovie = movie;
  const display = movie._parsed || resolveDisplay(movie);
  const titleLabel = display.year ? `${display.title} (${display.year})` : display.title;
  const metaParts = [humanSize(movie.size)];
  if (movie.meta && !movie.meta.error) {
    if (movie.meta.resolution) metaParts.push(movie.meta.resolution);
    if (movie.meta.hdr && movie.meta.hdr !== "SDR") metaParts.push(movie.meta.hdr);
    if (movie.meta.duration) metaParts.push(formatDuration(movie.meta.duration));
  }
  if (movie.archived) metaParts.push("Archived");

  $("deleteTargetName").textContent = titleLabel;
  $("deleteTargetPath").textContent = movie.localPath || movie.path;
  $("deleteTargetPath").style.display = movie.path !== titleLabel ? "" : "none";
  $("deleteTargetMeta").textContent = metaParts.filter(Boolean).join(" · ");
  $("deletePermanentCheck").checked = false;
  $("deletePermanentCheck").disabled = false;
  updateDeleteModalUI();

  const backdrop = $("deleteModalBackdrop");
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  setTimeout(() => $("cancelDeleteBtn").focus(), 40);
}

function closeDeleteModal(force = false) {
  if (deleteInFlight && !force) return;
  pendingDeleteMovie = null;
  const backdrop = $("deleteModalBackdrop");
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
}

async function confirmDeleteMovie() {
  if (!pendingDeleteMovie || deleteInFlight) return;
  const target = pendingDeleteMovie;
  const permanent = $("deletePermanentCheck").checked;
  const label = target._parsed ? target._parsed.title : target.name;
  const confirmBtn = $("confirmDeleteBtn");
  const cancelBtn = $("cancelDeleteBtn");
  const closeBtn = $("closeDeleteModalBtn");
  const permCheck = $("deletePermanentCheck");

  deleteInFlight = true;
  confirmBtn.disabled = true;
  cancelBtn.disabled = true;
  closeBtn.disabled = true;
  permCheck.disabled = true;
  confirmBtn.textContent = isLocalMovie(target) ? "Removing…" : (permanent ? "Deleting permanently…" : "Deleting…");

  try {
    const data = await lumex.deleteMovie(target.path, permanent);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to delete movie");

    allMovies = allMovies.filter((m) => m.path !== target.path);
    totalBytes = allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
    if (expandedPath === target.path) expandedPath = null;
    closeDeleteModal(true);
    validateLibrarySelection();
    renderMovies();
    renderFooterStatus();
    if (isLocalMovie(target)) {
      showToast(data.trashedLocal ? `Moved "${label}" to Trash / Recycle Bin` : `Removed "${label}" from library`, "ok");
    } else if (data.alreadyMissing) {
      showToast(`Removed "${label}" (was already missing in cloud storage)`, "ok");
    } else if (permanent) {
      showToast(`Permanently deleted "${label}"`, "ok");
    } else {
      showToast(`Deleted "${label}" from cloud storage`, "ok");
    }
  } catch (err) {
    showToast(err.message || "Failed to delete movie", "err");
  } finally {
    deleteInFlight = false;
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    closeBtn.disabled = false;
    permCheck.disabled = false;
    updateDeleteModalUI();
  }
}

/* Cloud Storage page */
const STORAGE_VIDEO_RE = /\.(?:mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i;
const STORAGE_ROW_STEP = 300;
const STORAGE_KINDS = [
  ["movie", "Movies"],
  ["other", "Other files"],
  ["temp", "Working files"],
];
const STORAGE_ICONS = {
  folder: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  movie: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/></svg>`,
  other: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>`,
  temp: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
};

function storageParent(path) {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function storageKind(entry) {
  if (entry.isDir) return "folder";
  if (entry.lumexTemp) return "temp";
  return STORAGE_VIDEO_RE.test(entry.name) ? "movie" : "other";
}

function buildStorageIndex(entries) {
  const byPath = new Map();
  const children = new Map([["", []]]);
  const stats = new Map([["", { size: 0, files: 0 }]]);
  function add(entry) {
    byPath.set(entry.path, entry);
    const parent = storageParent(entry.path);
    if (parent && !byPath.has(parent)) {
      add({ path: parent, name: parent.slice(parent.lastIndexOf("/") + 1), size: 0, modTime: "", isDir: true, lumexTemp: false });
    }
    children.get(parent).push(entry);
    if (entry.isDir) {
      children.set(entry.path, []);
      stats.set(entry.path, { size: 0, files: 0 });
    }
  }
  for (const entry of entries) {
    const existing = byPath.get(entry.path);
    if (existing) {
      if (!existing.modTime) existing.modTime = entry.modTime;
      continue;
    }
    add({ ...entry });
  }
  const kinds = { movie: { count: 0, size: 0 }, other: { count: 0, size: 0 }, temp: { count: 0, size: 0 } };
  for (const entry of byPath.values()) {
    if (entry.isDir) continue;
    const kind = kinds[storageKind(entry)];
    kind.count++;
    kind.size += entry.size;
    let dir = storageParent(entry.path);
    for (;;) {
      const stat = stats.get(dir);
      stat.size += entry.size;
      stat.files++;
      if (!dir) break;
      dir = storageParent(dir);
    }
  }
  return { byPath, children, stats, kinds };
}

function storageLibraryMovies() {
  return new Map(allMovies.filter((movie) => !isLocalMovie(movie)).map((movie) => [movie.path, movie]));
}

function storageEntrySize(entry) {
  return entry.isDir ? storageCache.index.stats.get(entry.path)?.size || 0 : entry.size;
}

/** Selected paths minus anything inside a selected folder, so nothing is counted or deleted twice. */
function storageSelectionRoots() {
  const index = storageCache?.index;
  if (!index) return [];
  const paths = [...storagePage.selected].filter((path) => index.byPath.has(path)).sort((a, b) => a.length - b.length);
  const roots = [];
  for (const path of paths) {
    if (!roots.some((root) => index.byPath.get(root).isDir && path.startsWith(`${root}/`))) roots.push(path);
  }
  return roots.map((path) => index.byPath.get(path));
}

function storageIsFlat(page) {
  return page.mode === "files" || Boolean(page.filter.trim()) || page.kind !== "all";
}

function storageVisibleRows() {
  const page = storagePage;
  const index = storageCache?.index;
  if (!page || !index) return [];
  const query = page.filter.trim().toLowerCase();
  const flat = storageIsFlat(page);
  let rows;
  if (flat) {
    const scope = page.mode === "files" || !page.dir ? "" : `${page.dir}/`;
    rows = [...index.byPath.values()].filter((entry) =>
      !entry.isDir &&
      (!scope || entry.path.startsWith(scope)) &&
      (page.kind === "all" || storageKind(entry) === page.kind) &&
      (!query || entry.path.toLowerCase().includes(query)));
  } else {
    rows = [...(index.children.get(page.dir) || [])];
  }
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  rows.sort((a, b) => {
    if (!flat && a.isDir !== b.isDir && page.sortKey === "name") return a.isDir ? -1 : 1;
    let diff = 0;
    if (page.sortKey === "size") diff = storageEntrySize(a) - storageEntrySize(b);
    else if (page.sortKey === "modified") diff = (Date.parse(a.modTime) || 0) - (Date.parse(b.modTime) || 0);
    else diff = byName(a, b);
    return diff * page.sortDir || byName(a, b);
  });
  return rows;
}

function relativeListedAt(ms) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
}

function renderStorageUsage() {
  const space = driveSpace || {};
  const total = Number(space.total) || 0;
  const used = space.used != null ? Number(space.used) : (total > 0 && space.free != null ? Math.max(0, total - Number(space.free)) : null);
  const lumexBytes = storageCache ? storageCache.index.stats.get("").size : null;
  const parts = [];
  let bar = "";
  if (total > 0 && used != null) {
    const free = Math.max(0, total - used);
    const pct = (bytes) => Math.min(100, Math.max(0, (bytes / total) * 100)).toFixed(2);
    const lumex = lumexBytes == null ? 0 : Math.min(lumexBytes, used);
    const tone = used / total >= 0.92 ? "crit" : (used / total >= 0.8 ? "warn" : "");
    bar = `<div class="storage-usage-bar" role="img" aria-label="${escapeHtml(`${humanSize(used)} of ${humanSize(total)} used`)}">
      <span class="storage-usage-lumex" style="width:${pct(lumex)}%"></span>
      <span class="storage-usage-other" style="width:${pct(used - lumex)}%"></span>
    </div>`;
    parts.push(`<span class="storage-usage-total"><strong>${humanSize(used)}</strong> of ${humanSize(total)} used</span>`);
    if (lumexBytes != null) parts.push(`<span class="storage-legend"><i class="storage-swatch lumex"></i>Lumex ${humanSize(lumexBytes)}</span>`);
    if (lumexBytes != null && used > lumexBytes) parts.push(`<span class="storage-legend"><i class="storage-swatch other"></i>Rest of Drive ${humanSize(used - lumexBytes)}</span>`);
    parts.push(`<span class="storage-legend${tone ? ` is-${tone}` : ""}"><i class="storage-swatch free"></i>${humanSize(free)} free</span>`);
  } else if (lumexBytes != null) {
    parts.push(`<span class="storage-usage-total"><strong>${humanSize(lumexBytes)}</strong> in Lumex storage</span>`);
  }
  if (Number(space.trashed) > 0) parts.push(`<span class="storage-legend" title="Deleted files still use this space until Drive's Trash is emptied">${humanSize(space.trashed)} in Trash</span>`);
  $("storageUsage").innerHTML = bar + (parts.length ? `<div class="storage-usage-legend">${parts.join("")}</div>` : "");
  $("storageUsage").hidden = !bar && !parts.length;
}

function renderStorageKinds() {
  const page = storagePage;
  const kinds = storageCache?.index.kinds;
  $("storageKinds").hidden = !kinds;
  if (!kinds) return;
  $("storageKinds").innerHTML = STORAGE_KINDS.filter(([key]) => key !== "temp" || kinds.temp.count).map(([key, label]) => {
    const active = page.kind === key;
    const { count, size } = kinds[key];
    return `<button type="button" class="storage-kind kind-${key}${active ? " is-active" : ""}" data-storage-kind="${key}" aria-pressed="${active}" title="${active ? "Show all files" : `Show only ${label.toLowerCase()}`}">
      <span class="storage-kind-icon">${STORAGE_ICONS[key]}</span>
      <span class="storage-kind-label">${label}</span>
      <span class="storage-kind-meta">${count} · ${humanSize(size)}</span>
    </button>`;
  }).join("");
}

function renderStorageCrumbs() {
  const page = storagePage;
  const query = page.filter.trim();
  if (page.mode === "files" || page.kind !== "all") {
    const kindLabel = STORAGE_KINDS.find(([key]) => key === page.kind)?.[1];
    $("storageCrumbs").innerHTML = `<span class="storage-crumb is-current">${escapeHtml(kindLabel || "All files")}${query ? ` matching “${escapeHtml(query)}”` : ""}</span>`;
    return;
  }
  const crumbs = [["", remoteName.replace(/:$/, "") || "Cloud Storage"]];
  if (page.dir) {
    const parts = page.dir.split("/");
    parts.forEach((part, i) => crumbs.push([parts.slice(0, i + 1).join("/"), part]));
  }
  const sep = `<span class="storage-crumb-sep" aria-hidden="true">/</span>`;
  $("storageCrumbs").innerHTML = crumbs.map(([path, label], i) => {
    const current = i === crumbs.length - 1 && !query;
    return (i ? sep : "") + (current
      ? `<span class="storage-crumb is-current" aria-current="location">${escapeHtml(label)}</span>`
      : `<button type="button" class="storage-crumb" data-storage-dir="${escapeHtml(path)}">${escapeHtml(label)}</button>`);
  }).join("") + (query ? `${sep}<span class="storage-crumb is-current">Matching “${escapeHtml(query)}”</span>` : "");
}

function storageRowHtml(entry, flat, movies) {
  const kind = storageKind(entry);
  const selected = storagePage.selected.has(entry.path);
  const name = escapeHtml(entry.name);
  const details = [];
  if (entry.isDir) {
    const files = storageCache.index.stats.get(entry.path)?.files || 0;
    details.push(`${files} ${files === 1 ? "file" : "files"}`);
  }
  const movie = kind === "movie" ? movies.get(entry.path) : null;
  if (movie) details.push(`${movie._parsed.title}${movie._parsed.year ? ` (${movie._parsed.year})` : ""}`);
  if (flat && storageParent(entry.path)) details.push(storageParent(entry.path));
  const pill = kind === "temp"
    ? `<span class="storage-pill is-temp" title="An upload or clean that did not finish, or one still running">Working file</span>`
    : kind === "movie" && !movie ? `<span class="storage-pill" title="Not in your Lumex library. Sync to pick it up.">Not in library</span>` : "";
  const nameEl = entry.isDir
    ? `<button type="button" class="storage-name-btn" data-storage-open title="${escapeHtml(entry.path)}">${name}</button>`
    : `<span class="storage-name-text" title="${escapeHtml(entry.path)}">${name}</span>`;
  return `<div class="storage-row kind-${kind}${selected ? " is-selected" : ""}" data-path="${escapeHtml(entry.path)}">
    <span class="storage-cell-check"><input type="checkbox" data-storage-select ${selected ? "checked" : ""} aria-label="Select ${name}" /></span>
    <span class="storage-icon">${STORAGE_ICONS[kind]}</span>
    <span class="storage-cell-name">
      <span class="storage-name-line">${nameEl}${pill}</span>
      ${details.length ? `<span class="storage-detail">${escapeHtml(details.join(" · "))}</span>` : ""}
    </span>
    <span class="storage-cell-size">${humanSize(storageEntrySize(entry))}</span>
    <span class="storage-cell-date">${entry.modTime ? escapeHtml(formatDate(entry.modTime)) : "—"}</span>
    <span class="storage-cell-actions"><button type="button" class="btn btn-icon storage-row-delete" data-storage-delete title="Delete" aria-label="Delete ${name}">${ICONS.trash}</button></span>
  </div>`;
}

function renderStorageList() {
  const page = storagePage;
  const list = $("storageList");
  if (!storageCache) {
    page.rows = [];
    list.innerHTML = page.error
      ? `<div class="storage-empty is-error"><strong>Could not list cloud storage</strong><p>${escapeHtml(page.error)}</p><button class="btn" type="button" data-storage-retry>Try again</button></div>`
      : `<div class="storage-empty"><span class="storage-spinner" aria-hidden="true"></span><strong>Listing your cloud storage…</strong><p>Large libraries can take a little while.</p></div>`;
    return;
  }
  const rows = storageVisibleRows();
  const flat = storageIsFlat(page);
  page.rows = rows;
  if (!rows.length) {
    const empty = page.filter.trim() || page.kind !== "all" ? "No matching files" : (page.dir ? "This folder is empty" : "Your cloud storage is empty");
    list.innerHTML = `<div class="storage-empty"><strong>${empty}</strong></div>`;
    return;
  }
  const shown = rows.slice(0, page.rowLimit);
  const movies = storageLibraryMovies();
  const sortHead = (key, label, cls) => {
    const active = page.sortKey === key;
    const arrow = active ? (page.sortDir > 0 ? "↑" : "↓") : "";
    return `<button type="button" class="storage-sort ${cls}${active ? " is-active" : ""}" data-storage-sort="${key}" aria-label="Sort by ${label.toLowerCase()}">${label}<span aria-hidden="true">${arrow}</span></button>`;
  };
  list.innerHTML = `<div class="storage-row storage-head-row">
      <span class="storage-cell-check"><input type="checkbox" data-storage-select-all aria-label="Select all shown" /></span>
      <span class="storage-icon"></span>
      ${sortHead("name", "Name", "storage-cell-name")}
      ${sortHead("size", "Size", "storage-cell-size")}
      ${sortHead("modified", "Modified", "storage-cell-date")}
      <span class="storage-cell-actions"></span>
    </div>
    ${shown.map((entry) => storageRowHtml(entry, flat, movies)).join("")}
    ${rows.length > shown.length ? `<div class="storage-more"><button class="btn" type="button" data-storage-more>Show ${Math.min(STORAGE_ROW_STEP, rows.length - shown.length)} more of ${rows.length - shown.length}</button></div>` : ""}`;
}

function renderStorageSelection() {
  const page = storagePage;
  const roots = storageSelectionRoots();
  const shown = (page.rows || []).slice(0, page.rowLimit);
  const all = $("storageList").querySelector("[data-storage-select-all]");
  if (all) {
    const count = shown.filter((entry) => page.selected.has(entry.path)).length;
    all.checked = count > 0 && count === shown.length;
    all.indeterminate = count > 0 && count < shown.length;
  }
  $("storageSelection").hidden = !roots.length;
  if (!roots.length) return;
  const bytes = roots.reduce((acc, entry) => acc + storageEntrySize(entry), 0);
  $("storageSelectionText").innerHTML = `<strong>${roots.length}</strong> selected · ${humanSize(bytes)}`;
}

function renderStoragePage() {
  const page = storagePage;
  if (!page) return;
  $("storageRefreshBtn").disabled = Boolean(storageListing);
  $("storageRefreshBtn").querySelector("span").textContent = storageListing ? "Listing…" : "Refresh";
  const files = storageCache ? [...storageCache.index.byPath.values()].filter((entry) => !entry.isDir).length : 0;
  $("storageSubtitle").textContent = storageCache
    ? `${files} ${files === 1 ? "file" : "files"} in ${remoteName} · listed ${relativeListedAt(storageCache.listedAt)}`
    : "Every file Lumex keeps in your encrypted cloud folder.";
  document.querySelectorAll("[data-storage-mode]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.storageMode === (page.kind !== "all" ? "files" : page.mode)));
  });
  renderStorageUsage();
  renderStorageKinds();
  renderStorageCrumbs();
  renderStorageList();
  renderStorageSelection();
}

async function loadStorage(force = false) {
  if (!storagePage || storageListing || (storageCache && !force)) return renderStoragePage();
  storagePage.error = "";
  storageListing = Promise.all([lumex.listStorage(), lumex.getSpace(true).catch(() => null)]);
  renderStoragePage();
  $("storageStatus").textContent = "Listing cloud storage";
  try {
    const [res, space] = await storageListing;
    if (space && !space.error) {
      driveSpace = space;
      updateStatsBar((window._renderedMovies || []).length);
    }
    if (!res || !res.ok) throw new Error(res?.error || "Could not list cloud storage");
    storageCache = { listedAt: Date.now(), index: buildStorageIndex(res.entries || []) };
    if (storagePage) {
      for (const path of storagePage.selected) if (!storageCache.index.byPath.has(path)) storagePage.selected.delete(path);
      if (storagePage.dir && !storageCache.index.byPath.has(storagePage.dir)) storagePage.dir = "";
    }
    $("storageStatus").textContent = "Cloud storage listed";
  } catch (err) {
    if (storagePage) storagePage.error = err.message || String(err);
    if (storageCache) showToast(err.message || "Could not list cloud storage", "err");
  } finally {
    storageListing = null;
    renderStoragePage();
  }
}

function openStoragePage() {
  if (storagePage) {
    $("storagePageTitle").focus({ preventScroll: true });
    return;
  }
  lastBack.at = -Infinity;
  const returnScrollY = mainPane.scrollTop;
  closeMoviePage(false);
  setSidebarOpen(false);
  storagePage = {
    dir: "",
    mode: "folders",
    kind: "all",
    filter: "",
    sortKey: "size",
    sortDir: -1,
    selected: new Set(),
    rowLimit: STORAGE_ROW_STEP,
    rows: [],
    error: "",
    returnScrollY,
  };
  $("storageFilter").value = "";
  $("storagePage").hidden = false;
  playEnter($("storagePage"));
  $("moviePageBack").disabled = false;
  $("railBackBtn").hidden = false;
  mainPane.scrollTop = 0;
  renderStoragePage();
  $("storagePageTitle").focus({ preventScroll: true });
  loadStorage(false);
}

function closeStoragePage(restoreFocus = true) {
  if (!storagePage) return;
  const { returnScrollY } = storagePage;
  storagePage = null;
  if ($("storageDeleteDialog").open) $("storageDeleteDialog").close();
  $("storagePage").hidden = true;
  $("storageList").replaceChildren();
  $("moviePageBack").disabled = true;
  $("railBackBtn").hidden = true;
  playEnter(document.querySelector(".main-pane > .container"), "view-return");
  if (!restoreFocus) return;
  mainPane.scrollTop = returnScrollY;
  $("statsBar").focus({ preventScroll: true });
}

/** Back on the storage page clears a filter, then climbs one folder, then leaves the page. */
function storageNavigateBack() {
  const page = storagePage;
  if (storageIsFlat(page)) {
    // Leaving a kind or All files changes what is listed; a plain name filter keeps the selection.
    if (page.kind !== "all" || page.mode === "files") page.selected.clear();
    page.filter = "";
    page.kind = "all";
    page.mode = "folders";
    page.rowLimit = STORAGE_ROW_STEP;
    $("storageFilter").value = "";
    renderStoragePage();
  } else if (page.dir) {
    setStorageDir(storageParent(page.dir));
  } else {
    closeStoragePage();
  }
}

/** Folder, view and kind changes drop the selection, so Delete never acts on rows the user can't see. */
function setStorageDir(dir) {
  storagePage.selected.clear();
  storagePage.dir = dir;
  storagePage.mode = "folders";
  storagePage.kind = "all";
  storagePage.filter = "";
  storagePage.rowLimit = STORAGE_ROW_STEP;
  $("storageFilter").value = "";
  renderStoragePage();
  mainPane.scrollTop = 0;
  $("storageStatus").textContent = `Opened ${dir || "top level"}`;
}

let storageDeleteTargets = [];
let storageDeleteBusy = false;

function openStorageDelete(entries) {
  if (!entries.length || storageDeleteBusy) return;
  storageDeleteTargets = entries;
  const movies = storageLibraryMovies();
  const files = entries.reduce((acc, entry) => acc + (entry.isDir ? storageCache.index.stats.get(entry.path)?.files || 0 : 1), 0);
  const bytes = entries.reduce((acc, entry) => acc + storageEntrySize(entry), 0);
  const libraryCount = [...movies.keys()].filter((path) => entries.some((entry) => path === entry.path || (entry.isDir && path.startsWith(`${entry.path}/`)))).length;
  const folders = entries.filter((entry) => entry.isDir).length;
  const single = entries.length === 1 ? entries[0] : null;
  $("storageDeleteHeading").textContent = single ? `Delete ${single.isDir ? "folder" : "file"}?` : `Delete ${entries.length} items?`;
  const listed = entries.slice(0, 6).map((entry) =>
    `<li><span class="storage-icon">${STORAGE_ICONS[storageKind(entry)]}</span><span class="storage-delete-name" title="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</span><span class="storage-delete-size">${humanSize(storageEntrySize(entry))}</span></li>`).join("");
  $("storageDeleteItems").innerHTML = listed + (entries.length > 6 ? `<li class="storage-delete-more">and ${entries.length - 6} more</li>` : "");
  const hint = [`${files} ${files === 1 ? "file" : "files"}, ${humanSize(bytes)}.`];
  if (folders) hint.push(single ? "Everything inside the folder is deleted with it." : "Folders are deleted with everything inside them.");
  if (libraryCount) hint.push(`${libraryCount} ${libraryCount === 1 ? "movie leaves" : "movies leave"} your Lumex library, along with watch progress.`);
  if (entries.some((entry) => entry.lumexTemp)) hint.push("Working files can only be deleted while no transfer or clean is running.");
  $("storageDeleteHint").textContent = hint.join(" ");
  $("storageDeletePermanentCheck").checked = false;
  $("storageDeleteError").textContent = "";
  updateStorageDeleteButton();
  $("storageDeleteDialog").showModal();
  $("storageDeleteCancelBtn").focus();
}

function updateStorageDeleteButton() {
  const permanent = $("storageDeletePermanentCheck").checked;
  $("storageDeleteConfirmBtn").textContent = storageDeleteBusy
    ? (permanent ? "Deleting…" : "Moving to Trash…")
    : (permanent ? "Delete permanently" : "Move to Trash");
}

function setStorageDeleteBusy(busy) {
  storageDeleteBusy = busy;
  $("storageDeleteDialog").querySelectorAll("button, input").forEach((el) => { el.disabled = busy; });
  updateStorageDeleteButton();
}

async function confirmStorageDelete() {
  if (storageDeleteBusy || !storageDeleteTargets.length) return;
  const targets = storageDeleteTargets;
  const permanent = $("storageDeletePermanentCheck").checked;
  $("storageDeleteError").textContent = "";
  setStorageDeleteBusy(true);
  let data;
  try {
    data = await lumex.deleteStorage(targets.map((entry) => entry.path), permanent);
  } catch (err) {
    data = { ok: false, results: [], removedFiles: [], error: err.message || String(err) };
  }
  setStorageDeleteBusy(false);

  const removed = new Set(data?.removedFiles || []);
  const deletedDirs = (data?.results || []).filter((result) => result.ok && result.isDir).map((result) => result.path);
  if (removed.size || deletedDirs.length) {
    if (storageCache) {
      const gone = (entry) => removed.has(entry.path) || deletedDirs.some((dir) => entry.path === dir || entry.path.startsWith(`${dir}/`));
      storageCache.index = buildStorageIndex([...storageCache.index.byPath.values()].filter((entry) => !gone(entry)));
    }
    const before = allMovies.length;
    allMovies = allMovies.filter((movie) => isLocalMovie(movie) || !removed.has(movie.path));
    if (allMovies.length !== before) {
      totalBytes = allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
      if (expandedPath && removed.has(expandedPath)) expandedPath = null;
      validateLibrarySelection();
      renderMovies();
      renderFooterStatus();
    }
    lumex.getSpace(true).then((space) => {
      if (!space || space.error) return;
      driveSpace = space;
      updateStatsBar((window._renderedMovies || []).length);
      if (storagePage) renderStorageUsage();
    }).catch(() => {});
  }
  const failures = (data?.results || []).filter((result) => !result.ok);
  if (storagePage) {
    const failed = new Set(failures.map((result) => result.path));
    for (const entry of targets) if (!failed.has(entry.path)) storagePage.selected.delete(entry.path);
    if (storagePage.dir && storageCache && !storageCache.index.byPath.has(storagePage.dir)) storagePage.dir = "";
    renderStoragePage();
  }

  if (data?.ok) {
    $("storageDeleteDialog").close();
    const label = targets.length === 1 ? `“${targets[0].name}”` : `${targets.length} items`;
    showToast(permanent ? `Permanently deleted ${label}` : `Moved ${label} to Trash`, "ok");
    return;
  }
  if (!failures.length) {
    $("storageDeleteError").textContent = data?.error || "Could not delete";
    return;
  }
  const done = targets.length - failures.length;
  storageDeleteTargets = targets.filter((entry) => failures.some((result) => result.path === entry.path));
  const first = failures[0];
  $("storageDeleteError").textContent = `${done ? `Deleted ${done} of ${targets.length}. ` : ""}${failures.length > 1 ? `${failures.length} items failed. ` : ""}${first.path}: ${first.error || "Could not delete"}`;
  if (done) showToast(`Deleted ${done} of ${targets.length} items`, "ok");
}

$("statsBar").addEventListener("click", openStoragePage);
$("storageRefreshBtn").addEventListener("click", () => loadStorage(true));
$("storageFilter").addEventListener("input", () => {
  if (!storagePage) return;
  storagePage.filter = $("storageFilter").value;
  storagePage.rowLimit = STORAGE_ROW_STEP;
  renderStorageCrumbs();
  renderStorageList();
  renderStorageSelection();
});
document.querySelectorAll("[data-storage-mode]").forEach((button) => button.addEventListener("click", () => {
  if (!storagePage) return;
  if (storagePage.mode !== button.dataset.storageMode) storagePage.selected.clear();
  storagePage.mode = button.dataset.storageMode;
  if (storagePage.mode === "folders") storagePage.kind = "all";
  storagePage.rowLimit = STORAGE_ROW_STEP;
  renderStoragePage();
}));
$("storageKinds").addEventListener("click", (event) => {
  const button = event.target.closest("[data-storage-kind]");
  if (!button || !storagePage) return;
  const kind = button.dataset.storageKind;
  storagePage.selected.clear();
  storagePage.kind = storagePage.kind === kind ? "all" : kind;
  storagePage.mode = storagePage.kind === "all" ? "folders" : "files";
  storagePage.rowLimit = STORAGE_ROW_STEP;
  renderStoragePage();
});
$("storageCrumbs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-storage-dir]");
  if (button && storagePage) setStorageDir(button.dataset.storageDir);
});
$("storageList").addEventListener("click", (event) => {
  const page = storagePage;
  if (!page) return;
  if (event.target.closest("[data-storage-retry]")) return loadStorage(true);
  if (event.target.closest("[data-storage-more]")) {
    page.rowLimit += STORAGE_ROW_STEP;
    renderStorageList();
    renderStorageSelection();
    return;
  }
  const sort = event.target.closest("[data-storage-sort]");
  if (sort) {
    const key = sort.dataset.storageSort;
    if (page.sortKey === key) page.sortDir = -page.sortDir;
    else {
      page.sortKey = key;
      page.sortDir = key === "name" ? 1 : -1;
    }
    renderStorageList();
    renderStorageSelection();
    $("storageList").querySelector(`[data-storage-sort="${key}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (event.target.closest("input[type=checkbox], .storage-head-row")) return;
  const row = event.target.closest(".storage-row[data-path]");
  const entry = row && storageCache?.index.byPath.get(row.dataset.path);
  if (!entry) return;
  if (event.target.closest("[data-storage-delete]")) return openStorageDelete([entry]);
  if (entry.isDir && (event.target.closest("[data-storage-open]") || event.detail >= 2)) return setStorageDir(entry.path);
  // A click elsewhere on the row toggles its selection, like a file manager's checkbox column.
  const box = row.querySelector("[data-storage-select]");
  box.checked = !box.checked;
  box.dispatchEvent(new Event("change", { bubbles: true }));
});
$("storageList").addEventListener("change", (event) => {
  const page = storagePage;
  if (!page) return;
  if (event.target.matches("[data-storage-select-all]")) {
    const shown = (page.rows || []).slice(0, page.rowLimit);
    for (const entry of shown) {
      if (event.target.checked) page.selected.add(entry.path);
      else page.selected.delete(entry.path);
    }
    $("storageList").querySelectorAll(".storage-row[data-path]").forEach((row) => {
      row.classList.toggle("is-selected", event.target.checked);
      row.querySelector("[data-storage-select]").checked = event.target.checked;
    });
    renderStorageSelection();
    return;
  }
  const box = event.target.closest("[data-storage-select]");
  const row = box?.closest(".storage-row[data-path]");
  if (!row) return;
  if (box.checked) page.selected.add(row.dataset.path);
  else page.selected.delete(row.dataset.path);
  row.classList.toggle("is-selected", box.checked);
  renderStorageSelection();
});
$("storageClearSelectionBtn").addEventListener("click", () => {
  if (!storagePage) return;
  storagePage.selected.clear();
  renderStorageList();
  renderStorageSelection();
});
$("storageDeleteSelectedBtn").addEventListener("click", () => {
  if (storagePage) openStorageDelete(storageSelectionRoots());
});
$("storageDeleteForm").addEventListener("submit", (event) => {
  event.preventDefault();
  confirmStorageDelete();
});
$("storageDeletePermanentCheck").addEventListener("change", updateStorageDeleteButton);
$("storageDeleteDialog").querySelectorAll("[data-close-storage-delete]").forEach((button) => button.addEventListener("click", () => {
  if (!storageDeleteBusy) $("storageDeleteDialog").close();
}));
$("storageDeleteDialog").addEventListener("cancel", (event) => { if (storageDeleteBusy) event.preventDefault(); });
$("storageDeleteDialog").addEventListener("close", () => {
  storageDeleteTargets = [];
  if (!storagePage) return;
  const next = $("storageSelection").hidden ? $("storagePageTitle") : $("storageDeleteSelectedBtn");
  next.focus({ preventScroll: true });
});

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
  const pagePlay = moviePage && $("moviePageContent").querySelector('[data-page-action="play"]');
  if (pagePlay) {
    const opening = playbackLaunchInFlight || activePlayback.some((session) =>
      session.path === moviePage?.path && session.status === "opening"
    );
    pagePlay.disabled = opening;
    pagePlay.setAttribute("aria-busy", String(opening));
    if (opening) pagePlay.querySelector("span").textContent = "Opening…";
    else {
      const movie = allMovies.find((entry) => entry.path === moviePage?.path);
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
    bar.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
    bar.firstElementChild.style.width = width;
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
  live.setAttribute("aria-valuenow", String(Math.round(progress * 100)));
  live.firstElementChild.style.width = width;
}

function renderMiniPlayer() {
  const item = currentPlayback();
  const card = $("miniPlayer");
  card.hidden = !item;
  document.body.classList.toggle("has-now-playing", Boolean(item));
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
  const movie = allMovies.find((movie) => movie.path === item.path);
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
  $("miniPlayerProgress").style.width = `${Math.min(1, Math.max(0, progress || 0)) * 100}%`;
  $("miniPlayerElapsed").textContent = playbackTime(item.positionSec);
  $("miniPlayerDuration").textContent = item.durationSec ? playbackTime(item.durationSec) : "--:--";
}

async function refreshPlayback() {
  if (!lumex?.getActivePlayback || playbackPollInFlight || isQuitting) return;
  playbackPollInFlight = true;
  clearTimeout(playbackPollTimer);
  try {
    activePlayback = await lumex.getActivePlayback();
    LumexShows.onPlaybackSessions(activePlayback);
    renderMiniPlayer();
    upNextPanel()?.sync(activePlayback);
    const liveKey = [...new Set(activePlayback.map((session) => session.path))].sort().join("|");
    const liveChanged = liveKey !== livePlaybackKey;
    // Markers set in the player ([ and ]) are saved by Lumex; pick them up once the movie closes.
    if (liveChanged) {
      // A page opened during playback could not prefetch. Retry only if it is still
      // visible when the last player closes, and skip the movie we just watched.
      if (!liveKey && moviePage && !moviePage.discover && !moviePage.jobKey &&
          !livePlaybackKey.split("|").includes(moviePage.path)) {
        schedulePagePrefetch(moviePageMovie());
      }
      const live = new Set(activePlayback.map((session) => session.path));
      for (const path of livePlaybackKey.split("|").filter((path) => path && !live.has(path))) void refreshMovieMarkers(path);
    }
    livePlaybackKey = liveKey;
    // A player opening or closing moves its movie to or from the front of Continue Watching.
    if (liveChanged && $("movieList").querySelector('[data-home-row="continue"]')) renderMovies();
    updatePlaybackIndicators();
  } catch { /* Retain the last known state during a transient IPC failure. */ }
  finally {
    playbackPollInFlight = false;
    // A hidden window does not poll; visibilitychange refreshes it at once.
    if (!isQuitting && !document.hidden) playbackPollTimer = setTimeout(refreshPlayback, 1000);
  }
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

/** The Up Next panel shown while the player plays the credits in its corner window (up-next.js). */
function upNextPanel() {
  if (upNextPanel.instance !== undefined) return upNextPanel.instance;
  upNextPanel.instance = window.LumexUpNext?.createPanel({
    getMovies: () => allMovies,
    getFolders: () => movieFolders,
    play: (movie) => playMovie(movie),
    control: (id, action) => lumex.controlPlayback(id, action),
    posterUrl: (movie) => safeImageUrl(movie?.poster || ""),
    escapeHtml,
    formatTime: playbackTime,
    icons: { film: ICONS.film },
  }) || null;
  return upNextPanel.instance;
}
lumex.onCreditsWindow?.((playback) => {
  upNextPanel()?.handleCreditsWindow(playback);
  void refreshPlayback();
});

async function refreshMovieMarkers(path) {
  const movie = allMovies.find((entry) => entry.path === path);
  if (!movie || !lumex.getMovieMarkers) return;
  try {
    const markers = await lumex.getMovieMarkers(path);
    const next = { ...(movie.override || {}) };
    if (markers) next.markers = markers; else delete next.markers;
    movie.override = Object.keys(next).length ? next : null;
    if (moviePage?.path === path) renderMoviePage();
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
      if (moviePage?.path === movie.path) renderMoviePage();
      showToast("Skip markers saved");
    },
  }) || null;
  return skipMarkersEditor.instance;
}

$("miniPlayerOpen").addEventListener("click", () => sendPlaybackControl("focus"));
$("miniPlayerPauseBtn").addEventListener("click", () => sendPlaybackControl("toggle-pause"));
$("miniPlayerStopBtn").addEventListener("click", () => sendPlaybackControl("stop"));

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
    if (data.streamBase) streamBase = data.streamBase;
    if (!isLocalMovie(movie)) streamRunning = true;
    renderFooterStatus();
    if (data.file) {
      movie.size = data.file.size;
      movie.modTime = data.file.modTime;
      movie.cacheKey = data.file.cacheKey;
      movie.meta = data.file.meta || movie.meta;
      movie.probing = Boolean(data.probing);
      totalBytes = allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
      renderMovies();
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

// A single pass overlaps reading the original with conversion. The output bitrate
// determines local size, while input resolution, frame rate and resizing drive encoding time.
function downloadTimeEstimate(size, duration, meta, mode, cloudMBps, prioritizeSpeed) {
  if (!(size > 0) || !(cloudMBps > 0)) return "Unknown";
  const transfer = size / (cloudMBps * 1e6);
  const label = seconds => {
    if (seconds < 60) return "<1 min";
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    const remainder = minutes % 60;
    return `${Math.floor(minutes / 60)}h` + (remainder ? ` ${remainder}m` : "");
  };
  if (mode === "original") return label(transfer);
  if (!(duration > 0)) return `${label(transfer)} (download only)`;

  // Rough planning ranges from short 24 fps M3 fixture runs. The live ETA uses
  // actual output timestamps once the encoder starts.
  const hd = (meta.width > 0 && meta.height > 0)
    ? meta.width <= 1920 && meta.height <= 1080 : ["720p", "1080p"].includes(meta.resolution);
  const mac = appInfo?.platform === "darwin";
  const nativeScale = mac && ["HEVC", "H.264"].includes(getMetaVideoCodec(meta)) &&
    (meta.width > 1920 || meta.height > 1080) && meta.width <= 4096 && meta.height <= 2160;
  let range = [1.25, 2];
  if (hd) range = [3, 6];
  else if (mode === "1080p" && nativeScale) range = prioritizeSpeed ? [4, 9] : [3, 7];
  else if (mode === "1080p") range = [2, 3.5];
  else if (mac && prioritizeSpeed) range = [2, 3.25];
  const [slow, fast] = range;
  const workload = duration * Math.max(1, (meta.fps || 24) / 24);
  const lower = label(Math.max(transfer, workload / fast));
  const upper = label(Math.max(transfer, workload / slow));
  return lower === upper ? lower : `${lower}–${upper}`;
}

function downloadMovie(movie) {
  const dialog = $("downloadDialog");
  const mode = $("downloadMode");
  const slider = $("downloadSlider");
  const number = $("downloadMbps");
  const estimate = $("downloadEstimate");
  const cloudSpeed = $("downloadCloudSpeed");
  const prioritizeSpeed = $("downloadPrioritizeSpeed");
  prioritizeSpeed.checked = false;
  cloudSpeed.value = "";
  const meta = movie.meta?.error ? {} : (movie.meta || {});
  const duration = meta.duration || movie.progress?.durationSec || movie.facets?.runtimeMin * 60;
  const sourceMbps = movieAverageBitrate(movie) / 1e6 || (duration > 0 ? movie.size * 8 / duration / 1e6 : 0);
  const surround = meta.audioChannels >= 6 || (meta.audioChannels == null && /\b[567]\.1\b/.test(meta.audio || ""));
  const audioMbps = (meta.audioTracks ?? 1) * (surround ? 0.512 : 0.192);
  const formatSize = bytes => humanSize(bytes).replace(/([KMGT])B$/, "$1iB");
  const sourceSize = movie.size > 0 ? formatSize(movie.size) : "Unknown size";
  $("downloadTitle").textContent = movie._parsed?.title || movie.title || movie.name;
  $("downloadSource").textContent = [meta.resolution, sourceMbps > 0 && `${sourceMbps.toFixed(1)} Mbps`, sourceSize].filter(Boolean).join(" · ");
  mode.value = "original";
  let edited = false;

  function updateTime() {
    const measured = driveThroughput?.bitsPerSecond / 8e6;
    const fallback = measured > 0 ? Math.max(0.1, Math.round(measured * 10) / 10) : 40;
    cloudSpeed.placeholder = String(fallback);
    $("downloadSpeedBasis").textContent = cloudSpeed.value ? "(manual)" : measured > 0 ? "(measured)" : "(assumed)";
    const mbPerSecond = cloudSpeed.value ? cloudSpeed.valueAsNumber : measured > 0 ? measured : fallback;
    $("downloadTime").textContent = downloadTimeEstimate(movie.size, duration, meta, mode.value, mbPerSecond, prioritizeSpeed.checked);
  }
  cloudSpeed.oninput = updateTime;
  prioritizeSpeed.onchange = updateTime;
  function updateEstimate() {
    const original = mode.value === "original";
    $("downloadControls").hidden = original;
    prioritizeSpeed.disabled = original;
    number.disabled = original;
    slider.setAttribute("aria-valuetext", `${slider.value} Mbps`);
    estimate.classList.remove("is-larger");
    if (original) {
      estimate.textContent = sourceSize;
      $("downloadHint").textContent = "Save an unchanged copy with all embedded tracks.";
      return;
    }
    $("downloadHint").textContent = "Download and conversion run together. The MKV includes HEVC video, AAC audio and supported text subtitles. Dolby Vision and Atmos may be lost.";
    if (!number.validity.valid) {
      estimate.textContent = "Enter 0.5–200 Mbps";
      return;
    }
    const bytesPerSecond = (number.valueAsNumber + audioMbps) * 125000;
    const bytes = bytesPerSecond * (duration > 0 ? duration : 3600);
    const change = duration > 0 && movie.size > 0 ? Math.round((bytes / movie.size - 1) * 100) : 0;
    if (duration > 0) {
      // Match the minimum download budget plus the shared 256 MiB disk headroom.
      const minimum = Math.ceil(bytes * 1.05) + 288 * 1024 ** 2;
      $("downloadHint").textContent = `Allow about ${formatSize(minimum)} free, including a safety margin. ` + $("downloadHint").textContent;
    }
    estimate.textContent = `≈ ${formatSize(bytes)}` + (!(duration > 0) ? " per hour"
      : change ? ` · ${Math.abs(change)}% ${change > 0 ? "larger" : "smaller"}` : "");
    estimate.classList.toggle("is-larger", change > 0);
  }
  mode.onchange = () => {
    updateTime();
    if (!edited || !number.validity.valid) {
      const target = mode.value === "1080p" ? 6 : 30;
      const mbps = sourceMbps > 0 ? Math.min(target, (sourceMbps - audioMbps) * 0.75) : target;
      slider.value = number.value = String(Math.max(0.5, Math.round(mbps * 10) / 10));
    }
    updateEstimate();
  };
  slider.oninput = () => {
    edited = true;
    number.value = slider.value;
    updateEstimate();
  };
  number.oninput = () => {
    edited = true;
    if (number.validity.valid) slider.value = number.value;
    updateEstimate();
  };
  $("downloadCancel").onclick = () => dialog.close();
  $("downloadForm").onsubmit = (event) => {
    event.preventDefault();
    const quality = mode.value === "original" ? undefined
      : { resolution: mode.value, videoKbps: Math.round(number.valueAsNumber * 1000),
          ...(prioritizeSpeed.checked ? { prioritizeSpeed: true } : {}) };
    dialog.close();
    void startMovieDownload(movie.path, quality);
  };
  mode.onchange();
  dialog.showModal();
  refreshDriveThroughput();
}

async function startMovieDownload(path, quality) {
  try {
    const data = await lumex.downloadMovie(path, quality);
    if (data?.cancelled) return;
    if (!data?.ok) throw new Error(data?.error || "Could not start the download");
    showToast("Download started", "ok");
    pollJobs();
  } catch (err) {
    showToast(err.message || "Could not start the download", "err");
  }
}

async function copyUrl(movie, btnEl) {
  const moviePath = movie.path;
  const local = isLocalMovie(movie);
  let url = "";
  if (!local) {
    try {
      const ensureData = await lumex.ensureStream(movie.path);
      if (!ensureData || !ensureData.ok) {
        throw new Error((ensureData && ensureData.error) || "Failed to start local stream");
      }
      if (ensureData.streamBase) streamBase = ensureData.streamBase;
      if (ensureData.url) url = ensureData.url;
      streamRunning = true;
      renderFooterStatus();
    } catch (err) {
      showToast(err.message || "Failed to start local stream", "err");
      return;
    }
  } else {
    url = movieLocation(movie);
  }

  if (!url) url = movieLocation(movie);
  try {
    if (typeof lumex.copyText === "function") {
      await lumex.copyText(url);
    } else {
      await navigator.clipboard.writeText(url);
    }
    showToast(local ? "Local file path copied" : "Stream URL copied", "ok");
    if (btnEl) {
      btnEl.innerHTML = ICONS.check;
      btnEl.classList.add("copied");
      setTimeout(() => {
        btnEl.innerHTML = ICONS.copy;
        btnEl.classList.remove("copied");
      }, 1400);
    }
  } catch {
    showToast(local ? "Could not copy local file path to clipboard" : "Could not copy stream URL to clipboard", "err");
  }
}

/* Transfers & Jobs Polling */
let lastDoneJobs = 0;
let lastExtPids = new Set();
let pendingStopJob = null;

function formatSpeed(bps) {
  if (bps == null || !Number.isFinite(bps) || bps <= 0) return "";
  return `${humanSize(bps)}/s`;
}

function formatTimeShort(sec) {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return "";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function getJobPct(st) {
  if (!st) return null;
  if (st.percentage != null) return Number(st.percentage);
  if (st.percent != null) return Number(st.percent);
  return null;
}

function getJobExact(st) {
  if (!st) return false;
  if (st.exact !== undefined) return Boolean(st.exact);
  return getJobPct(st) != null || Boolean(st.totalBytes);
}

function getJobElapsed(j, st) {
  if (st && st.elapsed != null) return Number(st.elapsed);
  if (j && typeof j.startedAt === "number" && j.startedAt > 0) {
    const startMs = j.startedAt > 1e12 ? j.startedAt : j.startedAt * 1000;
    const diff = (Date.now() - startMs) / 1000;
    if (diff >= 0 && diff < 86400 * 30) return diff;
  }
  return null;
}

function transferFileName(job) {
  return job.filename || (job.localPath ? basenameFromPath(job.localPath) : "");
}
function transferMovie(job) {
  const name = transferFileName(job);
  return allMovies.find(movie => movie.name === name || (name && basenameFromPath(movie.path) === name));
}

/** The library movie a sidebar job belongs to, once one exists. */
function sidebarJobMovie(entry) {
  if (entry.source === "dc") return allMovies.find((movie) => movie.path === entry.item.path) || null;
  return transferMovie(entry.job) || null;
}

/** A job opens its movie page: the library movie when there is one, otherwise a page built from the file name. */
function canOpenSidebarJob(entry) {
  return Boolean(sidebarJobMovie(entry) || (entry.source === "job" && !entry.job.external && transferFileName(entry.job)));
}

/** A view-only movie for a transfer that has no library entry yet. Its path never reaches the main process. */
function transferPageMovie(entry, poster) {
  const { job } = entry;
  const name = transferFileName(job);
  const auto = parseTitle(name);
  return {
    path: `transfer:${entry.key}`,
    name,
    source: "transfer",
    isVideo: false,
    _parsed: { title: auto.title || name, year: auto.year, isCustom: false, auto },
    poster,
    size: Number.isSafeInteger(job.sourceBytes) && job.sourceBytes > 0 ? job.sourceBytes : 0,
    transfer: entry,
  };
}

function openSidebarJob(entry) {
  const movie = sidebarJobMovie(entry);
  if (movie) {
    if (moviePage?.path !== movie.path) openMoviePage(movie);
    return;
  }
  if (!canOpenSidebarJob(entry) || moviePage?.jobKey === entry.key) return;
  const parsed = parseTitle(transferFileName(entry.job));
  // Freeze the artwork so a late poster lookup doesn't restart the description request.
  const poster = safeImageUrl(transferPosterCache.get(`${parsed.title}|${parsed.year || ""}`) || "");
  openMoviePage(transferPageMovie(entry, poster), -1, { jobKey: entry.key, jobPoster: poster });
}

/** Resolves the page's movie; a transfer page turns into the library movie once the upload lands. */
function moviePageMovie(page = moviePage) {
  if (!page) return null;
  if (page.discover) return page.discoverMovie;
  if (!page.jobKey) return allMovies.find((entry) => entry.path === page.path) || null;
  const entry = sidebarJobs.find((job) => job.key === page.jobKey);
  const finished = entry ? entry.state === "done" && sidebarJobMovie(entry) : page.lastJobEntry && sidebarJobMovie(page.lastJobEntry);
  if (finished) {
    // Keep the loaded description when only the artwork URL differs.
    const [title, year] = JSON.parse(page.metadataKey || "[]");
    if (page.description && finished._parsed.title === title && (finished._parsed.year ?? null) === year) {
      page.metadataKey = JSON.stringify([finished._parsed.title, finished._parsed.year, safeImageUrl(finished.poster)]);
    }
    page.path = finished.path;
    page.jobKey = null;
    page.lastJobEntry = null;
    page.markup = "";
    return finished;
  }
  if (!entry) return null;
  page.lastJobEntry = entry;
  return transferPageMovie(entry, page.jobPoster);
}

function moviePageTransferActions(entry) {
  const { job, state } = entry;
  const button = (action, label, icon, variant = "", extra = "") =>
    `<button class="btn ${variant}" type="button" data-sj-action="${action}" data-sj-key="${escapeHtml(entry.key)}" ${extra}>${icon}<span>${escapeHtml(label)}</span></button>`;
  if (state === "running" || state === "paused") {
    const paused = state === "paused";
    return [
      job.canPause ? button("pause", paused ? "Resume" : "Pause", paused ? SIDEBAR_JOB_ICONS.resume : SIDEBAR_JOB_ICONS.pause, "", pendingTransferPause.has(job.id) ? "disabled" : "") : "",
      button("stop", "Stop", SIDEBAR_JOB_ICONS.stop),
    ].join("");
  }
  if (state === "queued") return button("stop", "Remove from queue", SIDEBAR_JOB_ICONS.remove);
  if (state === "failed" || state === "stopped") return button("remove", "Dismiss", SIDEBAR_JOB_ICONS.remove);
  return "";
}

/** Patches the live transfer section in place so polling keeps focus and the bar's width transition. */
function patchMoviePageTransfer() {
  const section = $("moviePageTransfer");
  const entry = moviePage?.jobKey && sidebarJobs.find((job) => job.key === moviePage.jobKey);
  if (!section || !entry) return;
  const parts = renderSidebarJobCard(entry);
  const label = entry.type.label;
  const verb = entry.state !== "running" ? label : { Upload: "Uploading", Download: "Downloading" }[label] || "Transferring";
  patchHtml(section.querySelector(".movie-page-transfer-head"),
    `<span class="movie-page-transfer-type">${entry.type.icon}${escapeHtml(verb)}</span>${parts.size ? `<span class="movie-page-transfer-size">${escapeHtml(parts.size)}</span>` : ""}`);
  patchProgress(section.querySelector(".movie-page-transfer-progress"), parts.progress);
  patchHtml(section.querySelector(".movie-page-transfer-rest"), parts.rest);
  patchHtml(section.querySelector(".movie-page-transfer-actions"), moviePageTransferActions(entry));
}
function transferTitle(job) {
  const movie = transferMovie(job);
  const raw = job.filename || (job.localPath ? basenameFromPath(job.localPath) : "") || (job.url ? summarizeUrl(job.url)?.label : "") || job.id;
  return movie?._parsed?.title || parseTitle(raw).title || raw;
}

const transferPosterCache = new Map();
function renderTransferThumbnail(job) {
  const raw = job.filename || (job.localPath || "").split(/[\\/]/).pop() || "";
  const parsed = parseTitle(raw);
  const movie = allMovies.find(m => m.name === raw);
  const key = `${parsed.title}|${parsed.year || ""}`;
  const poster = safeImageUrl(movie?.poster || transferPosterCache.get(key) || "");
  if (!poster && parsed.title && !transferPosterCache.has(key)) {
    transferPosterCache.set(key, "");
    (async () => {
      try {
        const data = await lumex.searchPosters(parsed.title, parsed.year);
        const result = (data?.results || [])[0];
        transferPosterCache.set(key, safeImageUrl(result?.posterUrl || result?.url || ""));
      } catch { /* Keep the placeholder when artwork is unavailable. */ }
    })();
  }
  return `<div class="transfer-thumbnail">${poster ? `<img src="${escapeHtml(poster)}" alt="" referrerpolicy="no-referrer">` : ICONS.film}</div>`;
}

function describeSourceTransfer(source) {
  if (!source) return "";
  const downloading = source.complete
    ? "Source download complete"
    : `Source download ${formatSpeed(source.speed) || "0 B/s"}`;
  const buffer = `RAM buffer ${humanSize(source.bufferedBytes)} / ${humanSize(source.bufferCapacity)}`;
  const waiting = source.waitingForRclone ? " · Source waiting for rclone" : "";
  return `${downloading} · ${buffer}${waiting}`;
}

function openStopConfirm(job) {
  if (!job) return;
  pendingStopJob = job;
  const info = !job.filename && job.url ? summarizeUrl(job.url) : null;
  const label = job.filename || (job.localPath ? basenameFromPath(job.localPath) : "") || (info ? info.label : job.url) || job.id;
  const isQueued = job.status === "queued";

  const metaParts = [];
  if (job.external) metaParts.push(`External CLI · PID ${job.pid}`);
  const st = job.stats;
  if (st) {
    const pct = getJobPct(st);
    if (pct != null && Number.isFinite(pct)) metaParts.push(`${pct.toFixed(1)}%`);
    if (st.bytes != null && st.totalBytes) metaParts.push(`${humanSize(st.bytes)} / ${humanSize(st.totalBytes)}`);
    if (st.speed > 0) metaParts.push(formatSpeed(st.speed));
    if (st.eta != null) metaParts.push(`ETA ${formatTimeShort(st.eta)}`);
  } else if (job.log) {
    metaParts.push(job.log);
  }

  $("stopModalHeading").textContent = isQueued ? "Cancel queued transfer?" : "Stop active transfer?";
  $("stopTargetName").textContent = label;
  $("stopTargetMeta").textContent = metaParts.join(" · ");
  $("stopTargetMeta").style.display = metaParts.length ? "" : "none";
  $("stopModalHint").textContent = isQueued
    ? "This will remove the transfer from the queue before it starts."
    : "This will terminate the rclone process immediately and discard upload progress so far.";
  $("confirmStopBtn").textContent = isQueued ? "Remove from queue" : "Stop transfer";
  $("cancelStopBtn").textContent = isQueued ? "Keep queued" : job.status === "paused" ? "Keep paused" : "Keep running";

  const backdrop = $("stopModalBackdrop");
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  setTimeout(() => $("cancelStopBtn").focus(), 40);
}

function closeStopConfirm() {
  pendingStopJob = null;
  const backdrop = $("stopModalBackdrop");
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
}

async function cancelTransferJob(jobId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    const data = await lumex.cancelJob(jobId);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to stop transfer");
    showToast("Transfer stopped", "info");
    pollJobs();
  } catch (err) {
    showToast(err.message || "Failed to stop transfer", "err");
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

const pendingTransferPause = new Set();

function isPendingTransfer(job) {
  return job.status === "running" || job.status === "queued" || job.status === "paused";
}

async function toggleTransferPause(job, button) {
  if (!job?.canPause || pendingTransferPause.has(job.id)) return;
  pendingTransferPause.add(job.id);
  if (button) button.disabled = true;
  try {
    const result = await lumex.setJobPaused(job.id, job.status !== "paused");
    if (!result?.ok) showToast(result?.error || "Transfer action failed", "err");
  } catch {
    showToast("Transfer action failed", "err");
  } finally {
    pendingTransferPause.delete(job.id);
    if (button) button.disabled = false;
    await pollJobs();
  }
}

async function pollJobs() {
  clearTimeout(window._jobsPollTimer);
  if (isQuitting) return;
  try {
    const jobs = (await lumex.getJobs()) || {};
    const allEntries = Object.values(jobs).reverse();
    // Background Deep Clean runs come from the Deep Clean queue, not the transfer list.
    const entries = allEntries.filter((j) => !j.queueId);
    const activeCount = allEntries.filter(isPendingTransfer).length;
    const doneCount = allEntries.filter((j) => j.status === "done").length;
    await refreshDeepCleanQueue();

    const currentExtPids = new Set(entries.filter((j) => j.external).map((j) => j.pid));
    let extFinished = false;
    for (const pid of lastExtPids) {
      if (!currentExtPids.has(pid)) {
        extFinished = true;
        break;
      }
    }
    lastExtPids = currentExtPids;

    window._allJobsById = jobs;
    renderSidebarJobs(buildSidebarJobs(entries, deepCleanItems));
    if (moviePage?.jobKey) renderMoviePage();

    if (doneCount > lastDoneJobs) {
      // Finished transfers may have joined an app folder; refresh folders with the library.
      await loadLibrary(false);
      if (lumex.getCloudState) await refreshCloudState();
    } else if (extFinished) {
      showToast("CLI transfer finished — click Sync to update library", "info");
    }
    lastDoneJobs = doneCount;

    const delay = activeCount > 0 || deepCleanItems.some((item) => item.state === "running") ? 2500 : 6000;
    if (!isQuitting && document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, delay);
    }
  } catch {
    if (!isQuitting && document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, 6000);
    }
  }
}

let deepCleanItems = [];
let deepCleanIdleOnly = false;
let highQualityVideo = true;

async function refreshDeepCleanQueue() {
  let state;
  try { state = await lumex.getDeepCleanQueue(); } catch { return; }
  deepCleanItems = Array.isArray(state?.items) ? state.items : [];
  deepCleanIdleOnly = state?.idleOnly === true;
}

/* Sidebar jobs: one full card for the selected job, then compact rows (three visible, the rest scroll). */
const SIDEBAR_JOB_STATE_ORDER = { running: 0, paused: 1, queued: 2, failed: 3, stopped: 4, done: 5 };
const SIDEBAR_JOB_ICONS = {
  upload: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17V5M6 10l6-6 6 6M5 21h14"/></svg>',
  download: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M6 10l6 6 6-6M5 21h14"/></svg>',
  clean: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v6c0 4.5 3.4 8 8 9 4.6-1 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg>',
  cli: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 17 6-5-6-5M12 19h8"/></svg>',
  pause: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 6v12M15 6v12"/></svg>',
  resume: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  stop: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="1.5"/></svg>',
  remove: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  retry: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  play: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  up: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>',
  down: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
};

let sidebarJobs = [];
let sidebarJobSelectedKey = null;
let sidebarJobsSummary = "";

function sidebarJobType(job) {
  if (job.external) return { label: "CLI transfer", icon: SIDEBAR_JOB_ICONS.cli };
  if (job.kind === "clean") return { label: "Clean", icon: SIDEBAR_JOB_ICONS.clean };
  if (job.kind === "upload" || job.localPath) return { label: "Upload", icon: SIDEBAR_JOB_ICONS.upload };
  if (job.kind === "download") return { label: "Download", icon: SIDEBAR_JOB_ICONS.download };
  if (job.kind === "copyurl") return { label: "Import", icon: SIDEBAR_JOB_ICONS.download };
  return { label: "Transfer", icon: SIDEBAR_JOB_ICONS.download };
}

function lastLogLine(log) {
  return String(log || "").trim().split("\n").pop() || "";
}

function buildSidebarJobs(transfers, deepCleans) {
  const list = [];
  const queuedTransfers = transfers.filter((j) => j.status === "queued").reverse();
  for (const job of transfers) {
    const state = { error: "failed", cancelled: "stopped" }[job.status] || job.status;
    if (!(state in SIDEBAR_JOB_STATE_ORDER)) continue;
    list.push({
      key: `job:${job.id}`,
      source: "job",
      job,
      state,
      type: sidebarJobType(job),
      title: transferTitle(job),
      position: queuedTransfers.indexOf(job) + 1,
    });
  }
  const waitingIds = deepCleans.filter((item) => item.state === "queued").map((item) => item.id);
  for (const item of deepCleans) {
    const name = basenameFromPath(item.path);
    const job = item.job;
    let state = item.state === "failed" ? "failed" : item.state === "running" ? "running" : "queued";
    if (state === "running" && job?.status === "paused") state = "paused";
    list.push({
      key: `dc:${item.id}`,
      source: "dc",
      item,
      job,
      state,
      type: { label: "Deep Clean", icon: SIDEBAR_JOB_ICONS.clean },
      title: parseTitle(name).title || name,
      fileName: name,
      position: waitingIds.indexOf(item.id) + 1,
      lastWaiting: waitingIds.length > 0 && waitingIds[waitingIds.length - 1] === item.id,
    });
  }
  // Stable sort keeps the newest transfer first within each state.
  return list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (SIDEBAR_JOB_STATE_ORDER[a.entry.state] - SIDEBAR_JOB_STATE_ORDER[b.entry.state]) || (a.index - b.index))
    .map(({ entry }) => entry);
}

function sidebarJobButton(action, entry, icon, label, extra = "") {
  return `<button class="sidebar-job-btn${action === "stop" || action === "remove" ? " is-danger" : ""}" type="button" data-sj-action="${action}" data-sj-key="${escapeHtml(entry.key)}" aria-label="${escapeHtml(`${label}: ${entry.title}`)}" title="${escapeHtml(label)}" ${extra}>${icon}</button>`;
}

// Returns { size, pct, bar, left, right, note } for the selected card.
function sidebarJobDetails(entry) {
  const { job, state } = entry;
  const d = { size: "", pct: null, indeterminate: false, left: "", right: "", note: "", tone: "" };
  if (entry.source === "dc") {
    const total = Number.isSafeInteger(job?.sourceBytes) && job.sourceBytes > 0 ? job.sourceBytes : 0;
    d.size = total ? `Original ${humanSize(total)}` : "";
    if (state === "failed") {
      d.left = "Failed";
      d.tone = "error";
      d.note = `${entry.item.error || "Deep Clean failed."} The original movie is unchanged.`;
      return d;
    }
    if (state === "queued") {
      d.left = entry.position ? `Queued · ${entry.position}` : "Queued";
      d.note = "Starts after earlier Deep Cleans. Transfers finish at full speed first.";
      return d;
    }
    const src = job?.sourceStats;
    if (!job || job.status === "queued") {
      d.left = "Waiting for a free transfer slot";
      return d;
    }
    if (src && Number.isFinite(src.bytesRead) && total > 0 && !src.complete) {
      d.pct = Math.min(99.9, Math.max(0, src.bytesRead / total * 100));
      d.size = `${humanSize(src.bytesRead)} of ${humanSize(total)} read`;
      const speed = state === "running" && src.speed > 0 ? formatSpeed(src.speed) : "";
      d.left = `${d.pct.toFixed(0)}%${speed ? ` · ${speed}` : ""}`;
      d.right = state === "paused" ? "Paused" : src.speed > 0 ? `~${formatTimeShort((total - src.bytesRead) / src.speed)} left` : "Measuring speed…";
      d.note = "Progress is the share of the original read. The re-encoded size is not known yet.";
      return d;
    }
    d.indeterminate = state === "running";
    d.left = state === "paused" ? "Paused" : lastLogLine(job.log) || "Starting…";
    return d;
  }

  const st = job.stats;
  const sourceSize = Number.isSafeInteger(job.sourceBytes) && job.sourceBytes > 0 ? job.sourceBytes : 0;
  if (state === "done") {
    const movie = transferMovie(job);
    const size = job.savedBytes || movie?.size || sourceSize;
    d.size = size ? humanSize(size) : "";
    d.left = entry.type.label === "Upload" ? "Uploaded" : entry.type.label === "Download" ? "Downloaded" : "Done";
    d.tone = "done";
    return d;
  }
  if (state === "failed" || state === "stopped") {
    d.size = sourceSize ? `Source ${humanSize(sourceSize)}` : "";
    d.left = state === "failed" ? "Failed" : "Stopped";
    d.tone = state === "failed" ? "error" : "";
    d.note = state === "failed" ? lastLogLine(job.log) : "";
    return d;
  }
  if (state === "queued") {
    d.size = sourceSize ? `Source ${humanSize(sourceSize)}` : "";
    d.left = entry.position ? `Queued · ${entry.position}` : "Queued";
    return d;
  }
  if (job.kind === "download" && (job.conversion || job.sourceStats) && sourceSize) {
    const src = job.sourceStats;
    const progress = job.conversion;
    d.size = src ? `${humanSize(src.bytesRead)} of ${humanSize(sourceSize)} read` : `Source ${humanSize(sourceSize)}`;
    d.indeterminate = !progress;
    d.pct = progress ? Math.min(99, progress.fraction * 100) : null;
    d.left = progress?.fraction >= 1 ? "Finishing conversion…"
      : progress ? `Converting · ${d.pct.toFixed(0)}%` : "Preparing conversion…";
    if (job.downloadDecoder) {
      const decoder = job.downloadDecoder === "nvdec" ? "NVDEC" : job.downloadDecoder === "cpu-fallback" ? "CPU fallback" : "CPU";
      d.note = `${decoder} decoding · NVENC encoding`;
    }
    if (progress?.eta > 0 && Date.now() - progress.updatedAt < 15_000) {
      d.right = `~${formatTimeShort(progress.eta)} left`;
    } else if (src?.speed > 0) d.right = formatSpeed(src.speed);
    d.speedTitle = describeSourceTransfer(src);
    return d;
  }
  if (!st) {
    d.indeterminate = state === "running";
    d.left = state === "paused" ? "Paused" : lastLogLine(job.log) || "Starting…";
    if (job.external) d.note = `PID ${job.pid ?? ""} · started without --rc, so exact % and ETA are unavailable`;
    if (sourceSize) d.size = `Source ${humanSize(sourceSize)}`;
    return d;
  }
  const exact = getJobExact(st);
  const tilde = exact ? "" : "~";
  const pct = getJobPct(st);
  // Without a known output total (streamed remux uploads), rclone reports 0%; show activity, not a fake percentage.
  if (pct != null && Number.isFinite(pct) && (st.totalBytes > 0 || pct > 0)) d.pct = Math.min(100, Math.max(0, pct));
  else d.indeterminate = state === "running";
  if (st.bytes != null && st.totalBytes) d.size = `${humanSize(st.bytes)} of ${humanSize(st.totalBytes)}`;
  else if (st.bytes > 0) d.size = `${tilde}${humanSize(st.bytes)} streamed${sourceSize ? ` · source ${humanSize(sourceSize)}` : ""}`;
  else if (sourceSize) d.size = `Source ${humanSize(sourceSize)}`;
  const leftParts = [];
  if (d.pct != null) leftParts.push(`${d.pct.toFixed(0)}%`);
  if (state === "running" && st.speed > 0) leftParts.push(`${tilde}${formatSpeed(st.speed)}`);
  d.left = leftParts.join(" · ");
  if (state === "paused") {
    d.right = "Paused";
  } else if (st.eta != null) {
    d.right = `${st.etaEstimated || !exact ? "~" : ""}${formatTimeShort(st.eta)} left`;
  } else {
    const elapsed = getJobElapsed(job, st);
    d.right = elapsed != null ? `${formatTimeShort(elapsed)} elapsed` : !exact ? "Measuring speed…" : "";
  }
  d.speedTitle = describeSourceTransfer(job.sourceStats);
  if (job.external) d.note = `PID ${job.pid ?? ""} · live rclone telemetry`;
  return d;
}

function sidebarJobActions(entry) {
  const { job, state } = entry;
  const buttons = [];
  if (entry.source === "dc") {
    if (state === "queued") {
      buttons.push(sidebarJobButton("up", entry, SIDEBAR_JOB_ICONS.up, "Move up", entry.position <= 1 ? "disabled" : ""));
      buttons.push(sidebarJobButton("down", entry, SIDEBAR_JOB_ICONS.down, "Move down", entry.lastWaiting ? "disabled" : ""));
      buttons.push(sidebarJobButton("remove", entry, SIDEBAR_JOB_ICONS.remove, "Cancel Deep Clean"));
    } else if (state === "failed") {
      buttons.push(sidebarJobButton("retry", entry, SIDEBAR_JOB_ICONS.retry, "Retry"));
      buttons.push(sidebarJobButton("remove", entry, SIDEBAR_JOB_ICONS.remove, "Remove from queue"));
    } else {
      if (job?.canPause) {
        const paused = state === "paused";
        buttons.push(sidebarJobButton("pause", entry, paused ? SIDEBAR_JOB_ICONS.resume : SIDEBAR_JOB_ICONS.pause, paused ? "Resume" : "Pause", pendingTransferPause.has(job.id) ? "disabled" : ""));
      }
      buttons.push(sidebarJobButton("stop", entry, SIDEBAR_JOB_ICONS.stop, "Stop Deep Clean"));
    }
    return buttons.join("");
  }
  if (state === "running" || state === "paused") {
    if (job.canPause) {
      const paused = state === "paused";
      buttons.push(sidebarJobButton("pause", entry, paused ? SIDEBAR_JOB_ICONS.resume : SIDEBAR_JOB_ICONS.pause, paused ? "Resume" : "Pause", pendingTransferPause.has(job.id) ? "disabled" : ""));
    }
    buttons.push(sidebarJobButton("stop", entry, SIDEBAR_JOB_ICONS.stop, "Stop transfer"));
  } else if (state === "queued") {
    buttons.push(sidebarJobButton("stop", entry, SIDEBAR_JOB_ICONS.remove, "Remove from queue"));
  } else {
    if (state === "done" && job.kind !== "download" && transferMovie(job)) buttons.push(sidebarJobButton("play", entry, SIDEBAR_JOB_ICONS.play, "Play"));
    buttons.push(sidebarJobButton("remove", entry, SIDEBAR_JOB_ICONS.remove, "Dismiss"));
  }
  return buttons.join("");
}

function renderSidebarJobCard(entry) {
  const d = sidebarJobDetails(entry);
  const thumbJob = entry.source === "dc" ? { filename: entry.fileName } : entry.job;
  const pathTitle = entry.source === "dc" ? entry.item.path : (entry.job.filename || entry.job.localPath || entry.job.url || "");
  // The poster and title open the movie page; the action buttons stay separate controls.
  const openable = canOpenSidebarJob(entry);
  const openTag = openable ? "button" : "div";
  const openAttrs = openable
    ? ` type="button" data-sj-open="${escapeHtml(entry.key)}" aria-label="${escapeHtml(`Open ${entry.title}`)}" title="${escapeHtml(pathTitle)}"`
    : "";
  const head = `<${openTag} class="sidebar-job-open"${openAttrs}>${renderTransferThumbnail(thumbJob)}
    <span class="sidebar-job-info">
      <span class="sidebar-job-type">${entry.type.icon}${escapeHtml(entry.type.label)}</span>
      <span class="sidebar-job-name sidebar-job-marquee"${openable ? "" : ` title="${escapeHtml(pathTitle)}"`}><span class="sidebar-job-marquee-text">${escapeHtml(entry.title)}</span></span>
      <span class="sidebar-job-size sidebar-job-marquee"${d.size ? "" : " hidden"}><span class="sidebar-job-marquee-text" data-sj-size>${escapeHtml(d.size)}</span></span>
    </span></${openTag}>
    <div class="sidebar-job-actions">${sidebarJobActions(entry)}</div>`;
  const progress = d.pct != null
    ? `<div class="job-progress-track${entry.state === "paused" ? " is-paused" : ""}"><div class="job-progress-fill" style="width:${d.pct}%"></div></div>`
    : d.indeterminate ? `<div class="job-progress-track"><div class="job-progress-fill indeterminate"></div></div>` : "";
  const toneClass = d.tone ? ` is-${d.tone}` : "";
  const stats = (d.left || d.right)
    ? `<div class="sidebar-job-stats"><span class="sidebar-job-left${toneClass}"${d.speedTitle ? ` title="${escapeHtml(d.speedTitle)}"` : ""}>${escapeHtml(d.left)}</span>${d.right ? `<span class="sidebar-job-right${entry.state === "paused" ? " is-paused" : ""}">${escapeHtml(d.right)}</span>` : ""}</div>`
    : "";
  const note = d.note ? `<div class="sidebar-job-note${d.tone === "error" ? " is-error" : ""}">${escapeHtml(d.note)}</div>` : "";
  return { head, size: d.size, progress, rest: stats + note };
}

function renderSidebarJobRow(entry) {
  const d = entry.state === "running" || entry.state === "paused" ? sidebarJobDetails(entry) : null;
  const status = {
    // Percent when the total is known; otherwise time left (minutes are enough here), then speed.
    running: d?.pct != null ? `${d.pct.toFixed(0)}%`
      : /left$/.test(d?.right || "") ? d.right.replace(/(\d+[hm]) \d+[ms] left$/, "$1 left")
        : d?.left || "Running",
    paused: "Paused",
    queued: "Queued",
    failed: "Failed",
    stopped: "Stopped",
    done: "Done",
  }[entry.state];
  return `<button class="sidebar-job-row" type="button" data-sj-select="${escapeHtml(entry.key)}" aria-label="${escapeHtml(`Show ${entry.title}, ${entry.type.label}, ${status}`)}">
    <span class="sidebar-job-dot is-${entry.state}" aria-hidden="true"></span>
    <span class="sidebar-job-row-title">${escapeHtml(entry.title)}</span>
    <span class="sidebar-job-row-status${entry.state === "failed" ? " is-error" : ""}">${escapeHtml(entry.type.label)} · ${escapeHtml(status)}</span>
  </button>`;
}

// Long names and size lines scroll back and forth instead of being cut off.
function updateSidebarJobMarquees(root) {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
  for (const box of root.querySelectorAll(".sidebar-job-marquee")) {
    if (!box.clientWidth) continue;
    const overflow = box.scrollWidth - box.clientWidth;
    const scrolling = overflow > 1;
    box.classList.toggle("is-overflowing", scrolling);
    if (!scrolling) continue;
    const distance = overflow + 12;
    const prev = Number(box.dataset.distance || 0);
    // Ignore tiny width changes from ticking numbers so the animation stays smooth.
    if (Math.abs(prev - distance) < 6) continue;
    box.dataset.distance = String(distance);
    box.style.setProperty("--marquee-distance", `${distance}px`);
    box.style.setProperty("--marquee-duration", `${Math.max(4, distance / 30 / 0.7).toFixed(1)}s`);
  }
}

function patchHtml(el, markup) {
  if (el.innerHTML !== markup) el.innerHTML = markup;
}

function patchProgress(progressEl, markup) {
  const fill = progressEl.querySelector(".job-progress-fill");
  const template = document.createElement("template");
  template.innerHTML = markup;
  const nextTrack = template.content.firstElementChild;
  const nextFill = nextTrack?.querySelector?.(".job-progress-fill");
  if (fill && nextFill && fill.className === nextFill.className) {
    // Keep the bar mounted so its width transition survives polling.
    fill.parentElement.className = nextTrack.className;
    fill.style.width = nextFill.style.width;
  } else {
    patchHtml(progressEl, markup);
  }
}

function renderSidebarJobs(list) {
  sidebarJobs = list;
  const box = $("sidebarJobs");
  box.hidden = list.length === 0;
  if (!list.length) {
    sidebarJobSelectedKey = null;
    $("sidebarJobCard").innerHTML = "";
    $("sidebarJobRows").innerHTML = "";
    announceSidebarJobs(list);
    return;
  }
  // The first job is the default; a picked job stays selected until it leaves the list.
  if (!list.some((entry) => entry.key === sidebarJobSelectedKey)) sidebarJobSelectedKey = list[0].key;
  const selected = list.find((entry) => entry.key === sidebarJobSelectedKey);
  const card = $("sidebarJobCard");
  const parts = renderSidebarJobCard(selected);
  if (card.dataset.key !== selected.key) {
    card.dataset.key = selected.key;
    card.innerHTML = `<div class="sidebar-job-top"></div><div class="sidebar-job-progress"></div><div class="sidebar-job-rest"></div>`;
    card.classList.remove("is-entering");
    void card.offsetWidth;
    card.classList.add("is-entering");
  }
  // The size line changes on every poll; update its text in place so the scrolling text doesn't restart.
  const top = card.querySelector(".sidebar-job-top");
  const headShape = parts.head.replace(/<span class="sidebar-job-size[\s\S]*?<\/span><\/span>/, "");
  if (top.dataset.shape !== headShape) {
    top.dataset.shape = headShape;
    top.innerHTML = parts.head;
  } else {
    const size = top.querySelector("[data-sj-size]");
    if (size.textContent !== parts.size) size.textContent = parts.size;
    size.parentElement.hidden = !parts.size;
  }
  updateSidebarJobMarquees(top);
  patchProgress(card.querySelector(".sidebar-job-progress"), parts.progress);
  patchHtml(card.querySelector(".sidebar-job-rest"), parts.rest);

  const rows = $("sidebarJobRows");
  const others = list.filter((entry) => entry !== selected);
  const existing = new Map(Array.from(rows.children, (row) => [row.dataset.sjSelect, row]));
  others.forEach((entry, index) => {
    const markup = renderSidebarJobRow(entry);
    let row = existing.get(entry.key);
    if (row) {
      existing.delete(entry.key);
      const t = document.createElement("template");
      t.innerHTML = markup;
      const next = t.content.firstElementChild;
      if (row.innerHTML !== next.innerHTML) row.innerHTML = next.innerHTML;
      if (row.getAttribute("aria-label") !== next.getAttribute("aria-label")) row.setAttribute("aria-label", next.getAttribute("aria-label"));
    } else {
      const t = document.createElement("template");
      t.innerHTML = markup;
      row = t.content.firstElementChild;
    }
    if (rows.children[index] !== row) rows.insertBefore(row, rows.children[index] || null);
  });
  for (const row of existing.values()) row.remove();
  rows.hidden = others.length === 0;
  announceSidebarJobs(list);
}

// Announce only summary changes, not every progress tick.
function announceSidebarJobs(list) {
  const count = (state) => list.filter((entry) => entry.state === state).length;
  const parts = [];
  if (count("running")) parts.push(`${count("running")} running`);
  if (count("paused")) parts.push(`${count("paused")} paused`);
  if (count("queued")) parts.push(`${count("queued")} queued`);
  if (count("failed")) parts.push(`${count("failed")} failed`);
  if (count("done")) parts.push(`${count("done")} done`);
  const summary = parts.length ? `Jobs: ${parts.join(", ")}` : "";
  if (summary === sidebarJobsSummary) return;
  sidebarJobsSummary = summary;
  $("sidebarJobsStatus").textContent = summary;
}

async function runSidebarJobAction(action, entry, btn) {
  const { job, item } = entry;
  if (action === "pause") { await toggleTransferPause(job, btn); return; }
  if (action === "play") {
    const movie = transferMovie(job);
    if (movie) playMovie(movie, btn);
    return;
  }
  if (action === "stop" && (entry.source === "job" || (item.state === "running" && job))) {
    openStopConfirm(job);
    return;
  }
  btn.disabled = true;
  try {
    let result;
    if (entry.source === "dc") {
      if (action === "retry") result = await lumex.retryDeepClean(item.id);
      else if (action === "up" || action === "down") result = await lumex.moveDeepClean(item.id, action);
      else result = await lumex.cancelDeepClean(item.id);
    } else {
      result = await lumex.dismissJob(job.id);
    }
    if (!result?.ok) throw new Error(result?.error || "Job action failed");
  } catch (err) {
    showToast(err.message || "Job action failed", "err");
    btn.disabled = false;
  }
  await pollJobs();
}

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
  const upload = $("addMovieDialog").open && addMode === "upload";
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

  const uploadPaneActive = $("addMovieDialog").open && addMode === "upload";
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

$("sidebarJobs").addEventListener("click", (event) => {
  const actionBtn = event.target.closest("button[data-sj-action]");
  if (actionBtn) {
    if (actionBtn.disabled) return;
    const entry = sidebarJobs.find((job) => job.key === actionBtn.dataset.sjKey);
    if (entry) void runSidebarJobAction(actionBtn.dataset.sjAction, entry, actionBtn);
    return;
  }
  const open = event.target.closest("button[data-sj-open]");
  if (open) {
    const entry = sidebarJobs.find((job) => job.key === open.dataset.sjOpen);
    if (entry) openSidebarJob(entry);
    return;
  }
  const row = event.target.closest("button[data-sj-select]");
  if (!row) return;
  sidebarJobSelectedKey = row.dataset.sjSelect;
  renderSidebarJobs(sidebarJobs);
});

$("closeStopModalBtn").addEventListener("click", closeStopConfirm);
$("cancelStopBtn").addEventListener("click", closeStopConfirm);
$("stopModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("stopModalBackdrop")) closeStopConfirm();
});

$("closeDeleteModalBtn").addEventListener("click", () => closeDeleteModal());
$("cancelDeleteBtn").addEventListener("click", () => closeDeleteModal());
$("deleteModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("deleteModalBackdrop")) closeDeleteModal();
});
$("deletePermanentCheck").addEventListener("change", updateDeleteModalUI);
$("confirmDeleteBtn").addEventListener("click", confirmDeleteMovie);

$("confirmStopBtn").addEventListener("click", async () => {
  if (!pendingStopJob) return;
  const targetId = pendingStopJob.id;
  const btn = $("confirmStopBtn");
  btn.disabled = true;
  btn.textContent = "Stopping…";
  try {
    await cancelTransferJob(targetId, btn);
    closeStopConfirm();
  } finally {
    btn.disabled = false;
  }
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
$("closeAddBtn").addEventListener("click", () => setAddMovieDialog(false));

$("cancelAddBtn").addEventListener("click", () => setAddMovieDialog(false));
$("addMovieDialog").addEventListener("cancel", event => {
  event.preventDefault();
  if (openCustomSelect) {
    closeCustomSelect(true);
    return;
  }
  if (activeNewFolderPicker) {
    setNewFolderMode(activeNewFolderPicker, false);
    return;
  }
  setAddMovieDialog(false);
});
$("addModeSelect").addEventListener("change", event => setAddMode(event.target.value));
$("cloudImportRemote").addEventListener("change", () => syncCloudRemoteDropdown());
wireCustomSelect({
  triggerId: "addModeTrigger",
  menuId: "addModeMenu",
  onSelect: (value) => setAddMode(value),
});
wireCustomSelect({
  triggerId: "cloudImportRemoteTrigger",
  menuId: "cloudImportRemoteMenu",
  onSelect: (value) => {
    const select = $("cloudImportRemote");
    if (!select) return;
    select.value = value;
    syncCloudRemoteDropdown();
  },
});
document.addEventListener("pointerdown", (e) => {
  if (!openCustomSelect) return;
  const { trigger, menu } = openCustomSelect;
  if (trigger.contains?.(e.target) || menu.contains?.(e.target)) return;
  closeCustomSelect(false);
}, true);
window.addEventListener("resize", () => closeCustomSelect(false));
document.querySelector(".add-movie-body")?.addEventListener("scroll", () => closeCustomSelect(false), { passive: true });
document.querySelector(".main-pane")?.addEventListener("scroll", () => closeCustomSelect(false), { passive: true });
wireAddOptions("transferOptionsToggle", "transferOptions");
wireAddOptions("uploadOptionsToggle", "uploadOptions");
wireAddOptions("cloudImportOptionsToggle", "cloudImportOptions");
ALL_FOLDER_PICKER_IDS.forEach(wireDestPicker);
$("scanCloudRemoteBtn").addEventListener("click", () => { void scanCloudImportRemote(); });
$("cloudImportSubpath").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void scanCloudImportRemote();
  }
});
$("startCloudImportBtn").addEventListener("click", () => { void startCloudImport(); });
$("pickLocalFilesBtn").addEventListener("click", () => pickLocalMovies());
$("pickLocalFolderBtn").addEventListener("click", () => pickLocalMovies(true));
$("pickUploadFilesBtn").addEventListener("click", pickUploadFiles);

$("uploadFileQueue").addEventListener("click", (e) => {
  const removeBtn = e.target.closest("button[data-remove-upload-idx]");
  if (removeBtn) {
    const idx = Number(removeBtn.dataset.removeUploadIdx);
    if (Number.isInteger(idx) && idx >= 0 && idx < queuedUploadPaths.length) {
      queuedUploadPaths.splice(idx, 1);
      renderUploadQueue();
    }
    return;
  }
  if (e.target.closest("button[data-clear-upload-queue]")) {
    queuedUploadPaths = [];
    renderUploadQueue();
  }
});

$("startUploadBtn").addEventListener("click", async () => {
  const dest = $("uploadDestInput").value.trim();
  const move = $("uploadMoveCheck").checked;
  const deepClean = Boolean($("uploadDeepCleanCheck")?.checked);
  const btn = $("startUploadBtn");
  btn.disabled = true;
  try {
    const ok = await startLocalUpload([...queuedUploadPaths], dest, move, deepClean);
    if (ok) {
      queuedUploadPaths = [];
      renderUploadQueue();
      setAddMovieDialog(false);
    }
  } finally {
    if (queuedUploadPaths.length) btn.disabled = false;
  }
});

$("urlInput").addEventListener("paste", (e) => {
  const pasted = (e.clipboardData || window.clipboardData)?.getData("text")?.trim() || "";
  if (pasted && /^https?:\/\//i.test(pasted) && (pasted.length > 48 || pasted.includes("?"))) {
    e.preventDefault();
    setUrlChip(pasted);
  }
});

$("urlInput").addEventListener("blur", () => {
  const val = $("urlInput").value.trim();
  if (val && /^https?:\/\//i.test(val) && (val.length > 48 || val.includes("?"))) {
    setUrlChip(val);
  }
});

$("editUrlChipBtn").addEventListener("click", revealRawUrl);
$("clearUrlChipBtn").addEventListener("click", () => clearUrlChip(true));

editToggles.forEach((button) => button.addEventListener("click", () => {
  setEditFieldsOpen(button, Boolean(button.dataset.editFocus) || button.getAttribute("aria-expanded") === "false");
}));
$("editTitleInput").addEventListener("input", () => { editDisplayTouched = true; updateEditModalHints(); });
$("editYearInput").addEventListener("input", () => { editDisplayTouched = true; updateEditModalHints(); });
$("editRawInput").addEventListener("input", updateEditModalHints);
$("editPosterInput").addEventListener("input", () => { editPosterTouched = true; updateEditPosterHints(); });
$("resetDisplayBtn").addEventListener("click", () => {
  editDisplayTouched = false;
  updateEditModalHints();
});
$("resetPosterBtn").addEventListener("click", () => {
  editPosterTouched = false;
  $("editPosterInput").value = "";
  updateEditPosterHints();
});
$("editReprobeBtn").addEventListener("click", () => { if (editingMovie) void reprobeMovie(editingMovie, $("editReprobeBtn")); });
$("editCleanBtn").addEventListener("click", () => { if (editingMovie) { const movie = editingMovie; closeEditModal(); openCleanConfirmModal(movie); } });
$("findPostersBtn").addEventListener("click", searchPostersForModal);
$("posterPickerGrid").addEventListener("click", (e) => {
  const choice = e.target.closest(".poster-choice[data-url]");
  if (!choice) return;
  $("editPosterInput").value = choice.dataset.url;
  editPosterTouched = true;
  updateEditPosterHints();
});
$("closeEditModalBtn").addEventListener("click", closeEditModal);
$("cancelEditBtn").addEventListener("click", closeEditModal);
$("saveEditBtn").addEventListener("click", saveEditModal);
$("editModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("editModalBackdrop")) closeEditModal();
});
editFields.forEach((id) => {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveEditModal();
    }
  });
});

/* Index search: the user's index search URL (Settings → Movie search), opened in the default browser.
   The user grabs the download link there and pastes it into Add Movie → Direct URL; nothing is scraped. */
const indexSearchUrlKey = "lumex.indexSearchUrl";
const INDEX_PLACEHOLDER_RE = /\{(query|title|year|imdb|tmdb)\}/g;

function getIndexSearchTemplate() {
  try { return localStorage.getItem(indexSearchUrlKey) || ""; } catch { return ""; }
}

function isValidIndexTemplate(template) {
  try {
    const parsed = new URL(template.replace(INDEX_PLACEHOLDER_RE, "x"));
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

async function openMovieOnIndex(item) {
  const template = getIndexSearchTemplate();
  if (!template) {
    showToast("Add your index search URL in Settings → Movie search", "err");
    return;
  }
  if (!isValidIndexTemplate(template)) {
    showToast("The index search URL in Settings isn't a valid http(s) address", "err");
    return;
  }
  const imdb = template.includes("{imdb}") && item.id ? await lumex.getTmdbImdbId(item.id).catch(() => "") : "";
  const values = {
    query: item.title || "",
    title: item.title || "",
    year: item.year || "",
    imdb,
    tmdb: String(item.id || ""),
  };
  const url = template.replace(INDEX_PLACEHOLDER_RE, (_, key) => encodeURIComponent(values[key]));
  // Indexes whose search never shows up in the URL: open the page as-is and put the title on the clipboard.
  if (!/\{(query|title|year|imdb|tmdb)\}/.test(template)) {
    try {
      await navigator.clipboard.writeText(values.query);
      showToast(`Copied "${values.query}". Paste it into your index's search`, "ok");
    } catch {
      showToast(`Search your index for "${values.query}"`, "ok");
    }
  }
  // The main window's open handler sends http(s) URLs to the default browser.
  window.open(url, "_blank", "noopener");
}

/* Library search → "Not in your library": TMDB results for the same query, minus movies the user owns.
   `var` because renderMovies can run before this part of the script has executed. */
// showAll reveals the lesser-known hits (few votes, little interest) for the current query only.
var discoverState = { query: "", items: [], seq: 0, timer: 0, showAll: false };
const DISCOVER_MIN_CHARS = 2;
const DISCOVER_DELAY_MS = 300;

function discoverEnabled() {
  return Boolean(appInfo?.hasTmdbKey) && !activeFolder && activeFilter === "all";
}

function discoverQuery() {
  return $("searchInput").value.trim();
}

function normalizeOwnedTitle(title) {
  return String(title || "").toLowerCase().replace(/&/g, "and").normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Title + year match against the whole library, archived included; years may differ by one (regional releases). */
function isOwnedTmdbMovie(item) {
  const keys = new Set([normalizeOwnedTitle(item.title), normalizeOwnedTitle(item.originalTitle)].filter(Boolean));
  const year = Number(item.year) || 0;
  return allMovies.some((m) => {
    if (!keys.has(normalizeOwnedTitle(m._parsed?.title)) && !keys.has(normalizeOwnedTitle(m.originalTitle))) return false;
    const ownedYear = Number(m._parsed?.year) || 0;
    return !year || !ownedYear || Math.abs(ownedYear - year) <= 1;
  });
}

/** Hides the section whenever it no longer matches the search; called from renderMovies on every render. */
function syncDiscoverVisibility() {
  const section = document.getElementById("discoverResults");
  if (!section) return;
  const query = discoverQuery();
  const visible = discoverEnabled() && query.length >= DISCOVER_MIN_CHARS && query === discoverState.query;
  if (!visible) {
    section.hidden = true;
    return;
  }
  renderDiscoverResults();
}

function renderDiscoverResults() {
  const section = $("discoverResults");
  const unowned = discoverState.items.filter((item) => !isOwnedTmdbMovie(item));
  if (!unowned.length) {
    section.hidden = true;
    return;
  }
  const hiddenCount = unowned.filter((item) => item.wellKnown === false).length;
  const items = discoverState.showAll ? unowned : unowned.filter((item) => item.wellKnown !== false);
  const toggle = hiddenCount
    ? `<button class="discover-toggle" type="button" data-discover-toggle aria-expanded="${discoverState.showAll}">${
      discoverState.showAll ? "Show fewer" : `Show ${hiddenCount} lesser-known`}</button>`
    : "";
  const cards = items.map((item) => {
    const index = discoverState.items.indexOf(item);
    const poster = safeImageUrl(item.posterUrl || "");
    const label = [item.title, item.year].filter(Boolean).join(" (") + (item.year ? ")" : "");
    return `
      <button class="movie-card discover-card" type="button" data-discover-index="${index}" title="${escapeHtml(label)}" aria-label="${escapeHtml(`${label}, not in your library`)}">
        <div class="card-poster">
          ${poster
            ? `<img class="poster-img${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
            : `<div class="poster-fallback">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(label)}</span></div>`}
          <span class="discover-card-badge">Not added</span>
        </div>
      </button>`;
  }).join("");
  const markup = `
    <div class="home-section-head"><h2 class="home-row-title" id="discoverResultsTitle">Not in your library</h2>${toggle}</div>
    ${cards ? `<div class="movie-sheet is-grid discover-grid">${cards}</div>` : ""}`;
  if (section.dataset.markup !== markup) {
    section.dataset.markup = markup;
    section.innerHTML = markup;
  }
  section.hidden = false;
}

async function runDiscoverSearch() {
  const query = discoverQuery();
  if (!discoverEnabled() || query.length < DISCOVER_MIN_CHARS) {
    discoverState.query = "";
    syncDiscoverVisibility();
    return;
  }
  if (query === discoverState.query) return syncDiscoverVisibility();
  const seq = ++discoverState.seq;
  let results = [];
  try {
    results = (await lumex.searchTmdbMovies(query))?.results || [];
  } catch {
    results = [];
  }
  // A newer keystroke or a cleared search wins over this response.
  if (seq !== discoverState.seq || query !== discoverQuery()) return;
  discoverState.query = query;
  discoverState.items = results;
  discoverState.showAll = false;
  syncDiscoverVisibility();
}

$("searchInput").addEventListener("input", () => {
  clearTimeout(discoverState.timer);
  if (discoverQuery() !== discoverState.query) $("discoverResults").hidden = true;
  discoverState.timer = setTimeout(() => void runDiscoverSearch(), DISCOVER_DELAY_MS);
});

$("discoverResults").addEventListener("click", (e) => {
  if (e.target.closest("[data-discover-toggle]")) {
    discoverState.showAll = !discoverState.showAll;
    renderDiscoverResults();
    $("discoverResults").querySelector("[data-discover-toggle]")?.focus();
    return;
  }
  const card = e.target.closest(".discover-card[data-discover-index]");
  const item = card && discoverState.items[Number(card.dataset.discoverIndex)];
  if (item) openDiscoverMoviePage(item);
});

/** A stand-in library entry for a movie the user does not own; the movie page shows it in "discover" mode. */
function discoverMovieFor(item) {
  return {
    path: `tmdb:${item.id}`,
    name: item.title,
    _parsed: { title: item.title, year: item.year || null },
    originalTitle: "",
    poster: item.posterUrl || "",
    isVideo: false,
    size: 0,
    discover: item,
  };
}

function openDiscoverMoviePage(item) {
  openMoviePage(discoverMovieFor(item), -1, null, item);
}

$("startCopyBtn").addEventListener("click", async () => {
  const url = getActiveUrl();
  if (!url) {
    showToast("Paste a direct HTTP/HTTPS URL first", "err");
    $("urlInput").focus();
    return;
  }
  const payload = {
    url,
    filename: $("nameInput").value.trim(),
    dest: $("destInput").value.trim(),
    folderId: selectedAddFolderId(),
    cookie: $("cookieInput").value.trim(),
    deepClean: Boolean($("urlDeepCleanCheck")?.checked),
  };
  $("cookieInput").value = "";
  try {
    const data = await lumex.copyUrl(payload);
    if (!data || !data.ok) {
      showToast((data && data.error) || "Failed to start transfer", "err");
      return;
    }
    clearUrlChip(false);
    $("nameInput").value = "";
    setAddMovieDialog(false);
    showToast("Transfer started in background", "ok");
    pollJobs();
  } catch (err) {
    showToast(err.message || "Failed to start transfer", "err");
  } finally {
    $("cookieInput").value = "";
  }
});

["urlInput", "nameInput", "cookieInput"].forEach((id) => {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("startCopyBtn").click();
  });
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
  if ($("addMovieDialog").open || ((moviePage || storagePage) && document.querySelector("dialog[open]"))) return;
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
    if (openCustomSelect) {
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
    } else if (storagePage) {
      storageNavigateBack();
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

  if (modalOpen || openCustomSelect) return;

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

  if (moviePage || storagePage) return;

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
  clearTimeout(playbackPollTimer);
});

/* Auto-Updater UI */
let latestUpdateState = null;
let updateActionPending = false;
const versionBtn = $("versionBtn");

function renderUpdateAction() {
  const state = latestUpdateState;
  if (!state || !versionBtn) return;

  const available = state.status === "available";
  const downloading = state.status === "downloading";
  const downloaded = state.status === "downloaded";
  const hasUpdate = available || downloading || downloaded;

  versionBtn.classList.toggle("has-update", hasUpdate);
  versionBtn.disabled = downloading || updateActionPending;
  if (hasUpdate) versionBtn.hidden = false;

  $("versionLabel").toggleAttribute("hidden", hasUpdate);
  $("updateDownloadIcon").toggleAttribute("hidden", !available);
  $("updateRestartIcon").toggleAttribute("hidden", !downloaded);

  const progress = $("updateProgress");
  progress.hidden = !downloading;
  progress.textContent = downloading ? `${state.percent ?? 0}%` : "";

  if (!hasUpdate) {
    versionBtn.title = "Check for updates";
    versionBtn.removeAttribute("aria-label");
    return;
  }

  const version = state.latestVersion ? ` v${state.latestVersion}` : "";
  let label = state.canAutoInstall ? `Download Lumex${version}` : `Open Lumex${version} release downloads`;
  if (downloading) label = `Downloading Lumex${version} (${progress.textContent})`;
  if (downloaded) label = updateActionPending ? "Restarting Lumex…" : `Restart to install Lumex${version}`;
  versionBtn.title = label;
  versionBtn.setAttribute("aria-label", label);
}

function renderUpdateState(state) {
  if (!state || typeof state !== "object") return;
  latestUpdateState = state;
  renderUpdateAction();

  if (state.manual && state.status === "not-available") {
    showToast(state.message || `Lumex v${state.currentVersion} is up to date.`, "ok");
  } else if (state.manual && state.status === "error") {
    showToast(`Update check failed: ${state.message || "unknown error"}`, "err");
  }
}

if (versionBtn) {
  versionBtn.addEventListener("click", async () => {
    if (!lumex || updateActionPending) return;
    const state = latestUpdateState;
    const restarting = state?.status === "downloaded";
    const downloading = state?.status === "downloading";
    if (downloading) return;

    if (restarting || state?.status === "available") {
      updateActionPending = true;
      renderUpdateAction();
      let restartingSuccessfully = false;
      try {
        let result;
        if (restarting) {
          result = await lumex.installUpdate();
        } else if (state.canAutoInstall) {
          result = await lumex.downloadUpdate();
        } else {
          result = await lumex.openReleasePage();
        }
        if (!result?.ok) throw new Error(result?.error || "Update action failed.");
        restartingSuccessfully = restarting;
      } catch (err) {
        showToast(err.message || "Update action failed.", "err");
      } finally {
        updateActionPending = restartingSuccessfully;
        renderUpdateAction();
      }
      return;
    }

    if (typeof lumex.checkForUpdates !== "function") return;
    showToast("Checking for updates...");
    lumex.checkForUpdates().then(renderUpdateState).catch(() => {});
  });
}

if (lumex && typeof lumex.onUpdateState === "function") {
  lumex.onUpdateState((state) => {
    renderUpdateState(state);
  });
}

/* Quit confirmation while transfers run */
let quitConfirmAnswered = true;

function answerQuitConfirm(choice) {
  if (quitConfirmAnswered) return;
  quitConfirmAnswered = true;
  const dialog = $("quitConfirmDialog");
  if (dialog.open) dialog.close();
  lumex?.answerQuitPrompt?.(choice).catch(() => {});
}

function showQuitConfirm({ canBackground }) {
  const dialog = $("quitConfirmDialog");
  quitConfirmAnswered = false;
  $("quitConfirmKeepBtn").textContent = canBackground ? "Keep open" : "Keep running";
  $("quitConfirmBackgroundBtn").hidden = !canBackground;
  $("quitConfirmBackgroundHint").hidden = !canBackground;
  if (!dialog.open) dialog.showModal();
  $("quitConfirmKeepBtn").focus();
}

$("quitConfirmKeepBtn").addEventListener("click", () => answerQuitConfirm("keep"));
$("quitConfirmQuitBtn").addEventListener("click", () => answerQuitConfirm("quit"));
$("quitConfirmBackgroundBtn").addEventListener("click", () => answerQuitConfirm("background"));
$("quitConfirmDialog").addEventListener("close", () => answerQuitConfirm("keep"));

if (lumex && typeof lumex.onConfirmQuit === "function") {
  lumex.onConfirmQuit(showQuitConfirm);
}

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
const dlnaBtn = $("dlnaBtn");
const dlnaBtnLabel = $("dlnaBtnLabel");
const dlnaApprovalBanner = $("dlnaApprovalBanner");
const dlnaPendingList = $("dlnaPendingList");
const settingsDialog = $("settingsDialog");
const dlnaNameInput = $("dlnaNameInput");
const dlnaRequireApprovalCheck = $("dlnaRequireApprovalCheck");
const dlnaDeepCleanedOnlyCheck = $("dlnaDeepCleanedOnlyCheck");
const dlnaCleanedOnlyCheck = $("dlnaCleanedOnlyCheck");
const dlnaSelectedOnlyCheck = $("dlnaSelectedOnlyCheck");
const dlnaSelectedSection = $("dlnaSelectedSection");
const dlnaSelectedMoviesList = $("dlnaSelectedMoviesList");
const dlnaPickedCount = $("dlnaPickedCount");
const dlnaClearPickedBtn = $("dlnaClearPickedBtn");
const dlnaIdleTimeoutSelect = $("dlnaIdleTimeoutSelect");
const dlnaMaxResolutionSelect = $("dlnaMaxResolutionSelect");
const dlnaMaxBitrateSlider = $("dlnaMaxBitrateSlider");
const dlnaMaxBitrateValue = $("dlnaMaxBitrateValue");
const dlnaMaxBitrateHint = $("dlnaMaxBitrateHint");
const DLNA_BITRATE_MIN_MBPS = 8;
const DLNA_BITRATE_MAX_MBPS = 200;
const DLNA_BITRATE_ORIGINAL_SLIDER_VALUE = 201;
const dlnaStartTimeInput = $("dlnaStartTimeInput");
const dlnaResumeProgressCheck = $("dlnaResumeProgressCheck");
const dlnaAllowedList = $("dlnaAllowedList");
const dlnaBlockedSection = $("dlnaBlockedSection");
const dlnaBlockedList = $("dlnaBlockedList");
const dlnaAddIpInput = $("dlnaAddIpInput");
const dlnaAddLabelInput = $("dlnaAddLabelInput");
const dlnaAddDeviceBtn = $("dlnaAddDeviceBtn");
const dlnaDeviceError = $("dlnaDeviceError");
const dlnaNameKey = "lumex.dlnaName";
let dlnaName = localStorage.getItem(dlnaNameKey) || "Lumex";
let dlnaSettings = {
  name: dlnaName,
  requireApproval: true,
  cleanedOnly: false,
  deepCleanedOnly: false,
  selectedOnly: false,
  selectedPaths: [],
  idleTimeoutMinutes: 30,
  maxBitrateMbps: 50,
  startAtSeconds: 0,
  resumeFromProgress: false,
  allowedIps: [],
  blockedIps: [],
};
let dlnaState = { status: "stopped", name: dlnaName };
let showingDlnaStop = false;
let prevDlnaStatus = "stopped";
let prevDlnaStopReason = null;
let prevDlnaError = null;

function isPrivateIpv4(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4) return false;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = nums;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseDlnaStartTimeInput(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(86_400, Math.round(secs * 1000) / 1000) : null;
  }
  const hms = trimmed.match(/^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/);
  if (hms) {
    const secs = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(86_400, Math.round(secs * 1000) / 1000) : null;
  }
  const ms = trimmed.match(/^(\d+):([0-5]?\d(?:\.\d+)?)$/);
  if (ms) {
    const secs = Number(ms[1]) * 60 + Number(ms[2]);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(86_400, Math.round(secs * 1000) / 1000) : null;
  }
  return null;
}

function formatDlnaStartTimeInput(seconds) {
  const secs = Number(seconds);
  if (!Number.isFinite(secs) || secs <= 0) return "";
  const whole = Math.floor(secs);
  const frac = Math.round((secs - whole) * 1000) / 1000;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const pad = (n) => String(n).padStart(2, "0");
  const secPart = frac > 0 ? `${pad(s)}.${String(frac).slice(2)}` : pad(s);
  return `${pad(h)}:${pad(m)}:${secPart}`;
}

function dlnaBitrateSliderToMbps(rawSliderValue) {
  const n = Math.trunc(Number(rawSliderValue));
  if (!Number.isFinite(n)) return 50;
  if (n >= DLNA_BITRATE_ORIGINAL_SLIDER_VALUE) return 0;
  return Math.max(DLNA_BITRATE_MIN_MBPS, Math.min(DLNA_BITRATE_MAX_MBPS, n));
}

function renderDlnaMaxBitrateReadout(mbps, valueEl = dlnaMaxBitrateValue, hintEl = dlnaMaxBitrateHint) {
  if (valueEl) {
    valueEl.textContent = mbps <= 0 ? "Original (Direct Play)" : `${mbps} Mbps`;
  }
  if (hintEl) {
    hintEl.textContent = mbps <= 0
      ? "Streams the original file without bitrate-based transcoding."
      : `Transcodes videos above ${mbps} Mbps to fit TV bandwidth.`;
  }
}

function setDlnaMaxBitrateSlider(
  rawMbps,
  sliderEl = dlnaMaxBitrateSlider,
  valueEl = dlnaMaxBitrateValue,
  hintEl = dlnaMaxBitrateHint,
) {
  const n = rawMbps === undefined || rawMbps === null ? 50 : Math.trunc(Number(rawMbps));
  const mbps = !Number.isFinite(n) ? 50 : n <= 0 ? 0 : Math.max(DLNA_BITRATE_MIN_MBPS, Math.min(DLNA_BITRATE_MAX_MBPS, n));
  if (sliderEl) {
    sliderEl.value = String(mbps <= 0 ? DLNA_BITRATE_ORIGINAL_SLIDER_VALUE : mbps);
  }
  renderDlnaMaxBitrateReadout(mbps, valueEl, hintEl);
}

function normalizeDlnaSettings(raw) {
  const name = typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : dlnaName;
  const idle = Number(raw?.idleTimeoutMinutes);
  const maxBitrate = raw?.maxBitrateMbps === undefined || raw?.maxBitrateMbps === null ? 50 : Number(raw.maxBitrateMbps);
  const startAt = Number(raw?.startAtSeconds);
  return {
    name,
    requireApproval: raw?.requireApproval !== false,
    cleanedOnly: Boolean(raw?.cleanedOnly),
    deepCleanedOnly: Boolean(raw?.deepCleanedOnly),
    selectedOnly: Boolean(raw?.selectedOnly),
    selectedPaths: Array.isArray(raw?.selectedPaths) ? raw.selectedPaths.filter((p) => typeof p === "string") : [],
    idleTimeoutMinutes: Number.isFinite(idle) && idle >= 0 ? idle : 30,
    maxResolution: [720, 1080].includes(raw?.maxResolution) ? raw.maxResolution : 0,
    maxBitrateMbps: Number.isFinite(maxBitrate) && maxBitrate >= 0 ? maxBitrate : 50,
    startAtSeconds: Number.isFinite(startAt) && startAt > 0 ? Math.min(86_400, startAt) : 0,
    resumeFromProgress: Boolean(raw?.resumeFromProgress),
    allowedIps: Array.isArray(raw?.allowedIps) ? raw.allowedIps : [],
    blockedIps: Array.isArray(raw?.blockedIps) ? raw.blockedIps : [],
  };
}

async function loadDlnaSettings() {
  if (typeof lumex.getDlnaSettings !== "function") return dlnaSettings;
  try {
    const loaded = normalizeDlnaSettings(await lumex.getDlnaSettings());
    dlnaSettings = loaded;
    dlnaName = loaded.name;
    localStorage.setItem(dlnaNameKey, dlnaName);
  } catch {
    // Fall back to current in-memory settings
  }
  return dlnaSettings;
}

function renderDlnaPendingBanner(state) {
  if (!dlnaApprovalBanner || !dlnaPendingList) return;
  const pending = state.status === "running" && Array.isArray(state.pendingDevices)
    ? state.pendingDevices
    : [];
  dlnaPendingList.replaceChildren();
  dlnaApprovalBanner.hidden = pending.length === 0;
  if (pending.length === 0) return;

  for (const dev of pending) {
    const row = document.createElement("div");
    row.className = "dlna-pending-row";

    const info = document.createElement("div");
    info.className = "dlna-pending-info";
    const ipEl = document.createElement("strong");
    ipEl.className = "dlna-pending-ip";
    ipEl.textContent = dev.ip || "";
    info.appendChild(ipEl);
    if (dev.userAgent) {
      const uaEl = document.createElement("span");
      uaEl.className = "dlna-pending-ua";
      uaEl.textContent = dev.userAgent;
      info.appendChild(uaEl);
    }

    const actions = document.createElement("div");
    actions.className = "dlna-pending-actions";
    const buttons = [];
    const specs = [
      { decision: "allow-once", label: "Allow once", cls: "btn" },
      { decision: "remember", label: "Remember", cls: "btn btn-primary" },
      { decision: "block", label: "Block", cls: "btn btn-danger-ghost" },
    ];
    for (const spec of specs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = spec.cls;
      btn.textContent = spec.label;
      btn.addEventListener("click", async () => {
        if (typeof lumex.respondDlnaDevice !== "function") return;
        for (const b of buttons) b.disabled = true;
        try {
          const nextState = await lumex.respondDlnaDevice(dev.ip, spec.decision);
          renderDlnaState(nextState);
          const verb = spec.decision === "allow-once"
            ? "Allowed once"
            : spec.decision === "remember"
              ? "Remembered"
              : "Blocked";
          showToast(`${verb}: ${dev.ip}`, "ok");
        } catch (err) {
          for (const b of buttons) b.disabled = false;
          showToast(err?.message || "Could not update device approval", "err");
        }
      });
      buttons.push(btn);
      actions.appendChild(btn);
    }

    row.appendChild(info);
    row.appendChild(actions);
    dlnaPendingList.appendChild(row);
  }
}

function renderDlnaDeviceLists(settings = dlnaSettings) {
  if (dlnaAllowedList) {
    dlnaAllowedList.replaceChildren();
    const allowed = Array.isArray(settings.allowedIps) ? settings.allowedIps : [];
    if (allowed.length === 0) {
      const empty = document.createElement("p");
      empty.className = "folder-hint dlna-device-empty";
      empty.textContent = "No remembered TVs yet.";
      dlnaAllowedList.appendChild(empty);
    } else {
      for (const dev of allowed) {
        const row = document.createElement("div");
        row.className = "dlna-device-row";

        const info = document.createElement("div");
        info.className = "dlna-device-info";
        const ipEl = document.createElement("strong");
        ipEl.textContent = dev.ip || "";
        info.appendChild(ipEl);
        const detail = dev.label || dev.userAgent || "";
        if (detail) {
          const metaEl = document.createElement("span");
          metaEl.textContent = detail;
          info.appendChild(metaEl);
        }

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn";
        removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          if (typeof lumex.respondDlnaDevice !== "function") return;
          removeBtn.disabled = true;
          try {
            const nextState = await lumex.respondDlnaDevice(dev.ip, "remove");
            renderDlnaState(nextState);
            await loadDlnaSettings();
            renderDlnaDeviceLists(dlnaSettings);
            showToast(`Removed ${dev.ip}`, "ok");
          } catch (err) {
            removeBtn.disabled = false;
            showToast(err?.message || "Could not remove device", "err");
          }
        });

        row.appendChild(info);
        row.appendChild(removeBtn);
        dlnaAllowedList.appendChild(row);
      }
    }
  }

  if (dlnaBlockedSection && dlnaBlockedList) {
    dlnaBlockedList.replaceChildren();
    const blocked = Array.isArray(settings.blockedIps) ? settings.blockedIps : [];
    dlnaBlockedSection.hidden = blocked.length === 0;
    for (const dev of blocked) {
      const row = document.createElement("div");
      row.className = "dlna-device-row";

      const info = document.createElement("div");
      info.className = "dlna-device-info";
      const ipEl = document.createElement("strong");
      ipEl.textContent = dev.ip || "";
      info.appendChild(ipEl);
      const detail = dev.label || dev.userAgent || "";
      if (detail) {
        const metaEl = document.createElement("span");
        metaEl.textContent = detail;
        info.appendChild(metaEl);
      }

      const unblockBtn = document.createElement("button");
      unblockBtn.type = "button";
      unblockBtn.className = "btn";
      unblockBtn.textContent = "Unblock";
      unblockBtn.addEventListener("click", async () => {
        if (typeof lumex.respondDlnaDevice !== "function") return;
        unblockBtn.disabled = true;
        try {
          const nextState = await lumex.respondDlnaDevice(dev.ip, "remove");
          renderDlnaState(nextState);
          await loadDlnaSettings();
          renderDlnaDeviceLists(dlnaSettings);
          showToast(`Unblocked ${dev.ip}`, "ok");
        } catch (err) {
          unblockBtn.disabled = false;
          showToast(err?.message || "Could not unblock device", "err");
        }
      });

      row.appendChild(info);
      row.appendChild(unblockBtn);
      dlnaBlockedList.appendChild(row);
    }
  }
}

let webShareRunning = false;
let webShareUrl = "";

function renderDlnaState(state = dlnaState) {
  dlnaState = state;
  const dlnaStatus = showingDlnaStop ? "stopping" : state.status;
  const anyRunning = dlnaStatus === "running" || (dlnaStatus === "stopped" && webShareRunning);
  const pendingCount = Array.isArray(state.pendingDevices) ? state.pendingDevices.length : 0;
  dlnaBtn.classList.toggle("is-running", anyRunning);
  dlnaBtn.classList.toggle("is-stopping", dlnaStatus === "stopping");
  dlnaBtn.disabled = dlnaStatus === "starting" || dlnaStatus === "stopping";
  const baseLabel = dlnaStatus === "stopping"
    ? "Stopping Sharing…"
    : dlnaStatus === "starting"
      ? "Starting Sharing…"
      : anyRunning
        ? "Stop Sharing"
        : "Start Sharing";
  (dlnaBtnLabel || dlnaBtn).textContent = anyRunning && pendingCount > 0
    ? `${baseLabel} (${pendingCount})`
    : baseLabel;

  if (anyRunning) {
    const parts = [];
    if (webShareRunning) parts.push(webShareUrl || "Web active");
    if (dlnaStatus === "running") {
      parts.push(state.name || dlnaName);
      if (state.lanIp && state.port) parts.push(`${state.lanIp}:${state.port}`);
      if (state.mode === "single-movie") {
        parts.push(`Single movie: ${state.singleMovieTitle || state.singleMoviePath || ""}`);
      } else if (["cleaned-only", "deep-cleaned-only"].includes(state.mode)) {
        parts.push(state.mode === "deep-cleaned-only" ? "Deep Cleaned only" : "Cleaned only");
      }
    }
    if (pendingCount > 0) {
      parts.push(`${pendingCount} pending ${pendingCount === 1 ? "device" : "devices"}`);
    }
    dlnaBtn.title = parts.join(" · ");
  } else {
    dlnaBtn.title = "Share your movies to the web and allowed TVs on your network";
  }

  renderDlnaPendingBanner(state);
  if (settingsDialog?.open && (Array.isArray(state.allowedIps) || Array.isArray(state.blockedIps))) {
    dlnaSettings = {
      ...dlnaSettings,
      allowedIps: Array.isArray(state.allowedIps) ? state.allowedIps : dlnaSettings.allowedIps,
      blockedIps: Array.isArray(state.blockedIps) ? state.blockedIps : dlnaSettings.blockedIps,
    };
    renderDlnaDeviceLists(dlnaSettings);
  }
}

async function toggleTvPickMovie(movie) {
  if (!movie || isLocalMovie(movie)) return;
  const current = Array.isArray(dlnaSettings.selectedPaths) ? dlnaSettings.selectedPaths : [];
  const exists = current.includes(movie.path);
  const nextPaths = exists ? current.filter((p) => p !== movie.path) : [...current, movie.path];
  try {
    if (typeof lumex.updateDlnaSettings === "function") {
      dlnaSettings = normalizeDlnaSettings(await lumex.updateDlnaSettings({ selectedPaths: nextPaths }));
    } else {
      dlnaSettings = { ...dlnaSettings, selectedPaths: nextPaths };
    }
    const title = movie._parsed?.title || movie.name || movie.path;
    if (exists) {
      showToast(`Removed "${title}" from TV picks (${nextPaths.length})`, "ok");
    } else if (dlnaSettings.selectedOnly) {
      showToast(`Added "${title}" to TV picks (${nextPaths.length})`, "ok");
    } else {
      showToast(`Added "${title}" to TV picks (${nextPaths.length}). Enable "Only share picked movies" in Settings.`, "ok");
    }
  } catch (err) {
    showToast(err?.message || "Could not update TV picks", "err");
  }
}

let draftSelectedPaths = new Set();

function renderDlnaPickedMoviesList() {
  if (!dlnaSelectedMoviesList || !dlnaSelectedSection) return;
  const showSection = Boolean(dlnaSelectedOnlyCheck?.checked);
  dlnaSelectedSection.hidden = !showSection;
  if (dlnaPickedCount) {
    dlnaPickedCount.textContent = `${draftSelectedPaths.size} picked`;
  }
  dlnaSelectedMoviesList.replaceChildren();
  const driveVideos = allMovies
    .filter((m) => !isLocalMovie(m) && m.isVideo)
    .sort((a, b) => (a._parsed?.title || a.name || "").localeCompare(b._parsed?.title || b.name || ""));
  if (driveVideos.length === 0) {
    const empty = document.createElement("p");
    empty.className = "folder-hint dlna-device-empty";
    empty.textContent = "No cloud movies in your library yet.";
    dlnaSelectedMoviesList.appendChild(empty);
    return;
  }
  for (const movie of driveVideos) {
    const label = document.createElement("label");
    label.className = "dlna-picked-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = draftSelectedPaths.has(movie.path);
    cb.addEventListener("change", () => {
      if (cb.checked) draftSelectedPaths.add(movie.path);
      else draftSelectedPaths.delete(movie.path);
      if (dlnaPickedCount) dlnaPickedCount.textContent = `${draftSelectedPaths.size} picked`;
    });
    const text = document.createElement("span");
    const t = movie._parsed?.title || movie.name || movie.path;
    text.textContent = movie._parsed?.year ? `${t} (${movie._parsed.year})` : t;
    label.append(cb, text);
    dlnaSelectedMoviesList.appendChild(label);
  }
}

const dlnaShareDialog = $("dlnaShareDialog");
const dlnaShareForm = $("dlnaShareForm");
const dlnaShareMovieTitle = $("dlnaShareMovieTitle");
const dlnaShareMovieBadge = $("dlnaShareMovieBadge");
const dlnaShareTargetList = $("dlnaShareTargetList");
const dlnaShareCustomIpPanel = $("dlnaShareCustomIpPanel");
const dlnaShareCustomIpInput = $("dlnaShareCustomIpInput");
const dlnaShareCustomLabelInput = $("dlnaShareCustomLabelInput");
const dlnaShareRememberIpCheck = $("dlnaShareRememberIpCheck");
const dlnaShareIpError = $("dlnaShareIpError");
const dlnaShareResolutionSelect = $("dlnaShareResolutionSelect");
const dlnaShareBitrateSlider = $("dlnaShareBitrateSlider");
const dlnaShareBitrateValue = $("dlnaShareBitrateValue");
const dlnaShareBitrateHint = $("dlnaShareBitrateHint");
const dlnaShareResumeOption = $("dlnaShareResumeOption");
const dlnaShareResumeLabel = $("dlnaShareResumeLabel");
const dlnaShareCustomTimePanel = $("dlnaShareCustomTimePanel");
const dlnaShareStartTimeInput = $("dlnaShareStartTimeInput");
const dlnaShareNameInput = $("dlnaShareNameInput");
const dlnaShareIdleTimeoutSelect = $("dlnaShareIdleTimeoutSelect");
const dlnaShareSaveDefaultsCheck = $("dlnaShareSaveDefaultsCheck");
const dlnaShareCancelBtn = $("dlnaShareCancelBtn");
const dlnaShareSubmitBtn = $("dlnaShareSubmitBtn");
let pendingShareMovie = null;

function createDlnaShareRadioCard(name, value, title, subtitle, checked = false) {
  const label = document.createElement("label");
  label.className = "dlna-share-radio-card";
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = name;
  radio.value = value;
  radio.checked = checked;
  const textWrap = document.createElement("span");
  textWrap.className = "dlna-share-radio-text";
  const strong = document.createElement("strong");
  strong.textContent = title;
  textWrap.appendChild(strong);
  if (subtitle) {
    const hint = document.createElement("span");
    hint.className = "folder-hint";
    hint.textContent = subtitle;
    textWrap.appendChild(hint);
  }
  label.append(radio, textWrap);
  return label;
}

function getSelectedRadioValue(container, name, fallback = "") {
  const checked = container?.querySelector(`input[name="${name}"]:checked`);
  return checked ? checked.value : fallback;
}

function syncDlnaShareCustomPanels() {
  const targetVal = getSelectedRadioValue(dlnaShareTargetList, "dlnaShareTarget", "any-remembered");
  if (dlnaShareCustomIpPanel) dlnaShareCustomIpPanel.hidden = targetVal !== "custom-ip";
  if (dlnaShareIpError) dlnaShareIpError.textContent = "";
  const startVal = getSelectedRadioValue(dlnaShareForm, "dlnaShareStartMode", "beginning");
  if (dlnaShareCustomTimePanel) dlnaShareCustomTimePanel.hidden = startVal !== "custom";
}

function renderDlnaShareTargets(settings) {
  if (!dlnaShareTargetList) return;
  dlnaShareTargetList.replaceChildren();
  const allowed = Array.isArray(settings.allowedIps) ? settings.allowedIps : [];
  let defaultVal = "any-remembered";
  if (settings.requireApproval === false) defaultVal = "any-wifi";
  else if (allowed.length === 1) defaultVal = `ip:${allowed[0].ip}`;

  for (const dev of allowed) {
    const val = `ip:${dev.ip}`;
    const title = dev.label ? `${dev.label} (${dev.ip})` : dev.ip;
    const sub = dev.userAgent ? `Only allow this TV · ${dev.userAgent}` : "Only allow this TV";
    dlnaShareTargetList.appendChild(createDlnaShareRadioCard("dlnaShareTarget", val, title, sub, defaultVal === val));
  }
  dlnaShareTargetList.appendChild(
    createDlnaShareRadioCard(
      "dlnaShareTarget",
      "custom-ip",
      "Specific TV IP address…",
      "Enter a private LAN IPv4 address for this share",
      defaultVal === "custom-ip",
    ),
  );
  dlnaShareTargetList.appendChild(
    createDlnaShareRadioCard(
      "dlnaShareTarget",
      "any-remembered",
      "Any remembered TV (prompt for new)",
      "Allows saved TVs and asks before allowing new devices",
      defaultVal === "any-remembered",
    ),
  );
  dlnaShareTargetList.appendChild(
    createDlnaShareRadioCard(
      "dlnaShareTarget",
      "any-wifi",
      "Any TV on Wi-Fi (no approval)",
      "Any device on your local network can browse and play",
      defaultVal === "any-wifi",
    ),
  );
}

async function waitForDlnaStopped(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (typeof lumex.getDlnaState !== "function") return;
    const s = await lumex.getDlnaState().catch(() => null);
    if (!s || s.status === "stopped") return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function shareMovieToTv(movie, btn = null) {
  if (!movie || isLocalMovie(movie) || typeof lumex.setDlnaRunning !== "function") return;
  const displayTitle = movie._parsed?.title || movie.name || movie.path;
  if (!dlnaShareDialog || !dlnaShareForm) {
    if (btn) btn.disabled = true;
    try {
      await loadDlnaSettings();
      if (dlnaState.status === "running" || dlnaState.status === "starting") {
        await lumex.setDlnaRunning(false);
        await waitForDlnaStopped();
      }
      await lumex.setDlnaRunning(true, {
        name: dlnaSettings.name,
        singleMoviePath: movie.path,
        singleMovieTitle: displayTitle,
        idleTimeoutMinutes: dlnaSettings.idleTimeoutMinutes,
        requireApproval: dlnaSettings.requireApproval,
        maxBitrateMbps: dlnaSettings.maxBitrateMbps,
        maxResolution: dlnaSettings.maxResolution,
        ...(dlnaSettings.startAtSeconds > 0 ? { startAtSeconds: dlnaSettings.startAtSeconds } : {}),
      });
      if (typeof lumex.getDlnaState === "function") {
        renderDlnaState(await lumex.getDlnaState());
      }
    } catch (err) {
      showToast(err?.message || "Could not share movie to TV", "err");
    } finally {
      if (btn) btn.disabled = false;
    }
    return;
  }

  if (btn) btn.disabled = true;
  try {
    const settings = await loadDlnaSettings();
    pendingShareMovie = movie;
    const yearLabel = movie._parsed?.year ? ` (${movie._parsed.year})` : "";
    if (dlnaShareMovieTitle) dlnaShareMovieTitle.textContent = `${displayTitle}${yearLabel}`;
    const resumeSec = Math.floor(resumePosition(movie.progress));
    if (dlnaShareMovieBadge) {
      if (isMovieCleaned(movie)) {
        dlnaShareMovieBadge.textContent = "Cleaned";
        dlnaShareMovieBadge.hidden = false;
      } else if (resumeSec > 0) {
        dlnaShareMovieBadge.textContent = `Saved ${formatDlnaStartTimeInput(resumeSec)}`;
        dlnaShareMovieBadge.hidden = false;
      } else {
        dlnaShareMovieBadge.hidden = true;
      }
    }

    renderDlnaShareTargets(settings);
    if (dlnaShareCustomIpInput) dlnaShareCustomIpInput.value = "";
    if (dlnaShareCustomLabelInput) dlnaShareCustomLabelInput.value = "";
    if (dlnaShareRememberIpCheck) dlnaShareRememberIpCheck.checked = true;
    if (dlnaShareIpError) dlnaShareIpError.textContent = "";

    dlnaShareResolutionSelect.value = String(settings.maxResolution ?? 0);
    setDlnaMaxBitrateSlider(
      settings.maxBitrateMbps ?? 50,
      dlnaShareBitrateSlider,
      dlnaShareBitrateValue,
      dlnaShareBitrateHint,
    );

    if (dlnaShareResumeOption) dlnaShareResumeOption.hidden = resumeSec <= 0;
    if (dlnaShareResumeLabel && resumeSec > 0) {
      dlnaShareResumeLabel.textContent = `Resume at ${formatDlnaStartTimeInput(resumeSec)}`;
    }
    let startMode = "beginning";
    if (settings.startAtSeconds > 0) {
      startMode = "custom";
    } else if (resumeSec > 0 && settings.resumeFromProgress) {
      startMode = "resume";
    }
    for (const radio of dlnaShareForm.querySelectorAll('input[name="dlnaShareStartMode"]')) {
      radio.checked = radio.value === startMode;
    }
    if (dlnaShareStartTimeInput) {
      dlnaShareStartTimeInput.value = settings.startAtSeconds > 0 ? formatDlnaStartTimeInput(settings.startAtSeconds) : "";
      dlnaShareStartTimeInput.setCustomValidity("");
    }
    if (dlnaShareNameInput) {
      dlnaShareNameInput.value = settings.name || dlnaName;
      dlnaShareNameInput.setCustomValidity("");
    }
    if (dlnaShareIdleTimeoutSelect) {
      const val = String(settings.idleTimeoutMinutes);
      dlnaShareIdleTimeoutSelect.value = ["0", "15", "30", "60", "120"].includes(val) ? val : "30";
    }
    if (dlnaShareSaveDefaultsCheck) dlnaShareSaveDefaultsCheck.checked = false;

    syncDlnaShareCustomPanels();
    dlnaShareDialog.showModal();
  } catch (err) {
    showToast(err?.message || "Could not open TV Sharing options", "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

if (dlnaShareDialog && dlnaShareForm) {
  dlnaShareCancelBtn?.addEventListener("click", () => {
    pendingShareMovie = null;
    dlnaShareDialog.close();
  });
  dlnaShareDialog.addEventListener("close", () => {
    pendingShareMovie = null;
  });
  dlnaShareBitrateSlider?.addEventListener("input", () => {
    renderDlnaMaxBitrateReadout(
      dlnaBitrateSliderToMbps(dlnaShareBitrateSlider.value),
      dlnaShareBitrateValue,
      dlnaShareBitrateHint,
    );
  });
  dlnaShareTargetList?.addEventListener("change", syncDlnaShareCustomPanels);
  dlnaShareForm.addEventListener("change", (e) => {
    if (e.target?.name === "dlnaShareStartMode") syncDlnaShareCustomPanels();
  });
  dlnaShareCustomIpInput?.addEventListener("input", () => {
    if (dlnaShareIpError) dlnaShareIpError.textContent = "";
  });
  dlnaShareStartTimeInput?.addEventListener("input", () => dlnaShareStartTimeInput.setCustomValidity(""));
  dlnaShareNameInput?.addEventListener("input", () => dlnaShareNameInput.setCustomValidity(""));

  dlnaShareForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const movie = pendingShareMovie;
    if (!movie || isLocalMovie(movie) || typeof lumex.setDlnaRunning !== "function") return;

    const name = dlnaShareNameInput ? dlnaShareNameInput.value.trim() : dlnaSettings.name;
    if (!name || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(name)) {
      dlnaShareNameInput?.setCustomValidity("Enter a name without control characters.");
      dlnaShareNameInput?.reportValidity();
      return;
    }

    const startMode = getSelectedRadioValue(dlnaShareForm, "dlnaShareStartMode", "beginning");
    let startAtSeconds = 0;
    if (startMode === "resume") {
      startAtSeconds = Math.floor(resumeStart(movie.progress));
    } else if (startMode === "custom") {
      const parsedStart = parseDlnaStartTimeInput(dlnaShareStartTimeInput?.value ?? "");
      if (parsedStart === null) {
        dlnaShareStartTimeInput?.setCustomValidity("Enter seconds (e.g. 90) or HH:MM:SS (e.g. 01:23:45).");
        dlnaShareStartTimeInput?.reportValidity();
        return;
      }
      startAtSeconds = parsedStart;
    }

    const targetChoice = getSelectedRadioValue(dlnaShareTargetList, "dlnaShareTarget", "any-remembered");
    let targetIp;
    let requireApproval = true;
    let rememberCustomIp = false;
    let customLabel = "";
    if (targetChoice === "custom-ip") {
      const ip = dlnaShareCustomIpInput ? dlnaShareCustomIpInput.value.trim() : "";
      customLabel = dlnaShareCustomLabelInput ? dlnaShareCustomLabelInput.value.trim() : "";
      if (!isPrivateIpv4(ip)) {
        if (dlnaShareIpError) {
          dlnaShareIpError.textContent = "Enter a private IPv4 address (10.x.x.x, 172.16-31.x.x, or 192.168.x.x).";
        }
        dlnaShareCustomIpInput?.focus();
        return;
      }
      targetIp = ip;
      rememberCustomIp = Boolean(dlnaShareRememberIpCheck?.checked);
    } else if (targetChoice.startsWith("ip:")) {
      targetIp = targetChoice.slice(3);
    } else if (targetChoice === "any-wifi") {
      requireApproval = false;
    }

    const maxBitrateMbps = dlnaShareBitrateSlider ? dlnaBitrateSliderToMbps(dlnaShareBitrateSlider.value) : 50;
    const idleTimeoutMinutes = dlnaShareIdleTimeoutSelect ? Number(dlnaShareIdleTimeoutSelect.value) : 30;
    const displayTitle = movie._parsed?.title || movie.name || movie.path;

    if (dlnaShareSubmitBtn) dlnaShareSubmitBtn.disabled = true;
    try {
      if (rememberCustomIp && targetIp && typeof lumex.respondDlnaDevice === "function") {
        await lumex.respondDlnaDevice(targetIp, "remember", customLabel || undefined);
      }
      if (dlnaShareSaveDefaultsCheck?.checked && typeof lumex.updateDlnaSettings === "function") {
        dlnaSettings = normalizeDlnaSettings(await lumex.updateDlnaSettings({
          name,
          maxBitrateMbps,
          maxResolution: Number(dlnaShareResolutionSelect.value),
          idleTimeoutMinutes,
          requireApproval,
          startAtSeconds,
        }));
      }
      if (dlnaState.status === "running" || dlnaState.status === "starting") {
        await lumex.setDlnaRunning(false);
        await waitForDlnaStopped();
      }
      await lumex.setDlnaRunning(true, {
        name,
        singleMoviePath: movie.path,
        singleMovieTitle: displayTitle,
        idleTimeoutMinutes,
        requireApproval,
        maxBitrateMbps,
        maxResolution: Number(dlnaShareResolutionSelect.value),
        startAtSeconds,
        ...(targetIp ? { targetIp } : {}),
      });
      if (typeof lumex.getDlnaState === "function") {
        renderDlnaState(await lumex.getDlnaState());
      }
      dlnaShareDialog.close();
    } catch (err) {
      showToast(err?.message || "Could not share movie to TV", "err");
    } finally {
      if (dlnaShareSubmitBtn) dlnaShareSubmitBtn.disabled = false;
    }
  });
}

if (settingsDialog) {
  // Sections are driven by markup: each nav tab's data-settings-tab matches a pane's
  // data-settings-pane, so adding a section needs no JS changes.
  const settingsTabs = Array.from(settingsDialog.querySelectorAll("[data-settings-tab]"));
  const settingsPanes = Array.from(settingsDialog.querySelectorAll("[data-settings-pane]"));
  let settingsActivePane = settingsTabs[0]?.dataset.settingsTab || "";
  const showSettingsPane = (name, { focusTab = false, animate = true } = {}) => {
    if (!settingsPanes.some((pane) => pane.dataset.settingsPane === name)) return;
    for (const tab of settingsTabs) {
      const selected = tab.dataset.settingsTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focusTab) tab.focus();
      // At narrow widths the nav is a horizontal strip; keep the selected tab visible.
      if (selected) tab.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
    for (const pane of settingsPanes) {
      const active = pane.dataset.settingsPane === name;
      const appearing = active && pane.hidden;
      pane.hidden = !active;
      if (appearing && animate) {
        pane.classList.remove("is-entering");
        void pane.offsetWidth;
        pane.classList.add("is-entering");
      }
    }
    if (name !== settingsActivePane) {
      const content = $("settingsContent");
      if (content) content.scrollTop = 0;
    }
    settingsActivePane = name;
  };
  // Validation messages can't anchor to a field in a hidden pane, so bring its pane forward first.
  const revealSettingsField = (field) => {
    const pane = field?.closest?.("[data-settings-pane]");
    if (pane && pane.hidden) showSettingsPane(pane.dataset.settingsPane, { animate: false });
  };
  for (const pane of settingsPanes) {
    pane.addEventListener("animationend", () => pane.classList.remove("is-entering"));
  }
  for (const tab of settingsTabs) {
    tab.addEventListener("click", () => showSettingsPane(tab.dataset.settingsTab));
  }
  $("settingsNav")?.addEventListener("keydown", (event) => {
    const index = settingsTabs.indexOf(document.activeElement);
    if (index < 0) return;
    let next = -1;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % settingsTabs.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (index - 1 + settingsTabs.length) % settingsTabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = settingsTabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    showSettingsPane(settingsTabs[next].dataset.settingsTab, { focusTab: true });
  });
  $("settingsForm").addEventListener("invalid", (event) => revealSettingsField(event.target), true);
  // Clicking the backdrop cancels, like the Cancel button. The press must also start on the
  // backdrop, so dragging a slider or selecting text and releasing outside doesn't close it.
  let settingsPressOnBackdrop = false;
  const isSettingsBackdropEvent = (event) => {
    if (event.target !== settingsDialog) return false;
    const r = settingsDialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };
  settingsDialog.addEventListener("pointerdown", (event) => { settingsPressOnBackdrop = isSettingsBackdropEvent(event); });
  settingsDialog.addEventListener("click", (event) => {
    if (settingsPressOnBackdrop && isSettingsBackdropEvent(event)) settingsDialog.close();
    settingsPressOnBackdrop = false;
  });

  $("settingsBtn").addEventListener("click", async () => {
    const settings = await loadDlnaSettings();
    dlnaNameInput.value = settings.name;
    dlnaNameInput.setCustomValidity("");
    if (dlnaRequireApprovalCheck) dlnaRequireApprovalCheck.checked = settings.requireApproval !== false;
    if (dlnaCleanedOnlyCheck) dlnaCleanedOnlyCheck.checked = Boolean(settings.cleanedOnly);
    if (dlnaDeepCleanedOnlyCheck) dlnaDeepCleanedOnlyCheck.checked = Boolean(settings.deepCleanedOnly);
    if (dlnaSelectedOnlyCheck) dlnaSelectedOnlyCheck.checked = Boolean(settings.selectedOnly);
    draftSelectedPaths = new Set(Array.isArray(settings.selectedPaths) ? settings.selectedPaths : []);
    renderDlnaPickedMoviesList();
    if (dlnaIdleTimeoutSelect) {
      const val = String(settings.idleTimeoutMinutes);
      dlnaIdleTimeoutSelect.value = ["0", "15", "30", "60", "120"].includes(val) ? val : "30";
    }
    dlnaMaxResolutionSelect.value = String(settings.maxResolution ?? 0);
    setDlnaMaxBitrateSlider(settings.maxBitrateMbps ?? 50);
    if (dlnaStartTimeInput) {
      dlnaStartTimeInput.value = formatDlnaStartTimeInput(settings.startAtSeconds);
      dlnaStartTimeInput.setCustomValidity("");
    }
    if (dlnaResumeProgressCheck) {
      dlnaResumeProgressCheck.checked = Boolean(settings.resumeFromProgress);
    }
    if (dlnaAddIpInput) dlnaAddIpInput.value = "";
    if (dlnaAddLabelInput) dlnaAddLabelInput.value = "";
    if (dlnaDeviceError) dlnaDeviceError.textContent = "";
    renderDlnaDeviceLists(settings);
    await refreshDeepCleanQueue();
    $("deepCleanIdleOnlyCheck").checked = deepCleanIdleOnly;
    try { highQualityVideo = (await lumex.getVideoQuality())?.high !== false; } catch { /* Keep the last known value. */ }
    $("highQualityVideoCheck").checked = highQualityVideo;
    $("indexSearchUrlInput").value = getIndexSearchTemplate();
    $("indexSearchUrlInput").setCustomValidity("");
    await window.LumexDiscoverWatchlist?.loadSettingsIntoForm?.();
    // Reopen on the section the user last viewed, without replaying its entry animation.
    showSettingsPane(settingsActivePane, { animate: false });
    settingsDialog.showModal();
    if (settingsActivePane === "tv") dlnaNameInput.select();
    else settingsTabs.find((tab) => tab.dataset.settingsTab === settingsActivePane)?.focus();
  });
  $("settingsCancelBtn").addEventListener("click", () => settingsDialog.close());
  dlnaNameInput.addEventListener("input", () => dlnaNameInput.setCustomValidity(""));
  $("indexSearchUrlInput").addEventListener("input", () => $("indexSearchUrlInput").setCustomValidity(""));
  if (dlnaMaxBitrateSlider) {
    dlnaMaxBitrateSlider.addEventListener("input", () => {
      renderDlnaMaxBitrateReadout(dlnaBitrateSliderToMbps(dlnaMaxBitrateSlider.value));
    });
  }
  dlnaSelectedOnlyCheck?.addEventListener("change", renderDlnaPickedMoviesList);
  if (dlnaClearPickedBtn) {
    dlnaClearPickedBtn.addEventListener("click", () => {
      draftSelectedPaths.clear();
      renderDlnaPickedMoviesList();
    });
  }
  if (dlnaStartTimeInput) {
    dlnaStartTimeInput.addEventListener("input", () => dlnaStartTimeInput.setCustomValidity(""));
  }

  const handleAddDlnaDevice = async () => {
    if (!dlnaAddIpInput || typeof lumex.respondDlnaDevice !== "function") return;
    const ip = dlnaAddIpInput.value.trim();
    const label = dlnaAddLabelInput ? dlnaAddLabelInput.value.trim() : "";
    if (dlnaDeviceError) dlnaDeviceError.textContent = "";
    if (!isPrivateIpv4(ip)) {
      if (dlnaDeviceError) {
        dlnaDeviceError.textContent = "Enter a private IPv4 address (10.x.x.x, 172.16-31.x.x, or 192.168.x.x).";
      }
      dlnaAddIpInput.focus();
      return;
    }
    if (dlnaAddDeviceBtn) dlnaAddDeviceBtn.disabled = true;
    try {
      const nextState = await lumex.respondDlnaDevice(ip, "remember", label || undefined);
      renderDlnaState(nextState);
      await loadDlnaSettings();
      renderDlnaDeviceLists(dlnaSettings);
      dlnaAddIpInput.value = "";
      if (dlnaAddLabelInput) dlnaAddLabelInput.value = "";
      showToast(`Added ${ip}`, "ok");
    } catch (err) {
      if (dlnaDeviceError) dlnaDeviceError.textContent = err?.message || "Could not add device.";
    } finally {
      if (dlnaAddDeviceBtn) dlnaAddDeviceBtn.disabled = false;
    }
  };
  if (dlnaAddDeviceBtn) dlnaAddDeviceBtn.addEventListener("click", handleAddDlnaDevice);
  if (dlnaAddIpInput) {
    dlnaAddIpInput.addEventListener("input", () => {
      if (dlnaDeviceError) dlnaDeviceError.textContent = "";
    });
    dlnaAddIpInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleAddDlnaDevice();
      }
    });
  }
  if (dlnaAddLabelInput) {
    dlnaAddLabelInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleAddDlnaDevice();
      }
    });
  }

  $("settingsForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = dlnaNameInput.value.trim();
    if (!name || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(name)) {
      dlnaNameInput.setCustomValidity("Enter a name without control characters.");
      revealSettingsField(dlnaNameInput);
      dlnaNameInput.reportValidity();
      return;
    }
    let startAtSeconds = 0;
    if (dlnaStartTimeInput) {
      const parsedStart = parseDlnaStartTimeInput(dlnaStartTimeInput.value);
      if (parsedStart === null) {
        dlnaStartTimeInput.setCustomValidity("Enter seconds (e.g. 90) or HH:MM:SS (e.g. 01:23:45).");
        revealSettingsField(dlnaStartTimeInput);
        dlnaStartTimeInput.reportValidity();
        return;
      }
      startAtSeconds = parsedStart;
    }
    const indexSearchUrl = $("indexSearchUrlInput").value.trim();
    if (indexSearchUrl && !isValidIndexTemplate(indexSearchUrl)) {
      $("indexSearchUrlInput").setCustomValidity("Enter an http(s) address, e.g. https://example.com/search?q={query}");
      $("indexSearchUrlInput").reportValidity();
      return;
    }
    const patch = {
      name,
      requireApproval: dlnaRequireApprovalCheck ? dlnaRequireApprovalCheck.checked : true,
      cleanedOnly: dlnaCleanedOnlyCheck ? dlnaCleanedOnlyCheck.checked : false,
      deepCleanedOnly: dlnaDeepCleanedOnlyCheck ? dlnaDeepCleanedOnlyCheck.checked : false,
      selectedOnly: dlnaSelectedOnlyCheck ? dlnaSelectedOnlyCheck.checked : false,
      selectedPaths: Array.from(draftSelectedPaths),
      idleTimeoutMinutes: dlnaIdleTimeoutSelect ? Number(dlnaIdleTimeoutSelect.value) : 30,
      maxResolution: Number(dlnaMaxResolutionSelect.value),
      maxBitrateMbps: dlnaMaxBitrateSlider ? dlnaBitrateSliderToMbps(dlnaMaxBitrateSlider.value) : 50,
      startAtSeconds,
      resumeFromProgress: dlnaResumeProgressCheck ? dlnaResumeProgressCheck.checked : false,
    };
    try {
      if (typeof lumex.updateDlnaSettings === "function") {
        dlnaSettings = normalizeDlnaSettings(await lumex.updateDlnaSettings(patch));
      } else {
        dlnaSettings = { ...dlnaSettings, ...patch };
      }
      const idleOnly = $("deepCleanIdleOnlyCheck").checked;
      if (idleOnly !== deepCleanIdleOnly) {
        const result = await lumex.setDeepCleanIdleOnly(idleOnly);
        if (!result?.ok) throw new Error(result?.error || "Could not save the Deep Clean setting");
        deepCleanIdleOnly = idleOnly;
      }
      const highQuality = $("highQualityVideoCheck").checked;
      if (highQuality !== highQualityVideo) {
        const result = await lumex.setVideoQuality(highQuality);
        if (!result?.ok) throw new Error(result?.error || "Could not save the video quality setting");
        highQualityVideo = highQuality;
      }
      localStorage.setItem(dlnaNameKey, name);
      dlnaName = name;
      try {
        if (indexSearchUrl) localStorage.setItem(indexSearchUrlKey, indexSearchUrl);
        else localStorage.removeItem(indexSearchUrlKey);
      } catch { /* Storage can be unavailable; the search still works without an index. */ }
      if (window.LumexHomeShelves?.commitEdit()) renderMovies();
      await window.LumexDiscoverWatchlist?.saveSettingsFromForm?.();
      settingsDialog.close();
      showToast("Settings saved", "ok");
    } catch (err) {
      showToast(err?.message || "Could not save settings", "err");
    }
  });
}

if (dlnaBtn && lumex.getDlnaState) {
  loadDlnaSettings().catch(() => {});
  lumex.onDlnaState((state) => {
    const wasStatus = prevDlnaStatus;
    const wasStopReason = prevDlnaStopReason;
    const wasError = prevDlnaError;
    prevDlnaStatus = state.status;
    prevDlnaStopReason = state.stopReason || null;
    prevDlnaError = state.error || null;

    renderDlnaState(state);

    if (state.error && state.error !== wasError) {
      showToast(state.error, "err");
    } else if (state.status === "running" && wasStatus !== "running") {
      showToast(`Select ${state.name} on your TV`, "ok");
    } else if (state.status === "stopped" && (wasStatus !== "stopped" || state.stopReason !== wasStopReason)) {
      if (state.stopReason === "idle") {
        showToast("TV Sharing stopped automatically after being idle.", "ok");
      } else if (state.stopReason === "network-changed") {
        showToast("TV Sharing stopped because your network changed.", "ok");
      }
    }
  });
  lumex.getDlnaState().then((state) => {
    prevDlnaStatus = state.status;
    prevDlnaStopReason = state.stopReason || null;
    prevDlnaError = state.error || null;
    renderDlnaState(state);
  }).catch(() => {});
  dlnaBtn.addEventListener("click", async () => {
    const stopping = dlnaState.status === "running" || webShareRunning;
    const stopAnimation = stopping ? new Promise((resolve) => setTimeout(resolve, 500)) : null;
    if (stopping) {
      showingDlnaStop = true;
      renderDlnaState();
    }
    dlnaBtn.disabled = true;
    try {
      if (stopping) {
        const jobs = [lumex.setDlnaRunning(false)];
        if (typeof lumex.setWebShareRunning === "function") jobs.push(lumex.setWebShareRunning(false));
        await Promise.allSettled(jobs);
      } else {
        await loadDlnaSettings();
        const jobs = [
          lumex.setDlnaRunning(true, {
            name: dlnaSettings.name,
            cleanedOnly: Boolean(dlnaSettings.cleanedOnly),
            deepCleanedOnly: Boolean(dlnaSettings.deepCleanedOnly),
            selectedOnly: Boolean(dlnaSettings.selectedOnly),
            selectedPaths: dlnaSettings.selectedPaths,
            idleTimeoutMinutes: dlnaSettings.idleTimeoutMinutes,
            requireApproval: dlnaSettings.requireApproval,
            maxBitrateMbps: dlnaSettings.maxBitrateMbps,
            maxResolution: dlnaSettings.maxResolution,
            startAtSeconds: dlnaSettings.startAtSeconds,
            resumeFromProgress: Boolean(dlnaSettings.resumeFromProgress),
          }),
        ];
        if (typeof lumex.setWebShareRunning === "function") jobs.push(lumex.setWebShareRunning(true));
        const results = await Promise.allSettled(jobs);
        const rejected = results.find((r) => r.status === "rejected");
        if (rejected && results.every((r) => r.status === "rejected")) throw rejected.reason;
      }
      renderDlnaState(await lumex.getDlnaState());
    } catch (err) {
      if (!stopping) dlnaBtn.disabled = false;
      showToast(err.message || "Could not change Sharing state", "err");
    } finally {
      if (stopAnimation) {
        await stopAnimation;
        showingDlnaStop = false;
        renderDlnaState();
      }
    }
  });
}

// Web Sharing (settings pane): state comes from the main process via lumex:web-share-state.
{
  const wsToggle = $("webShareToggleBtn");
  if (wsToggle && typeof lumex.getWebShareState === "function") {
    const wsStatus = $("webShareStatus");
    const wsSub = $("webShareStatusSub");
    const wsError = $("webShareError");
    const wsDetails = $("webShareDetails");
    const wsUrls = $("webShareUrls");
    const wsCode = $("webShareCode");
    const wsExpiry = $("webShareCodeExpiry");
    const wsNewCode = $("webShareNewCodeBtn");
    const wsDevices = $("webShareDevices");
    let wsState = null;
    let wsTimer = null;

    const wsRow = (title, sub) => {
      const row = document.createElement("div");
      row.className = "dlna-device-row";
      const info = document.createElement("div");
      info.className = "dlna-device-info";
      const strong = document.createElement("strong");
      strong.textContent = title;
      info.appendChild(strong);
      if (sub) {
        const span = document.createElement("span");
        span.textContent = sub;
        info.appendChild(span);
      }
      row.appendChild(info);
      return row;
    };
    const wsSeen = (iso) => {
      const t = iso ? Date.parse(iso) : NaN;
      if (!Number.isFinite(t)) return "never seen";
      const mins = Math.max(0, Math.round((Date.now() - t) / 60000));
      if (mins < 1) return "seen just now";
      if (mins < 60) return `seen ${mins} min ago`;
      if (mins < 1440) return `seen ${Math.round(mins / 60)} h ago`;
      return `seen ${Math.round(mins / 1440)} d ago`;
    };
    const wsTick = () => {
      const exp = wsState?.running && wsState.pairingCode && wsState.pairingCodeExpiresAt
        ? Date.parse(wsState.pairingCodeExpiresAt)
        : NaN;
      if (!Number.isFinite(exp)) {
        wsExpiry.textContent = "";
        return;
      }
      const left = Math.max(0, Math.round((exp - Date.now()) / 1000));
      wsExpiry.textContent = left > 0
        ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`
        : "Expired. Press New code.";
    };
    const wsRender = (state) => {
      wsState = state;
      const running = !!state.running;
      webShareRunning = running;
      webShareUrl = running && Array.isArray(state.urls) && state.urls[0] ? state.urls[0] : "";
      renderDlnaState();
      wsStatus.textContent = running ? "On" : "Off";
      wsSub.textContent = running ? (webShareUrl || `Listening on port ${state.port ?? ""}`.trim()) : "Not sharing";
      wsToggle.textContent = running ? "Turn off" : "Turn on";
      wsToggle.disabled = false;
      wsError.textContent = state.error || "";
      wsDetails.hidden = !running;
      wsUrls.replaceChildren();
      for (const url of state.urls || []) wsUrls.appendChild(wsRow(url));
      wsCode.textContent = state.pairingCode || "------";
      wsDevices.replaceChildren();
      const devices = state.devices || [];
      if (devices.length === 0) {
        const empty = document.createElement("p");
        empty.className = "folder-hint dlna-device-empty";
        empty.textContent = "No paired devices yet.";
        wsDevices.appendChild(empty);
      }
      for (const dev of devices) {
        const role = dev.role === "player" ? "Screen" : "Remote";
        const row = wsRow(dev.name, `${role}${dev.guest ? " · Guest" : ""} · ${wsSeen(dev.lastSeenAt || dev.pairedAt)}`);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn";
        btn.textContent = "Revoke";
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            wsRender(await lumex.revokeWebShareDevice(dev.deviceId));
          } catch (err) {
            btn.disabled = false;
            showToast(err?.message || "Could not revoke device", "err");
          }
        });
        row.appendChild(btn);
        wsDevices.appendChild(row);
      }
      wsTick();
      if (running && !wsTimer) wsTimer = setInterval(wsTick, 1000);
      if (!running && wsTimer) {
        clearInterval(wsTimer);
        wsTimer = null;
      }
    };

    wsToggle.addEventListener("click", async () => {
      wsToggle.disabled = true;
      try {
        wsRender(await lumex.setWebShareRunning(!wsState?.running));
      } catch (err) {
        wsToggle.disabled = false;
        showToast(err?.message || "Could not change Web Sharing", "err");
      }
    });
    wsNewCode.addEventListener("click", async () => {
      wsNewCode.disabled = true;
      try {
        wsRender(await lumex.newWebSharePairingCode());
      } catch (err) {
        showToast(err?.message || "Could not create a new code", "err");
      } finally {
        wsNewCode.disabled = false;
      }
    });
    lumex.onWebShareState(wsRender);
    lumex.getWebShareState().then(wsRender).catch(() => {});
  }
}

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
