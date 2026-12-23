/**
 * Movie actions: the movie page's click handling and options menu, the right-click card menu, and
 * the watched, favorite, reprobe and timestamp actions they run. Extracted from app.js; app.js
 * calls `window.LumexMovieActions.init(host)` where this code used to run, so its listeners keep
 * their order. Library state, and helpers from modules that initialize later, are reached through
 * `host` getters and setters.
 */
(() => {
"use strict";

function initMovieActions(host) {
const {
  $, lumex, ICONS, LumexShows, mainPane, lastOpeningBackdropByPath,
  escapeHtml, formatResumeClock, resumePosition,
  currentMovie, isContinueWatchingItem, isLocalMovie, isMovieMissing, isRemoteMovie = () => false, markImageLoaded, navigateBack, openCleanConfirmModal, openFolderPicker,
  playEnter, pollMeta, removeFromCache, renderBadges, renderMovies, scrollRowStrip, searchLibraryFor,
  showToast, showUndoToast, toggleArchiveMovie, validateLibrarySelection,
} = host;

let movieContextMenu = null;
let movieContextTarget = null;
// While a list toggle in the open menu saves, library re-renders keep the menu open.
let holdContextMenu = 0;

/** Watched / Favorite / Watchlist toggle state for the context menu's icon row. */
function listToggles(movie) {
  const dw = window.LumexDiscoverWatchlist;
  const isWatched = Boolean(movie.progress?.watched);
  const isFavorite = Boolean(movie.favorite);
  const inWatchlist = Boolean(dw?.SVG && dw.isMovieInWatchlist(movie));
  if (isRemoteMovie(movie)) {
    return [
      { action: "favorite", icon: ICONS.star, label: isFavorite ? "Remove from Favorites" : "Add to Favorites", short: isFavorite ? "− Favorite" : "+ Favorite", on: isFavorite, cls: "is-favorite" },
    ];
  }
  return [
    { action: "watched", icon: ICONS.eye, label: isWatched ? "Mark as not watched" : "Mark as watched", short: isWatched ? "− Watched" : "+ Watched", on: isWatched, cls: "is-watched" },
    { action: "favorite", icon: ICONS.star, label: isFavorite ? "Remove from Favorites" : "Add to Favorites", short: isFavorite ? "− Favorite" : "+ Favorite", on: isFavorite, cls: "is-favorite" },
    ...(dw?.SVG ? [{
      action: "watchlist",
      icon: inWatchlist ? dw.SVG.bookmarkFill : dw.SVG.bookmark,
      label: inWatchlist ? "Remove from Watchlist" : "Add to Watchlist",
      short: inWatchlist ? "− Watchlist" : "+ Watchlist",
      on: inWatchlist,
    }] : []),
  ];
}

function closeMovieContextMenu(restoreFocus = false) {
  if (!movieContextMenu) return;
  movieContextMenu.remove();
  movieContextMenu = null;
  if (restoreFocus && movieContextTarget?.isConnected) movieContextTarget.focus({ preventScroll: true });
  if (!restoreFocus) {
    host.selectedIdx = -1;
    movieContextTarget?.classList.remove("selected");
  }
  movieContextTarget = null;
}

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
    const entry = host.transfers.sidebarJobs.find((job) => job.key === jobButton.dataset.sjKey);
    if (entry && !jobButton.disabled) void host.runSidebarJobAction(jobButton.dataset.sjAction, entry, jobButton);
    return;
  }
  const scrollBtn = event.target.closest("button[data-row-scroll]");
  if (scrollBtn) {
    scrollRowStrip(scrollBtn);
    return;
  }
  const button = event.target.closest("[data-page-action]");
  const movie = host.moviePageMovie();
  if (button && host.moviePage && button.dataset.pageAction === "back") {
    navigateBack();
    return;
  }
  if (button && host.moviePage && button.dataset.pageAction.startsWith("backdrop-")) {
    const { pageAction, index } = button.dataset;
    if (pageAction === "backdrop-go") host.showBackdrop(host.moviePage, Number(index));
    return;
  }
  if (button && movie) {
    const action = button.dataset.pageAction;
    if (button.closest("#moviePageOptions")) closeMoviePageOptions();
    if (action === "toggle-synopsis") {
      host.moviePage.synopsisExpanded = !host.moviePage.synopsisExpanded;
      host.renderMoviePage();
      return;
    }
    if (action === "toggle-cast" || action === "toggle-studios") {
      const key = action === "toggle-cast" ? "castExpanded" : "studiosExpanded";
      host.moviePage[key] = !host.moviePage[key];
      host.renderMoviePage();
      return;
    }
    if (action === "open-similar") {
      const item = host.moviePage.similar?.find((entry) => entry.tmdbId === Number(button.dataset.tmdbId));
      const ownedMovie = item?.inLibrary && item.libraryPath ? host.allMovies.find((m) => m.path === item.libraryPath) : null;
      if (ownedMovie) host.openMoviePage(ownedMovie);
      else if (item) host.openDiscoverMoviePage({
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
    if (action === "open-show") {
      if (button.dataset.show) LumexShows.openShow(button.dataset.show);
      return;
    }
    if (action === "search-person") {
      searchLibraryFor(button.dataset.person || "");
      return;
    }
    if (action === "toggle-details") {
      host.moviePage.fileDetailsExpanded = !host.moviePage.fileDetailsExpanded;
      host.renderMoviePage();
      return;
    }
    if (movie.discover) {
      if (action === "discover-watchlist") void window.LumexDiscoverWatchlist?.toggleWatchlistForDiscoverItem(movie.discover);
      else if (action === "find-index") void host.openMovieOnIndex(movie.discover);
      else if (action === "add-link") {
        host.setAddMode("url");
        host.setAddMovieDialog(true);
      }
      return;
    }
    // A transfer page only shows the synopsis and file details toggles; its path is not a library path.
    if (movie.transfer) return;
    const playbackAction = action === "play" && resumePosition(movie.progress) ? "resume" : action;
    runMovieAction(playbackAction, movie, action === "copy" ? null : button);
  }
});
$("moviePageContent").addEventListener("load", (event) => {
  if (event.target.matches?.("img")) markImageLoaded(event.target);
}, true);
$("moviePageContent").addEventListener("error", (event) => {
  if (event.target.matches(".movie-page-backdrop")) {
    // Drop only the broken image; the hero keeps rotating through the rest.
    const page = host.moviePage;
    if (!page) return;
    const index = page.backdrops.indexOf(event.target.getAttribute("src"));
    if (index < 0) return;
    page.backdrops.splice(index, 1);
    if (index < page.backdropIndex) page.backdropIndex--;
    page.backdropIndex = Math.min(page.backdropIndex, Math.max(0, page.backdrops.length - 1));
    if (index === 0 && page.backdrops.length) lastOpeningBackdropByPath.set(page.path, page.backdrops[0]);
    host.renderMoviePage();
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
    const current = host.allMovies.find((entry) => entry.path === movie.path);
    for (const entry of new Set([movie, current, host.editModal.editingMovie])) {
      if (entry?.path !== movie.path) continue;
      entry.cacheKey = result.cacheKey;
      entry.meta = null;
      entry.probing = true;
    }
    if (host.editModal.editingMovie?.path === movie.path) $("editMovieBadges").innerHTML = renderBadges(host.editModal.editingMovie);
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
  if (nextFavorite && host.moviePage?.path === movie.path) {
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
  if (action === "play" || action === "resume") {
    if (!host.focusLivePlayback(movie)) host.playMovie(movie, btn, action === "resume" ? { resume: true } : undefined);
  }
  else if (action === "share-tv") host.shareMovieToTv(movie, btn);
  else if (action === "toggle-tv-pick") host.toggleTvPickMovie(movie);
  else if (action === "clean") openCleanConfirmModal(movie);
  else if (action === "copy") host.copyUrl(movie, btn);
  else if (action === "download") host.downloadMovie(movie);
  else if (action === "edit") host.openEditModal(movie, Boolean(btn?.closest(".movie-page-file-details")));
  else if (action === "classify") LumexShows.openClassifyDialog([movie]);
  else if (action === "skip-markers") void host.skipMarkersEditor()?.open(movie);
  else if (action === "watched") toggleMovieWatched(movie, btn);
  else if (action === "favorite") toggleMovieFavorite(movie);
  else if (action === "watchlist") void window.LumexDiscoverWatchlist?.toggleWatchlistForLibraryMovie(movie);
  else if (action === "reset-progress") resetMovieTimestamp(movie, btn);
  else if (action === "reprobe") reprobeMovie(movie, btn);
  else if (action === "folders") openFolderPicker({ movie });
  else if (action === "archive") toggleArchiveMovie(movie, btn);
  else if (action === "delete") host.openDeleteModal(movie);
  else if (action === "remove-cache") removeFromCache(movie, btn);
  else if (action === "details") {
    if (host.moviePage?.path !== movie.path) host.openMoviePage(movie);
    if (host.moviePage?.path !== movie.path) return;
    if (!host.moviePage.fileDetailsExpanded) {
      host.moviePage.fileDetailsExpanded = true;
      host.renderMoviePage();
    }
    // Scroll to the heading after removing the entrance transform.
    $("moviePage").classList.remove("slide-in");
    requestAnimationFrame(() => {
      if (host.moviePage?.path !== movie.path) return;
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

/** An episode has no page of its own, so on its show's page the menu carries the actions a movie keeps on its page. */
function episodeMenuGroups(movie) {
  if (isRemoteMovie(movie)) return [];
  const options = host.movieOptionGroups(movie).map((group) => group
    .filter(([action]) => action !== "details")
    .map(([action, label, icon]) => ({ action, label, icon, cls: action === "delete" || action === "remove-cache" ? "danger" : "" })));
  if (window.LumexSkipMarkers) options[1].push({ action: "skip-markers", icon: ICONS.clock, label: "Skip markers" });
  if (!isLocalMovie(movie) && !isMovieMissing(movie)) options[1].push({ action: "share-tv", icon: ICONS.tv, label: "Share to TV" });
  return options;
}

function openMovieContextMenu(item, x, y) {
  closeMovieContextMenu();
  const idx = Number(item.dataset.idx);
  const movie = (window._renderedMovies || [])[idx];
  // Not-owned Watchlist cards have no file to play, mark, or move.
  if (!movie || movie.discover) return;
  host.selectedIdx = idx;
  $("movieList").querySelectorAll(".movie-card, .movie-row").forEach((el) => {
    el.classList.toggle("selected", el === item);
  });
  movieContextTarget = item;
  const moviePath = movie.path;
  const resume = resumePosition(movie.progress);
  // A movie that is already open in a player can only be stopped, not started again.
  const liveSession = host.playback.activePlayback.slice().reverse().find((entry) => entry.path === moviePath);
  // Watched / Favorite / Watchlist: one row of icon toggles instead of three text rows.
  const toggles = listToggles(movie);
  const remote = isRemoteMovie(movie);
  // Each inner array is one group; groups are split by a divider.
  const groups = [
    liveSession
      ? [{ action: "stop-playback", icon: ICONS.stop, label: "Stop playing" }]
      : resume
      ? [
        { action: "resume", icon: ICONS.play, label: "Resume", hint: formatResumeClock(resume), cls: "primary", aria: `Resume from ${formatResumeClock(resume)}` },
        ...(!remote ? [{ action: "play-start", icon: ICONS.reset, label: "Play from start" }] : []),
      ]
      : [{ action: "play", icon: ICONS.play, label: "Play", cls: "primary" }],
    ...(item.matches(".episode-card") ? episodeMenuGroups(movie)
      : LumexShows.showForMovie(movie) ? [[{ action: "open-page", icon: LumexShows.TV_ICON, label: "Show page" }]]
      : [[{ action: "open-page", icon: ICONS.info, label: LumexShows.isEpisode(movie) ? "Episode details" : "Movie page" }]]),
  ];
  if (resume && !remote && !liveSession && isContinueWatchingItem(item)) {
    groups.push([{ action: "remove-continue", icon: ICONS.closeSm, label: "Remove from Continue Watching", cls: "subtle" }]);
  }
  const menu = document.createElement("div");
  menu.className = "movie-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `Actions for ${movie._parsed.title}`);
  const rows = groups.map((group) => group.map(({ action, icon, label, hint, cls, aria }) => `
      <button type="button" role="menuitem" tabindex="-1" data-context-action="${action}" class="movie-menu-item${cls ? ` ${cls}` : ""}"${aria ? ` aria-label="${escapeHtml(aria)}"` : ""}>${icon}<span>${escapeHtml(label)}</span>${hint ? `<span class="movie-menu-hint">${escapeHtml(hint)}</span>` : ""}</button>
    `).join(""));
  const toggleRow = `<div class="movie-menu-toggles" role="group" aria-label="Lists">${toggles.map(({ action, icon, label, short, on, cls }) => `
      <button type="button" role="menuitemcheckbox" aria-checked="${on}" tabindex="-1" data-context-action="${action}" data-short="${escapeHtml(short)}" class="movie-menu-toggle${cls ? ` ${cls}` : ""}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${icon}</button>
    `).join("")}<span class="movie-menu-toggles-label" aria-hidden="true"></span></div>`;
  rows.splice(1, 0, toggleRow);
  menu.innerHTML = rows.join(`<div class="movie-menu-sep" role="separator"></div>`);
  // Name the hovered or focused toggle in the row, so the icons need no tooltip delay.
  const toggleLabel = menu.querySelector(".movie-menu-toggles-label");
  const nameToggle = (e) => {
    const btn = e.target.closest?.(".movie-menu-toggle");
    toggleLabel.textContent = btn ? btn.dataset.short : "";
  };
  menu.addEventListener("pointerover", nameToggle);
  menu.addEventListener("focusin", nameToggle);
  menu.addEventListener("pointerleave", () => {
    toggleLabel.textContent = menu.contains(document.activeElement) && document.activeElement.matches(".movie-menu-toggle")
      ? document.activeElement.dataset.short : "";
  });
  // Toggles save in place: the menu stays open and the icon row shows the new state.
  const syncToggles = () => {
    const current = host.allMovies.find((m) => m.path === moviePath) || movie;
    for (const t of listToggles(current)) {
      const btn = menu.querySelector(`.movie-menu-toggle[data-context-action="${t.action}"]`);
      if (!btn) continue;
      btn.setAttribute("aria-checked", String(t.on));
      btn.setAttribute("aria-label", t.label);
      btn.title = t.label;
      btn.dataset.short = t.short;
      if (t.action === "watchlist") btn.innerHTML = t.icon;
    }
    const active = menu.contains(document.activeElement) && document.activeElement.matches(".movie-menu-toggle")
      ? document.activeElement : menu.querySelector(".movie-menu-toggle:hover");
    toggleLabel.textContent = active ? active.dataset.short : "";
  };
  menu.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-context-action]");
    if (!btn) return;
    const action = btn.dataset.contextAction;
    const currentMovie = host.allMovies.find((m) => m.path === moviePath) || movie;
    if (btn.matches(".movie-menu-toggle")) {
      if (btn.getAttribute("aria-busy") === "true") return;
      btn.setAttribute("aria-busy", "true");
      holdContextMenu++;
      try {
        if (action === "watched") await toggleMovieWatched(currentMovie);
        else if (action === "favorite") await toggleMovieFavorite(currentMovie);
        else if (action === "watchlist") await window.LumexDiscoverWatchlist?.toggleWatchlistForLibraryMovie(currentMovie);
      } finally {
        holdContextMenu--;
        btn.removeAttribute("aria-busy");
      }
      if (movieContextMenu === menu) syncToggles();
      return;
    }
    closeMovieContextMenu(true);
    if (action === "stop-playback") {
      try {
        const result = await lumex.controlPlayback(liveSession.id, "stop");
        if (!result?.ok) throw new Error(result?.error || "Could not stop the player");
      } catch (err) {
        showToast(err.message || "Could not stop the player", "err");
      }
      host.refreshPlayback();
      return;
    }
    if (action === "open-page") {
      host.openMoviePage(currentMovie);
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

// pointermove, not pointerover: a card that scrolls in under a still pointer was not pointed at.
for (const type of ["pointermove", "focusin"]) {
  $("movieList").addEventListener(type, (e) => {
    const reason = e.target.closest?.(".episode-card") ? "peek" : "hover";
    const btn = e.target.closest?.('button:is([data-action="play"], [data-action="resume"])[data-idx]');
    if (btn) {
      const movie = window._renderedMovies?.[Number(btn.dataset.idx)];
      host.prewarmStreamFor(movie);
      host.scheduleHoverPrefetch(movie, reason);
      return;
    }
    const item = e.target.closest?.(".movie-card[data-idx], .movie-row[data-idx]");
    if (item && (isContinueWatchingItem(item) || item.matches(".episode-card"))) {
      const movie = window._renderedMovies?.[Number(item.dataset.idx)];
      host.prewarmStreamFor(movie);
      host.scheduleHoverPrefetch(movie, reason);
    }
  });
}
for (const type of ["pointerout", "focusout"]) {
  $("movieList").addEventListener(type, (e) => {
    const target = e.target.closest?.('button:is([data-action="play"], [data-action="resume"])[data-idx], .movie-card[data-idx], .movie-row[data-idx]');
    if (!target) return;
    if (e.relatedTarget && target.contains(e.relatedTarget)) return;
    host.cancelHoverPrefetch();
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
  } else if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
    e.preventDefault();
    const items = [...movieContextMenu.querySelectorAll("button")];
    const current = items.indexOf(document.activeElement);
    const forward = e.key === "ArrowDown" || e.key === "ArrowRight";
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
      : (current + (forward ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  } else if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    document.activeElement.click();
  } else {
    e.preventDefault();
  }
}, true);


return {
  /** The open right-click menu element, or null. */
  get movieContextMenu() { return movieContextMenu; },
  /** True while a list toggle in the open menu is saving: re-renders keep the menu open. */
  get holdContextMenu() { return holdContextMenu > 0; },
  /** The card the menu was opened on; renderMovies re-points it at the re-rendered card. */
  get movieContextTarget() { return movieContextTarget; },
  set movieContextTarget(value) { movieContextTarget = value; },
  closeMovieContextMenu,
  closeMoviePageOptions,
  reprobeMovie,
  runMovieAction,
};
}

window.LumexMovieActions = { init: initMovieActions };
})();
