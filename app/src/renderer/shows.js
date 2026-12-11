/*
 * TV shows in the library: grouping episode files into shows and seasons, the TV Shows
 * view, the show page, show-level Continue Watching, Up Next, and the movie/episode editor.
 *
 * A classic script loaded before app.js. app.js is a closure, so it hands this module its
 * state and helpers explicitly: window.createLumexShows(app) with getters over its locals.
 * Episode identity comes from the main process (file.episode): a manual classification
 * when the user set one, otherwise detection from the file name and folders.
 */
window.createLumexShows = (app) => {
  const SHOW_FILTER = "shows";
  const SHOW_PAGE_PREFIX = "show:";

  const TV_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="20" height="14" x="2" y="6" rx="2"/><path d="m8 2 4 4 4-4"/></svg>`;
  const WATCHED_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
  const UNWATCHED_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="8"/></svg>`;
  const PLAY_ICON = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>`;

  const pad = (n) => String(n).padStart(2, "0");

  function episodeCode(ep) {
    if (!ep) return "";
    if (ep.airDate) return ep.airDate;
    return `S${pad(ep.season)}E${pad(ep.episode)}${ep.episodeEnd ? `–E${pad(ep.episodeEnd)}` : ""}`;
  }

  /** "Show – S01E02 – Title": the display title episodes use in search results, history and Continue Watching. */
  function episodeDisplayTitle(ep) {
    return [ep.show, episodeCode(ep), ep.episodeTitle].filter(Boolean).join(" – ");
  }

  function seasonLabel(season, daily = false) {
    if (season === 0) return "Specials";
    return daily ? String(season) : `Season ${season}`;
  }

  /** Regular seasons in order, specials last. */
  function compareEpisodes(a, b) {
    const sa = a.episode.season === 0 ? Infinity : a.episode.season;
    const sb = b.episode.season === 0 ? Infinity : b.episode.season;
    return sa - sb || a.episode.episode - b.episode.episode
      || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  }

  const isEpisode = (m) => Boolean(m && m.isVideo !== false && m.episode && typeof m.episode === "object");
  const baseKey = (key) => String(key || "").split("|")[0];

  let showsCache = { source: null, version: "", shows: new Map() };

  /**
   * Groups non-archived episodes into shows. A key without a year joins the one show that
   * has the same name and a year, so "Doctor.Who.S01E01" and "Doctor Who (2005)/…" match.
   */
  function buildShows(movies = app.allMovies) {
    const version = movies.length + ":" + movies.reduce((acc, m) => acc + (isEpisode(m) && !m.archived ? 1 : 0), 0);
    if (showsCache.source === movies && showsCache.version === version && showsCache.fresh) return showsCache.shows;
    const episodes = movies.filter((m) => isEpisode(m) && !m.archived);
    const yeared = new Map();
    for (const m of episodes) {
      const key = m.episode.showKey;
      if (key.includes("|")) {
        const list = yeared.get(baseKey(key)) || new Set();
        list.add(key);
        yeared.set(baseKey(key), list);
      }
    }
    const shows = new Map();
    for (const m of episodes) {
      let key = m.episode.showKey;
      if (!key.includes("|") && yeared.get(key)?.size === 1) key = [...yeared.get(key)][0];
      let show = shows.get(key);
      if (!show) {
        show = { key, title: "", year: "", names: new Map(), episodes: [], poster: "", posterPending: false };
        shows.set(key, show);
      }
      show.episodes.push(m);
      const weight = m.episode.source === "manual" ? 1000 : 1;
      show.names.set(m.episode.show, (show.names.get(m.episode.show) || 0) + weight);
      if (m.episode.showYear && !show.year) show.year = m.episode.showYear;
    }
    for (const show of shows.values()) {
      show.title = [...show.names.entries()].sort((a, b) => b[1] - a[1])[0][0];
      show.episodes.sort(compareEpisodes);
      const withPoster = show.episodes.find((m) => app.safeImageUrl(m.poster));
      show.poster = withPoster ? app.safeImageUrl(withPoster.poster) : "";
      show.posterPending = !show.poster && show.episodes.some((m) => m.posterPending);
      show.seasons = [...new Set(show.episodes.map((m) => m.episode.season))]
        .sort((a, b) => (a === 0 ? Infinity : a) - (b === 0 ? Infinity : b));
      show.daily = show.episodes.every((m) => m.episode.airDate);
      show.watchedCount = show.episodes.filter((m) => m.progress?.watched).length;
      show.lastPlayedAt = show.episodes.reduce((acc, m) => ((m.progress?.lastPlayedAt || "") > acc ? m.progress.lastPlayedAt : acc), "");
      show.newestAt = show.episodes.reduce((acc, m) => ((m.modTime || "") > acc ? m.modTime : acc), "");
      show.favorite = show.episodes.some((m) => m.favorite);
    }
    showsCache = { source: movies, version, shows, fresh: true };
    return shows;
  }

  /** Grouping must follow progress and override edits that mutate movies in place. */
  function invalidate() { showsCache.fresh = false; }

  function showForMovie(m) {
    if (!isEpisode(m)) return null;
    for (const show of buildShows().values()) if (show.episodes.includes(m)) return show;
    return null;
  }

  /**
   * The episode to offer next: an episode with a saved resume point (the most recently played),
   * else the first unwatched episode after the last one played, else the first unwatched one.
   * Specials are only offered when nothing else is left. Null when everything is watched.
   */
  function nextEpisode(show) {
    const inProgress = show.episodes
      .filter((m) => app.hasResumeTimestamp(m))
      .sort((a, b) => (b.progress?.lastPlayedAt || "").localeCompare(a.progress?.lastPlayedAt || ""));
    if (inProgress.length) return { movie: inProgress[0], resume: true };
    const regular = show.episodes.filter((m) => m.episode.season !== 0);
    const order = regular.length ? regular : show.episodes;
    let lastIdx = -1;
    let lastAt = "";
    order.forEach((m, i) => {
      const at = m.progress?.lastPlayedAt || "";
      if (at && at >= lastAt) { lastAt = at; lastIdx = i; }
    });
    const after = order.slice(lastIdx + 1).find((m) => !m.progress?.watched);
    const next = after || order.find((m) => !m.progress?.watched)
      || (order !== show.episodes ? show.episodes.find((m) => !m.progress?.watched) : null);
    return next ? { movie: next, resume: false } : null;
  }

  /**
   * Continue Watching with one entry per show: its resumable episode, or the next episode after one
   * that was finished. Movies keep their own entries. Each item gets `_continueAt` for ordering.
   */
  function continueWatching(movies) {
    const out = movies.filter((m) => !isEpisode(m) && app.hasResumeTimestamp(m));
    for (const m of out) m._continueAt = m.progress?.lastPlayedAt || "";
    for (const show of buildShows().values()) {
      if (!show.lastPlayedAt) continue;
      const next = nextEpisode(show);
      if (!next || next.movie.archived) continue;
      next.movie._continueAt = next.resume ? (next.movie.progress?.lastPlayedAt || show.lastPlayedAt) : show.lastPlayedAt;
      next.movie._upNext = !next.resume;
      out.push(next.movie);
    }
    return out;
  }

  /** Movie lists leave episodes out; they live in TV Shows. Folders, search, history and Archived still list files. */
  function listsEpisode(filter, folder, hasSearch) {
    return Boolean(folder) || hasSearch || ["archived", "history", "continue", "local", "cloud"].includes(filter);
  }

  function isShowView(filter) {
    return filter === SHOW_FILTER || String(filter || "").startsWith(SHOW_PAGE_PREFIX);
  }

  function openShow(key) {
    app.navigateToView(null, SHOW_PAGE_PREFIX + key);
  }

  /* ---------- Sidebar and Home ---------- */

  function sidebarItemHtml() {
    const count = buildShows().size;
    if (!count && !isShowView(app.activeFilter)) return "";
    const active = !app.activeFolder && isShowView(app.activeFilter);
    return `
      <button class="sidebar-item ${active ? "active" : ""}" type="button" data-sidebar-filter="${SHOW_FILTER}" aria-pressed="${active}" title="TV shows in your library">
        ${TV_ICON}
        <span class="sidebar-item-label">TV Shows</span>
        <span class="chip-count">${count}</span>
      </button>`;
  }

  function sortedShows(sortBy = app.$("sortSelect")?.value) {
    const shows = [...buildShows().values()];
    if (sortBy === "recent") return shows.sort((a, b) => b.newestAt.localeCompare(a.newestAt));
    if (sortBy === "watched") return shows.sort((a, b) => b.lastPlayedAt.localeCompare(a.lastPlayedAt) || a.title.localeCompare(b.title));
    return shows.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }));
  }

  function showCardHtml(show) {
    const unwatched = show.episodes.length - show.watchedCount;
    const label = `${show.title}${show.year ? ` (${show.year})` : ""}, ${show.episodes.length} ${show.episodes.length === 1 ? "episode" : "episodes"}${unwatched ? `, ${unwatched} unwatched` : ", all watched"}`;
    const poster = show.poster;
    const art = poster
      ? `<img class="poster-img${app.imageLoadedClass(poster)}" src="${app.escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
         <div class="poster-fallback" style="display:none;">${TV_ICON}<span class="poster-fallback-title">${app.escapeHtml(show.title)}</span></div>`
      : show.posterPending ? "" : `<div class="poster-fallback">${TV_ICON}<span class="poster-fallback-title">${app.escapeHtml(show.title)}</span></div>`;
    const progress = show.episodes.length ? show.watchedCount / show.episodes.length : 0;
    return `
      <button class="movie-card show-card" type="button" data-show-key="${app.escapeHtml(show.key)}" aria-label="${app.escapeHtml(label)}">
        <div class="card-poster${!poster && show.posterPending ? " is-loading" : ""}${progress > 0 && progress < 1 ? " has-progress" : ""}">
          ${art}
          <div class="card-badges"><span class="card-pill">${unwatched ? `${unwatched} new` : "Watched"}</span></div>
          ${progress > 0 && progress < 1 ? `<div class="card-poster-progress" aria-hidden="true"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        </div>
      </button>`;
  }

  /** The TV Shows shelf on Home: show posters, most recently watched first. */
  function homeRowHtml() {
    const shows = sortedShows("watched");
    if (!shows.length) return "";
    return `
      <section class="home-row" data-home-row="shows" aria-labelledby="homeRowTitle-shows">
        <div class="home-section-head">
          <h2 class="home-row-title" id="homeRowTitle-shows">TV Shows</h2>
          <div class="home-row-nav" hidden>
            <button class="home-row-scroll-btn" type="button" data-row-scroll="prev" aria-label="Scroll TV Shows left" title="Scroll left">${app.ICONS.chevronLeft}</button>
            <button class="home-row-scroll-btn" type="button" data-row-scroll="next" aria-label="Scroll TV Shows right" title="Scroll right">${app.ICONS.chevronRight}</button>
          </div>
        </div>
        <div class="home-row-strip is-shows">${shows.map(showCardHtml).join("")}</div>
      </section>`;
  }

  /** Extra line on a landscape Continue Watching card for an episode. */
  function landscapeMetaHtml(m) {
    if (!isEpisode(m)) return "";
    const label = [m._upNext ? "Up next" : "", episodeCode(m.episode), m.episode.episodeTitle].filter(Boolean).join(" · ");
    return `<div class="card-art-row"><span class="card-art-meta">${app.escapeHtml(label)}</span></div>`;
  }

  /* ---------- Views rendered into #movieList ---------- */

  const pageState = { key: "", season: null, descriptions: new Map() };

  function render(list) {
    list.classList.remove("is-home", "is-continue-page");
    if (app.activeFilter === SHOW_FILTER) return renderShowsGrid(list);
    return renderShowPage(list, app.activeFilter.slice(SHOW_PAGE_PREFIX.length));
  }

  function renderShowsGrid(list) {
    list.classList.remove("is-show-page");
    window._renderedMovies = [];
    const q = app.$("searchInput").value.trim().toLowerCase();
    const shows = sortedShows().filter((show) => !q || q.split(/\s+/).every((tok) =>
      `${show.title} ${show.year} ${show.episodes.map((m) => m.searchText || "").join(" ")}`.toLowerCase().includes(tok)));
    app.updateStatsBar(shows.length);
    if (!shows.length) {
      list.innerHTML = `<div class="empty"><div class="empty-icon">${TV_ICON}</div><strong>No TV shows yet</strong>
        <span>Episodes named like Show.S01E02 or kept in Show/Season 1 folders appear here. You can also mark any file as an episode from its menu.</span></div>`;
      return;
    }
    list.innerHTML = shows.map(showCardHtml).join("");
  }

  function describe(show) {
    const cached = pageState.descriptions.get(show.key);
    if (cached) return cached;
    const entry = { status: "pending", description: null };
    pageState.descriptions.set(show.key, entry);
    Promise.resolve(app.lumex.getShowDescription?.(show.title, show.year))
      .catch(() => null)
      .then((description) => {
        entry.status = "ready";
        entry.description = description || null;
        if (app.activeFilter === SHOW_PAGE_PREFIX + show.key && !app.moviePage) app.renderMovies();
      });
    return entry;
  }

  function episodeRowHtml(m, idx) {
    const ep = m.episode;
    const resume = app.resumePosition(m.progress);
    const total = Number(m.meta?.duration) || Number(m.progress?.durationSec) || 0;
    const progress = resume && total > resume ? resume / total : 0;
    const watched = Boolean(m.progress?.watched);
    const number = ep.airDate ? ep.airDate.slice(5) : (ep.episodeEnd ? `${ep.episode}–${ep.episodeEnd}` : String(ep.episode));
    const title = m.override?.title?.trim() || ep.episodeTitle || (ep.airDate ? ep.airDate : `Episode ${ep.episode}${ep.episodeEnd ? `–${ep.episodeEnd}` : ""}`);
    const details = [episodeCode(ep), total ? app.formatDuration(total) : "", progress ? `${app.formatDuration(Math.max(60, total - resume))} left` : ""]
      .filter(Boolean).join(" · ");
    const code = episodeCode(ep);
    return `
      <div class="movie-row episode-row${watched ? " is-watched" : ""}${app.selectedIdx === idx ? " selected" : ""}" data-idx="${idx}" tabindex="0" role="listitem" aria-haspopup="menu" aria-label="${app.escapeHtml(`${code} ${title}${watched ? ", watched" : ""}`)}">
        <span class="episode-num" aria-hidden="true">${app.escapeHtml(number)}</span>
        <div class="episode-main">
          <span class="episode-title">${app.escapeHtml(title)}</span>
          <span class="episode-sub">${app.escapeHtml(details)}</span>
          ${progress ? `<div class="episode-progress" role="progressbar" aria-label="Watched" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress * 100)}"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        </div>
        <button class="btn btn-icon episode-btn episode-watched-btn${watched ? " is-on" : ""}" type="button" data-action="watched" data-idx="${idx}" aria-pressed="${watched}" aria-label="${watched ? `Mark ${code} as not watched` : `Mark ${code} as watched`}" title="${watched ? "Watched" : "Mark as watched"}">${watched ? WATCHED_ICON : UNWATCHED_ICON}</button>
        <button class="btn btn-icon episode-btn" type="button" data-action="play" data-idx="${idx}" aria-label="${resume ? `Resume ${code}` : `Play ${code}`}" title="${resume ? "Resume" : "Play"}">${PLAY_ICON}</button>
      </div>`;
  }

  function continueLabel(show) {
    const next = nextEpisode(show);
    if (!next) return { label: "Watch again", movie: show.episodes.find((m) => m.episode.season !== 0) || show.episodes[0], resume: false };
    const code = episodeCode(next.movie.episode);
    if (next.resume) return { label: `Resume ${code}`, movie: next.movie, resume: true };
    return { label: show.lastPlayedAt ? `Play ${code}` : `Start ${code}`, movie: next.movie, resume: false };
  }

  function renderShowPage(list, key) {
    const show = buildShows().get(key);
    list.classList.add("is-show-page");
    if (!show) {
      window._renderedMovies = [];
      app.updateStatsBar(0);
      list.innerHTML = `<div class="empty"><div class="empty-icon">${TV_ICON}</div><strong>This show is no longer in your library</strong>
        <div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-show-action="all-shows">All TV Shows</button></div></div>`;
      return;
    }
    if (pageState.key !== key) {
      pageState.key = key;
      const next = nextEpisode(show);
      pageState.season = next ? next.movie.episode.season : show.seasons[0];
    }
    if (!show.seasons.includes(pageState.season)) pageState.season = show.seasons[0];
    const info = describe(show);
    const description = info.description;
    const backdrop = app.safeImageUrl(description?.backdropUrls?.[0] || description?.backdropUrl);
    const seasonEpisodes = show.episodes.filter((m) => m.episode.season === pageState.season);
    window._renderedMovies = seasonEpisodes;
    app.updateStatsBar(show.episodes.length);
    const regularSeasons = show.seasons.filter((s) => s !== 0).length;
    const meta = [
      description?.year || show.year,
      show.daily ? "" : regularSeasons ? `${regularSeasons} ${regularSeasons === 1 ? "season" : "seasons"}` : "",
      `${show.episodes.length} ${show.episodes.length === 1 ? "episode" : "episodes"}`,
      show.watchedCount ? `${show.watchedCount} watched` : "",
      ...(description?.genres || []).slice(0, 2),
    ].filter(Boolean).join(" · ");
    const action = continueLabel(show);
    const poster = show.poster;
    const seasonTabs = show.seasons.length > 1 ? `
      <div class="show-season-tabs" role="tablist" aria-label="Seasons">
        ${show.seasons.map((season) => {
          const selected = season === pageState.season;
          const count = show.episodes.filter((m) => m.episode.season === season).length;
          const watched = show.episodes.filter((m) => m.episode.season === season && m.progress?.watched).length;
          return `<button class="show-season-tab${selected ? " active" : ""}" type="button" role="tab" aria-selected="${selected}" tabindex="${selected ? 0 : -1}" data-show-season="${season}" title="${watched}/${count} watched">${app.escapeHtml(seasonLabel(season, show.daily))}</button>`;
        }).join("")}
      </div>` : `<h3 class="show-season-heading">${app.escapeHtml(seasonLabel(pageState.season, show.daily))}</h3>`;
    const seasonWatched = seasonEpisodes.length > 0 && seasonEpisodes.every((m) => m.progress?.watched);
    list.innerHTML = `
      <section class="show-page" aria-labelledby="showPageTitle">
        <header class="show-hero${backdrop ? " has-backdrop" : ""}">
          ${backdrop ? `<img class="show-hero-backdrop" src="${app.escapeHtml(backdrop)}" alt="" decoding="async" referrerpolicy="no-referrer" />` : ""}
          <div class="show-hero-body">
            <div class="show-hero-poster card-poster">
              ${poster ? `<img class="poster-img${app.imageLoadedClass(poster)}" src="${app.escapeHtml(poster)}" alt="" decoding="async" referrerpolicy="no-referrer" />` : `<div class="poster-fallback">${TV_ICON}</div>`}
            </div>
            <div class="show-hero-info">
              <h2 class="show-title" id="showPageTitle" tabindex="-1">${app.escapeHtml(show.title)}</h2>
              ${meta ? `<p class="show-meta">${app.escapeHtml(meta)}</p>` : ""}
              ${description?.overview ? `<p class="show-overview">${app.escapeHtml(description.overview)}</p>` : ""}
              <div class="show-actions">
                <button class="btn btn-primary" type="button" data-show-action="continue">${PLAY_ICON}<span>${app.escapeHtml(action.label)}</span></button>
                <button class="btn" type="button" data-show-action="season-watched" aria-pressed="${seasonWatched}">${seasonWatched ? "Mark season unwatched" : "Mark season watched"}</button>
                <button class="btn" type="button" data-show-action="edit">Edit show</button>
              </div>
            </div>
          </div>
        </header>
        ${seasonTabs}
        <div class="episode-list" role="list" aria-label="${app.escapeHtml(seasonLabel(pageState.season, show.daily))}">
          ${seasonEpisodes.map(episodeRowHtml).join("")}
        </div>
      </section>`;
  }

  async function setWatchedMany(movies, watched) {
    const changed = movies.filter((m) => Boolean(m.progress?.watched) !== watched);
    if (!changed.length) return;
    const previous = new Map(changed.map((m) => [m.path, Boolean(m.progress?.watched)]));
    const apply = async (list, value) => {
      for (const m of list) {
        const result = await app.lumex.setMovieWatched(m.path, value);
        if (!result?.ok) throw new Error(result?.error || "Could not save watched status");
        m.progress = result.progress;
      }
      invalidate();
      app.renderMovies();
    };
    try {
      await apply(changed, watched);
    } catch (err) {
      app.showToast(err.message || "Could not save watched status", "err");
      return;
    }
    app.showUndoToast(`Marked ${changed.length} ${changed.length === 1 ? "episode" : "episodes"} as ${watched ? "watched" : "not watched"}`, async () => {
      const current = changed.map((m) => app.currentMovie(m.path)).filter(Boolean);
      for (const m of current) await app.lumex.setMovieWatched(m.path, previous.get(m.path));
      await app.refreshCloudState(true);
    });
  }

  function handleListClick(e) {
    const showCard = e.target.closest("[data-show-key]");
    if (showCard) {
      openShow(showCard.dataset.showKey);
      return true;
    }
    const seasonTab = e.target.closest("[data-show-season]");
    if (seasonTab) {
      pageState.season = Number(seasonTab.dataset.showSeason);
      app.setSelectedIdx(-1);
      app.renderMovies();
      app.$("movieList").querySelector(".show-season-tab.active")?.focus({ preventScroll: true });
      return true;
    }
    const actionBtn = e.target.closest("[data-show-action]");
    if (!actionBtn) return false;
    const action = actionBtn.dataset.showAction;
    if (action === "all-shows") { app.navigateToView(null, SHOW_FILTER); return true; }
    const show = buildShows().get(pageState.key);
    if (!show) return true;
    if (action === "continue") {
      const next = continueLabel(show);
      if (next.movie && !app.focusLivePlayback(next.movie)) app.playMovie(next.movie, actionBtn, next.resume ? { resume: true } : {});
    } else if (action === "season-watched") {
      const season = show.episodes.filter((m) => m.episode.season === pageState.season);
      setWatchedMany(season, !season.every((m) => m.progress?.watched));
    } else if (action === "edit") {
      openClassifyDialog(show.episodes, { showMode: true });
    }
    return true;
  }

  /** Seasons tab list: arrow keys move between seasons. */
  function handleListKeydown(e) {
    const tab = e.target.closest?.(".show-season-tab");
    if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return false;
    const tabs = [...tab.parentElement.querySelectorAll(".show-season-tab")];
    const i = tabs.indexOf(tab);
    const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
    e.preventDefault();
    e.stopPropagation();
    tabs[next].click();
    return true;
  }

  /* ---------- Up Next ---------- */

  // Episodes started from this window, and the last position their player reported.
  const launchedHere = new Set();
  const liveSessions = new Map();
  const awaitingProgress = new Set();

  function noteLaunch(path) {
    launchedHere.add(path);
    awaitingProgress.delete(path);
  }

  function offerUpNext(path) {
    const movie = app.currentMovie(path);
    if (!isEpisode(movie)) return;
    const show = showForMovie(movie);
    const next = show && nextEpisode(show);
    if (!next || next.movie === movie) return;
    const ep = next.movie.episode;
    app.showToast(`Up next: ${[episodeCode(ep), ep.episodeTitle].filter(Boolean).join(" · ")}`, "info", {
      actionLabel: "Play",
      duration: 15000,
      onAction: () => {
        const target = app.currentMovie(next.movie.path);
        if (target && !app.focusLivePlayback(target)) app.playMovie(target, null, next.resume ? { resume: true } : {});
      },
    });
  }

  /**
   * Called with every active-playback poll. Up Next is offered when the player of an episode
   * started here closes at its end (the credits count), never while it is still open and
   * never for players on other devices.
   */
  function onPlaybackSessions(sessions) {
    const live = new Map((sessions || []).map((session) => [session.path, session]));
    for (const [path, session] of live) {
      if (launchedHere.has(path)) {
        liveSessions.set(path, { positionSec: Number(session.positionSec) || 0, durationSec: Number(session.durationSec) || 0 });
      }
    }
    for (const [path, last] of [...liveSessions]) {
      if (live.has(path)) continue;
      liveSessions.delete(path);
      launchedHere.delete(path);
      invalidate();
      if (last.durationSec > 0) {
        if (app.isPlaybackFinished(last.positionSec, last.durationSec)) offerUpNext(path);
      } else if (app.currentMovie(path)?.progress?.watched) {
        offerUpNext(path);
      } else {
        // No duration from the player: let the final progress save decide.
        awaitingProgress.add(path);
      }
    }
  }

  function onProgressPatch(patch) {
    invalidate();
    for (const [path, progress] of Object.entries(patch || {})) {
      if (!awaitingProgress.delete(path)) continue;
      if (progress?.watched) offerUpNext(path);
    }
  }

  /* ---------- Movie / episode editor ---------- */

  let dialogTargets = [];
  let dialogOptions = {};
  let dialogBusy = false;

  function naturalByName(a, b) {
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  }

  function setDialogMode(mode) {
    const dialog = app.$("classifyDialog");
    dialog.dataset.mode = mode;
    dialog.querySelectorAll("[data-classify-mode]").forEach((input) => { input.checked = input.value === mode; });
    const single = dialogTargets.length === 1 && !dialogOptions.showMode;
    app.$("classifyEpisodeFields").hidden = mode !== "episode";
    app.$("classifySingleFields").hidden = !single;
    app.$("classifyBulkFields").hidden = single || dialogOptions.showMode;
    app.$("classifySeasonField").hidden = Boolean(dialogOptions.showMode);
  }

  function openClassifyDialog(movies, options = {}) {
    const targets = (Array.isArray(movies) ? movies : [movies]).filter((m) => m && m.isVideo !== false);
    if (!targets.length) {
      app.showToast("There are no video files to update here", "info");
      return;
    }
    dialogTargets = targets;
    dialogOptions = options;
    const first = targets[0];
    const ep = first.episode;
    const single = targets.length === 1 && !options.showMode;
    const show = options.showMode ? showForMovie(first) : null;
    app.$("classifyHeading").textContent = options.showMode ? "Edit show"
      : single ? (ep ? "Edit episode" : "Movie or TV episode")
      : `Set ${targets.length} files as a TV show`;
    app.$("classifyHint").textContent = options.showMode
      ? `Renames the show for all ${targets.length} episodes. Season and episode numbers stay as they are.`
      : single ? `${first.name}`
      : "Episode numbers come from the file names when they have them, otherwise from their order.";
    app.$("classifyShowInput").value = show ? show.title : ep?.show || (single ? first._parsed?.title || "" : app.activeFolder ? app.movieFolders[app.activeFolder]?.name || "" : "");
    app.$("classifyYearInput").value = show ? show.year : ep?.showYear || "";
    app.$("classifySeasonInput").value = ep ? String(ep.season) : "1";
    app.$("classifyEpisodeInput").value = ep ? String(ep.episode) : "1";
    app.$("classifyEpisodeEndInput").value = ep?.episodeEnd ? String(ep.episodeEnd) : "";
    app.$("classifyTitleInput").value = ep?.episodeTitle || "";
    app.$("classifyNumbering").value = "detected";
    app.$("classifyStartInput").value = "1";
    app.$("classifyError").textContent = "";
    const options$ = app.$("classifyShowOptions");
    options$.innerHTML = [...buildShows().values()].map((s) => `<option value="${app.escapeHtml(s.title)}"></option>`).join("");
    const manual = first.override?.media?.kind;
    const mode = options.showMode || !single ? "episode" : manual === "movie" ? "movie" : manual === "episode" ? "episode" : "auto";
    app.$("classifyModeRow").hidden = Boolean(options.showMode);
    app.$("classifyAutoNote").textContent = single && !manual
      ? (ep ? `Detected as ${episodeDisplayTitle(ep)}.` : "Detected as a movie.")
      : "";
    setDialogMode(mode);
    app.$("classifyDialog").showModal();
    (mode === "episode" ? app.$("classifyShowInput") : app.$("classifyDialog").querySelector("[data-classify-mode]:checked"))?.focus();
  }

  function readInt(id, { min = 0, max = 9999, optional = false } = {}) {
    const raw = app.$(id).value.trim();
    if (!raw && optional) return undefined;
    const n = Number(raw);
    return /^\d+$/.test(raw) && n >= min && n <= max ? n : NaN;
  }

  function buildEntries() {
    const mode = app.$("classifyDialog").dataset.mode;
    const single = dialogTargets.length === 1 && !dialogOptions.showMode;
    if (mode === "auto") return dialogTargets.map((m) => ({ path: m.path, media: null }));
    if (mode === "movie") return dialogTargets.map((m) => ({ path: m.path, media: { kind: "movie" } }));
    const show = app.$("classifyShowInput").value.trim();
    if (!show) throw new Error("Enter the show's name.");
    const year = app.$("classifyYearInput").value.trim();
    if (year && !/^(?:19|20)\d{2}$/.test(year)) throw new Error("The year should look like 2008, or be left empty.");
    const base = (m) => ({ kind: "episode", show, ...(year ? { showYear: year } : {}) });
    if (dialogOptions.showMode) {
      return dialogTargets.map((m) => ({ path: m.path, media: {
        ...base(m), season: m.episode.season, episode: m.episode.episode,
        ...(m.episode.episodeEnd ? { episodeEnd: m.episode.episodeEnd } : {}),
        ...(m.episode.episodeTitle ? { episodeTitle: m.episode.episodeTitle } : {}),
      } }));
    }
    const season = readInt("classifySeasonInput", { max: 3000 });
    if (!Number.isInteger(season)) throw new Error("Season must be a whole number (0 for specials).");
    if (single) {
      const episode = readInt("classifyEpisodeInput");
      const episodeEnd = readInt("classifyEpisodeEndInput", { optional: true });
      if (!Number.isInteger(episode)) throw new Error("Episode must be a whole number.");
      if (episodeEnd !== undefined && !(Number.isInteger(episodeEnd) && episodeEnd > episode)) throw new Error("The last episode must be after the first one.");
      const title = app.$("classifyTitleInput").value.trim();
      return [{ path: dialogTargets[0].path, media: { ...base(), season, episode,
        ...(episodeEnd ? { episodeEnd } : {}), ...(title ? { episodeTitle: title } : {}) } }];
    }
    const useDetected = app.$("classifyNumbering").value === "detected";
    let counter = readInt("classifyStartInput", { max: 9999 });
    if (!Number.isInteger(counter)) throw new Error("Numbering must start at a whole number.");
    return [...dialogTargets].sort(naturalByName).map((m) => {
      const detected = useDetected && m.episode ? m.episode : null;
      const episode = detected ? detected.episode : counter++;
      return { path: m.path, media: { ...base(), season, episode,
        ...(detected?.episodeEnd ? { episodeEnd: detected.episodeEnd } : {}),
        ...(detected?.episodeTitle ? { episodeTitle: detected.episodeTitle } : {}) } };
    });
  }

  async function applyEntries(entries) {
    const result = await app.lumex.setMediaClassification(entries);
    if (!result?.ok) throw new Error(result?.error || "Could not save");
    await app.loadLibrary(false);
    invalidate();
    return result;
  }

  async function saveClassifyDialog(event) {
    event.preventDefault();
    if (dialogBusy) return;
    let entries;
    try {
      entries = buildEntries();
    } catch (err) {
      app.$("classifyError").textContent = err.message;
      return;
    }
    const previous = dialogTargets.map((m) => ({ path: m.path, media: m.override?.media || null }));
    dialogBusy = true;
    app.$("classifySaveBtn").disabled = true;
    try {
      await applyEntries(entries);
      app.$("classifyDialog").close();
      const mode = app.$("classifyDialog").dataset.mode;
      const count = entries.length;
      const what = mode === "movie" ? (count === 1 ? "Marked as a movie" : `Marked ${count} files as movies`)
        : mode === "auto" ? "Using automatic detection"
        : dialogOptions.showMode ? "Show updated"
        : count === 1 ? "Episode saved" : `Set ${count} files as ${entries[0].media.show}`;
      app.showUndoToast(what, () => applyEntries(previous).then(() => app.showToast("Restored", "ok")));
      if (mode === "episode" && !dialogOptions.showMode && count > 1) {
        const target = buildShows().get([...buildShows().values()].find((s) => s.episodes.some((m) => m.path === entries[0].path))?.key);
        if (target && !app.activeFolder) openShow(target.key);
      } else if (dialogOptions.showMode) {
        const moved = [...buildShows().values()].find((s) => s.episodes.some((m) => m.path === entries[0].path));
        if (moved && moved.key !== pageState.key) openShow(moved.key);
      }
    } catch (err) {
      app.$("classifyError").textContent = err.message || "Could not save";
    } finally {
      dialogBusy = false;
      app.$("classifySaveBtn").disabled = false;
    }
  }

  /** The unwatched episode following `movie` in its show, used while `movie` is still in its credits. */
  function nextEpisodeAfter(movie) {
    if (!isEpisode(movie)) return null;
    const show = showForMovie(movie);
    if (!show) return null;
    const regular = show.episodes.filter((m) => m.episode.season !== 0);
    const order = regular.length && movie.episode.season !== 0 ? regular : show.episodes;
    const idx = order.findIndex((m) => m.path === movie.path);
    if (idx >= 0) {
      const after = order.slice(idx + 1).find((m) => !m.progress?.watched);
      if (after) return after;
    }
    const fallback = nextEpisode(show);
    return fallback && fallback.movie.path !== movie.path ? fallback.movie : null;
  }

  function wire() {
    if (typeof window !== "undefined" && window.LumexUpNext && !wire._upNextRegistered) {
      wire._upNextRegistered = true;
      window.LumexUpNext.registerNextEpisodeProvider(({ current }) => {
        const next = nextEpisodeAfter(current);
        if (!next) return null;
        const ep = next.episode;
        return {
          movie: next,
          title: episodeDisplayTitle(ep),
          reason: `Next episode · ${episodeCode(ep)}`,
        };
      });
    }
    const dialog = app.$("classifyDialog");
    if (!dialog || dialog.dataset.wired) return;
    dialog.dataset.wired = "1";
    dialog.querySelectorAll("[data-classify-mode]").forEach((input) => input.addEventListener("change", () => setDialogMode(input.value)));
    dialog.querySelectorAll("[data-close-classify]").forEach((button) => button.addEventListener("click", () => { if (!dialogBusy) dialog.close(); }));
    dialog.addEventListener("cancel", (event) => { if (dialogBusy) event.preventDefault(); });
    app.$("classifyForm").addEventListener("submit", saveClassifyDialog);
    app.$("folderShowBtn")?.addEventListener("click", () => {
      openClassifyDialog(app.folderMovies().filter((m) => m.isVideo !== false && !m.archived));
    });
  }

  return {
    SHOW_FILTER,
    TV_ICON,
    isEpisode,
    episodeCode,
    episodeDisplayTitle,
    buildShows,
    invalidate,
    showForMovie,
    nextEpisode,
    nextEpisodeAfter,
    continueWatching,
    listsEpisode,
    isShowView,
    openShow,
    sidebarItemHtml,
    homeRowHtml,
    landscapeMetaHtml,
    render,
    handleListClick,
    handleListKeydown,
    noteLaunch,
    onPlaybackSessions,
    onProgressPatch,
    openClassifyDialog,
    wire,
  };
};
