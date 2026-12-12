(() => {
  "use strict";

  const lumex = window.lumex;
  if (!lumex) return;

  const WATCHLIST_SORT_KEY = "lumex.watchlist.sort";
  const VALID_SORTS = new Set(["custom", "added", "title", "rating"]);
  const VALID_FILTERS = new Set(["all", "not-in-library", "in-library"]);

  const SVG = {
    compass: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
    bookmark: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
    bookmarkFill: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
    check: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    eye: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    thumbsUp: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>',
    close: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    play: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    refresh: '<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>',
    trash: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    film: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/></svg>',
    toTop: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h14"/><path d="m7 13 5-5 5 5"/><path d="M12 8v12"/></svg>',
    plus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    shield: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
    external: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>',
  };

  let host = null;
  let activeView = null; // "discover" | "watchlist" | null
  let discoverSettings = { enabled: false };
  let discoverData = null;
  let discoverLoading = false;
  let watchlistData = { items: [], hasTmdbKey: false };
  let watchlistLoaded = false;
  let watchlistSort = loadSavedSort();
  let watchlistFilter = "all";
  let watchlistSearchOpen = false;
  let watchlistSearchQuery = "";
  let watchlistSearchResults = [];
  let watchlistSearchSeq = 0;
  let watchlistSearchTimer = 0;
  let draggingWatchlistId = null;

  function loadSavedSort() {
    try {
      const saved = localStorage.getItem(WATCHLIST_SORT_KEY);
      return VALID_SORTS.has(saved) ? saved : "custom";
    } catch {
      return "custom";
    }
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeUrl(value) {
    if (typeof value !== "string" || !value.trim()) return "";
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
    } catch {
      return "";
    }
  }

  function el(id) {
    return document.getElementById(id);
  }

  function setActiveContainers(view) {
    const discoverPage = el("discoverPage");
    const watchlistPage = el("watchlistPage");
    const movieList = el("movieList");
    const topStrip = el("topControlsStrip");
    const discoverResults = el("discoverResults");
    const isCustom = view === "discover" || view === "watchlist";
    if (discoverPage) discoverPage.hidden = view !== "discover";
    if (watchlistPage) watchlistPage.hidden = view !== "watchlist";
    if (movieList) movieList.hidden = isCustom;
    if (topStrip && isCustom) topStrip.hidden = true;
    if (discoverResults && isCustom) discoverResults.hidden = true;
  }

  async function refreshWatchlist(silent = false) {
    if (!lumex.getWatchlist) return;
    try {
      const res = await lumex.getWatchlist();
      if (res && Array.isArray(res.items)) {
        watchlistData = res;
        watchlistLoaded = true;
        host?.onWatchlistChanged?.();
        if (activeView === "watchlist") renderWatchlistPage();
        else if (activeView === "discover") renderDiscoverPage();
      }
    } catch {
      if (!silent) host?.showToast?.("Could not load watchlist", "err");
    }
  }

  async function refreshDiscover(refresh = false) {
    if (!lumex.getDiscoverSuggestions) return;
    discoverLoading = true;
    if (activeView === "discover") renderDiscoverPage();
    try {
      discoverSettings = await lumex.getDiscoverSettings();
      discoverData = await lumex.getDiscoverSuggestions({ refresh });
    } catch (err) {
      host?.showToast?.(err?.message || "Could not load Discover suggestions", "err");
    } finally {
      discoverLoading = false;
      if (activeView === "discover") renderDiscoverPage();
    }
  }

  function findWatchlistMatchForMovie(movie) {
    if (!movie) return null;
    const items = watchlistData.items || [];
    if (movie.discover?.id) {
      const byTmdb = items.find((item) => item.tmdbId === movie.discover.id);
      if (byTmdb) return byTmdb;
    }
    if (movie.path) {
      const byMatch = items.find((item) => item.matchedLibraryPath === movie.path || item.libraryPath === movie.path);
      if (byMatch) return byMatch;
    }
    return null;
  }

  async function toggleWatchlistForLibraryMovie(movie) {
    if (!movie) return;
    const existing = findWatchlistMatchForMovie(movie);
    if (existing) {
      await removeWatchlistItemWithUndo(existing);
      return;
    }
    try {
      const res = await lumex.addToWatchlist({
        libraryPath: movie.path,
        title: movie._parsed?.title || movie.name || "",
        originalTitle: movie.originalTitle || "",
        year: movie._parsed?.year || "",
        posterUrl: movie.poster || "",
      });
      if (!res?.ok) throw new Error(res?.error || "Could not add to watchlist");
      watchlistData = res;
      watchlistLoaded = true;
      host?.onWatchlistChanged?.();
      host?.showToast?.(`Added "${movie._parsed?.title || movie.name}" to Watchlist`, "ok");
      if (activeView === "watchlist") renderWatchlistPage();
      if (activeView === "discover") renderDiscoverPage();
    } catch (err) {
      host?.showToast?.(err?.message || "Could not add to watchlist", "err");
    }
  }

  async function toggleWatchlistForDiscoverItem(item) {
    if (!item) return;
    const tmdbId = item.tmdbId || item.id;
    const existing = (watchlistData.items || []).find((entry) => entry.tmdbId === tmdbId);
    if (existing) {
      await removeWatchlistItemWithUndo(existing);
      return;
    }
    try {
      const res = await lumex.addToWatchlist({
        tmdbId,
        title: item.title,
        originalTitle: item.originalTitle || "",
        year: item.year || "",
        posterUrl: item.posterUrl || "",
        rating: typeof item.voteAverage === "number" ? item.voteAverage : null,
      });
      if (!res?.ok) throw new Error(res?.error || "Could not add to watchlist");
      watchlistData = res;
      watchlistLoaded = true;
      host?.onWatchlistChanged?.();
      host?.showToast?.(`Added "${item.title}" to Watchlist`, "ok");
      if (activeView === "discover") renderDiscoverPage();
      if (activeView === "watchlist") renderWatchlistPage();
    } catch (err) {
      host?.showToast?.(err?.message || "Could not add to watchlist", "err");
    }
  }

  async function removeWatchlistItemWithUndo(item) {
    if (!item) return;
    const snapshot = { ...item };
    try {
      const res = await lumex.removeFromWatchlist(item.id);
      if (!res?.ok) throw new Error(res?.error || "Could not remove from watchlist");
      watchlistData = res;
      host?.onWatchlistChanged?.();
      if (activeView === "watchlist") renderWatchlistPage();
      if (activeView === "discover") renderDiscoverPage();
      host?.showUndoToast?.(`Removed "${snapshot.title}" from Watchlist`, async () => {
        const restored = await lumex.addToWatchlist({
          tmdbId: snapshot.tmdbId,
          libraryPath: snapshot.libraryPath || snapshot.matchedLibraryPath || undefined,
          title: snapshot.title,
          originalTitle: snapshot.originalTitle || "",
          year: snapshot.year || "",
          posterUrl: snapshot.posterUrl || "",
          rating: snapshot.rating,
          note: snapshot.note || "",
        });
        if (restored?.ok) {
          watchlistData = restored;
          host?.onWatchlistChanged?.();
          if (activeView === "watchlist") renderWatchlistPage();
          if (activeView === "discover") renderDiscoverPage();
          host?.showToast?.(`Restored "${snapshot.title}" to Watchlist`, "ok");
        }
      });
    } catch (err) {
      host?.showToast?.(err?.message || "Could not remove from watchlist", "err");
    }
  }

  async function recordDiscoverFeedback(item, kind, liked = false) {
    const tmdbId = item.tmdbId || item.id;
    if (!tmdbId) return;
    try {
      const res = await lumex.setDiscoverFeedback({
        tmdbId,
        kind,
        liked,
        title: item.title || "",
        year: item.year || "",
        posterUrl: item.posterUrl || "",
      });
      if (!res?.ok) throw new Error(res?.error || "Could not save feedback");
      if (discoverData?.suggestions) {
        discoverData = {
          ...discoverData,
          suggestions: discoverData.suggestions.filter((s) => s.tmdbId !== tmdbId),
        };
      }
      if (activeView === "discover") renderDiscoverPage();
      const label = kind === "dismissed"
        ? `Hidden "${item.title}" from Discover`
        : liked
          ? `Marked "${item.title}" as seen & liked`
          : `Marked "${item.title}" as seen`;
      host?.showUndoToast?.(label, async () => {
        const undone = await lumex.clearDiscoverFeedback(tmdbId);
        if (undone?.ok) {
          host?.showToast?.(`Restored "${item.title}"`, "ok");
          if (discoverSettings.enabled) void refreshDiscover(false);
        }
      });
      if (discoverSettings.enabled) void refreshDiscover(false);
    } catch (err) {
      host?.showToast?.(err?.message || "Could not save feedback", "err");
    }
  }

  /** The TMDB result shape openDiscoverMoviePage takes, for a watchlist movie you don't have. */
  function discoverItemFor(item) {
    return {
      id: item.tmdbId,
      title: item.title,
      originalTitle: item.originalTitle || "",
      year: item.year || "",
      posterUrl: item.posterUrl || "",
      voteAverage: item.rating ?? undefined,
      wellKnown: true,
    };
  }

  function openWatchlistItem(item) {
    if (!item) return;
    if (item.inLibrary && item.matchedLibraryPath) {
      host?.openLibraryMovieByPath?.(item.matchedLibraryPath);
    } else if (item.tmdbId) {
      host?.openDiscoverMoviePage?.(discoverItemFor(item));
    }
  }

  function openDiscoverSuggestion(suggestion) {
    if (!suggestion) return;
    host?.openDiscoverMoviePage?.({
      id: suggestion.tmdbId,
      title: suggestion.title,
      originalTitle: suggestion.originalTitle,
      year: suggestion.year,
      posterUrl: suggestion.posterUrl,
      voteAverage: suggestion.voteAverage,
      wellKnown: true,
    });
  }

  function renderDiscoverPage() {
    const page = el("discoverPage");
    if (!page) return;
    const hasKey = discoverData ? discoverData.hasTmdbKey : Boolean(host?.hasTmdbKey?.());

    if (!discoverSettings.enabled) {
      page.innerHTML = `
        <div class="dw-head">
          <div class="dw-head-text">
            <h2>Discover</h2>
            <p>Movie recommendations computed locally from your library and watch history.</p>
          </div>
        </div>
        <section class="dw-panel" aria-labelledby="discoverOptInTitle">
          <div class="dw-panel-icon">${SVG.compass}</div>
          <h3 id="discoverOptInTitle">Discover is turned off for privacy</h3>
          <p>Discover is opt-in and never runs until you enable it. Your Watchlist still works without Discover.</p>
          <ul class="dw-panel-points">
            <li>${SVG.shield}<span>When enabled, Lumex sends only the TMDB IDs of up to 20 of your top-weighted movies to TMDB to fetch recommendations.</span></li>
            <li>${SVG.check}<span>Your taste profile, convergence scores, and suggestions are computed and stored locally on this device.</span></li>
            <li>${SVG.check}<span>Recommendations are cached on disk for days so Discover stays fast and keeps working offline.</span></li>
          </ul>
          ${!hasKey ? `<div class="dw-notice" data-tone="warn"><span>No TMDB API key is configured. Set <code>TMDB_API_KEY</code> to fetch suggestions from TMDB.</span></div>` : ""}
          <div class="dw-panel-actions">
            <button class="btn btn-primary" type="button" data-dw-action="enable-discover"${!hasKey ? " disabled" : ""}>Enable Discover</button>
            <button class="btn" type="button" data-dw-action="open-discover-settings">Discover Settings</button>
          </div>
        </section>`;
      return;
    }

    const suggestions = discoverData?.suggestions || [];
    let bodyHtml = "";
    if (suggestions.length) {
      const cardsHtml = suggestions.map((s) => {
        const poster = safeUrl(s.posterUrl);
        const label = s.year ? `${s.title} (${s.year})` : s.title;
        return `
          <button class="movie-card discover-card" type="button" data-dw-card="${s.tmdbId}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">
            <div class="card-poster">
              ${poster
                ? `<img class="poster-img is-loaded" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
                : `<div class="poster-fallback">${SVG.film}<span class="poster-fallback-title">${escapeHtml(label)}</span></div>`}
            </div>
          </button>`;
      }).join("");
      bodyHtml = `<div class="movie-sheet is-grid discover-grid">${cardsHtml}</div>`;
    } else {
      const message = discoverLoading
        ? "Finding movies…"
        : discoverData?.error
          || (!hasKey
            ? "No TMDB API key is configured."
            : "Favorite or finish a few movies in your library to get suggestions.");
      bodyHtml = `<p class="dw-empty">${escapeHtml(message)}</p>`;
    }

    page.innerHTML = `
      <div class="home-section-head"><h2 class="home-row-title">Discover</h2></div>
      ${bodyHtml}`;
  }

  function sortedAndFilteredWatchlist() {
    let items = [...(watchlistData.items || [])];
    if (watchlistFilter === "in-library") items = items.filter((item) => item.inLibrary);
    else if (watchlistFilter === "not-in-library") items = items.filter((item) => !item.inLibrary);

    if (watchlistSort === "added") {
      items.sort((a, b) => (b.addedAt || "").localeCompare(a.addedAt || "") || a.title.localeCompare(b.title));
    } else if (watchlistSort === "title") {
      items.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }));
    } else if (watchlistSort === "rating") {
      items.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || a.title.localeCompare(b.title));
    } else {
      items.sort((a, b) => a.sortOrder - b.sortOrder || (b.addedAt || "").localeCompare(a.addedAt || ""));
    }
    return items;
  }

  function renderWatchlistSearchHtml() {
    if (!watchlistSearchOpen) return "";
    const hasKey = watchlistData.hasTmdbKey || Boolean(host?.hasTmdbKey?.());
    if (!hasKey) {
      return `
        <div class="watchlist-add-box">
          <p class="folder-hint" style="margin:0;">TMDB search requires <code>TMDB_API_KEY</code>. You can still add movies from your library via any movie's context menu or detail page.</p>
        </div>`;
    }
    const existingIds = new Set((watchlistData.items || []).map((i) => i.tmdbId).filter(Boolean));
    const rows = watchlistSearchResults.slice(0, 10).map((item) => {
      const added = existingIds.has(item.id);
      const poster = safeUrl(item.posterUrl);
      return `
        <div class="watchlist-search-row">
          <div class="watchlist-search-info">
            ${poster ? `<img class="watchlist-search-thumb" src="${escapeHtml(poster)}" alt="" referrerpolicy="no-referrer" />` : `<span class="watchlist-search-thumb"></span>`}
            <div>
              <div class="watchlist-search-title">${escapeHtml(item.title)}</div>
              <div class="watchlist-search-year">${escapeHtml([item.year, item.voteAverage ? `★ ${item.voteAverage.toFixed(1)}` : ""].filter(Boolean).join(" · "))}</div>
            </div>
          </div>
          <button class="dw-action-btn ${added ? "is-active" : "is-primary"}" type="button" data-wl-action="search-add" data-tmdb-id="${item.id}"${added ? " disabled" : ""}>
            ${added ? SVG.check : SVG.plus}
            <span>${added ? "Added" : "Add"}</span>
          </button>
        </div>`;
    }).join("");

    return `
      <div class="watchlist-add-box">
        <div class="watchlist-add-row">
          <input id="watchlistSearchInput" class="watchlist-add-input" type="search" value="${escapeHtml(watchlistSearchQuery)}" placeholder="Search TMDB for any movie to add…" aria-label="Search TMDB movies to add to watchlist" autocomplete="off" spellcheck="false" />
          <button class="btn" type="button" data-wl-action="close-search">Done</button>
        </div>
        ${rows ? `<div class="watchlist-search-results">${rows}</div>` : (watchlistSearchQuery.trim().length >= 2 ? `<p class="folder-hint" style="margin:8px 0 0;">No TMDB matches found.</p>` : "")}
      </div>`;
  }

  function renderWatchlistPage() {
    const page = el("watchlistPage");
    if (!page) return;
    const total = (watchlistData.items || []).length;
    const inLibCount = (watchlistData.items || []).filter((i) => i.inLibrary).length;
    const items = sortedAndFilteredWatchlist();
    const canReorder = watchlistSort === "custom" && watchlistFilter === "all";

    const listHtml = !total
      ? `
        <div class="dw-panel">
          <div class="dw-panel-icon">${SVG.bookmark}</div>
          <h3>Your watchlist is empty</h3>
          <p>Keep track of movies you want to watch—whether they are already in your library or not yet added. Watchlist works with or without Discover enabled.</p>
          <div class="dw-panel-actions">
            <button class="btn btn-primary" type="button" data-wl-action="toggle-search">${SVG.plus}<span>Add movie</span></button>
          </div>
        </div>`
      : !items.length
        ? `<div class="dw-panel"><p>No watchlist movies match this filter.</p></div>`
        : `<div class="movie-sheet is-grid">
            ${items.map((item) => {
              const poster = safeUrl(item.posterUrl);
              const label = item.year ? `${item.title} (${item.year})` : item.title;
              const statusLabel = item.inLibrary ? "In your library" : "Not in your library";
              const tooltip = [label, statusLabel, item.note].filter(Boolean).join(" — ");
              return `
                <div class="movie-card dw-poster-card${item.inLibrary ? "" : " is-not-in-library"}" role="button" tabindex="0" data-wl-id="${escapeHtml(item.id)}"${canReorder ? ' draggable="true"' : ""} title="${escapeHtml(tooltip)}" aria-label="${escapeHtml(`${label}, ${statusLabel}`)}">
                  <div class="card-poster">
                    ${poster
                      ? `<img class="poster-img is-loaded" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" draggable="false" />`
                      : `<div class="poster-fallback">${SVG.film}<span class="poster-fallback-title">${escapeHtml(label)}</span></div>`}
                    <div class="dw-card-bottom-actions">
                      ${item.inLibrary && item.matchedLibraryPath
                        ? `<button class="dw-card-pill-btn is-primary" type="button" data-wl-action="play" data-wl-path="${escapeHtml(item.matchedLibraryPath)}">${SVG.play}<span>Play</span></button>`
                        : `<button class="dw-card-pill-btn" type="button" data-wl-action="find-index" data-wl-id="${escapeHtml(item.id)}">${SVG.external}<span>Find on index</span></button>`}
                    </div>
                  </div>
                </div>`;
            }).join("")}
          </div>`;

    const focusedSearch = document.activeElement?.id === "watchlistSearchInput";
    const selectionStart = focusedSearch ? document.activeElement.selectionStart : null;

    // One toolbar row: the filter chips carry the counts, so there is no separate summary line.
    // An empty watchlist shows only its panel, which has its own Add movie button.
    page.innerHTML = `
      ${total > 0 ? `
        <div class="watchlist-toolbar">
          <div class="watchlist-filters" role="group" aria-label="Filter watchlist">
            <button class="watchlist-filter-btn" type="button" data-wl-filter="all" aria-pressed="${watchlistFilter === "all"}">All (${total})</button>
            <button class="watchlist-filter-btn" type="button" data-wl-filter="not-in-library" aria-pressed="${watchlistFilter === "not-in-library"}">Not in library (${total - inLibCount})</button>
            <button class="watchlist-filter-btn" type="button" data-wl-filter="in-library" aria-pressed="${watchlistFilter === "in-library"}">In library (${inLibCount})</button>
          </div>
          <div class="watchlist-toolbar-end">
            ${canReorder && total > 1 ? `<span class="watchlist-hint">Drag to reorder</span>` : ""}
            <label class="watchlist-sort-wrap">
              <span>Sort</span>
              <select id="watchlistSortSelect" class="watchlist-sort-select" aria-label="Sort watchlist">
                <option value="custom"${watchlistSort === "custom" ? " selected" : ""}>Custom order</option>
                <option value="added"${watchlistSort === "added" ? " selected" : ""}>Date added</option>
                <option value="title"${watchlistSort === "title" ? " selected" : ""}>Title</option>
                <option value="rating"${watchlistSort === "rating" ? " selected" : ""}>Rating</option>
              </select>
            </label>
            <button class="btn btn-primary" type="button" data-wl-action="toggle-search">${SVG.plus}<span>Add movie</span></button>
          </div>
        </div>` : ""}
      ${renderWatchlistSearchHtml()}
      ${listHtml}`;

    if (focusedSearch) {
      const input = el("watchlistSearchInput");
      if (input) {
        input.focus({ preventScroll: true });
        if (typeof selectionStart === "number") input.setSelectionRange(selectionStart, selectionStart);
      }
    }
  }

  async function runWatchlistSearch(query) {
    const clean = query.trim();
    if (clean.length < 2 || !lumex.searchTmdbMovies) {
      watchlistSearchResults = [];
      if (activeView === "watchlist") renderWatchlistPage();
      return;
    }
    const seq = ++watchlistSearchSeq;
    try {
      const res = await lumex.searchTmdbMovies(clean);
      if (seq !== watchlistSearchSeq) return;
      watchlistSearchResults = res?.results || [];
      if (activeView === "watchlist") renderWatchlistPage();
    } catch {
      if (seq === watchlistSearchSeq) {
        watchlistSearchResults = [];
        if (activeView === "watchlist") renderWatchlistPage();
      }
    }
  }

  async function moveWatchlistItemTo(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const items = [...(watchlistData.items || [])].sort((a, b) => a.sortOrder - b.sortOrder);
    const fromIdx = items.findIndex((i) => i.id === sourceId);
    const toIdx = items.findIndex((i) => i.id === targetId);
    if (fromIdx < 0 || toIdx < 0) return;
    const [moved] = items.splice(fromIdx, 1);
    items.splice(toIdx, 0, moved);
    await saveWatchlistOrder(items.map((i) => i.id));
  }

  /** Shows `orderedIds` right away (animated), then saves; a failed save puts the old order back. */
  async function saveWatchlistOrder(orderedIds) {
    const byId = new Map((watchlistData.items || []).map((item) => [item.id, item]));
    const items = orderedIds.map((id) => byId.get(id)).filter(Boolean);
    if (items.length !== byId.size) return;
    const previous = watchlistData;
    watchlistData = { ...watchlistData, items: items.map((item, idx) => ({ ...item, sortOrder: idx })) };
    renderWatchlistAnimated();
    const res = await lumex.reorderWatchlist(orderedIds).catch(() => null);
    if (res?.ok) {
      watchlistData = res;
      host?.onWatchlistChanged?.();
    } else {
      watchlistData = previous;
      renderWatchlistAnimated();
      host?.showToast?.(res?.error || "Could not reorder watchlist", "err");
    }
  }

  /**
   * Runs `change` (a re-render or a DOM move) and slides every watchlist card from where it was on
   * screen to its new spot (FLIP). Starting from the on-screen position, transform included, lets a
   * card that is still moving change course smoothly.
   */
  function flipWatchlistCards(change) {
    const page = el("watchlistPage");
    const cardsOf = () => page?.querySelectorAll(".dw-poster-card[data-wl-id]") || [];
    const before = new Map();
    for (const card of cardsOf()) before.set(card.dataset.wlId, card.getBoundingClientRect());
    change();
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const moves = [];
    for (const card of cardsOf()) {
      const old = before.get(card.dataset.wlId);
      if (!old) continue;
      card.getAnimations().forEach((a) => a.cancel());
      const now = card.getBoundingClientRect();
      const dx = old.left - now.left;
      const dy = old.top - now.top;
      if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) moves.push([card, dx, dy]);
    }
    for (const [card, dx, dy] of moves) {
      card.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }],
        { duration: 260, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
      );
    }
  }

  /** Re-renders the Watchlist page with cards sliding to their new spots, keeping keyboard focus. */
  function renderWatchlistAnimated() {
    if (activeView !== "watchlist") return;
    const page = el("watchlistPage");
    const focusedId = document.activeElement?.closest?.(".dw-poster-card[data-wl-id]")?.dataset.wlId;
    flipWatchlistCards(renderWatchlistPage);
    if (focusedId) page?.querySelector(`.dw-poster-card[data-wl-id="${CSS.escape(focusedId)}"]`)?.focus({ preventScroll: true });
  }

  /** Moves a card by `delta` places (or to the top) in Custom order and keeps keyboard focus on it. */
  async function nudgeWatchlistItem(id, delta, toTop = false) {
    const ordered = sortedAndFilteredWatchlist();
    const from = ordered.findIndex((i) => i.id === id);
    const to = toTop ? 0 : from + delta;
    if (from < 0 || to < 0 || to >= ordered.length || to === from) return;
    await moveWatchlistItemTo(id, ordered[to].id);
    const card = el("watchlistPage")?.querySelector(`.dw-poster-card[data-wl-id="${CSS.escape(id)}"]`);
    if (card && !toTop) {
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: "nearest" });
    }
  }

  async function openFeedbackDialog() {
    const dialog = el("discoverFeedbackDialog");
    const list = el("discoverFeedbackList");
    if (!dialog || !list || !lumex.getDiscoverFeedback) return;
    const feedback = await lumex.getDiscoverFeedback();
    const rows = [
      ...Object.values(feedback.seen || {}).map((entry) => ({ ...entry, label: entry.liked ? "Seen · Liked" : "Seen" })),
      ...Object.values(feedback.dismissed || {}).map((entry) => ({ ...entry, label: "Not interested" })),
    ].sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

    list.innerHTML = rows.length
      ? rows.map((entry) => `
          <div class="dw-feedback-row">
            <div>
              <div class="dw-feedback-title">${escapeHtml(entry.title)}${entry.year ? ` (${escapeHtml(entry.year)})` : ""}</div>
              <div class="dw-feedback-meta">${escapeHtml(entry.label)}</div>
            </div>
            <button class="dw-action-btn" type="button" data-clear-feedback="${entry.tmdbId}">Undo</button>
          </div>`).join("")
      : `<p class="folder-hint">No dismissed or externally seen movies recorded yet.</p>`;

    if (!dialog.open) dialog.showModal();
  }

  function bindEvents() {
    const discoverPage = el("discoverPage");
    discoverPage?.addEventListener("click", async (event) => {
      const btn = event.target.closest("[data-dw-action]");
      if (btn) {
        event.stopPropagation();
        const action = btn.dataset.dwAction;

        if (action === "enable-discover") {
          const res = await lumex.updateDiscoverSettings({ enabled: true });
          if (res?.ok && res.settings) {
            discoverSettings = res.settings;
            host?.onDiscoverSettingsChanged?.();
            await refreshDiscover(false);
          } else {
            host?.showToast?.(res?.error || "Could not enable Discover", "err");
          }
          return;
        }
        if (action === "open-discover-settings") {
          host?.openSettingsToTab?.("discover");
          return;
        }
        return;
      }

      const card = event.target.closest("[data-dw-card]");
      if (card) {
        const tmdbId = Number(card.dataset.dwCard || 0);
        const suggestion = (discoverData?.suggestions || []).find((s) => s.tmdbId === tmdbId);
        if (suggestion) openDiscoverSuggestion(suggestion);
      }
    });

    const watchlistPage = el("watchlistPage");
    watchlistPage?.addEventListener("click", (event) => {
      const filterBtn = event.target.closest("[data-wl-filter]");
      if (filterBtn && VALID_FILTERS.has(filterBtn.dataset.wlFilter)) {
        watchlistFilter = filterBtn.dataset.wlFilter;
        renderWatchlistPage();
        return;
      }
      const btn = event.target.closest("[data-wl-action]");
      if (btn) {
        event.stopPropagation();
        const action = btn.dataset.wlAction;
        const id = btn.dataset.wlId || "";
        const item = (watchlistData.items || []).find((entry) => entry.id === id);

        if (action === "toggle-search") {
          watchlistSearchOpen = !watchlistSearchOpen;
          renderWatchlistPage();
          if (watchlistSearchOpen) el("watchlistSearchInput")?.focus();
          return;
        }
        if (action === "close-search") {
          watchlistSearchOpen = false;
          watchlistSearchQuery = "";
          watchlistSearchResults = [];
          renderWatchlistPage();
          return;
        }
        if (action === "search-add") {
          const tmdbId = Number(btn.dataset.tmdbId || 0);
          const hit = watchlistSearchResults.find((r) => r.id === tmdbId);
          if (hit) void toggleWatchlistForDiscoverItem(hit);
          return;
        }
        if (action === "play") {
          const path = btn.dataset.wlPath || "";
          if (path) host?.playMovieByPath?.(path, btn);
          return;
        }
        if (action === "find-index" && item) {
          void host?.openMovieOnIndex?.({ id: item.tmdbId || 0, title: item.title, year: item.year || "" });
          return;
        }
        return;
      }

      const card = event.target.closest(".dw-poster-card[data-wl-id]");
      if (card) {
        const item = (watchlistData.items || []).find((entry) => entry.id === card.dataset.wlId);
        if (item) openWatchlistItem(item);
      }
    });

    // Right-click (or the Menu key / Shift+F10) on a card opens its secondary actions.
    let cardMenu = null;
    let cardMenuTarget = null;
    const closeCardMenu = (restoreFocus = false) => {
      if (!cardMenu) return;
      cardMenu.remove();
      cardMenu = null;
      if (restoreFocus && cardMenuTarget?.isConnected) cardMenuTarget.focus({ preventScroll: true });
      cardMenuTarget = null;
    };
    const openCardMenu = (card, x, y) => {
      closeCardMenu();
      const item = (watchlistData.items || []).find((entry) => entry.id === card.dataset.wlId);
      if (!item) return;
      const entries = [];
      if (item.inLibrary && item.matchedLibraryPath) entries.push({ action: "play", icon: SVG.play, label: "Play", cls: "primary" });
      else entries.push({ action: "find-index", icon: SVG.external, label: "Find on index" });
      if (card.draggable && card.previousElementSibling) entries.push({ action: "move-top", icon: SVG.toTop, label: "Watch next" });
      entries.push({ action: "remove", icon: SVG.trash, label: "Remove from Watchlist", cls: "subtle" });
      const menu = document.createElement("div");
      menu.className = "movie-context-menu";
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", `Actions for ${item.title}`);
      menu.innerHTML = entries.map(({ action, icon, label, cls }) => `
        <button type="button" role="menuitem" tabindex="-1" data-menu-action="${action}" class="movie-menu-item${cls ? ` ${cls}` : ""}">${icon}<span>${escapeHtml(label)}</span></button>
      `).join("");
      menu.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-menu-action]");
        if (!btn) return;
        const action = btn.dataset.menuAction;
        closeCardMenu(true);
        if (action === "play") host?.playMovieByPath?.(item.matchedLibraryPath, card);
        else if (action === "find-index") void host?.openMovieOnIndex?.({ id: item.tmdbId || 0, title: item.title, year: item.year || "" });
        else if (action === "move-top") void nudgeWatchlistItem(item.id, 0, true);
        else if (action === "remove") void removeWatchlistItemWithUndo(item);
      });
      menu.addEventListener("contextmenu", (event) => event.preventDefault());
      menu.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          closeCardMenu(true);
          return;
        }
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const buttons = [...menu.querySelectorAll("button")];
        const current = buttons.indexOf(document.activeElement);
        const next = event.key === "Home" ? 0
          : event.key === "End" ? buttons.length - 1
            : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      });
      document.body.appendChild(menu);
      cardMenu = menu;
      cardMenuTarget = card;
      const margin = 8;
      menu.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - menu.offsetWidth - margin))}px`;
      menu.style.top = `${Math.max(margin, Math.min(y, window.innerHeight - menu.offsetHeight - margin))}px`;
      menu.querySelector("button")?.focus({ preventScroll: true });
    };
    watchlistPage?.addEventListener("contextmenu", (event) => {
      const card = event.target.closest(".dw-poster-card[data-wl-id]");
      if (!card) return;
      event.preventDefault();
      const rect = card.getBoundingClientRect();
      openCardMenu(card, event.clientX || rect.left + 16, event.clientY || rect.top + 16);
    });
    document.addEventListener("pointerdown", (event) => {
      if (cardMenu && !cardMenu.contains(event.target)) closeCardMenu();
    }, true);
    window.addEventListener("blur", () => closeCardMenu());
    window.addEventListener("resize", () => closeCardMenu());
    document.addEventListener("scroll", (event) => {
      if (cardMenu && !cardMenu.contains(event.target)) closeCardMenu();
    }, true);

    watchlistPage?.addEventListener("keydown", (event) => {
      const card = event.target.closest(".dw-poster-card[data-wl-id]");
      if (!card || event.target !== card) return;
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        event.stopPropagation();
        const rect = card.getBoundingClientRect();
        openCardMenu(card, rect.left + 16, rect.top + 16);
        return;
      }
      // Cmd (macOS) or Ctrl (Windows) + an arrow key moves the focused card in Custom order.
      const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
      if (step && (event.metaKey || event.ctrlKey) && card.draggable) {
        event.preventDefault();
        event.stopPropagation();
        void nudgeWatchlistItem(card.dataset.wlId, step);
        return;
      }
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      const item = (watchlistData.items || []).find((entry) => entry.id === card.dataset.wlId);
      if (item) openWatchlistItem(item);
    });

    watchlistPage?.addEventListener("change", (event) => {
      if (event.target.id === "watchlistSortSelect" && VALID_SORTS.has(event.target.value)) {
        watchlistSort = event.target.value;
        try { localStorage.setItem(WATCHLIST_SORT_KEY, watchlistSort); } catch { /* Ignore */ }
        renderWatchlistPage();
      }
    });

    watchlistPage?.addEventListener("input", (event) => {
      if (event.target.id === "watchlistSearchInput") {
        watchlistSearchQuery = event.target.value;
        clearTimeout(watchlistSearchTimer);
        watchlistSearchTimer = setTimeout(() => void runWatchlistSearch(watchlistSearchQuery), 260);
      }
    });

    // Drag-and-drop reorder in Custom order. The dragged card stays in the grid as a faded placeholder
    // and moves live as the pointer crosses other cards, which slide out of the way; drop saves the
    // order and a cancelled drag slides everything back.
    let dragCard = null;
    let dragStartOrder = null;
    let dragDropped = false;
    const domOrder = () => [...watchlistPage.querySelectorAll(".dw-poster-card[data-wl-id]")].map((c) => c.dataset.wlId);

    watchlistPage?.addEventListener("dragstart", (event) => {
      const card = event.target.closest(".dw-poster-card[draggable='true']");
      if (!card) return;
      draggingWatchlistId = card.dataset.wlId || null;
      dragCard = card;
      dragStartOrder = domOrder();
      dragDropped = false;
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", draggingWatchlistId || "");
      }
      // Fade the placeholder after the browser has taken its drag image of the card.
      requestAnimationFrame(() => card.classList.add("is-dragging"));
    });
    watchlistPage?.addEventListener("dragover", (event) => {
      if (!draggingWatchlistId || !dragCard) return;
      // Anywhere on the page is a valid drop, so the order you see is the order you get.
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      const card = event.target.closest(".dw-poster-card[draggable='true']");
      // A card still sliding would otherwise swap back and forth under a resting pointer.
      if (!card || card === dragCard || card.getAnimations().length) return;
      const rect = card.getBoundingClientRect();
      const sameRow = Math.abs(rect.top - dragCard.getBoundingClientRect().top) < rect.height / 2;
      // In the same row, pass a card once the pointer crosses its middle; from another row, take its place.
      const cardIsEarlier = Boolean(dragCard.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_PRECEDING);
      const after = sameRow ? event.clientX > rect.left + rect.width / 2 : !cardIsEarlier;
      if (after ? card.nextElementSibling === dragCard : card.previousElementSibling === dragCard) return;
      const target = after ? card.nextElementSibling : card;
      flipWatchlistCards(() => card.parentElement.insertBefore(dragCard, target));
    });
    watchlistPage?.addEventListener("drop", (event) => {
      if (!draggingWatchlistId) return;
      event.preventDefault();
      dragDropped = true;
      const order = domOrder();
      if (dragStartOrder && order.join("\u0001") !== dragStartOrder.join("\u0001")) void saveWatchlistOrder(order);
    });
    watchlistPage?.addEventListener("dragend", () => {
      const cancelled = !dragDropped && dragStartOrder && domOrder().join("\u0001") !== dragStartOrder.join("\u0001");
      dragCard?.classList.remove("is-dragging");
      draggingWatchlistId = null;
      dragCard = null;
      dragStartOrder = null;
      // Esc or a drop outside the grid: slide back to the saved order.
      if (cancelled) renderWatchlistAnimated();
    });

    const feedbackDialog = el("discoverFeedbackDialog");
    el("closeDiscoverFeedbackBtn")?.addEventListener("click", () => feedbackDialog?.close());
    el("discoverFeedbackList")?.addEventListener("click", async (event) => {
      const btn = event.target.closest("[data-clear-feedback]");
      if (!btn) return;
      const tmdbId = Number(btn.dataset.clearFeedback || 0);
      if (!tmdbId) return;
      const res = await lumex.clearDiscoverFeedback(tmdbId);
      if (res?.ok) {
        await openFeedbackDialog();
        if (discoverSettings.enabled) void refreshDiscover(false);
      }
    });
    el("settingsManageFeedbackBtn")?.addEventListener("click", () => void openFeedbackDialog());
  }

  const api = {
    SVG,
    init(hostApi) {
      host = hostApi;
      bindEvents();
      if (lumex.getDiscoverSettings) {
        lumex.getDiscoverSettings().then((settings) => {
          if (settings) discoverSettings = settings;
          host?.onDiscoverSettingsChanged?.();
        }).catch(() => {});
      }
      void refreshWatchlist(true);
    },
    renderView(filterName) {
      const nextView = filterName === "discover" || filterName === "watchlist" ? filterName : null;
      const changed = activeView !== nextView;
      activeView = nextView;
      setActiveContainers(activeView);
      if (activeView === "discover") {
        renderDiscoverPage();
        if (changed || !discoverData) void refreshDiscover(false);
      } else if (activeView === "watchlist") {
        renderWatchlistPage();
        if (changed || !watchlistLoaded) void refreshWatchlist(true);
      }
      return Boolean(activeView);
    },
    isCustomView(filterName) {
      return filterName === "discover" || filterName === "watchlist";
    },
    isDiscoverEnabled() {
      return Boolean(discoverSettings.enabled);
    },
    getWatchlistCount() {
      return (watchlistData.items || []).length;
    },
    /**
     * The watchlist in your custom (watch next) order for the Home row: { path } for movies you have,
     * { discover } (a TMDB result) for ones you don't.
     */
    getWatchlistHomeEntries() {
      return [...(watchlistData.items || [])]
        .sort((a, b) => a.sortOrder - b.sortOrder || (b.addedAt || "").localeCompare(a.addedAt || ""))
        .map((item) => (item.inLibrary && item.matchedLibraryPath ? { path: item.matchedLibraryPath }
          : item.tmdbId ? { discover: discoverItemFor(item) } : null))
        .filter(Boolean);
    },
    isMovieInWatchlist(movie) {
      return Boolean(findWatchlistMatchForMovie(movie));
    },
    toggleWatchlistForLibraryMovie,
    toggleWatchlistForDiscoverItem,
    recordDiscoverFeedback,
    async loadSettingsIntoForm() {
      if (lumex.getDiscoverSettings) {
        try { discoverSettings = await lumex.getDiscoverSettings(); } catch { /* Keep cached */ }
      }
      const enabledCheck = el("discoverEnabledCheck");
      const statusText = el("discoverTmdbStatus");
      if (enabledCheck) enabledCheck.checked = Boolean(discoverSettings.enabled);
      if (statusText) {
        const hasKey = Boolean(host?.hasTmdbKey?.());
        statusText.textContent = hasKey
          ? "TMDB API key is configured."
          : "No TMDB API key configured (TMDB_API_KEY). Discover recommendations and TMDB search are unavailable until configured; Watchlist still works for library movies.";
      }
    },
    async saveSettingsFromForm() {
      if (!lumex.updateDiscoverSettings) return;
      const enabledCheck = el("discoverEnabledCheck");
      if (!enabledCheck) return;
      const prevEnabled = discoverSettings.enabled;
      const res = await lumex.updateDiscoverSettings({
        enabled: enabledCheck.checked,
      });
      if (!res?.ok || !res.settings) {
        throw new Error(res?.error || "Could not save Discover settings");
      }
      discoverSettings = res.settings;
      if (prevEnabled !== discoverSettings.enabled) {
        discoverData = null;
        host?.onDiscoverSettingsChanged?.();
        if (activeView === "discover") void refreshDiscover(false);
      }
    },
    onLibraryOrCloudChanged({ reload = false, watchlistChanged = false } = {}) {
      if (reload || watchlistChanged) {
        void refreshWatchlist(true);
        if (discoverSettings.enabled && (activeView === "discover" || discoverData)) {
          void refreshDiscover(false);
        }
      }
    },
  };

  window.LumexDiscoverWatchlist = api;
})();
