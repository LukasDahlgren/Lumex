/**
 * Landscape card art for the Home shelves (split out of app.js). app.js calls
 * `window.LumexCardArt.init(host)` where this code used to run.
 */
(() => {
"use strict";

function initCardArt(host) {
const { $, lumex, ICONS, LumexShows, escapeHtml, imageLoadedClass, safeImageUrl } = host;

// Lazy posters can wait indefinitely below the fold or beyond a shelf's edge.
// Only gate the shimmer here. Chromium still decides when to fetch each image.
function watchPosterShimmer(root) {
  const visibility = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      target.classList.toggle("poster-visible", isIntersecting);
    }
  });
  function watchPending() {
    visibility.disconnect();
    root.querySelectorAll(".card-poster.is-loading, .card-poster > .poster-img:not(.is-loaded, .is-failed, [hidden])")
      .forEach(el => visibility.observe(el));
  }
  // These containers replace their children on render. Release the old cards
  // without rescanning the list on progress updates inside individual cards.
  new MutationObserver(watchPending).observe(root, { childList: true });
  watchPending();
  for (const event of ["load", "error"]) {
    root.addEventListener(event, ({ target }) => {
      if (!target.matches(".poster-img")) return;
      visibility.unobserve(target);
      target.classList.remove("poster-visible");
    }, true);
  }
}

if (window.IntersectionObserver) {
  for (const id of ["movieList", "discoverResults", "moviePageContent"]) watchPosterShimmer($(id));
}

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


return { cardArtFor, renderCardArtMedia, renderCardArtTitle, handleCardArtImageError };
}

window.LumexCardArt = { init: initCardArt };
})();
