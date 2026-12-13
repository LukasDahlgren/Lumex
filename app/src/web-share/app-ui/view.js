/**
 * Library views for the Web Sharing site, built with the desktop renderer's markup and class names so
 * the desktop's own styles.css (served as /assets/renderer/styles.css) styles them identically.
 *
 * The desktop builds this markup as HTML strings inside app.js (renderMovieCard, renderHomeRow,
 * renderFolders, renderMoviePage). Those can't run here: they read app.js closure state, call desktop IPC
 * (movie descriptions, card art), and emit style="" attributes that the site's CSP (style-src 'self')
 * drops. So the structure is mirrored with createElement, untrusted text goes through textContent,
 * and the only HTML parsed is the constant ICONS below (copied verbatim from app.js; a test keeps
 * them in sync). Dynamic sizes use CSSOM (`el.style.width`), which CSP allows.
 *
 * Pure helpers mirror app.js semantics (resumePosition, formatDuration, playbackLabel) exactly.
 * No imports, so Node tests can load it with a tiny DOM stub.
 */

/** Desktop icons (app.js ICONS), verbatim. Only these constants are ever parsed as HTML. */
export const ICONS = Object.freeze({
  play: `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>`,
  info: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`,
  film: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/></svg>`,
  tv: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="7" width="20" height="15" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/></svg>`,
  chevronLeft: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`,
  chevronRight: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`,
  home: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
  star: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9Z"/></svg>`,
  playCircle: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polygon points="10 8 16 12 10 16 10 8" fill="currentColor" stroke="none"/></svg>`,
});

/** Format logos served from the desktop renderer folder (see the copy mapping in the integration notes). */
export const FORMAT_LOGOS = Object.freeze({
  hdr: "/assets/renderer/format-logos/hdr.svg",
  dolbyVision: "/assets/renderer/format-logos/dolby-vision.png",
});

// ---------- Pure helpers (mirror app.js) ----------

export function isPlaybackFinished(positionSec, durationSec) {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || !Number.isFinite(positionSec)) return false;
  return durationSec - positionSec <= Math.min(480, Math.max(5, durationSec * 0.06));
}

/** Where the viewer stopped, or 0 when there is nothing worth resuming. */
export function resumePosition(progress) {
  if (!progress || !Number.isFinite(progress.positionSec) || progress.positionSec <= 5) return 0;
  if (isPlaybackFinished(progress.positionSec, progress.durationSec)) return 0;
  return progress.positionSec;
}

export function formatDuration(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** The movie page's Play label: "Resume 12:34" (minutes:seconds, as on the desktop) or "Play". */
export function playLabel(item) {
  const resume = resumePosition(item?.progress);
  if (!resume) return "Play";
  const minutes = Math.floor(resume / 60);
  const seconds = Math.floor(resume % 60).toString().padStart(2, "0");
  return `Resume ${minutes}:${seconds}`;
}

export function titleOf(item) {
  return item?._parsed?.title || item?.name || "";
}

/** Progress shown on cards: the resume point, total runtime, watched fraction and "… left". */
export function cardProgress(item) {
  const resume = resumePosition(item?.progress);
  const total = Number(item?.meta?.duration) || Number(item?.progress?.durationSec) || 0;
  const progress = resume && total > resume ? resume / total : 0;
  const timeLeft = progress ? `${formatDuration(Math.max(60, total - resume))} left` : "";
  return { resume, total, progress, timeLeft };
}

/** Desktop sorts All Movies by title (its default sort). */
export function sortByTitle(items) {
  return [...items].sort((a, b) => titleOf(a).localeCompare(titleOf(b), undefined, { sensitivity: "base", numeric: true }));
}

/** Search over what the protocol carries: title, year, overview, genres, director and cast. */
export function searchItems(items, query) {
  const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...items];
  return items.filter((item) => {
    const text = [titleOf(item), item?._parsed?.year, item?.overview, item?.director, ...(item?.genres || []), ...(item?.cast || [])]
      .filter(Boolean).join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

/** Facts row pieces from the movie's badges: year · runtime · 4K/HD · HDR logo. */
export function factsFor(item) {
  const facts = [];
  if (typeof item?.rating === "number" && Number.isFinite(item.rating)) facts.push({ type: "rating", text: item.rating.toFixed(1) });
  if (item?._parsed?.year) facts.push({ type: "text", text: item._parsed.year });
  const duration = formatDuration(item?.meta?.duration);
  if (duration) facts.push({ type: "text", text: duration });
  const badges = Array.isArray(item?.badges) ? item.badges : [];
  if (badges.some((b) => /^(4K|UHD|2160p)$/i.test(b))) facts.push({ type: "uhd", text: "4K" });
  else if (badges.some((b) => /^(HD|1080p|720p)$/i.test(b))) facts.push({ type: "text", text: "HD" });
  if (badges.some((b) => /^(DV|Dolby Vision)$/i.test(b))) facts.push({ type: "logo", src: FORMAT_LOGOS.dolbyVision, alt: "Dolby Vision" });
  else if (badges.some((b) => /^(HDR|HLG)/i.test(b))) facts.push({ type: "logo", src: FORMAT_LOGOS.hdr, alt: "HDR" });
  return facts;
}

// ---------- DOM builders ----------

/**
 * URLs that have loaded once (the glue's capture-phase load listener fills it). Rebuilt images start
 * with `is-loaded` so searches and reloads never replay the poster fade and shimmer (app.js does the same).
 */
export const loadedImageUrls = new Set();

function artClass(base, url) {
  return url && loadedImageUrls.has(url) ? `${base} is-loaded` : base;
}

function el(doc, tag, className = "", text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Inserts one of the constant ICONS. Never pass anything else here. */
function appendIcon(node, name) {
  const markup = ICONS[name];
  if (typeof markup !== "string") throw new Error(`Unknown icon ${name}`);
  node.insertAdjacentHTML("beforeend", markup);
  return node;
}

function button(doc, className, label) {
  const node = el(doc, "button", className);
  node.type = "button";
  if (label) node.setAttribute("aria-label", label);
  return node;
}

export function buildPosterFallback(doc, title) {
  const wrap = el(doc, "div", "poster-fallback");
  appendIcon(wrap, "film");
  wrap.append(el(doc, "span", "poster-fallback-title", title));
  return wrap;
}

export function buildArtPlaceholder(doc) {
  return appendIcon(el(doc, "div", "card-art-placeholder"), "film");
}

/** One row of the screen picker, shaped like the desktop's folder picker choices. */
export function buildScreenChoice(doc, screen, selected) {
  const label = el(doc, "label", "folder-choice");
  label.setAttribute("role", "listitem");
  const input = el(doc, "input");
  input.type = "radio";
  input.name = "screen";
  input.value = screen.deviceId;
  input.checked = Boolean(selected);
  const text = el(doc, "span");
  text.append(el(doc, "strong", "", screen.name), el(doc, "small", "", screen.online ? "Online" : "Offline"));
  label.append(input, text);
  return label;
}

function progressBar(doc, className, fraction) {
  const bar = el(doc, "div", className);
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", "Watched");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", String(Math.round(fraction * 100)));
  const fill = el(doc, "span");
  fill.style.width = `${(fraction * 100).toFixed(1)}%`;
  bar.append(fill);
  return bar;
}

function cardShell(doc, item, idx, landscape) {
  const card = el(doc, "div", landscape ? "movie-card is-landscape" : "movie-card");
  card.dataset.idx = String(idx);
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  const title = titleOf(item);
  card.setAttribute("aria-label", item?._parsed?.year ? `${title} (${item._parsed.year})` : title);
  return card;
}

/** All Movies poster card: art only, a thin progress bar when partly watched (renderMovieCard). */
export function buildPosterCard(doc, item, idx) {
  const title = titleOf(item);
  const { progress } = cardProgress(item);
  const card = cardShell(doc, item, idx, false);
  const frame = el(doc, "div", progress ? "card-poster has-progress" : "card-poster");
  if (item.poster) {
    const img = el(doc, "img", artClass("poster-img", item.poster));
    img.src = item.poster;
    img.alt = title;
    img.loading = "lazy";
    img.decoding = "async";
    frame.append(img);
  } else {
    frame.append(buildPosterFallback(doc, title));
  }
  frame.append(el(doc, "div", "card-badges"));
  if (progress) frame.append(progressBar(doc, "card-poster-progress", progress));
  card.append(frame);
  return card;
}

/** Transparent TMDB title logo for a landscape card; the glue swaps in title text if it fails. */
export function buildCardLogo(doc, url, title) {
  const logo = el(doc, "img", "card-art-logo");
  logo.src = url;
  logo.alt = title;
  logo.decoding = "async";
  return logo;
}

/** A landscape card's art layer: TMDB card backdrop, else the poster framed over its blur, else a placeholder. */
export function buildCardArtMedia(doc, item) {
  const media = el(doc, "div", "card-art-media");
  if (item.cardBackdrop) {
    // TMDB landscape art (textless backdrop), as the desktop's renderCardArtMedia.
    const backdrop = el(doc, "img", artClass("card-art-backdrop poster-img", item.cardBackdrop));
    backdrop.src = item.cardBackdrop;
    backdrop.alt = "";
    backdrop.loading = "lazy";
    backdrop.decoding = "async";
    media.append(backdrop);
  } else if (item.poster) {
    const blur = el(doc, "img", "card-art-poster-blur");
    blur.src = item.poster;
    blur.alt = "";
    blur.setAttribute("aria-hidden", "true");
    blur.loading = "lazy";
    blur.decoding = "async";
    const poster = el(doc, "img", artClass("card-art-poster poster-img", item.poster));
    poster.src = item.poster;
    poster.alt = "";
    poster.loading = "lazy";
    poster.decoding = "async";
    media.append(blur, poster);
  } else {
    media.append(buildArtPlaceholder(doc));
  }
  return media;
}

/** Landscape shelf card. Without TMDB card art the desktop frames the poster over a blurred copy. */
export function buildLandscapeCard(doc, item, idx) {
  const title = titleOf(item);
  const { resume, progress, timeLeft } = cardProgress(item);
  const card = cardShell(doc, item, idx, true);
  const frame = el(doc, "div", "card-poster card-art");
  const media = buildCardArtMedia(doc, item);
  const overlay = el(doc, "div", "card-art-overlay");
  const titleSlot = el(doc, "div", "card-art-title");
  titleSlot.append(item.logo ? buildCardLogo(doc, item.logo, title) : el(doc, "span", "card-art-title-text", title));
  overlay.append(titleSlot);
  if (timeLeft) {
    const row = el(doc, "div", "card-art-row");
    row.append(el(doc, "span", "card-art-meta", timeLeft));
    overlay.append(row);
  }
  if (progress) overlay.append(progressBar(doc, "card-art-progress", progress));
  frame.append(media, overlay, el(doc, "div", "card-badges"));
  if (resume) {
    const info = button(doc, "card-info-btn", `Movie details for ${title}`);
    info.dataset.action = "open-page";
    info.dataset.idx = String(idx);
    info.title = "Movie details";
    appendIcon(info, "info");
    frame.append(info);
  }
  card.append(frame);
  return card;
}

function sectionHead(doc, id, title, scrollable) {
  const head = el(doc, "div", "home-section-head");
  const heading = el(doc, "h2", "home-row-title", title);
  heading.id = `homeRowTitle-${id}`;
  head.append(heading);
  if (scrollable) {
    const nav = el(doc, "div", "home-row-nav");
    nav.hidden = true;
    for (const [dir, icon, word] of [["prev", "chevronLeft", "left"], ["next", "chevronRight", "right"]]) {
      const btn = button(doc, "home-row-scroll-btn", `Scroll ${title} ${word}`);
      btn.dataset.rowScroll = dir;
      btn.title = `Scroll ${word}`;
      appendIcon(btn, icon);
      nav.append(btn);
    }
    head.append(nav);
  }
  return head;
}

/** A Home shelf of landscape cards (renderHomeRow). Pushes each item onto `rendered` for data-idx lookups. */
export function buildHomeRow(doc, id, title, items, rendered) {
  const section = el(doc, "section", "home-row");
  section.dataset.homeRow = id;
  section.setAttribute("aria-labelledby", `homeRowTitle-${id}`);
  const strip = el(doc, "div", "home-row-strip is-landscape");
  for (const item of items) {
    strip.append(buildLandscapeCard(doc, item, rendered.length));
    rendered.push(item);
  }
  section.append(sectionHead(doc, id, title, true), strip);
  return section;
}

/** The Home page's "All Movies" poster grid section. */
export function buildAllMoviesSection(doc, items, rendered) {
  const section = el(doc, "section", "home-section");
  section.dataset.homeRow = "all";
  section.setAttribute("aria-labelledby", "homeRowTitle-all");
  const grid = el(doc, "div", "home-grid");
  for (const item of items) {
    grid.append(buildPosterCard(doc, item, rendered.length));
    rendered.push(item);
  }
  section.append(sectionHead(doc, "all", "All Movies", false), grid);
  return section;
}

export function buildEmpty(doc, title, hint) {
  const box = el(doc, "div", "empty");
  box.append(appendIcon(el(doc, "div", "empty-icon"), "film"), el(doc, "strong", "", title), el(doc, "span", "", hint));
  return box;
}

function sidebarItem(doc, { icon, label, count, active, data }) {
  const btn = button(doc, active ? "sidebar-item active" : "sidebar-item");
  btn.setAttribute("aria-pressed", String(Boolean(active)));
  btn.title = label;
  for (const [key, value] of Object.entries(data)) btn.dataset[key] = value;
  appendIcon(btn, icon);
  btn.append(el(doc, "span", "sidebar-item-label", label), el(doc, "span", "chip-count", String(count)));
  return btn;
}

/**
 * The sidebar (renderFolders): Home and, when there is any, Continue Watching; then the Library group's
 * Favorites, which the desktop always lists.
 */
export function buildSidebarNav(doc, { homeCount, continueCount, favoritesCount = 0, active }) {
  const group = el(doc, "div", "sidebar-group");
  group.append(sidebarItem(doc, { icon: "home", label: "Home", count: homeCount, active: active === "home", data: { folderId: "" } }));
  if (continueCount > 0) {
    group.append(sidebarItem(doc, {
      icon: "playCircle", label: "Continue Watching", count: continueCount, active: active === "continue",
      data: { sidebarFilter: "continue" },
    }));
  }
  group.append(sidebarItem(doc, {
    icon: "star", label: "Favorites", count: favoritesCount, active: active === "favorites",
    data: { sidebarFilter: "favorites" },
  }));
  return group;
}

/** The hero's IMDb rating, as the desktop's heroRating: ★ 7.8 IMDb. */
function buildRating(doc, text) {
  const rating = el(doc, "span", "movie-page-imdb");
  rating.title = "IMDb rating";
  const star = el(doc, "span", "movie-rating-star", "★");
  star.setAttribute("aria-hidden", "true");
  rating.append(star, doc.createTextNode(` ${text} `), el(doc, "span", "movie-page-imdb-label", "IMDb"));
  return rating;
}

/**
 * The transparent TMDB title logo in place of the heading text (alt keeps the title for screen readers).
 * styles.css has no movie-page logo rule, so it is sized with CSSOM (CSP-safe); on error the glue puts
 * the title text back (data-title-logo).
 */
export function buildTitleLogo(doc, url, title) {
  const logo = el(doc, "img");
  logo.src = url;
  logo.alt = title;
  logo.decoding = "async";
  logo.dataset.titleLogo = "true";
  logo.style.display = "block";
  logo.style.maxWidth = "min(420px, 100%)";
  logo.style.maxHeight = "140px";
  logo.style.objectFit = "contain";
  logo.style.objectPosition = "left bottom";
  return logo;
}

/**
 * The movie page hero (renderMoviePage) with only what the LAN may do: play here (player devices) or
 * on a chosen screen (remotes). ctx: { role: "player"|"remote", screen: {name, online}|null }.
 */
export function buildMoviePage(doc, item, ctx = {}) {
  const title = titleOf(item);
  const overview = el(doc, "div", "movie-page-overview");
  const hero = el(doc, "div", item.backdrop ? "movie-page-hero has-backdrop" : "movie-page-hero");
  if (item.backdrop) {
    const backdrop = el(doc, "img", artClass("movie-page-backdrop is-active", item.backdrop));
    backdrop.src = item.backdrop;
    backdrop.alt = "";
    hero.append(backdrop);
  }
  const intro = el(doc, "div", "movie-page-intro");
  if (item.poster) {
    const poster = el(doc, "img", artClass("movie-page-poster", item.poster));
    poster.src = item.poster;
    poster.alt = "";
    intro.append(poster);
  }
  const copy = el(doc, "div", "movie-page-copy");
  const summary = el(doc, "div", "movie-page-summary");
  const heading = el(doc, "h1");
  heading.id = "moviePageTitle";
  heading.tabIndex = -1;
  if (item.logo) heading.append(buildTitleLogo(doc, item.logo, title));
  else heading.textContent = title;
  summary.append(heading);

  if (item.genres?.length) summary.append(el(doc, "p", "movie-page-genres", item.genres.join(" · ")));
  if (item.tagline) {
    const tagline = el(doc, "p", "movie-page-synopsis");
    tagline.append(el(doc, "em", "", item.tagline));
    summary.append(tagline);
  }
  if (item.overview) {
    const synopsis = el(doc, "p", "movie-page-synopsis");
    synopsis.append(el(doc, "span", "", item.overview));
    summary.append(synopsis);
  }

  const facts = factsFor(item);
  if (facts.length) {
    const p = el(doc, "p", "movie-page-facts");
    facts.forEach((fact, i) => {
      if (i) p.append(doc.createTextNode(" · "));
      if (fact.type === "rating") p.append(buildRating(doc, fact.text));
      else if (fact.type === "uhd") p.append(el(doc, "span", "movie-page-uhd", fact.text));
      else if (fact.type === "logo") {
        const img = el(doc, "img", "movie-page-format-logo");
        img.src = fact.src;
        img.alt = fact.alt;
        p.append(img);
      } else p.append(doc.createTextNode(fact.text));
    });
    summary.append(p);
  }

  const isRemote = ctx.role === "remote";
  const screen = ctx.screen || null;
  const resume = resumePosition(item.progress);
  const actions = el(doc, "div", "movie-page-actions movie-page-hero-actions");
  const play = button(doc, "btn btn-primary");
  play.dataset.pageAction = "play";
  appendIcon(play, "play");
  play.append(el(doc, "span", "", isRemote && screen ? `${playLabel(item)} on ${screen.name}` : playLabel(item)));
  actions.append(play);
  let restart = null;
  if (resume) {
    restart = button(doc, "btn");
    restart.dataset.pageAction = "play-start";
    restart.append(el(doc, "span", "", "Play from beginning"));
    actions.append(restart);
  }
  if (isRemote) {
    const pick = button(doc, "btn", "Choose a screen");
    pick.dataset.pageAction = "choose-screen";
    pick.title = "Choose the screen to play on";
    appendIcon(pick, "tv");
    pick.append(el(doc, "span", "", screen ? screen.name : "Choose screen"));
    actions.append(pick);
  }
  summary.append(actions);

  let notice = "";
  if (!item.playable) notice = item.unplayableReason || "This movie can't play in a browser. Play it in Lumex on the host.";
  else if (isRemote && !screen) notice = "No player screen is paired yet. Open this site on a screen and pair it as a Player.";
  else if (isRemote && !screen.online) notice = `${screen.name} is offline. Open /player on that screen to start playback.`;
  if (notice) {
    play.disabled = true;
    if (restart) restart.disabled = true;
    const p = el(doc, "p", "movie-page-meta", notice);
    p.setAttribute("role", "note");
    summary.append(p);
  }

  copy.append(summary);
  if (item.director) copy.append(el(doc, "p", "movie-page-starring", `Directed by ${item.director}`));
  if (item.cast?.length) copy.append(el(doc, "p", "movie-page-starring", `Starring ${item.cast.join(", ")}`));
  intro.append(copy);
  hero.append(intro);
  overview.append(hero);
  return overview;
}
