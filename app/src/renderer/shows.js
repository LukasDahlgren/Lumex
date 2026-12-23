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

  const ADD_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`;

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

  /** Shows added from TMDB (added-shows.ts), and the TMDB search hit whose page is open without being added. */
  let addedShows = [];
  let previewShow = null;

  function emptyShow({ tmdbId, showKey, title, year, posterUrl, addedAt = "" }) {
    return {
      key: showKey, title, year, names: new Map([[title, 100]]), episodes: [], seasons: [], daily: false,
      poster: app.safeImageUrl(posterUrl), posterPending: false, watchedCount: 0, lastPlayedAt: "", newestAt: addedAt,
      favorite: false, tmdb: { tmdbId, title, year, posterUrl },
    };
  }

  function setAddedShows(shows) {
    addedShows = Array.isArray(shows) ? shows : [];
    invalidate();
  }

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
    for (const { showKey: key } of addedShows) {
      if (key.includes("|")) yeared.set(baseKey(key), (yeared.get(baseKey(key)) || new Set()).add(key));
    }
    const shows = new Map(addedShows.map((added) => [added.showKey, emptyShow(added)]));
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
      show.poster = withPoster ? app.safeImageUrl(withPoster.poster) : show.poster;
      show.posterPending = !show.poster && show.episodes.some((m) => m.posterPending);
      show.seasons = [...new Set(show.episodes.map((m) => m.episode.season))]
        .sort((a, b) => (a === 0 ? Infinity : a) - (b === 0 ? Infinity : b));
      show.daily = show.episodes.length > 0 && show.episodes.every((m) => m.episode.airDate);
      show.watchedCount = show.episodes.filter((m) => m.progress?.watched).length;
      show.lastPlayedAt = show.episodes.reduce((acc, m) => ((m.progress?.lastPlayedAt || "") > acc ? m.progress.lastPlayedAt : acc), "");
      show.newestAt = show.episodes.reduce((acc, m) => ((m.modTime || "") > acc ? m.modTime : acc), show.newestAt || "");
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
   * Continue Watching with one entry per show that has an episode stopped partway. A next episode
   * that was never started stays out; its show leads the TV Shows shelf instead. Movies keep their
   * own entries. Each item gets `_continueAt` for ordering.
   */
  function continueWatching(movies) {
    const out = movies.filter((m) => !isEpisode(m) && app.hasResumeTimestamp(m));
    for (const m of out) m._continueAt = m.progress?.lastPlayedAt || "";
    for (const show of buildShows().values()) {
      const next = nextEpisode(show);
      if (!next?.resume) continue;
      next.movie._continueAt = next.movie.progress?.lastPlayedAt || show.lastPlayedAt;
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

  /** Opens a show at its next episode, or at `movie`'s. Back returns to where the page was. */
  function openShow(key, movie = null) {
    if (movie || app.activeFilter !== SHOW_PAGE_PREFIX + key) {
      Object.assign(pageState, { key: "", markup: "", openAt: movie?.episode || null });
    }
    // Back from a show opened out of a search returns to that search.
    app.navigateToView(null, SHOW_PAGE_PREFIX + key, { keepSearch: true });
  }

  const isShowPage = (filter) => String(filter || "").startsWith(SHOW_PAGE_PREFIX);

  /** The episode an open show page's Play button starts. */
  function pageEpisode(filter) {
    const show = isShowPage(filter) ? pageShow(filter.slice(SHOW_PAGE_PREFIX.length)) : null;
    return show ? nextEpisode(show)?.movie || null : null;
  }

  /** Whether a show view still has something to show; the open preview counts. */
  function hasView(filter) {
    return buildShows().size > 0 || Boolean(previewShow && filter === SHOW_PAGE_PREFIX + previewShow.key);
  }

  /** The library show for a TMDB hit; first-air years may differ by one between sources. */
  function ownedShow(item) {
    return [...buildShows().values()].find((show) => show.key === item.showKey || (baseKey(show.key) === baseKey(item.showKey)
      && (!show.year || !item.year || Math.abs(Number(show.year) - Number(item.year)) <= 1)));
  }

  function openTmdbShow(item) {
    const owned = ownedShow(item);
    if (!owned) previewShow = { ...emptyShow({ ...item, tmdbId: item.id }), preview: true };
    openShow(owned ? owned.key : previewShow.key);
  }

  /** Library shows whose own name matches a search. */
  function searchShows(query) {
    const tokens = query.trim().toLowerCase().split(/\s+/);
    return sortedShows().filter((show) => tokens.every((token) => `${show.title} ${show.year}`.toLowerCase().includes(token)));
  }

  async function setAdded(show, added) {
    const result = await app.lumex.setShowAdded(show.tmdb, added).catch((err) => ({ ok: false, error: err.message }));
    if (!result?.ok) {
      app.showToast(result?.error || "Could not save the show", "err");
      return;
    }
    // A removed show's page stays open as a preview, so it can be added straight back.
    previewShow = added ? null : { ...show, preview: true };
    setAddedShows(result.shows);
    app.showToast(added ? `Added ${show.title} to TV Shows` : `Removed ${show.title} from TV Shows`, "ok");
    app.renderMovies();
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
    const count = show.episodes.length;
    const label = `${show.title}${show.year ? ` (${show.year})` : ""}, ${count ? `${count} ${count === 1 ? "episode" : "episodes"}${unwatched ? `, ${unwatched} unwatched` : ", all watched"}` : "no episodes downloaded"}`;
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
          <div class="card-badges"><span class="card-pill">${!count ? "No episodes" : unwatched ? `${unwatched} new` : "Watched"}</span></div>
          ${progress > 0 && progress < 1 ? `<div class="card-poster-progress" aria-hidden="true"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        </div>
      </button>`;
  }

  /**
   * The TV Shows shelf on Home: started shows with an episode left to watch, most recently watched
   * first, then shows never started, then finished ones and those without episodes.
   */
  function homeRowHtml() {
    const rank = new Map([...buildShows().values()].map((show) => [show, !nextEpisode(show) ? 2 : show.lastPlayedAt ? 0 : 1]));
    const shows = sortedShows("watched").sort((a, b) => rank.get(a) - rank.get(b));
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
    const label = [episodeCode(m.episode), m.episode.episodeTitle].filter(Boolean).join(" · ");
    return `<div class="card-art-row"><span class="card-art-meta">${app.escapeHtml(label)}</span></div>`;
  }

  /* ---------- Views rendered into #movieList ---------- */

  /** `anchor` is the episode at the shelf's left edge ({ key, offset }), null until the page picks one. */
  const pageState = { key: "", season: null, showAll: false, anchor: null, openAt: null, markup: "", descriptions: new Map(), guides: new Map() };
  /** Longer seasons can be opened out into a list. */
  const SHELF_ONLY_EPISODES = 12;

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
    if (!shows.length && q) {
      list.innerHTML = `<p class="search-no-match">No shows in your library match "${app.escapeHtml(app.$("searchInput").value.trim())}"</p>`;
      return;
    }
    if (!shows.length) {
      list.innerHTML = `<div class="empty"><div class="empty-icon">${TV_ICON}</div><strong>No TV shows yet</strong>
        <span>Episodes named like Show.S01E02 or kept in Show/Season 1 folders appear here. You can also search for a show to add it, or mark any file as an episode from its menu.</span></div>`;
      return;
    }
    list.innerHTML = shows.map(showCardHtml).join("");
  }

  // A previewed show's lookups are not saved, so adding it looks it up again; its preview data shows meanwhile.
  const lookupKey = (show) => (show.preview ? `${show.key}#browse` : show.key);

  function describe(show) {
    const cached = pageState.descriptions.get(lookupKey(show));
    if (cached) return cached;
    const entry = { status: "pending", description: pageState.descriptions.get(`${show.key}#browse`)?.description || null };
    pageState.descriptions.set(lookupKey(show), entry);
    Promise.resolve(app.lumex.getShowDescription?.(show.title, show.year, Boolean(show.preview)))
      .catch(() => null)
      .then((description) => {
        entry.status = "ready";
        entry.description = description || entry.description;
        if (app.activeFilter === SHOW_PAGE_PREFIX + show.key && !app.moviePage) app.renderMovies();
      });
    return entry;
  }

  const GUIDE_TTL_MS = 6 * 60 * 60 * 1000;
  const GUIDE_RETRY_MS = 5 * 60 * 1000;

  /** TMDB's episode list for the show, or null until it arrives. A refresh keeps the old list meanwhile. */
  function episodeGuide(show) {
    // Date-numbered files use the year as their season, which TMDB's seasons cannot be matched to.
    if (show.daily) return null;
    let entry = pageState.guides.get(lookupKey(show));
    if (!entry) {
      entry = { episodes: pageState.guides.get(`${show.key}#browse`)?.episodes || null, expires: 0, loaded: false };
      pageState.guides.set(lookupKey(show), entry);
    }
    if (entry.expires > Date.now()) return entry.episodes;
    entry.expires = Date.now() + GUIDE_RETRY_MS;
    Promise.resolve(app.lumex.getShowEpisodes?.(show.title, show.year, Boolean(show.preview)))
      .catch(() => null)
      .then((guide) => {
        const firstAnswer = !entry.loaded;
        entry.loaded = true;
        if (guide?.episodes?.length) {
          entry.episodes = guide.episodes;
          entry.expires = Date.now() + GUIDE_TTL_MS;
        } else if (!firstAnswer) return;
        const current = buildShows().get(show.key);
        if (current) applyGuideTitles(current, entry.episodes);
        // An open episode page shows the title too; renderMovies refreshes it along with the list.
        if (app.moviePage || app.activeFilter === SHOW_PAGE_PREFIX + show.key) app.renderMovies();
      });
    return entry.episodes;
  }

  /** "Episode 6" carries nothing the number does not. Mirrors isPlaceholderTitle in episode-titles.ts. */
  const isPlaceholderTitle = (title) => !title?.trim() || /^(?:episode|ep|avsnitt|folge|part)\.?\s*\d+$/i.test(title.trim());

  /** Gives files without a real title TMDB's one. The main process does the same on the next library load. */
  function applyGuideTitles(show, guide) {
    if (!guide) return;
    const titles = new Map(guide.map((g) => [`${g.season}:${g.episode}`, g.title]));
    for (const m of show.episodes) {
      const ep = m.episode;
      if (ep.airDate || ep.episodeEnd || !isPlaceholderTitle(ep.episodeTitle)) continue;
      const title = titles.get(`${ep.season}:${ep.episode}`);
      if (isPlaceholderTitle(title)) continue;
      ep.episodeTitle = title;
      m._parsed = app.resolveDisplay(m);
    }
  }

  /** Guide episodes no file covers. A multi-episode file covers its whole range. */
  function missingEpisodes(show, guide) {
    const owned = new Set();
    for (const { episode: ep } of show.episodes) {
      if (ep.airDate) owned.add(ep.airDate);
      else for (let n = ep.episode; n <= (ep.episodeEnd || ep.episode); n++) owned.add(`${ep.season}:${n}`);
    }
    return (guide || []).filter((g) => !owned.has(`${g.season}:${g.episode}`) && !(g.airDate && owned.has(g.airDate)));
  }

  const hasAired = (g) => Boolean(g.airDate) && g.airDate <= new Date().toISOString().slice(0, 10);

  const episodeKey = (ep) => `${ep.season}:${ep.episode}`;

  /** The episode's still, else the show's artwork. The icon shows when there is neither or it fails to load. */
  function stillHtml(still, fallbackArt) {
    const url = app.safeImageUrl(still) || fallbackArt;
    return `${url ? `<img class="poster-img${app.imageLoadedClass(url)}" src="${app.escapeHtml(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : ""}
          <div class="poster-fallback"${url ? ` style="display:none;"` : ""}>${TV_ICON}</div>`;
  }

  function episodeTextHtml(number, title, overview, details) {
    return `<div class="episode-main">
          <span class="episode-title"><span class="episode-num" aria-hidden="true">${app.escapeHtml(number)}</span>${app.escapeHtml(title)}</span>
          ${overview ? `<p class="episode-overview">${app.escapeHtml(overview)}</p>` : ""}
          <span class="episode-sub">${app.escapeHtml(details.filter(Boolean).join(" · "))}</span>
        </div>`;
  }

  /** An episode without a file: no index, so card clicks, menus and arrow keys pass it by. */
  function missingCardHtml(g, art) {
    const code = episodeCode({ season: g.season, episode: g.episode });
    const title = g.title || `Episode ${g.episode}`;
    const status = hasAired(g) ? "Not downloaded" : g.airDate ? `Airs ${g.airDate}` : "No air date yet";
    return `
      <div class="movie-card episode-card is-missing" data-episode-key="${episodeKey(g)}" role="listitem" aria-label="${app.escapeHtml(`${code} ${title}, ${status}`)}">
        <div class="card-poster">
          ${stillHtml(g.stillUrl, art)}
          <button class="episode-play" type="button" data-show-action="add-file" data-season="${g.season}" data-episode="${g.episode}" aria-label="Add a file as ${code}" title="Add a file as ${code}">${ADD_ICON}</button>
        </div>
        ${episodeTextHtml(String(g.episode), title, g.overview, [status, g.runtime ? app.formatDuration(g.runtime) : ""])}
      </div>`;
  }

  /** The episode's own name: the user's, the file's or TMDB's, else its number. */
  function episodeName(m) {
    const ep = m.episode;
    return m.override?.title?.trim() || ep.episodeTitle || ep.airDate
      || `Episode ${ep.episode}${ep.episodeEnd ? `–${ep.episodeEnd}` : ""}`;
  }

  /** What an episode's page is headed with. Looks the title up when the file does not carry one. */
  function episodeHeading(m) {
    const show = showForMovie(m);
    if (show && !m.override?.title?.trim() && isPlaceholderTitle(m.episode.episodeTitle)) applyGuideTitles(show, episodeGuide(show));
    return { title: episodeName(m), show: show?.title || m.episode.show, code: episodeCode(m.episode), showKey: show?.key || "" };
  }

  function episodeCardHtml(m, idx, guideEntry, art) {
    const ep = m.episode;
    const resume = app.resumePosition(m.progress);
    const total = Number(m.meta?.duration) || Number(m.progress?.durationSec) || guideEntry?.runtime || 0;
    const progress = resume && total > resume ? resume / total : 0;
    const watched = Boolean(m.progress?.watched);
    const number = ep.airDate ? ep.airDate.slice(5) : (ep.episodeEnd ? `${ep.episode}–${ep.episodeEnd}` : String(ep.episode));
    const title = episodeName(m);
    const code = episodeCode(ep);
    return `
      <div class="movie-card episode-card${watched ? " is-watched" : ""}${app.selectedIdx === idx ? " selected" : ""}" data-idx="${idx}" data-episode-key="${episodeKey(ep)}" tabindex="0" role="listitem" aria-haspopup="menu" aria-label="${app.escapeHtml(`${code} ${title}${watched ? ", watched" : ""}`)}">
        <div class="card-poster">
          ${stillHtml(guideEntry?.stillUrl, art)}
          <button class="episode-play card-play-btn" type="button" data-action="${resume ? "resume" : "play"}" data-idx="${idx}" aria-label="${resume ? `Resume ${code}` : `Play ${code}`}" title="${resume ? "Resume" : "Play"}">${PLAY_ICON}</button>
          <button class="episode-watched${watched ? " is-on" : ""}" type="button" data-action="watched" data-idx="${idx}" aria-pressed="${watched}" aria-label="${watched ? `Mark ${code} as not watched` : `Mark ${code} as watched`}" title="${watched ? "Watched" : "Mark as watched"}">${watched ? WATCHED_ICON : UNWATCHED_ICON}</button>
          ${progress ? `<div class="card-poster-progress" role="progressbar" aria-label="Watched" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress * 100)}"><span style="width:${(progress * 100).toFixed(1)}%"></span></div>` : ""}
        </div>
        ${episodeTextHtml(number, title, guideEntry?.overview, [progress ? `${app.formatDuration(Math.max(60, total - resume))} left` : total ? app.formatDuration(total) : ""])}
      </div>`;
  }

  function continueLabel(show) {
    const next = nextEpisode(show);
    if (!next) return { label: "Watch again", movie: show.episodes.find((m) => m.episode.season !== 0) || show.episodes[0], resume: false };
    const code = episodeCode(next.movie.episode);
    if (next.resume) return { label: `Resume ${code}`, movie: next.movie, resume: true };
    return { label: show.lastPlayedAt ? `Play ${code}` : `Start ${code}`, movie: next.movie, resume: false };
  }

  const pageShow = (key) => buildShows().get(key) || (previewShow?.key === key ? previewShow : null);

  function showActionsHtml(show, seasonEpisodes, seasonWatched) {
    if (!show.episodes.length) {
      return show.preview
        ? `<button class="btn btn-primary" type="button" data-show-action="add-show">${ADD_ICON}<span>Add to TV Shows</span></button>`
        : `<button class="btn" type="button" data-show-action="remove-show">Remove from TV Shows</button>`;
    }
    return `
            <button class="btn btn-primary" type="button" data-show-action="continue">${PLAY_ICON}<span>${app.escapeHtml(continueLabel(show).label)}</span></button>
            ${seasonEpisodes.length ? `<button class="btn movie-page-icon-button movie-page-watched" type="button" data-show-action="season-watched" aria-pressed="${seasonWatched}" aria-label="${seasonWatched ? "Mark season unwatched" : "Mark season watched"}" title="${seasonWatched ? "Mark season unwatched" : "Mark season watched"}">${WATCHED_ICON}</button>` : ""}
            <button class="btn movie-page-icon-button" type="button" data-show-action="edit" aria-label="Edit show" title="Edit show">${app.ICONS.edit}</button>`;
  }

  /** Season links; with many seasons the word is said once and the links are only numbers. */
  function seasonsHtml(show, seasons, missing) {
    if (seasons.length < 2) return seasons.length ? `<h3 class="home-row-title">${app.escapeHtml(seasonLabel(pageState.season, show.daily))}</h3>` : "";
    const short = seasons.length > 6 && !show.daily;
    const links = seasons.map((season) => {
      const selected = season === pageState.season;
      const label = seasonLabel(season, show.daily);
      const files = show.episodes.filter((m) => m.episode.season === season);
      const lacking = missing.filter((g) => g.season === season).length;
      const summary = !files.length ? "no episodes downloaded"
        : `${files.length}${lacking ? ` of ${files.length + lacking}` : ""} downloaded, ${files.filter((m) => m.progress?.watched).length} watched`;
      return `<button class="show-season${selected ? " active" : ""}" type="button" role="tab" aria-selected="${selected}" tabindex="${selected ? 0 : -1}" data-show-season="${season}" aria-label="${app.escapeHtml(label)}" title="${app.escapeHtml(`${label}: ${summary}`)}">${short && season !== 0 ? season : app.escapeHtml(label)}</button>`;
    }).join("");
    return `<div class="show-seasons" role="tablist" aria-label="Seasons">${short ? `<span class="show-seasons-label" aria-hidden="true">Season</span>` : ""}${links}</div>`;
  }

  function heroHtml(show, info, seasons, actions) {
    const description = info.description;
    const backdrop = app.safeImageUrl(description?.backdropUrls?.[0] || description?.backdropUrl);
    const logo = app.safeImageUrl(description?.logoUrl);
    const count = seasons.filter((s) => s !== 0).length;
    const facts = [
      description?.year || show.year,
      show.daily || !count ? "" : `${count} ${count === 1 ? "season" : "seasons"}`,
      ...(description?.genres || []).slice(0, 2),
    ].filter(Boolean).join(" · ");
    // The backdrop carries the page; the poster only stands in once there is known to be none.
    const plain = !backdrop && info.status === "ready";
    const poster = plain ? show.poster : "";
    return `
        <div class="show-hero${plain ? " is-plain" : ""}">
          ${backdrop ? `<div class="show-hero-art" aria-hidden="true"><img class="${app.imageLoadedClass(backdrop).trim()}" src="${app.escapeHtml(backdrop)}" alt="" decoding="async" referrerpolicy="no-referrer" /></div>` : ""}
          ${poster ? `<img class="show-hero-poster" src="${app.escapeHtml(poster)}" alt="" decoding="async" referrerpolicy="no-referrer" />` : ""}
          <div class="show-hero-info">
            <h2 class="show-title" id="showPageTitle" tabindex="-1">${logo ? `<img class="show-logo${app.imageLoadedClass(logo)}" src="${app.escapeHtml(logo)}" alt="" decoding="async" referrerpolicy="no-referrer" />` : ""}<span>${app.escapeHtml(show.title)}</span></h2>
            ${facts ? `<p class="movie-page-facts">${app.escapeHtml(facts)}</p>` : ""}
            ${description?.overview ? `<p class="show-overview">${app.escapeHtml(description.overview)}</p>` : ""}
            <div class="movie-page-actions movie-page-hero-actions">${actions}</div>
          </div>
        </div>`;
  }

  function renderShowPage(list, key) {
    const show = pageShow(key);
    list.classList.add("is-show-page");
    if (!show) {
      window._renderedMovies = [];
      app.updateStatsBar(0);
      list.innerHTML = `<div class="empty"><div class="empty-icon">${TV_ICON}</div><strong>This show is no longer in your library</strong>
        <div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-show-action="all-shows">All TV Shows</button></div></div>`;
      return;
    }
    const next = nextEpisode(show)?.movie.episode;
    if (pageState.key !== key) {
      const { openAt } = pageState;
      Object.assign(pageState, {
        key, showAll: false, openAt: null, season: (openAt || next)?.season ?? show.seasons[0],
        anchor: openAt && { key: episodeKey(openAt), offset: 0 },
      });
    }
    const guide = episodeGuide(show);
    applyGuideTitles(show, guide);
    const missing = missingEpisodes(show, guide);
    const seasons = [...new Set([...show.seasons, ...missing.map((g) => g.season)])]
      .sort((a, b) => (a === 0 ? Infinity : a) - (b === 0 ? Infinity : b));
    if (!seasons.includes(pageState.season)) pageState.season = show.seasons[0] ?? seasons[0];
    const { season } = pageState;
    const info = describe(show);
    const art = app.safeImageUrl(info.description?.cardBackdropUrl || info.description?.backdropUrl);
    const guideEntries = new Map((guide || []).flatMap((g) => [[episodeKey(g), g], ...(g.airDate ? [[g.airDate, g]] : [])]));
    const seasonEpisodes = show.episodes.filter((m) => m.episode.season === season);
    // Only files get an index, matching _renderedMovies; missing episodes slot in between by number.
    const cards = [
      ...seasonEpisodes.map((m, idx) => ({ number: m.episode.episode, html: episodeCardHtml(m, idx, guideEntries.get(m.episode.airDate || episodeKey(m.episode)), art) })),
      ...missing.filter((g) => g.season === season).map((g) => ({ number: g.episode, html: missingCardHtml(g, art) })),
    ].sort((a, b) => a.number - b.number);
    window._renderedMovies = seasonEpisodes;
    app.updateStatsBar(show.episodes.length);
    const seasonWatched = seasonEpisodes.length > 0 && seasonEpisodes.every((m) => m.progress?.watched);
    const long = cards.length > SHELF_ONLY_EPISODES;
    const asList = long && pageState.showAll;
    const markup = `
      <section class="show-page" aria-labelledby="showPageTitle">
        ${heroHtml(show, info, seasons, showActionsHtml(show, seasonEpisodes, seasonWatched))}
        <div class="home-row">
          <div class="home-section-head">
            ${seasonsHtml(show, seasons, missing)}
            <div class="show-episode-tools">
              ${long ? `<button class="show-all" type="button" data-show-action="toggle-all" aria-pressed="${asList}">${asList ? "Show less" : "Show all"}</button>` : ""}
              ${asList ? "" : `<div class="home-row-nav" hidden>
                <button class="home-row-scroll-btn" type="button" data-row-scroll="prev" aria-label="Scroll episodes left" title="Scroll left">${app.ICONS.chevronLeft}</button>
                <button class="home-row-scroll-btn" type="button" data-row-scroll="next" aria-label="Scroll episodes right" title="Scroll right">${app.ICONS.chevronRight}</button>
              </div>`}
            </div>
          </div>
          ${cards.length ? `<div class="${asList ? "episode-list" : "home-row-strip is-landscape"}" role="list" aria-label="${app.escapeHtml(seasonLabel(season, show.daily))}">
            ${cards.map((card) => card.html).join("")}
          </div>` : `<p class="show-empty">${pageState.guides.get(lookupKey(show))?.loaded ? "TMDB has no episode list for this show right now." : "Loading episodes…"}</p>`}
        </div>
      </section>`;
    // Polls render the page again: with nothing changed, the stills and the shelf's position stay put.
    const comparable = markup.replace(/ ?is-loaded\b/g, "");
    if (comparable === pageState.markup && list.querySelector?.(".show-page")) return;
    pageState.markup = comparable;
    list.innerHTML = markup;
    pageState.anchor ||= { key: next && next.season === season ? episodeKey(next) : "", offset: 0 };
    const strip = list.querySelector?.(".home-row-strip");
    if (strip) holdShelfPosition(strip);
  }

  /**
   * Keeps the same episode at the shelf's left edge across renders, so the page opens at the next episode
   * and stays there when TMDB's missing episodes are slotted in before it.
   */
  function holdShelfPosition(strip) {
    const cards = [...strip.children];
    const leftEdge = () => strip.getBoundingClientRect().left + (parseFloat(getComputedStyle(strip).paddingLeft) || 0);
    const place = () => {
      const card = cards.find((el) => el.dataset.episodeKey === pageState.anchor.key);
      if (card) strip.scrollLeft += card.getBoundingClientRect().left - leftEdge() - pageState.anchor.offset;
    };
    strip.addEventListener("scroll", () => {
      if (!strip.clientWidth) return;
      const edge = leftEdge();
      const card = cards.find((el) => el.getBoundingClientRect().right > edge + 1);
      if (card) pageState.anchor = { key: card.dataset.episodeKey, offset: card.getBoundingClientRect().left - edge };
    }, { passive: true });
    if (strip.clientWidth) return place();
    // Rendered under an open episode page, where nothing has a size yet.
    new ResizeObserver((_entries, observer) => {
      if (!strip.clientWidth) return;
      observer.disconnect();
      place();
    }).observe(strip);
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
      const season = Number(seasonTab.dataset.showSeason);
      if (season === pageState.season) return true;
      pageState.season = season;
      pageState.anchor = null;
      app.setSelectedIdx(-1);
      app.renderMovies();
      app.$("movieList").querySelector(".show-season.active")?.focus({ preventScroll: true });
      return true;
    }
    const actionBtn = e.target.closest("[data-show-action]");
    if (!actionBtn) return false;
    const action = actionBtn.dataset.showAction;
    if (action === "all-shows") { app.navigateToView(null, SHOW_FILTER); return true; }
    const show = pageShow(pageState.key);
    if (!show) return true;
    if (action === "add-show" || action === "remove-show") {
      setAdded(show, action === "add-show");
    } else if (action === "continue") {
      const next = continueLabel(show);
      if (next.movie && !app.focusLivePlayback(next.movie)) app.playMovie(next.movie, actionBtn, next.resume ? { resume: true } : {});
    } else if (action === "season-watched") {
      const season = show.episodes.filter((m) => m.episode.season === pageState.season);
      setWatchedMany(season, !season.every((m) => m.progress?.watched));
    } else if (action === "toggle-all") {
      pageState.showAll = !pageState.showAll;
      app.renderMovies();
      app.$("movieList").querySelector(".show-all")?.focus({ preventScroll: true });
    } else if (action === "add-file") {
      openEpisodeFileDialog(show, Number(actionBtn.dataset.season), Number(actionBtn.dataset.episode));
    } else if (action === "edit") {
      openClassifyDialog(show.episodes, { showMode: true });
    }
    return true;
  }

  /** Seasons tab list: arrow keys move between seasons. */
  function handleListKeydown(e) {
    const tab = e.target.closest?.(".show-season");
    if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return false;
    const tabs = [...tab.parentElement.querySelectorAll(".show-season")];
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

  /* ---------- Add a file as a specific episode ---------- */

  const MAX_FILE_CHOICES = 100;
  let episodeSlot = null;
  let fileChoices = [];

  function openEpisodeFileDialog(show, season, episode) {
    const known = episodeGuide(show)?.find((g) => g.season === season && g.episode === episode);
    const title = isPlaceholderTitle(known?.title) ? "" : known.title;
    episodeSlot = { showKey: show.key, media: {
      kind: "episode", show: show.title, ...(show.year ? { showYear: show.year } : {}), season, episode,
      ...(title ? { episodeTitle: title } : {}),
    } };
    const code = episodeCode({ season, episode });
    app.$("episodeFileHeading").textContent = `Add ${code}`;
    app.$("episodeFileHint").textContent = `Choose the file for ${[show.title, code, title].filter(Boolean).join(" – ")}. The file itself is not renamed or moved.`;
    app.$("episodeFileError").textContent = "";
    app.$("episodeFileSearch").value = "";
    renderFileChoices();
    app.$("episodeFileDialog").showModal();
    app.$("episodeFileSearch").focus();
  }

  /** Library videos matching the search: files that look like this show first, then movies, then other episodes. */
  function renderFileChoices() {
    const tokens = app.$("episodeFileSearch").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const showWords = episodeSlot.media.show.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const rank = (m) => (showWords.every((word) => m.path.toLowerCase().includes(word)) ? 0 : isEpisode(m) ? 2 : 1);
    const matches = app.allMovies
      .filter((m) => m.isVideo !== false && !m.archived)
      .filter((m) => { const text = `${m.path} ${m.name}`.toLowerCase(); return tokens.every((token) => text.includes(token)); })
      .sort((a, b) => rank(a) - rank(b) || naturalByName(a, b));
    fileChoices = matches.slice(0, MAX_FILE_CHOICES);
    app.$("episodeFileChoices").innerHTML = fileChoices.map((m, i) => `
      <button class="episode-file-choice" type="button" data-file-choice="${i}">
        <span>${app.escapeHtml(m.name)}</span>
        <small>${app.escapeHtml(isEpisode(m) ? `Now ${m.episode.show} ${episodeCode(m.episode)}` : "Now a movie")}</small>
      </button>`).join("")
      + (matches.length > fileChoices.length ? `<p class="folder-hint">Search to see the other ${matches.length - fileChoices.length} files.</p>` : "")
      || `<p class="folder-hint">No files match.</p>`;
  }

  async function assignEpisodeFile(movie) {
    const { media } = episodeSlot;
    const previous = [{ path: movie.path, media: movie.override?.media || null }];
    await applyEntries([{ path: movie.path, media }]);
    app.$("episodeFileDialog").close();
    app.showUndoToast(`Added as ${episodeCode(media)}`, () => applyEntries(previous).then(() => app.showToast("Restored", "ok")));
  }

  async function runFileDialog(work) {
    if (dialogBusy) return;
    dialogBusy = true;
    app.$("episodeFileError").textContent = "";
    try {
      await work();
    } catch (err) {
      app.$("episodeFileError").textContent = err.message || "Could not add the file";
    } finally {
      dialogBusy = false;
    }
  }

  async function pickEpisodeFile() {
    const paths = await app.lumex.pickLocalFiles();
    if (!paths?.length) return;
    if (paths.length > 1) throw new Error("Choose one file for this episode.");
    const added = await app.lumex.addLocalMovies({ paths });
    if (!added?.ok || !added.files?.length) throw new Error(added?.error || "Could not add the file");
    await assignEpisodeFile(added.files[0]);
  }

  function wireEpisodeFileDialog() {
    const dialog = app.$("episodeFileDialog");
    dialog.querySelectorAll("[data-close-episode-file]").forEach((button) => button.addEventListener("click", () => { if (!dialogBusy) dialog.close(); }));
    dialog.addEventListener("cancel", (event) => { if (dialogBusy) event.preventDefault(); });
    app.$("episodeFileSearch").addEventListener("input", renderFileChoices);
    app.$("episodeFileChoices").addEventListener("click", (event) => {
      const movie = fileChoices[Number(event.target.closest("[data-file-choice]")?.dataset.fileChoice)];
      if (movie) runFileDialog(() => assignEpisodeFile(movie));
    });
    app.$("episodeFilePickBtn").addEventListener("click", () => runFileDialog(pickEpisodeFile));
  }

  function wire() {
    const dialog = app.$("classifyDialog");
    if (!dialog || dialog.dataset.wired) return;
    dialog.dataset.wired = "1";
    dialog.querySelectorAll("[data-classify-mode]").forEach((input) => input.addEventListener("change", () => setDialogMode(input.value)));
    dialog.querySelectorAll("[data-close-classify]").forEach((button) => button.addEventListener("click", () => { if (!dialogBusy) dialog.close(); }));
    dialog.addEventListener("cancel", (event) => { if (dialogBusy) event.preventDefault(); });
    app.$("classifyForm").addEventListener("submit", saveClassifyDialog);
    wireEpisodeFileDialog();
    Promise.resolve(app.lumex.getAddedShows?.()).catch(() => []).then((shows) => {
      if (!shows?.length) return;
      setAddedShows(shows);
      // Before the library has loaded, its own first render picks them up.
      if (app.allMovies.length) app.renderMovies();
    });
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
    episodeHeading,
    buildShows,
    invalidate,
    showForMovie,
    nextEpisode,
    continueWatching,
    listsEpisode,
    isShowView,
    isShowPage,
    hasView,
    pageEpisode,
    openShow,
    openTmdbShow,
    ownedShow,
    searchShows,
    showCardHtml,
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
