(() => {
  "use strict";

  const lumex = window.lumex;
  if (!lumex) return;

  const WATCHLIST_SORT_KEY = "lumex.watchlist.sort";
  const VALID_SORTS = new Set(["custom", "added", "title", "rating"]);
  const VALID_FILTERS = new Set(["all", "not-in-library", "in-library"]);

  const REGION_OPTIONS = [
    ["", "Auto (OS region)"],
    ["US", "United States (US)"],
    ["GB", "United Kingdom (GB)"],
    ["SE", "Sweden (SE)"],
    ["CA", "Canada (CA)"],
    ["AU", "Australia (AU)"],
    ["DE", "Germany (DE)"],
    ["FR", "France (FR)"],
    ["NO", "Norway (NO)"],
    ["DK", "Denmark (DK)"],
    ["FI", "Finland (FI)"],
    ["NL", "Netherlands (NL)"],
    ["ES", "Spain (ES)"],
    ["IT", "Italy (IT)"],
    ["JP", "Japan (JP)"],
    ["KR", "South Korea (KR)"],
    ["BR", "Brazil (BR)"],
    ["MX", "Mexico (MX)"],
    ["IN", "India (IN)"],
    ["PL", "Poland (PL)"],
    ["CH", "Switzerland (CH)"],
    ["AT", "Austria (AT)"],
    ["BE", "Belgium (BE)"],
    ["IE", "Ireland (IE)"],
    ["NZ", "New Zealand (NZ)"],
    ["SG", "Singapore (SG)"],
  ];

  const SVG = {
    compass: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
    bookmark: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
    bookmarkFill: '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
    check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
    eye: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
    thumbsUp: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>',
    close: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    play: '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    refresh: '<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>',
    arrowUp: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>',
    arrowDown: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
    trash: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    film: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="20" height="20" rx="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/></svg>',
    note: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
    plus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    shield: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  };

  let host = null;
  let activeView = null; // "discover" | "watchlist" | null
  let discoverSettings = { enabled: false, watchRegion: "", effectiveRegion: "US" };
  let discoverData = null;
  let discoverLoading = false;
  let discoverPendingSeenId = null;
  let watchlistData = { items: [], region: "US", hasTmdbKey: false };
  let watchlistLoaded = false;
  let watchlistSort = loadSavedSort();
  let watchlistFilter = "all";
  let watchlistSearchOpen = false;
  let watchlistSearchQuery = "";
  let watchlistSearchResults = [];
  let watchlistSearchSeq = 0;
  let watchlistSearchTimer = 0;
  let editingNoteId = null;
  let draggingWatchlistId = null;
  const providerCache = new Map(); // key `${tmdbId}:${region}` -> WatchProvidersResult | null
  const providerInflight = new Set();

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

  function formatAddedDate(iso) {
    if (!iso) return "";
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "";
    try {
      return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(ms));
    } catch {
      return iso.slice(0, 10);
    }
  }

  function el(id) {
    return document.getElementById(id);
  }

  function populateRegionSelect() {
    const select = el("discoverRegionSelect");
    if (!select || select.options.length > 0) return;
    select.innerHTML = REGION_OPTIONS.map(([code, label]) =>
      `<option value="${escapeHtml(code)}">${escapeHtml(label)}</option>`
    ).join("");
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

  function renderProvidersHtml(providers, compact = false) {
    if (!providers) return "";
    const groups = [
      ["Stream", providers.flatrate || []],
      ["Free", providers.free || []],
      ["Rent", providers.rent || []],
      ["Buy", providers.buy || []],
    ].filter(([, list]) => list.length > 0);
    if (!groups.length) return "";
    const maxPerGroup = compact ? 3 : 6;
    return `<div class="dw-providers" aria-label="Where to watch (${escapeHtml(providers.region)})">
      ${groups.slice(0, compact ? 2 : 4).map(([label, list]) => `
        <span class="dw-provider-group">
          <span class="dw-provider-group-label">${escapeHtml(label)}</span>
          ${list.slice(0, maxPerGroup).map((p) => {
            const logo = safeUrl(p.logoUrl);
            return `<span class="dw-provider-chip" title="${escapeHtml(`${label}: ${p.name}`)}">${
              logo ? `<img src="${escapeHtml(logo)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : ""
            }<span>${escapeHtml(p.name)}</span></span>`;
          }).join("")}
        </span>`).join("")}
    </div>`;
  }

  function scheduleWatchProvidersFetch(tmdbIds, region) {
    if (!lumex.getWatchProviders || !region) return;
    const missing = tmdbIds
      .filter((id) => Number.isSafeInteger(id) && id > 0)
      .filter((id) => {
        const key = `${id}:${region}`;
        return !providerCache.has(key) && !providerInflight.has(key);
      })
      .slice(0, 12);
    if (!missing.length) return;
    let remaining = missing.length;
    let anyLoaded = false;
    for (const tmdbId of missing) {
      const key = `${tmdbId}:${region}`;
      providerInflight.add(key);
      lumex.getWatchProviders(tmdbId, region).then((res) => {
        providerCache.set(key, res || null);
        if (res && ((res.flatrate?.length || 0) + (res.free?.length || 0) + (res.rent?.length || 0) + (res.buy?.length || 0) > 0)) {
          anyLoaded = true;
        }
      }).catch(() => {
        providerCache.set(key, null);
      }).finally(() => {
        providerInflight.delete(key);
        remaining -= 1;
        if (remaining === 0 && anyLoaded) {
          if (activeView === "discover") renderDiscoverPage();
          else if (activeView === "watchlist") renderWatchlistPage();
        }
      });
    }
  }

  function getCachedProviders(tmdbId, region, fallback = null) {
    if (!tmdbId || !region) return fallback;
    const key = `${tmdbId}:${region}`;
    if (providerCache.has(key)) return providerCache.get(key);
    if (fallback) {
      providerCache.set(key, fallback);
      return fallback;
    }
    return null;
  }

  async function refreshWatchlist(silent = false) {
    if (!lumex.getWatchlist) return;
    try {
      const res = await lumex.getWatchlist();
      if (res && Array.isArray(res.items)) {
        watchlistData = res;
        watchlistLoaded = true;
        for (const item of res.items) {
          if (item.tmdbId && item.watchProviders) {
            providerCache.set(`${item.tmdbId}:${res.region}`, item.watchProviders);
          }
        }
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
      if (discoverData?.suggestions) {
        for (const s of discoverData.suggestions) {
          if (s.watchProviders) {
            providerCache.set(`${s.tmdbId}:${discoverData.region}`, s.watchProviders);
          }
        }
      }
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
    discoverPendingSeenId = null;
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
      // Recompute rankings in background if positive/negative taste changed.
      if (discoverSettings.enabled) void refreshDiscover(false);
    } catch (err) {
      host?.showToast?.(err?.message || "Could not save feedback", "err");
    }
  }

  function renderDiscoverPage() {
    const page = el("discoverPage");
    if (!page) return;
    const region = discoverData?.region || discoverSettings.effectiveRegion || "US";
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
    const watchlistIds = new Set((watchlistData.items || []).map((i) => i.tmdbId).filter(Boolean));
    const subtitleParts = [];
    if (discoverLoading && !suggestions.length) subtitleParts.push("Finding recommendations…");
    else if (discoverData?.seedsUsed) subtitleParts.push(`Based on ${discoverData.seedsUsed} movie${discoverData.seedsUsed === 1 ? "" : "s"} in your taste profile`);
    else subtitleParts.push("Suggestions for movies not in your library");
    subtitleParts.push(`Region: ${region}`);
    if (discoverData?.offline) subtitleParts.push("Offline · showing cached data");
    else if (discoverData?.rateLimited) subtitleParts.push("TMDB rate limit reached · showing cached data");

    const noticeHtml = discoverData?.error
      ? `<div class="dw-notice" data-tone="warn"><span>${escapeHtml(discoverData.error)}</span></div>`
      : "";

    let bodyHtml = "";
    if (discoverLoading && !suggestions.length) {
      bodyHtml = `<div class="dw-panel"><p>Loading suggestions from cached TMDB recommendations…</p></div>`;
    } else if (!suggestions.length) {
      bodyHtml = `
        <div class="dw-panel">
          <h3>No suggestions yet</h3>
          <p>${!hasKey
            ? "No TMDB API key is configured. Set TMDB_API_KEY to fetch recommendations, or browse cached results once available."
            : "Favorite or finish watching a few movies in your library—or mark movies you've seen via search—to build your local taste profile."}</p>
          <div class="dw-panel-actions">
            <button class="btn" type="button" data-dw-action="refresh-discover">Refresh</button>
            <button class="btn" type="button" data-dw-action="manage-feedback">Hidden &amp; seen</button>
          </div>
        </div>`;
    } else {
      scheduleWatchProvidersFetch(suggestions.slice(0, 12).map((s) => s.tmdbId), region);
      let anyProviders = false;
      const cardsHtml = suggestions.map((s) => {
        const poster = safeUrl(s.posterUrl);
        const inWatchlist = watchlistIds.has(s.tmdbId);
        const providers = getCachedProviders(s.tmdbId, region, s.watchProviders);
        const providersHtml = renderProvidersHtml(providers, true);
        if (providersHtml) anyProviders = true;
        const askingSeen = discoverPendingSeenId === s.tmdbId;
        const metaBits = [
          s.year,
          s.voteAverage ? `<span class="dw-rating-pill" title="TMDB average rating (${s.voteCount} votes)">★ ${s.voteAverage.toFixed(1)}</span>` : "",
          s.genres?.slice(0, 3).join(" · "),
        ].filter(Boolean).join(" · ");

        return `
          <article class="discover-suggestion-card" data-tmdb-id="${s.tmdbId}">
            <button class="dw-poster-btn" type="button" data-dw-action="open-suggestion" data-tmdb-id="${s.tmdbId}" aria-label="${escapeHtml(`Open ${s.title}`)}">
              ${poster
                ? `<img src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
                : SVG.film}
            </button>
            <div class="dw-card-body">
              <div class="dw-card-title-row">
                <button class="dw-title-btn" type="button" data-dw-action="open-suggestion" data-tmdb-id="${s.tmdbId}">${escapeHtml(s.title)}</button>
              </div>
              <div class="dw-meta-line">${metaBits}</div>
              ${s.explanation ? `<p class="dw-reason">${escapeHtml(s.explanation)}</p>` : ""}
              ${s.overview ? `<p class="dw-overview">${escapeHtml(s.overview)}</p>` : ""}
              ${providersHtml}
              <div class="dw-card-actions">
                <button class="dw-action-btn ${inWatchlist ? "is-active" : "is-primary"}" type="button" data-dw-action="toggle-watchlist" data-tmdb-id="${s.tmdbId}" aria-pressed="${inWatchlist}">
                  ${inWatchlist ? SVG.bookmarkFill : SVG.bookmark}
                  <span>${inWatchlist ? "In Watchlist" : "Watchlist"}</span>
                </button>
                ${askingSeen ? `
                  <span class="dw-seen-choice" role="group" aria-label="Did you like it?">
                    <button class="dw-action-btn is-active" type="button" data-dw-action="seen-liked" data-tmdb-id="${s.tmdbId}">${SVG.thumbsUp}<span>Liked it</span></button>
                    <button class="dw-action-btn" type="button" data-dw-action="seen-neutral" data-tmdb-id="${s.tmdbId}"><span>Just seen</span></button>
                    <button class="dw-icon-btn" type="button" data-dw-action="seen-cancel" aria-label="Cancel">${SVG.close}</button>
                  </span>
                ` : `
                  <button class="dw-action-btn" type="button" data-dw-action="seen-prompt" data-tmdb-id="${s.tmdbId}">${SVG.eye}<span>Seen it</span></button>
                `}
                <button class="dw-action-btn is-danger" type="button" data-dw-action="dismiss" data-tmdb-id="${s.tmdbId}" title="Not interested — hide and use as negative taste signal">${SVG.close}<span>Not interested</span></button>
              </div>
            </div>
          </article>`;
      }).join("");

      bodyHtml = `
        <div class="discover-suggestions-grid">${cardsHtml}</div>
        ${anyProviders ? `<div class="dw-attribution"><span>Streaming availability powered by JustWatch</span><span>Region: ${escapeHtml(region)}</span></div>` : ""}`;
    }

    page.innerHTML = `
      <div class="dw-head">
        <div class="dw-head-text">
          <h2>Discover</h2>
          <p>${escapeHtml(subtitleParts.join(" · "))}</p>
        </div>
        <div class="dw-head-actions">
          <button class="btn btn-ghost" type="button" data-dw-action="refresh-discover"${discoverLoading ? " disabled" : ""}>${SVG.refresh}<span>${discoverLoading ? "Refreshing…" : "Refresh"}</span></button>
          <button class="btn" type="button" data-dw-action="manage-feedback">Hidden &amp; seen</button>
          <button class="btn" type="button" data-dw-action="open-discover-settings">Settings</button>
        </div>
      </div>
      ${noticeHtml}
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
    const region = watchlistData.region || discoverSettings.effectiveRegion || "US";
    const items = sortedAndFilteredWatchlist();
    const canReorder = watchlistSort === "custom" && watchlistFilter === "all";

    if (items.length) {
      scheduleWatchProvidersFetch(items.slice(0, 12).map((i) => i.tmdbId).filter(Boolean), region);
    }

    let anyProviders = false;
    const listHtml = !total
      ? `
        <div class="dw-panel">
          <div class="dw-panel-icon">${SVG.bookmark}</div>
          <h3>Your watchlist is empty</h3>
          <p>Keep track of movies you want to watch—whether they are already in your library or not yet added. Watchlist works with or without Discover enabled.</p>
          <div class="dw-panel-actions">
            <button class="btn btn-primary" type="button" data-wl-action="toggle-search">${SVG.plus}<span>Add from TMDB</span></button>
          </div>
        </div>`
      : !items.length
        ? `<div class="dw-panel"><p>No watchlist movies match this filter.</p></div>`
        : `<div class="watchlist-list">
            ${items.map((item, idx) => {
              const poster = safeUrl(item.posterUrl);
              const providers = item.tmdbId ? getCachedProviders(item.tmdbId, region, item.watchProviders) : null;
              const providersHtml = renderProvidersHtml(providers, false);
              if (providersHtml) anyProviders = true;
              const isEditing = editingNoteId === item.id;
              const metaParts = [
                item.year,
                item.rating ? `<span class="dw-rating-pill">★ ${item.rating.toFixed(1)}</span>` : "",
                item.addedAt ? `Added ${formatAddedDate(item.addedAt)}` : "",
              ].filter(Boolean).join(" · ");
              return `
                <article class="watchlist-row" data-wl-id="${escapeHtml(item.id)}"${canReorder ? ' draggable="true"' : ""}>
                  <button class="dw-poster-btn watchlist-row-poster" type="button" data-wl-action="open" data-wl-id="${escapeHtml(item.id)}" aria-label="${escapeHtml(`Open ${item.title}`)}">
                    ${poster
                      ? `<img src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
                      : SVG.film}
                  </button>
                  <div class="dw-card-body">
                    <div class="dw-card-title-row">
                      <button class="dw-title-btn" type="button" data-wl-action="open" data-wl-id="${escapeHtml(item.id)}">${escapeHtml(item.title)}</button>
                      ${item.inLibrary ? `<span class="dw-library-badge">${SVG.check}<span>In your library</span></span>` : ""}
                    </div>
                    <div class="dw-meta-line">${metaParts}</div>
                    ${isEditing ? `
                      <form class="watchlist-note-form" data-wl-note-form="${escapeHtml(item.id)}">
                        <input class="watchlist-note-input" type="text" maxlength="500" value="${escapeHtml(item.note || "")}" placeholder="Optional note (e.g. Watch with friends)" aria-label="Watchlist note" />
                        <button class="dw-action-btn is-primary" type="submit">Save</button>
                        <button class="dw-action-btn" type="button" data-wl-action="cancel-note">Cancel</button>
                      </form>
                    ` : `
                      <div class="watchlist-note-row">
                        ${item.note ? `<span class="watchlist-note-text">${escapeHtml(item.note)}</span>` : ""}
                        <button class="dw-action-btn" type="button" data-wl-action="edit-note" data-wl-id="${escapeHtml(item.id)}">${SVG.note}<span>${item.note ? "Edit note" : "Add note"}</span></button>
                      </div>
                    `}
                    ${providersHtml}
                  </div>
                  <div class="watchlist-row-controls">
                    <div class="dw-card-actions" style="margin-top:0; padding-top:0;">
                      ${item.inLibrary && item.matchedLibraryPath
                        ? `<button class="dw-action-btn is-primary" type="button" data-wl-action="play" data-wl-path="${escapeHtml(item.matchedLibraryPath)}">${SVG.play}<span>Play</span></button>`
                        : ""}
                      <button class="dw-icon-btn is-danger" type="button" data-wl-action="remove" data-wl-id="${escapeHtml(item.id)}" aria-label="${escapeHtml(`Remove ${item.title} from watchlist`)}" title="Remove from watchlist">${SVG.trash}</button>
                    </div>
                    ${canReorder ? `
                      <div class="watchlist-reorder-group" role="group" aria-label="Reorder">
                        <button class="dw-icon-btn" type="button" data-wl-action="move-up" data-wl-id="${escapeHtml(item.id)}" aria-label="Move up" title="Move up"${idx === 0 ? " disabled" : ""}>${SVG.arrowUp}</button>
                        <button class="dw-icon-btn" type="button" data-wl-action="move-down" data-wl-id="${escapeHtml(item.id)}" aria-label="Move down" title="Move down"${idx === items.length - 1 ? " disabled" : ""}>${SVG.arrowDown}</button>
                      </div>` : ""}
                  </div>
                </article>`;
            }).join("")}
          </div>
          ${anyProviders ? `<div class="dw-attribution"><span>Streaming availability powered by JustWatch</span><span>Region: ${escapeHtml(region)}</span></div>` : ""}`;

    const focusedSearch = document.activeElement?.id === "watchlistSearchInput";
    const selectionStart = focusedSearch ? document.activeElement.selectionStart : null;

    page.innerHTML = `
      <div class="dw-head">
        <div class="dw-head-text">
          <h2>Watchlist</h2>
          <p>${total === 0 ? "Movies you want to watch." : `${total} movie${total === 1 ? "" : "s"}${inLibCount ? ` · ${inLibCount} in your library` : ""}`}</p>
        </div>
        <div class="dw-head-actions">
          <button class="btn btn-primary" type="button" data-wl-action="toggle-search">${SVG.plus}<span>Add movie</span></button>
        </div>
      </div>
      ${renderWatchlistSearchHtml()}
      ${total > 0 ? `
        <div class="watchlist-toolbar">
          <div class="watchlist-filters" role="group" aria-label="Filter watchlist">
            <button class="watchlist-filter-btn" type="button" data-wl-filter="all" aria-pressed="${watchlistFilter === "all"}">All (${total})</button>
            <button class="watchlist-filter-btn" type="button" data-wl-filter="not-in-library" aria-pressed="${watchlistFilter === "not-in-library"}">Not in library (${total - inLibCount})</button>
            <button class="watchlist-filter-btn" type="button" data-wl-filter="in-library" aria-pressed="${watchlistFilter === "in-library"}">In library (${inLibCount})</button>
          </div>
          <label class="watchlist-sort-wrap">
            <span>Sort</span>
            <select id="watchlistSortSelect" class="watchlist-sort-select" aria-label="Sort watchlist">
              <option value="custom"${watchlistSort === "custom" ? " selected" : ""}>Custom order</option>
              <option value="added"${watchlistSort === "added" ? " selected" : ""}>Date added</option>
              <option value="title"${watchlistSort === "title" ? " selected" : ""}>Title</option>
              <option value="rating"${watchlistSort === "rating" ? " selected" : ""}>Rating</option>
            </select>
          </label>
        </div>` : ""}
      ${listHtml}`;

    if (focusedSearch) {
      const input = el("watchlistSearchInput");
      if (input) {
        input.focus({ preventScroll: true });
        if (typeof selectionStart === "number") input.setSelectionRange(selectionStart, selectionStart);
      }
    }
    if (editingNoteId) {
      page.querySelector(".watchlist-note-input")?.focus({ preventScroll: true });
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

  async function moveWatchlistItem(id, delta) {
    const items = [...(watchlistData.items || [])].sort((a, b) => a.sortOrder - b.sortOrder);
    const idx = items.findIndex((i) => i.id === id);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= items.length) return;
    const [moved] = items.splice(idx, 1);
    items.splice(target, 0, moved);
    const res = await lumex.reorderWatchlist(items.map((i) => i.id));
    if (res?.ok) {
      watchlistData = res;
      if (activeView === "watchlist") renderWatchlistPage();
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
    const res = await lumex.reorderWatchlist(items.map((i) => i.id));
    if (res?.ok) {
      watchlistData = res;
      if (activeView === "watchlist") renderWatchlistPage();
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
      if (!btn) return;
      const action = btn.dataset.dwAction;
      const tmdbId = Number(btn.dataset.tmdbId || 0);
      const suggestion = (discoverData?.suggestions || []).find((s) => s.tmdbId === tmdbId);

      if (action === "enable-discover") {
        const res = await lumex.updateDiscoverSettings({ enabled: true });
        if (res?.ok && res.settings) {
          discoverSettings = res.settings;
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
      if (action === "refresh-discover") {
        void refreshDiscover(true);
        return;
      }
      if (action === "manage-feedback") {
        void openFeedbackDialog();
        return;
      }
      if (action === "open-suggestion" && suggestion) {
        host?.openDiscoverMoviePage?.({
          id: suggestion.tmdbId,
          title: suggestion.title,
          originalTitle: suggestion.originalTitle,
          year: suggestion.year,
          posterUrl: suggestion.posterUrl,
          voteAverage: suggestion.voteAverage,
          wellKnown: true,
        });
        return;
      }
      if (action === "toggle-watchlist" && suggestion) {
        void toggleWatchlistForDiscoverItem(suggestion);
        return;
      }
      if (action === "seen-prompt" && suggestion) {
        discoverPendingSeenId = suggestion.tmdbId;
        renderDiscoverPage();
        return;
      }
      if (action === "seen-cancel") {
        discoverPendingSeenId = null;
        renderDiscoverPage();
        return;
      }
      if (action === "seen-liked" && suggestion) {
        void recordDiscoverFeedback(suggestion, "seen", true);
        return;
      }
      if (action === "seen-neutral" && suggestion) {
        void recordDiscoverFeedback(suggestion, "seen", false);
        return;
      }
      if (action === "dismiss" && suggestion) {
        void recordDiscoverFeedback(suggestion, "dismissed", false);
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
      if (!btn) return;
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
      if (action === "open" && item) {
        if (item.inLibrary && item.matchedLibraryPath) {
          host?.openLibraryMovieByPath?.(item.matchedLibraryPath);
        } else if (item.tmdbId) {
          host?.openDiscoverMoviePage?.({
            id: item.tmdbId,
            title: item.title,
            originalTitle: item.originalTitle || "",
            year: item.year || "",
            posterUrl: item.posterUrl || "",
            voteAverage: item.rating ?? undefined,
            wellKnown: true,
          });
        }
        return;
      }
      if (action === "remove" && item) {
        void removeWatchlistItemWithUndo(item);
        return;
      }
      if (action === "edit-note" && item) {
        editingNoteId = item.id;
        renderWatchlistPage();
        return;
      }
      if (action === "cancel-note") {
        editingNoteId = null;
        renderWatchlistPage();
        return;
      }
      if (action === "move-up" && item) {
        void moveWatchlistItem(item.id, -1);
        return;
      }
      if (action === "move-down" && item) {
        void moveWatchlistItem(item.id, 1);
      }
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

    watchlistPage?.addEventListener("submit", async (event) => {
      const form = event.target.closest("[data-wl-note-form]");
      if (!form) return;
      event.preventDefault();
      const id = form.dataset.wlNoteForm;
      const input = form.querySelector(".watchlist-note-input");
      const note = input ? input.value : "";
      const res = await lumex.updateWatchlistNote(id, note);
      if (res?.ok) {
        watchlistData = res;
        editingNoteId = null;
        renderWatchlistPage();
      } else {
        host?.showToast?.(res?.error || "Could not save note", "err");
      }
    });

    // Drag-and-drop reorder when in Custom order
    watchlistPage?.addEventListener("dragstart", (event) => {
      const row = event.target.closest(".watchlist-row[draggable='true']");
      if (!row) return;
      draggingWatchlistId = row.dataset.wlId || null;
      row.classList.add("is-dragging");
      event.dataTransfer?.setData("text/plain", draggingWatchlistId || "");
    });
    watchlistPage?.addEventListener("dragover", (event) => {
      if (!draggingWatchlistId) return;
      const row = event.target.closest(".watchlist-row[draggable='true']");
      if (!row || row.dataset.wlId === draggingWatchlistId) return;
      event.preventDefault();
      row.classList.add("is-drag-over");
    });
    watchlistPage?.addEventListener("dragleave", (event) => {
      event.target.closest?.(".watchlist-row")?.classList.remove("is-drag-over");
    });
    watchlistPage?.addEventListener("drop", (event) => {
      if (!draggingWatchlistId) return;
      const row = event.target.closest(".watchlist-row[draggable='true']");
      if (!row) return;
      event.preventDefault();
      const targetId = row.dataset.wlId;
      const sourceId = draggingWatchlistId;
      draggingWatchlistId = null;
      watchlistPage.querySelectorAll(".is-dragging, .is-drag-over").forEach((n) => n.classList.remove("is-dragging", "is-drag-over"));
      if (sourceId && targetId) void moveWatchlistItemTo(sourceId, targetId);
    });
    watchlistPage?.addEventListener("dragend", () => {
      draggingWatchlistId = null;
      watchlistPage.querySelectorAll(".is-dragging, .is-drag-over").forEach((n) => n.classList.remove("is-dragging", "is-drag-over"));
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

  /** Renders legal Where-to-watch providers inside the movie page for a browsed/TMDB movie. */
  function mountMoviePageProviders(tmdbId, container) {
    if (!container || !tmdbId || !lumex.getWatchProviders) return;
    const region = discoverSettings.effectiveRegion || watchlistData.region || "US";
    const key = `${tmdbId}:${region}`;
    const draw = (providers) => {
      if (!container.isConnected) return;
      const body = renderProvidersHtml(providers, false);
      if (!body) {
        container.hidden = true;
        container.innerHTML = "";
        return;
      }
      const link = safeUrl(providers?.link);
      container.hidden = false;
      container.innerHTML = `
        <div class="movie-page-providers-head">
          <strong>Where to watch (${escapeHtml(providers.region)})</strong>
          <span>${link ? `<a class="link-btn" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">JustWatch</a>` : "Powered by JustWatch"}</span>
        </div>
        ${body}`;
    };
    if (providerCache.has(key)) {
      draw(providerCache.get(key));
      return;
    }
    lumex.getWatchProviders(tmdbId, region).then((res) => {
      providerCache.set(key, res || null);
      draw(res || null);
    }).catch(() => {});
  }

  const api = {
    SVG,
    init(hostApi) {
      host = hostApi;
      populateRegionSelect();
      bindEvents();
      if (lumex.getDiscoverSettings) {
        lumex.getDiscoverSettings().then((settings) => {
          if (settings) discoverSettings = settings;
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
    getWatchlistCount() {
      return (watchlistData.items || []).length;
    },
    isMovieInWatchlist(movie) {
      return Boolean(findWatchlistMatchForMovie(movie));
    },
    toggleWatchlistForLibraryMovie,
    toggleWatchlistForDiscoverItem,
    recordDiscoverFeedback,
    mountMoviePageProviders,
    async loadSettingsIntoForm() {
      populateRegionSelect();
      if (lumex.getDiscoverSettings) {
        try { discoverSettings = await lumex.getDiscoverSettings(); } catch { /* Keep cached */ }
      }
      const enabledCheck = el("discoverEnabledCheck");
      const regionSelect = el("discoverRegionSelect");
      const regionHint = el("discoverRegionHint");
      const statusText = el("discoverTmdbStatus");
      if (enabledCheck) enabledCheck.checked = Boolean(discoverSettings.enabled);
      if (regionSelect) regionSelect.value = discoverSettings.watchRegion || "";
      if (regionHint) {
        regionHint.textContent = `Used for legal streaming, rent, and buy availability (powered by JustWatch). Current effective region: ${discoverSettings.effectiveRegion || "US"}.`;
      }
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
      const regionSelect = el("discoverRegionSelect");
      if (!enabledCheck || !regionSelect) return;
      const prevRegion = discoverSettings.effectiveRegion;
      const prevEnabled = discoverSettings.enabled;
      const res = await lumex.updateDiscoverSettings({
        enabled: enabledCheck.checked,
        watchRegion: regionSelect.value || "",
      });
      if (!res?.ok || !res.settings) {
        throw new Error(res?.error || "Could not save Discover settings");
      }
      discoverSettings = res.settings;
      if (prevRegion !== discoverSettings.effectiveRegion) {
        providerCache.clear();
        void refreshWatchlist(true);
      }
      if (prevEnabled !== discoverSettings.enabled || prevRegion !== discoverSettings.effectiveRegion) {
        discoverData = null;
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
