/**
 * Movie page: opening and closing it, the hero with backdrops and actions, About (synopsis, cast,
 * studios), More like this, file details, and the bandwidth warning. Extracted from app.js; app.js
 * keeps the page state (`moviePage`) and calls `window.LumexMoviePage.init(host)` where this code
 * used to run. State, and helpers from modules that initialize later, are reached through `host`
 * getters and setters.
 */
(() => {
"use strict";

function initMoviePage(host) {
const {
  $, lumex, ICONS, LumexShows, mainPane, lastOpeningBackdropByPath,
  escapeHtml, formatDate, formatDuration, getMetaAudio, getMetaVideoCodec, hasResumeTimestamp, humanSize,
  imageLoadedClass, isDv, isImax, isLocalMovie, isRemoteMovie = () => false, isMovieCleaned, isMovieMissing, movieLocation, movieResolutionLabel,
  playbackLabel, safeImageUrl,
  animateMoviePageExit, closePanePage, currentMovie, playEnter, renderMovies, syncHomeRowScrollButtons,
} = host;

/**
 * `returnIdx` is the card that opened the page; Home can show one movie in several rows.
 * Opening a page over another one remembers the old page so Back returns to it; `restore`
 * is a remembered page that Back is returning to (see moviePageSnapshot).
 */
function openMoviePage(movie, returnIdx = -1, transfer = null, discover = null, restore = null) {
  // Episodes live on their show's page. Archived ones are not listed there, so they keep a page.
  const show = transfer || discover ? null : LumexShows.showForMovie(movie);
  if (show) return LumexShows.openShow(show.key, movie);
  const from = host.moviePage;
  if (!restore) {
    host.lastBack.at = -Infinity;
    if (from) host.moviePageTrail.push(moviePageSnapshot(from));
    else host.moviePageTrail = [];
  }
  // A page opened from another page returns to the same library card and scroll position.
  const libraryScrollX = from ? from.libraryScrollX : mainPane.scrollLeft;
  const libraryScrollY = from ? from.libraryScrollY : host.libraryScrollTop();
  if (from) {
    clearTimeout(from.backdropTimer);
    from.backdropTimer = 0;
  }
  host.closeStoragePage(false);
  closePanePage(false);
  host.cancelHoverPrefetch();
  host.prewarmStreamFor(movie);
  host.moviePage = {
    path: movie.path,
    openedAt: Date.now(),
    // Set while the page shows a TMDB search result the user does not own (see openDiscoverMoviePage).
    discover,
    discoverMovie: discover ? movie : null,
    // Set while the page shows a transfer that has no library movie yet.
    jobKey: transfer?.jobKey || null,
    jobPoster: transfer?.jobPoster || "",
    lastJobEntry: null,
    returnIdx: from ? from.returnIdx : returnIdx,
    libraryScrollX,
    libraryScrollY,
    metadataKey: null,
    description: null,
    synopsisExpanded: false,
    fileDetailsExpanded: false,
    castExpanded: false,
    studiosExpanded: false,
    baseKey: "",
    renderedImdbRating: null,
    renderedBandwidthHtml: "",
    renderedSimilarHtml: "",
    backdropIndex: 0,
    backdrops: [],
    loadedBackdrops: new Set(),
    backdropPaused: false,
    backdropTimer: 0,
  };
  if (restore) {
    // Reuse what the page had loaded so it comes back as it was left, at the same scroll position.
    const { synopsisExpanded, fileDetailsExpanded, castExpanded, studiosExpanded, lastJobEntry } = restore;
    Object.assign(host.moviePage, { synopsisExpanded, fileDetailsExpanded, castExpanded, studiosExpanded, lastJobEntry });
    if (!restore.descriptionPending && restore.metadataKey) {
      const { metadataKey, description, imdbRating, backdrops, backdropIndex, similar } = restore;
      Object.assign(host.moviePage, { metadataKey, description, imdbRating, backdrops, backdropIndex, similar });
      if (similar) host.moviePage.similarFor = restore.similarFor;
      // Requests still in flight when the page was left answered the old page object; ask again.
      const page = host.moviePage;
      if (!similar && restore.similarFor) loadSimilarMovies(page, restore.similarFor);
      if (imdbRating == null && description?.imdbId) {
        lumex.getImdbRating?.(description.imdbId, Boolean(discover)).then((rating) => {
          if (host.moviePage !== page || page.metadataKey !== metadataKey) return;
          page.imdbRating = rating;
          renderMoviePage();
        }).catch(() => {});
      }
    }
  }
  $("moviePage").classList.add("slide-in");
  $("moviePage").hidden = false;
  $("moviePageBack").disabled = false;
  $("railBackBtn").hidden = false;
  renderMoviePage();
  if (!discover && !transfer) {
    host.schedulePagePrefetch(movie);
    if (!isLocalMovie(movie) && !isRemoteMovie(movie)) {
      // The page prefetch itself usually produces a fresh sample a few seconds later.
      refreshDriveThroughput();
      const page = host.moviePage;
      // Fast links finish the window in seconds; slow ones are sampled when the 30 s fill times out.
      for (const delay of [8_000, 35_000]) setTimeout(() => { if (host.moviePage === page) refreshDriveThroughput(); }, delay);
    }
  }
  $("moviePageTitle").focus({ preventScroll: true });
  mainPane.scrollTo(0, restore?.scrollY || 0);
}

/** File and library actions as [action, label, icon], grouped: organize / info / progress / destructive. */
function movieOptionGroups(movie) {
  if (isRemoteMovie(movie)) return [[["details", "File details", ICONS.info]]];
  const local = isLocalMovie(movie);
  const missing = isMovieMissing(movie);
  const episode = LumexShows.isEpisode(movie);
  return [
    [
      ["folders", "Manage folders", ICONS.folder],
      ["edit", episode ? "Edit title and file" : "Edit movie", ICONS.edit],
      ...(movie.isVideo !== false ? [["classify", episode ? "Edit episode info…" : "Movie or TV episode…", LumexShows.TV_ICON]] : []),
    ],
    [
      ["details", "File details", ICONS.info],
      ["copy", local ? "Copy local file path" : "Copy stream URL", ICONS.copy],
      ...(!local && !missing ? [["download", "Download", ICONS.download]] : []),
    ],
    [
      ...(hasResumeTimestamp(movie) ? [["reset-progress", "Reset timestamp", ICONS.reset]] : []),
      ["archive", movie.archived ? "Restore from archive" : "Archive", movie.archived ? ICONS.unarchive : ICONS.archive],
    ],
    [
      ["delete", local ? `Remove local ${episode ? "episode" : "movie"}` : "Delete from cloud storage", ICONS.trash],
      ...(missing ? [["remove-cache", "Remove missing entry", ICONS.trash]] : []),
    ],
  ];
}

/** What openMoviePage needs to bring a page back the way it was left. */
function moviePageSnapshot(page) {
  const {
    path, discover, discoverMovie, jobKey, jobPoster, lastJobEntry, returnIdx,
    metadataKey, description, descriptionPending, imdbRating, backdrops, backdropIndex, similar, similarFor,
    synopsisExpanded, fileDetailsExpanded, castExpanded, studiosExpanded,
  } = page;
  return {
    path, discover, discoverMovie, jobKey, jobPoster, lastJobEntry, returnIdx,
    metadataKey, description, descriptionPending, imdbRating, backdrops, backdropIndex, similar, similarFor,
    synopsisExpanded, fileDetailsExpanded, castExpanded, studiosExpanded,
    scrollY: page === host.moviePage ? mainPane.scrollTop : 0,
  };
}

/** Reopens a remembered page; false when its movie is gone (deleted, or a transfer that vanished). */
function reopenMoviePage(snapshot) {
  const movie = host.moviePageMovie(snapshot);
  if (!movie) return false;
  const transfer = snapshot.jobKey ? { jobKey: snapshot.jobKey, jobPoster: snapshot.jobPoster } : null;
  openMoviePage(movie, snapshot.returnIdx, transfer, snapshot.discover, snapshot);
  return true;
}

/** Back on a movie page: the page it was opened from, else the library. */
function moviePageBack() {
  while (host.moviePageTrail.length) {
    if (reopenMoviePage(host.moviePageTrail.pop())) return;
  }
  closeMoviePage();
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
    if ((driveThroughput?.bitsPerSecond ?? null) !== prev && host.moviePage) patchMoviePageBandwidth(host.moviePage);
  }).catch(() => {});
}

function shouldShowBandwidthWarning(page, movie) {
  return Boolean(movie && !isLocalMovie(movie) && !isRemoteMovie(movie) && !isMovieMissing(movie) && !movie.transfer && !page.discover && movie.isVideo);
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
  if (host.liveControllablePlayback(movie)) return "Show player";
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

function renderMovieCast(roles, expanded, { includeLoadedClass = true } = {}) {
  const shown = expanded ? roles : roles.slice(0, MOVIE_CAST_PREVIEW);
  const people = shown.map(({ name, character, photoUrl }) => {
    const photo = safeImageUrl(photoUrl);
    const role = splitCastCharacter(character);
    const loadedClass = includeLoadedClass ? imageLoadedClass(photo).trim() : "";
    return `<li class="movie-cast-person">
      <button class="movie-cast-link" type="button" data-page-action="search-person" data-person="${escapeHtml(name)}" title="Find ${escapeHtml(name)} in your library">
        <span class="movie-cast-photo" aria-hidden="true">
          <span class="movie-cast-initials">${escapeHtml(castInitials(name))}</span>
          ${photo ? `<img class="${loadedClass}" src="${escapeHtml(photo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}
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

function renderMovieAboutParts(description, imdbRating, { studiosExpanded = false } = {}) {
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
  const attribution = [
    hasImdbRating ? "Information courtesy of IMDb (https://www.imdb.com). Used with permission." : "",
    description?.source === "TMDB" ? "Cast, credits and photos from TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB." : "",
  ].filter(Boolean);
  return {
    castRoles,
    factsHtml: facts.length ? `<dl class="movie-about-facts">${facts.map(([label, html]) => `<div class="movie-about-fact"><dt>${label}</dt><dd>${html}</dd></div>`).join("")}</dl>` : "",
    attributionHtml: attribution.map((line) => `<p class="movie-page-attribution">${line}</p>`).join(""),
  };
}

function renderMovieAbout(description, imdbRating, reveal = "", { castExpanded = false, studiosExpanded = false, aboutShow = false, needsTmdbKey = false } = {}, { includeLoadedClass = true } = {}) {
  const { castRoles, factsHtml, attributionHtml } = renderMovieAboutParts(description, imdbRating, { studiosExpanded });
  if (!castRoles.length && !factsHtml && !needsTmdbKey) return "";
  return `<section class="movie-page-about movie-page-detail-section${reveal}" aria-labelledby="moviePageAboutTitle">
    <div class="movie-page-detail-heading"><h2 id="moviePageAboutTitle">About the ${aboutShow ? "show" : "movie"}</h2></div>
    ${castRoles.length ? renderMovieCast(castRoles, castExpanded, { includeLoadedClass }) : ""}
    ${factsHtml}
    ${needsTmdbKey ? `<p class="movie-page-key-hint">A free TMDB key adds the cast and more details. <button class="cleanup-link" type="button" data-page-action="add-tmdb-key">Add a key</button></p>` : ""}
    ${attributionHtml}
  </section>`;
}

/** "More like this": the movie's franchise first, then TMDB recommendations + similar. Owned titles are marked. */
function loadSimilarMovies(page, tmdbId) {
  if (page.similarFor === tmdbId) return;
  page.similarFor = tmdbId;
  page.similar = null;
  lumex.getSimilarMovies?.(tmdbId).then((res) => {
    if (host.moviePage !== page || page.similarFor !== tmdbId) return;
    page.similar = res?.ok ? res.items : [];
    if (page.similar.length) patchMoviePageSimilar(page);
  }).catch(() => {});
}

function renderSimilarMovies(items) {
  if (!items?.length) return "";
  const cards = items.map((item) => {
    const poster = safeImageUrl(item.posterUrl || "");
    const label = item.year ? `${item.title} (${item.year})` : item.title;
    const owned = Boolean(item.inLibrary && item.libraryPath && host.allMovies.some((m) => m.path === item.libraryPath));
    const status = [item.franchise ? "same series" : "", owned ? "in your library" : "not in your library"].filter(Boolean).join(", ");
    return `<li><button class="movie-card discover-card movie-similar-card" type="button" data-page-action="open-similar" data-tmdb-id="${item.tmdbId}" title="${escapeHtml(label)}" aria-label="${escapeHtml(`${label}, ${status}`)}">
      <div class="card-poster">
        ${poster
          ? `<img class="poster-img${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
          : `<div class="poster-fallback">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(label)}</span></div>`}
        ${owned ? `<span class="discover-card-badge">In library</span>` : item.franchise ? `<span class="discover-card-badge">Same series</span>` : ""}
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
  const remote = isRemoteMovie(movie);
  const transfer = movie.transfer;
  const fps = Number(meta.fps);
  const resolution = [meta.resolution, meta.width && meta.height ? `${meta.width} × ${meta.height}` : ""]
    .filter(Boolean).join(" · ");
  const size = movie.size > 0 ? humanSize(movie.size) : "";
  const copyButton = `<button class="btn btn-icon movie-spec-copy" type="button" data-page-action="copy" aria-label="${local ? "Copy local file path" : "Copy stream URL"}" title="${local ? "Copy local file path" : "Copy stream URL"}">${ICONS.copy}</button>`;
  const streamUrl = !local && !remote && !transfer && host.streamBase ? movieLocation(movie) : "";
  const summary = [meta.resolution, meta.hdr, getMetaVideoCodec(meta), getMetaAudio(meta), size, transfer ? transfer.type.label : local ? "Local" : remote ? "Remote host" : "Cloud"]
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
      ["External subtitles", (movie.sidecars || []).map((sidecar) => sidecar.title).filter(Boolean).join(", ")],
      ["TV compatibility", isMovieCleaned(movie) ? "Cleaned" : ""],
    ]],
    ["Skip markers", transfer || remote || !window.LumexSkipMarkers ? []
      : window.LumexSkipMarkers.summaryRows(movie, host.playback.activePlayback.slice().reverse().find((entry) => entry.path === movie.path))],
    ["File", [
      ...(transfer ? [
        ["Source", { text: transfer.job.localPath || transfer.job.url || movie.name, mono: true }],
        ["Destination", { text: transfer.job.dest || "", mono: true }],
      ] : remote ? [
        ["Storage", "Remote host"],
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
      ${transfer || remote ? "" : `<div class="movie-page-file-footer">${action("edit", "Edit movie", ICONS.edit)}${movie.isVideo && window.LumexSkipMarkers ? action("skip-markers", "Skip markers", ICONS.clock) : ""}</div>`}
    </div>
  </section>`;
}

function closeMoviePage(restoreFocus = true) {
  if (!host.moviePage) return;
  const { path, openedAt, returnIdx, libraryScrollX, libraryScrollY } = host.moviePage;
  host.moviePageTrail = [];
  host.cancelPagePrefetch(path);
  if (openedAt && Date.now() - openedAt < 1500) {
    lumex.cancelMoviePrefetch?.(path).catch(() => {});
  }
  const rendered = window._renderedMovies || [];
  const index = rendered[returnIdx]?.path === path ? returnIdx : rendered.findIndex((movie) => movie.path === path);
  clearTimeout(host.moviePage.backdropTimer);
  animateMoviePageExit();
  host.moviePage = null;
  $("moviePage").hidden = true;
  host.updateAmbientGlow();
  playEnter(document.querySelector(".main-pane > .container"), "view-return");
  $("moviePageBack").disabled = true;
  $("railBackBtn").hidden = true;
  $("moviePageContent").replaceChildren();
  if (!restoreFocus) return;
  const card = $("movieList").querySelector(`.movie-card[data-idx="${index}"]`);
  (card || $("searchInput")).focus({ preventScroll: true });
  mainPane.scrollTo(libraryScrollX, libraryScrollY);
}

function renderHeroFacts(movie, description, imdbRating) {
  const { year } = movie._parsed;
  const duration = movie.meta?.duration || description?.runtime;
  const resolution = movieResolutionLabel(movie);
  const hdr = movie.meta?.error ? "" : movie.meta?.hdr;
  const dynamicRange = hdr && (isDv(movie)
    ? '<img class="movie-page-format-logo" src="format-logos/dolby-vision.png" alt="Dolby Vision">'
    : /^(HDR|HLG)/i.test(hdr) ? '<img class="movie-page-format-logo" src="format-logos/hdr.svg" alt="HDR">' : "");
  const resolutionText = resolution === "4K" ? '<span class="movie-page-uhd">4K</span>' : resolution;
  const certification = description?.details?.swedishCertification;
  const heroRating = Number.isFinite(imdbRating)
    ? `<span class="movie-page-imdb" title="IMDb rating"><span class="movie-rating-star" aria-hidden="true">★</span> ${imdbRating.toFixed(1)} <span class="movie-page-imdb-label">IMDb</span></span>`
    : "";
  return [heroRating, escapeHtml(year || description?.year || ""), formatDuration(duration),
    certification ? `<span class="movie-age-rating" title="Age rating (Sweden)">${escapeHtml(certification)}</span>` : "",
    resolutionText, dynamicRange]
    .filter(Boolean).join(" · ");
}

function wireSimilarStrip(content) {
  const similarStrip = content.querySelector(".movie-page-similar .home-row-strip");
  if (similarStrip) {
    similarStrip.addEventListener("scroll", syncHomeRowScrollButtons, { passive: true });
    queueMicrotask(syncHomeRowScrollButtons);
  }
}

/** Updates only the IMDb rating slots so hero artwork, poster, and cast stay in place. */
function patchMoviePageImdb(page) {
  if (host.moviePage !== page) return;
  const movie = host.moviePageMovie(page);
  const content = $("moviePageContent");
  const overview = content.querySelector(".movie-page-overview");
  if (!movie || !overview) return renderMoviePage();
  const factsHtml = renderHeroFacts(movie, page.description, page.imdbRating);
  const summary = overview.querySelector(".movie-page-summary");
  if (summary) {
    const factsEl = summary.querySelector(".movie-page-facts");
    if (factsHtml) {
      if (factsEl) factsEl.innerHTML = factsHtml;
      else {
        const actions = summary.querySelector(".movie-page-hero-actions");
        if (actions) actions.insertAdjacentHTML("beforebegin", `<p class="movie-page-facts">${factsHtml}</p>`);
        else summary.insertAdjacentHTML("beforeend", `<p class="movie-page-facts">${factsHtml}</p>`);
      }
    } else if (factsEl) {
      factsEl.remove();
    }
  }
  const aboutEl = overview.querySelector(".movie-page-about");
  if (aboutEl) {
    const { factsHtml: aboutFactsHtml, attributionHtml } = renderMovieAboutParts(page.description, page.imdbRating, page);
    const existingFacts = aboutEl.querySelector(".movie-about-facts");
    if (aboutFactsHtml) {
      if (existingFacts) existingFacts.outerHTML = aboutFactsHtml;
      else {
        const anchor = aboutEl.querySelector(".movie-about-cast") || aboutEl.querySelector(".movie-page-detail-heading");
        if (anchor) anchor.insertAdjacentHTML("afterend", aboutFactsHtml);
        else aboutEl.insertAdjacentHTML("beforeend", aboutFactsHtml);
      }
    } else if (existingFacts) {
      existingFacts.remove();
    }
    aboutEl.querySelectorAll(".movie-page-attribution").forEach((el) => el.remove());
    if (attributionHtml) aboutEl.insertAdjacentHTML("beforeend", attributionHtml);
  } else {
    const aboutHtml = renderMovieAbout(page.description, page.imdbRating, "", page);
    if (aboutHtml) overview.insertAdjacentHTML("beforeend", aboutHtml);
  }
  page.renderedImdbRating = page.imdbRating;
}

/** Appends or replaces "More like this" in place without tearing down the rest of the page. */
function patchMoviePageSimilar(page) {
  if (host.moviePage !== page) return;
  const content = $("moviePageContent");
  if (!content.querySelector(".movie-page-overview")) return renderMoviePage();
  const similarHtml = renderSimilarMovies(page.similar);
  if (similarHtml === page.renderedSimilarHtml && Boolean(content.querySelector(".movie-page-similar")) === Boolean(similarHtml)) return;
  content.querySelector(".movie-page-similar")?.remove();
  if (similarHtml) {
    content.insertAdjacentHTML("beforeend", similarHtml);
    wireSimilarStrip(content);
  }
  page.renderedSimilarHtml = similarHtml;
}

/** Inserts, updates, or removes the Drive bandwidth warning in place. */
function patchMoviePageBandwidth(page) {
  if (host.moviePage !== page) return;
  const movie = host.moviePageMovie(page);
  const content = $("moviePageContent");
  const summary = content.querySelector(".movie-page-summary");
  if (!movie || !summary) return renderMoviePage();
  const bandwidthHtml = shouldShowBandwidthWarning(page, movie) ? renderBandwidthWarning(movie) : "";
  const existing = summary.querySelector(".movie-page-bandwidth-warning");
  if (bandwidthHtml === page.renderedBandwidthHtml && Boolean(existing) === Boolean(bandwidthHtml)) return;
  if (!bandwidthHtml) {
    existing?.remove();
  } else if (existing) {
    existing.outerHTML = bandwidthHtml;
  } else {
    const anchor = summary.querySelector("#moviePageTransfer") || summary.querySelector(".movie-page-hero-actions");
    if (anchor) anchor.insertAdjacentHTML("afterend", bandwidthHtml);
    else summary.insertAdjacentHTML("beforeend", bandwidthHtml);
  }
  page.renderedBandwidthHtml = bandwidthHtml;
}

function renderMoviePage() {
  const page = host.moviePage;
  if (!page) return;
  const movie = host.moviePageMovie(page);
  if (!movie) return moviePageBack();
  const transfer = movie.transfer || null;
  // Set as an episode while its page was open, or an episode whose transfer just finished.
  const show = transfer || page.discover ? null : LumexShows.showForMovie(movie);
  if (show) return LumexShows.openShow(show.key, movie);
  const heading = LumexShows.isEpisode(movie) ? LumexShows.episodeHeading(movie) : null;
  const { title, year } = movie._parsed;
  const poster = safeImageUrl(movie.poster);
  // An episode's metadata is its show's, so learning the episode's title does not reload it.
  const metadataKey = JSON.stringify(heading
    ? ["episode", movie.episode.show, movie.episode.showYear || "", poster]
    : ["movie", title, year, poster]);
  if (page.metadataKey !== metadataKey) {
    page.metadataKey = metadataKey;
    page.description = null;
    page.imdbRating = null;
    page.backdrops = [];
    page.loadedBackdrops = new Set();
    page.backdropIndex = 0;
    page.similar = null;
    page.similarFor = null;
    // Movies the user doesn't own are only browsed: their description stays in memory, never on disk.
    // An episode page describes its show; episode titles never go to the movie lookup.
    const descriptionRequest = LumexShows.isEpisode(movie)
      ? lumex.getShowDescription?.(movie.episode.show, movie.episode.showYear)
      : lumex.getMovieDescription?.(title, year, poster, Boolean(page.discover), movie.path);
    page.descriptionPending = Boolean(descriptionRequest);
    descriptionRequest?.catch(() => null).then((description) => {
      if (host.moviePage !== page || page.metadataKey !== metadataKey) return;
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
      const currentMovie = host.allMovies.find((entry) => entry.path === page.path);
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
      if (currentMovie && !LumexShows.isEpisode(currentMovie) && description?.originalTitle && currentMovie.originalTitle !== description.originalTitle) {
        currentMovie.originalTitle = description.originalTitle;
        renderMovies();
      } else {
        renderMoviePage();
      }
      if (description?.imdbId) {
        lumex.getImdbRating?.(description.imdbId, Boolean(page.discover)).then((rating) => {
          if (host.moviePage !== page || page.metadataKey !== metadataKey) return;
          page.imdbRating = rating;
          patchMoviePageImdb(page);
        }).catch(() => {});
      }
    }).catch(() => {});
  }
  page.aboutShow = Boolean(heading);
  const description = page.description;
  // A remote host looks its movies up itself, and another computer may have shared TMDB details.
  page.needsTmdbKey = host.hasTmdbKey === false && !page.descriptionPending && description?.source !== "TMDB"
    && !isRemoteMovie(movie) && !movie.transfer;
  const backdrops = page.backdrops;
  // Fade the description in on the one render where it arrives; later renders show it at rest.
  const reveal = page.revealDescription ? " content-reveal" : "";
  page.revealDescription = false;
  const pendingCopy = page.descriptionPending
    ? `<div class="movie-page-skeleton" aria-hidden="true"><span class="skel skel-genres"></span><span class="skel skel-line"></span><span class="skel skel-line"></span><span class="skel skel-line skel-short"></span></div>`
    : "";
  const useBackdropLayout = page.descriptionPending || backdrops.length > 0;
  const genres = description?.genres.join(" · ");
  const overview = description?.overview.trim() || "";
  const excerptLimit = 235;
  const hasMore = overview.length > excerptLimit;
  const excerpt = hasMore ? overview.slice(0, excerptLimit).replace(/\s+\S*$/, "").trimEnd() + "…" : overview;
  const synopsis = page.synopsisExpanded ? overview : excerpt;
  const baseFacts = renderHeroFacts(movie, description, null);
  const facts = renderHeroFacts(movie, description, page.imdbRating);
  const played = Boolean(movie.progress?.watched);
  const favorite = Boolean(movie.favorite);
  const inWatchlist = Boolean(window.LumexDiscoverWatchlist?.isMovieInWatchlist?.(movie));
  const dwSvg = window.LumexDiscoverWatchlist?.SVG;
  const local = isLocalMovie(movie);
  const remote = isRemoteMovie(movie);
  const missing = isMovieMissing(movie);
  const action = (name, label, icon, variant = "", pressed) =>
    `<button class="btn ${variant}" type="button" data-page-action="${name}"${pressed === undefined ? "" : ` aria-pressed="${pressed}"`}>${icon}<span>${escapeHtml(label)}</span></button>`;
  const optionGroups = movieOptionGroups(movie);
  const options = optionGroups.flat();
  const fileDetailsHtml = page.discover ? "" : renderMovieFileDetails(movie, page.fileDetailsExpanded, action);
  const bandwidthHtml = shouldShowBandwidthWarning(page, movie) ? renderBandwidthWarning(movie) : "";
  const similarHtml = renderSimilarMovies(page.similar);
  const pageTitle = heading ? heading.title : description?.originalTitle || movie.originalTitle || title;
  const baseKey = JSON.stringify([
    useBackdropLayout,
    Boolean(page.descriptionPending),
    backdrops,
    Boolean(transfer),
    Boolean(page.discover),
    options.map(([name, label]) => [name, label]),
    played,
    poster,
    pageTitle,
    heading,
    genres || "",
    overview,
    Boolean(page.synopsisExpanded),
    baseFacts,
    Boolean(movie.isVideo && !missing),
    // The Play/Resume label is left out: progress saves change it every few seconds while a movie
    // plays, and updatePlaybackIndicators (called on the patch path below) rewrites it in place,
    // so a save never rebuilds the hero and its backdrop images.
    favorite,
    inWatchlist,
    Boolean(dwSvg),
    local,
    missing,
    description?.imdbUrl || "",
    description?.cast || [],
    renderMovieAbout(description, null, "", page, { includeLoadedClass: false }),
    fileDetailsHtml,
  ]);
  host.updateAmbientGlow();
  const content = $("moviePageContent");
  if (baseKey === page.baseKey && content.querySelector(".movie-page-overview")) {
    if (page.imdbRating !== page.renderedImdbRating) patchMoviePageImdb(page);
    if (bandwidthHtml !== page.renderedBandwidthHtml) patchMoviePageBandwidth(page);
    if (similarHtml !== page.renderedSimilarHtml) patchMoviePageSimilar(page);
    host.patchMoviePageTransfer();
    host.updatePlaybackIndicators();
    return;
  }
  const markup = `
    <div class="movie-page-overview">
    <div class="movie-page-hero${useBackdropLayout ? " has-backdrop" : ""}${page.descriptionPending ? " is-pending" : ""}" aria-busy="${Boolean(page.descriptionPending)}">
      ${backdrops.map((url, i) => {
        const shouldLoad = i === page.backdropIndex || page.loadedBackdrops?.has(url) || Boolean(imageLoadedClass(url));
        if (shouldLoad) page.loadedBackdrops?.add(url);
        return `<img class="movie-page-backdrop${i === page.backdropIndex ? " is-active" : ""}${imageLoadedClass(url)}"${shouldLoad ? ` src="${escapeHtml(url)}"` : ` data-src="${escapeHtml(url)}"`} alt="" decoding="async" referrerpolicy="no-referrer">`;
      }).join("")}
      ${backdrops.length > 1 ? `<div class="movie-page-backdrop-nav"><button class="movie-page-backdrop-count" type="button" data-page-action="backdrop-go" data-index="${(page.backdropIndex + 1) % backdrops.length}" aria-label="Next backdrop, showing ${page.backdropIndex + 1} of ${backdrops.length}" title="Next backdrop"><span class="movie-page-backdrop-current">${page.backdropIndex + 1}</span> / ${backdrops.length}</button></div>` : ""}
      <button class="btn movie-page-back-button" type="button" data-page-action="back" aria-label="Back to library" title="Back to library">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>
      </button>
      ${transfer || page.discover ? "" : `<div id="moviePageOptions" class="movie-page-options" popover="auto" role="group" aria-label="More movie actions">
        ${optionGroups.map((group) => group.map(([name, label, icon]) => `<button type="button" class="movie-menu-item${(name === "delete" || name === "remove-cache") ? " danger" : ""}" data-page-action="${name}"${name === "folders" ? " autofocus" : ""}>${icon}${escapeHtml(label)}</button>`).join("")).join('<div class="movie-menu-sep" role="separator"></div>')}
      </div>`}
      <div class="movie-page-intro">
        ${poster ? `<img class="movie-page-poster${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" referrerpolicy="no-referrer">` : ""}
        <div class="movie-page-copy">
          <div class="movie-page-summary">
            ${heading ? `<p class="movie-page-show"><button type="button" data-page-action="open-show" data-show="${escapeHtml(heading.showKey)}" title="Open ${escapeHtml(heading.show)}">${escapeHtml(heading.show)}</button> · ${escapeHtml(heading.code)}</p>` : ""}
            <h1 id="moviePageTitle" tabindex="-1">${escapeHtml(pageTitle)}</h1>
            ${pendingCopy}
            ${genres ? `<p class="movie-page-genres${reveal}">${escapeHtml(genres)}</p>` : ""}
            ${facts ? `<p class="movie-page-facts">${facts}</p>` : ""}
            ${overview ? `<p class="movie-page-synopsis${reveal}"><span id="moviePageSynopsis">${escapeHtml(synopsis)}</span>${hasMore ? ` <button class="btn movie-page-more" type="button" data-page-action="toggle-synopsis" aria-controls="moviePageSynopsis" aria-expanded="${Boolean(page.synopsisExpanded)}">${page.synopsisExpanded ? "Less" : "More"}</button>` : ""}</p>` : ""}
            <div class="movie-page-actions movie-page-hero-actions">
              ${movie.isVideo && !missing ? action("play", moviePagePlayLabel(movie), ICONS.play, "btn-primary") : ""}
              ${page.discover ? action("find-index", "Find on index", ICONS.external, "btn-primary") + action("add-link", "Add link…", ICONS.link) : ""}
              ${transfer || page.discover || remote ? "" : `<button class="btn movie-page-favorite movie-page-watched" type="button" data-page-action="watched" aria-label="Watched" aria-pressed="${played}" title="${played ? "Mark as not watched" : "Mark as watched"}">${ICONS.eye}</button>`}
              ${transfer || page.discover ? "" : `<button class="btn movie-page-favorite" type="button" data-page-action="favorite" aria-label="Favorite" aria-pressed="${favorite}" title="${favorite ? "Remove from Favorites" : "Add to Favorites"}">${ICONS.star}</button>`}
              ${!transfer && !remote && dwSvg ? `<button class="btn movie-page-favorite" type="button" data-page-action="${page.discover ? "discover-watchlist" : "watchlist"}" aria-label="${inWatchlist ? "Remove from Watchlist" : "Add to Watchlist"}" aria-pressed="${inWatchlist}" title="${inWatchlist ? "Remove from Watchlist" : "Add to Watchlist"}">${inWatchlist ? dwSvg.bookmarkFill : dwSvg.bookmark}</button>` : ""}
              ${!local && !remote && !missing && !transfer && !page.discover ? `<button class="btn movie-page-icon-button" type="button" data-page-action="share-tv" aria-label="Share to TV" title="Share to TV">${ICONS.tv}</button>` : ""}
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
            ${bandwidthHtml}
            ${page.discover ? '<p class="movie-page-meta">Not in your library</p>' : ""}
            ${missing ? '<p class="movie-page-meta">This file is missing.</p>' : ""}
          </div>
          ${description?.cast.length ? `<p class="movie-page-starring${reveal}">Starring ${escapeHtml(description.cast.join(", "))}</p>` : ""}
        </div>
      </div>
    </div>
    ${renderMovieAbout(description, page.imdbRating, reveal, page)}
    </div>
    ${fileDetailsHtml}
    ${similarHtml}`;
  const focused = document.activeElement;
  const focusedAction = focused?.dataset.pageAction;
  const focusedDetails = focused?.id === "moviePageDetailsTitle";
  const focusedOptionsButton = focused?.id === "moviePageOptionsButton";
  const optionsOpen = $("moviePageOptions")?.matches(":popover-open");
  const restoreFocus = content.contains(focused);
  page.baseKey = baseKey;
  page.renderedImdbRating = page.imdbRating;
  page.renderedBandwidthHtml = bandwidthHtml;
  page.renderedSimilarHtml = similarHtml;
  content.innerHTML = markup;
  host.patchMoviePageTransfer();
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
  host.updatePlaybackIndicators();
  host.scheduleBackdropRotation(page);
  wireSimilarStrip(content);
}


return {
  /** Last Drive throughput estimate ({ bitsPerSecond }), or null before one is measured. */
  get driveThroughput() { return driveThroughput; },
  moviePageBack, moviePageSnapshot,
  movieOptionGroups,
  openMoviePage,
  closeMoviePage,
  renderMoviePage,
  renderMovieFileDetails,
  moviePagePlayLabel,
  movieAverageBitrate,
  refreshDriveThroughput,
};
}

window.LumexMoviePage = { init: initMoviePage };
})();
