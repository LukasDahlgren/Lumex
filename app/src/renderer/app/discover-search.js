/**
 * Searching beyond the library: the user's index search URL (Settings → Movie search) and the
 * "Not in your library" TMDB results under a library search. Extracted from app.js; app.js calls
 * `window.LumexDiscoverSearch.init(host)` where this code used to run, so the search box listener
 * keeps its place after app.js's own. Library state is read through `host` getters.
 */
(() => {
"use strict";

function initDiscoverSearch(host) {
const {
  $, lumex, ICONS, LumexShows, escapeHtml, imageLoadedClass, safeImageUrl, showToast, openMoviePage, renderMovies, isLibrarySearch,
} = host;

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

/* The All / Movies / Shows switch above a library search. It covers library and TMDB results alike and
   goes back to All when the search is cleared. */
let searchType = "all";

/** What the current search covers; searching the TV Shows page is always about shows. */
function getSearchType() {
  return host.activeFilter === LumexShows.SHOW_FILTER ? "shows" : searchType;
}

function syncSearchTypeFilter() {
  const filter = $("searchTypeFilter");
  if (!discoverQuery()) searchType = "all";
  filter.hidden = !isLibrarySearch();
  for (const button of filter.querySelectorAll("[data-search-type]")) {
    const active = button.dataset.searchType === searchType;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

$("searchTypeFilter").addEventListener("click", (e) => {
  const type = e.target.closest("[data-search-type]")?.dataset.searchType;
  if (!type || type === searchType) return;
  searchType = type;
  renderMovies();
});

/* Library search → "Not in your library": TMDB results for the same query, minus titles the user owns.
   `var` because renderMovies can run before this part of the script has executed. */
// showAll reveals the lesser-known hits (few votes, little interest) for the current query only.
var discoverState = { query: "", items: [], seq: 0, timer: 0, showAll: false };
const DISCOVER_MIN_CHARS = 2;
const DISCOVER_DELAY_MS = 300;

function discoverEnabled() {
  return Boolean(host.appInfo?.hasTmdbKey) && !host.activeFolder
    && (host.activeFilter === "all" || LumexShows.isShowView(host.activeFilter));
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
  return host.allMovies.some((m) => {
    if (m.isVideo === false) return false;
    if (!keys.has(normalizeOwnedTitle(m._parsed?.title)) && !keys.has(normalizeOwnedTitle(m.originalTitle))) return false;
    const ownedYear = Number(m._parsed?.year) || 0;
    return !year || !ownedYear || Math.abs(ownedYear - year) <= 1;
  });
}

/** Hides the section whenever it no longer matches the search; called from renderMovies on every render. */
function syncDiscoverVisibility() {
  syncSearchTypeFilter();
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
  const unowned = discoverState.items.filter((item) => {
    const isShow = item.kind === "show";
    if (getSearchType() !== "all" && isShow !== (getSearchType() === "shows")) return false;
    return isShow ? !LumexShows.ownedShow(item) : !isOwnedTmdbMovie(item);
  });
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
      <button class="movie-card discover-card" type="button" data-discover-index="${index}" title="${escapeHtml(label)}" aria-label="${escapeHtml(`${label}${item.kind === "show" ? ", TV show" : ""}, not in your library`)}">
        <div class="card-poster">
          ${poster
            ? `<img class="poster-img${imageLoadedClass(poster)}" src="${escapeHtml(poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
            : `<div class="poster-fallback">${item.kind === "show" ? LumexShows.TV_ICON : ICONS.film}<span class="poster-fallback-title">${escapeHtml(label)}</span></div>`}
          <span class="discover-card-badge">${item.kind === "show" ? "TV show" : "Not added"}</span>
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

/** Alternates the two relevance-ordered lists, with exact title matches first. */
function mergeResults(movies, shows, query) {
  const merged = [];
  for (let i = 0; i < Math.max(movies.length, shows.length); i++) {
    if (movies[i]) merged.push(movies[i]);
    if (shows[i]) merged.push(shows[i]);
  }
  const wanted = normalizeOwnedTitle(query);
  const exact = (item) => Number(item.wellKnown !== false && normalizeOwnedTitle(item.title) === wanted);
  return merged.sort((a, b) => exact(b) - exact(a));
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
  // Both kinds are fetched whatever the switch says, so flipping it never waits.
  const [movies, shows] = await Promise.all([lumex.searchTmdbMovies(query), lumex.searchTmdbShows(query)]
    .map((request) => request.then((response) => response?.results || [], () => [])));
  // A newer keystroke or a cleared search wins over this response.
  if (seq !== discoverState.seq || query !== discoverQuery()) return;
  discoverState.query = query;
  discoverState.items = mergeResults(movies, shows, query);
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
  if (item?.kind === "show") LumexShows.openTmdbShow(item);
  else if (item) openDiscoverMoviePage(item);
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


return {
  indexSearchUrlKey,
  getIndexSearchTemplate,
  isValidIndexTemplate,
  openMovieOnIndex,
  getSearchType,
  syncDiscoverVisibility,
  discoverMovieFor,
  openDiscoverMoviePage,
};
}

window.LumexDiscoverSearch = { init: initDiscoverSearch };
})();
