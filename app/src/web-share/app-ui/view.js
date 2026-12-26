/**
 * DOM builders for the Web Sharing home page (app.html, styled by app-ui/app.css).
 *
 * The desktop library on the web: the same sidebar, Home shelves of landscape cards, poster grid and
 * movie page as src/renderer (app.js, app/card-art.js, app/movie-page.js). Class names match the
 * desktop's so app.css can mirror styles.css rule for rule. Untrusted text only ever goes through
 * textContent; icons are built with createElementNS from the constant path data below, and dynamic
 * sizes use CSSOM (`el.style.width`), which the site's CSP (style-src 'self') allows.
 *
 * No imports, so Node tests can load it with a tiny DOM stub.
 */

const SVG_NS = "http://www.w3.org/2000/svg";
const CIRCLE_9 = "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z";

/**
 * Line icons (24×24 viewBox), path data copied from the desktop (src/renderer/app/icons.js and
 * discover-watchlist.js). `sw` is the stroke width; a `{ d, fill: true }` entry is a filled shape
 * inside a line icon; `fill: true` makes the whole icon solid; `solid` fills and strokes it.
 * Only these constants become SVG; nothing is parsed as HTML.
 */
const ICON_PATHS = Object.freeze({
  play: { fill: true, d: ["M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"] },
  home: { sw: 1.8, d: ["M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8", "M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"] },
  playCircle: { sw: 1.8, d: [CIRCLE_9, { d: "M10 8 16 12 10 16Z", fill: true }] },
  star: { sw: 1.8, d: ["m12 3 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3-4.6-4.5 6.3-.9Z"] },
  bookmark: { sw: 1.9, d: ["m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"] },
  bookmarkFill: { sw: 1.8, solid: true, d: ["m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"] },
  clock: { sw: 1.8, d: [CIRCLE_9, "M12 7v5l3.5 2"] },
  eye: { sw: 2, d: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z", "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"] },
  film: { sw: 1.8, d: ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z", "M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"] },
  chevronLeft: { sw: 2.2, d: ["m15 18-6-6 6-6"] },
  chevronRight: { sw: 2.2, d: ["m9 18 6-6-6-6"] },
  sectionChevron: { sw: 2, d: ["m9 18 6-6-6-6"] },
  back: { sw: 2, d: ["m15 18-6-6 6-6"] },
  download: { sw: 1.9, d: ["M12 3v12", "m7 10 5 5 5-5", "M4 21h16"] },
  tv: { sw: 1.9, d: ["M4 7h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z", "m17 2-5 5-5-5"] },
  restart: { sw: 2, d: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"] },
  close: { sw: 2, d: ["M18 6 6 18", "M6 6l12 12"] },
  phone: { sw: 1.8, d: ["M9.5 2h5A2.5 2.5 0 0 1 17 4.5v15a2.5 2.5 0 0 1-2.5 2.5h-5A2.5 2.5 0 0 1 7 19.5v-15A2.5 2.5 0 0 1 9.5 2Z", "M11 18h2"] },
  plus: { sw: 1.8, d: ["M12 5v14", "M5 12h14"] },
  captions: { sw: 1.8, d: ["M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z", "M7 15h4", "M14 15h3", "M7 11h2", "M12 11h5"] },
  signOut: { sw: 1.9, d: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "m16 17 5-5-5-5", "M21 12H9"] },
});

/** `extraClass` joins "icon" on the <svg> (e.g. the sidebar section chevron). */
export function icon(doc, name, size = 18, extraClass = "") {
  const spec = ICON_PATHS[name];
  if (!spec) throw new Error(`Unknown icon ${name}`);
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", extraClass ? `icon ${extraClass}` : "icon");
  // tokens.css sizes every .icon at 18px; CSSOM (CSP-safe) keeps the size asked for.
  svg.style.width = `${size}px`;
  svg.style.height = `${size}px`;
  if (spec.fill) {
    svg.setAttribute("fill", "currentColor");
  } else {
    svg.setAttribute("fill", spec.solid ? "currentColor" : "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", String(spec.sw || 1.9));
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
  }
  for (const entry of spec.d) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", typeof entry === "string" ? entry : entry.d);
    if (typeof entry === "object" && entry.fill) {
      path.setAttribute("fill", "currentColor");
      path.setAttribute("stroke", "none");
    }
    svg.append(path);
  }
  return svg;
}

// ---------- Pure helpers ----------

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

/** The desktop movie page's label: "Resume 62:03" (minutes:seconds) with a resume point, else "Play". */
export function playLabel(item) {
  const resume = resumePosition(item?.progress);
  if (!resume) return "Play";
  return `Resume ${Math.floor(resume / 60)}:${String(Math.floor(resume % 60)).padStart(2, "0")}`;
}

export function titleOf(item) {
  return item?._parsed?.title || item?.name || "";
}

/** The desktop shows TMDB's original title on cards and the movie page when it has one. */
export function displayTitle(item) {
  return item?.originalTitle || titleOf(item);
}

/** Progress shown on cards: the resume point, total runtime, watched fraction and "… left". */
export function cardProgress(item) {
  const resume = resumePosition(item?.progress);
  const total = Number(item?.meta?.duration) || Number(item?.progress?.durationSec) || 0;
  const progress = resume && total > resume ? resume / total : 0;
  const timeLeft = progress ? `${formatDuration(Math.max(60, total - resume))} left` : "";
  return { resume, total, progress, timeLeft };
}

const titleCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

export function sortByTitle(items) {
  return [...items].sort((a, b) => titleCollator.compare(displayTitle(a), displayTitle(b)));
}

/** Movies the desktop's Recently Added counts: added in the past five days. */
export const RECENT_MOVIE_DAYS = 5;
export function isRecentMovie(item, now = Date.now()) {
  const at = Date.parse(item?.addedAt || "");
  return Number.isFinite(at) && at >= now - RECENT_MOVIE_DAYS * 24 * 60 * 60 * 1000 && at <= now;
}

/** Newest first by the date the movie joined the library; undated movies are left out. */
export function recentlyAdded(items, limit = 20) {
  return items
    .filter((item) => item.addedAt)
    .sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)))
    .slice(0, limit);
}

/** Search over title, original title, year, overview, genres and credits. */
export function searchItems(items, query) {
  const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...items];
  return items.filter((item) => {
    const text = [titleOf(item), item?.originalTitle, item?._parsed?.year, item?.overview, ...(item?.genres || []),
      ...(item?.cast || []), item?.director, ...(item?.writers || []), ...(item?.roles || []).flatMap((r) => [r.name, r.character])]
      .filter(Boolean).join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

/** Short facts: year · runtime. */
export function factsFor(item) {
  const facts = [];
  if (item?._parsed?.year) facts.push(item._parsed.year);
  const duration = formatDuration(item?.meta?.duration);
  if (duration) facts.push(duration);
  return facts;
}

export function qualityBadges(item) {
  const badges = Array.isArray(item?.badges) ? item.badges : [];
  const out = [];
  if (badges.some((b) => /^(4K|UHD|2160p)$/i.test(b))) out.push("4K");
  else if (badges.some((b) => /^(HD|1080p|720p)$/i.test(b))) out.push("HD");
  if (badges.some((b) => /^(DV|Dolby Vision)$/i.test(b))) out.push("Dolby Vision");
  else if (badges.some((b) => /^(HDR|HLG)/i.test(b))) out.push("HDR");
  return out;
}

/** The movie page synopsis excerpt: the first 235 characters, cut at a word, with an ellipsis. */
export const SYNOPSIS_EXCERPT = 235;
export function synopsisExcerpt(text) {
  const overview = String(text || "").trim();
  if (overview.length <= SYNOPSIS_EXCERPT) return overview;
  return overview.slice(0, SYNOPSIS_EXCERPT).replace(/\s+\S*$/, "").trimEnd() + "…";
}

function castInitials(name) {
  const words = name.split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] || "") + (words.length > 1 ? words.at(-1)[0] : "")).toUpperCase();
}

/** "(voice)" and "(uncredited)" become a muted tag so the character name scans cleanly. */
function splitCastCharacter(character = "") {
  const notes = [];
  const name = character.replace(/\s*\(([^()]{1,24})\)/g, (_, note) => { notes.push(note.trim()); return ""; }).trim();
  return { name, notes: notes.filter(Boolean) };
}

// ---------- DOM builders ----------

/** URLs that have loaded once, so re-renders never replay the image fade-in. */
export const loadedImageUrls = new Set();

function el(doc, tag, className = "", text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function img(doc, className, src, alt = "") {
  const node = el(doc, "img", loadedImageUrls.has(src) ? `${className} is-loaded` : className);
  node.alt = alt;
  node.decoding = "async";
  node.loading = "lazy";
  node.src = src;
  return node;
}

function button(doc, className, label) {
  const node = el(doc, "button", className);
  node.type = "button";
  if (label) node.setAttribute("aria-label", label);
  return node;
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

// ---------- Sidebar ----------

/** One sidebar row: icon, label and count, like the desktop's .sidebar-item. */
export function buildSidebarItem(doc, { id, label, iconName, count, active = false, title = "" }) {
  const item = el(doc, "button", active ? "sidebar-item active" : "sidebar-item");
  item.type = "button";
  item.dataset.sidebarFilter = id;
  item.setAttribute("aria-pressed", active ? "true" : "false");
  if (title) item.title = title;
  item.append(icon(doc, iconName, 18), el(doc, "span", "sidebar-item-label", label));
  if (count !== undefined) item.append(el(doc, "span", "chip-count", String(count)));
  return item;
}

/**
 * The sidebar nav: Home and Continue Watching, then the collapsible Library section (Favorites,
 * Watchlist, Recently Added, Unwatched). `counts` carries each list's size; `show` which rows apply.
 */
export function buildSidebarNav(doc, { active = "all", counts = {}, show = {}, libraryExpanded = true } = {}) {
  const top = el(doc, "div", "sidebar-group");
  top.append(buildSidebarItem(doc, { id: "all", label: "Home", iconName: "home", count: counts.all ?? 0, active: active === "all", title: "Home" }));
  if (show.continue && (counts.continue > 0 || active === "continue")) {
    top.append(buildSidebarItem(doc, {
      id: "continue", label: "Continue Watching", iconName: "playCircle", count: counts.continue ?? 0,
      active: active === "continue", title: "Movies with saved resume progress",
    }));
  }
  const rows = [
    { id: "favorites", label: "Favorites", iconName: "star", always: true },
    { id: "watchlist", label: "Watchlist", iconName: "bookmark", always: true, title: "Movies to watch next" },
    ...(show.recent ? [{ id: "recent", label: "Recently Added", iconName: "clock", title: `Movies added in the past ${RECENT_MOVIE_DAYS} days` }] : []),
    ...(show.unwatched ? [{ id: "unwatched", label: "Unwatched", iconName: "eye" }] : []),
  ].filter((row) => row.always || counts[row.id] > 0 || active === row.id);

  const section = el(doc, "div", "sidebar-section");
  const head = el(doc, "div", "sidebar-section-head");
  const toggle = button(doc, "sidebar-section-toggle", "Toggle Library");
  toggle.dataset.toggleLibrary = "true";
  toggle.setAttribute("aria-expanded", libraryExpanded ? "true" : "false");
  toggle.append(icon(doc, "sectionChevron", 12, "sidebar-section-chevron"), el(doc, "span", "", "Library"));
  head.append(toggle);
  const items = el(doc, "div", "sidebar-section-items");
  items.hidden = !libraryExpanded;
  for (const row of rows) {
    items.append(buildSidebarItem(doc, { ...row, count: counts[row.id] ?? 0, active: active === row.id }));
  }
  section.append(head, items);
  return [top, section];
}

// ---------- Me (the phone tab that replaces the sidebar's lists and footer) ----------

function meRow(doc, { label, iconName, detail = "", online = null, chevron = false, danger = false, href = "" }) {
  const row = href ? el(doc, "a", "me-row") : button(doc, "me-row");
  if (href) row.href = href;
  if (danger) row.classList.add("is-danger");
  row.append(icon(doc, iconName, 18), el(doc, "span", "me-row-label", label));
  if (detail || online !== null) {
    const info = el(doc, "span", "me-row-detail");
    if (online !== null) info.append(el(doc, "span", online ? "status-dot is-online" : "status-dot"));
    if (detail) info.append(el(doc, "span", "me-row-detail-text", detail));
    row.append(info);
  }
  if (chevron) row.append(icon(doc, "chevronRight", 14, "me-row-chevron"));
  return row;
}

function meGroup(doc, title, rows, extraClass = "") {
  const section = el(doc, "section", extraClass ? `me-section ${extraClass}` : "me-section");
  const heading = el(doc, "h3", "me-section-title", title);
  const group = el(doc, "div", "me-group");
  group.append(...rows);
  section.append(heading, group);
  return section;
}

/**
 * The Me page: who this is, the Library lists, then this device's settings and sign-out.
 * `lists` rows carry { id, label, iconName, count }; `settings` rows { action | href, label, iconName,
 * detail?, online? }; `transfers` is { summary, nodes } or null; `signOut` the last row's label.
 */
export function buildMePage(doc, { account = {}, lists = [], settings = [], transfers = null, signOut = "" } = {}) {
  const page = el(doc, "div", "me-page");

  const head = el(doc, "div", "me-account");
  const avatar = el(doc, "span", "me-avatar", account.initial || "L");
  avatar.setAttribute("aria-hidden", "true");
  const text = el(doc, "div", "me-account-text");
  text.append(el(doc, "strong", "me-account-name", account.name || "This device"));
  if (account.host) text.append(el(doc, "span", "me-account-host", account.host));
  if (account.status) {
    const status = el(doc, "span", "me-account-status");
    status.dataset.tone = account.status.tone || "idle";
    status.append(el(doc, "span", "status-dot"), el(doc, "span", "", account.status.text || ""));
    text.append(status);
  }
  head.append(avatar, text);
  page.append(head);

  if (lists.length) {
    page.append(meGroup(doc, "Library", lists.map((list) => {
      const row = meRow(doc, { label: list.label, iconName: list.iconName, detail: String(list.count ?? 0), chevron: true });
      row.dataset.meView = list.id;
      return row;
    })));
  }

  if (transfers) {
    const section = el(doc, "section", "me-section");
    const titleRow = el(doc, "div", "me-section-head");
    titleRow.append(el(doc, "h3", "me-section-title", "Transfers"));
    if (transfers.summary) titleRow.append(el(doc, "span", "me-section-note", transfers.summary));
    const group = el(doc, "div", "me-group me-transfers");
    const list = el(doc, "div", "transfers-list");
    list.append(...transfers.nodes);
    group.append(list);
    section.append(titleRow, group);
    page.append(section);
  }

  const rows = settings.map((setting) => {
    const row = meRow(doc, setting);
    if (setting.action) row.dataset.meAction = setting.action;
    return row;
  });
  if (signOut) {
    const out = meRow(doc, { label: signOut, iconName: "signOut", danger: true });
    out.dataset.meAction = "sign-out";
    rows.push(out);
  }
  if (rows.length) page.append(meGroup(doc, "Settings", rows));
  return page;
}

// ---------- Cards and shelves ----------

function cardShell(doc, item, idx, className) {
  const card = el(doc, "button", className);
  card.type = "button";
  card.dataset.idx = String(idx);
  const title = displayTitle(item);
  card.setAttribute("aria-label", item?._parsed?.year ? `${title} (${item._parsed.year})` : title);
  return card;
}

export function buildPosterFallback(doc, title) {
  const wrap = el(doc, "div", "poster-fallback");
  wrap.append(icon(doc, "film", 18), el(doc, "span", "poster-fallback-title", title));
  return wrap;
}

/** Portrait poster card: artwork only, with a thin progress bar when partly watched. */
export function buildPosterCard(doc, item, idx) {
  const card = cardShell(doc, item, idx, "movie-card");
  const { progress } = cardProgress(item);
  const frame = el(doc, "div", progress ? "card-poster has-progress" : "card-poster");
  if (item.poster) frame.append(img(doc, "poster-img", item.poster, displayTitle(item)));
  else frame.append(buildPosterFallback(doc, displayTitle(item)));
  if (progress) frame.append(progressBar(doc, "card-poster-progress", progress));
  card.append(frame);
  return card;
}

/**
 * A landscape card's artwork: the card backdrop; else the poster over a blurred, darkened copy of
 * itself; else the film placeholder. Image errors fall back through the same steps.
 */
export function buildCardArtMedia(doc, item) {
  if (item.cardBackdrop) return [img(doc, "card-art-backdrop poster-img", item.cardBackdrop)];
  if (item.poster) {
    const blur = img(doc, "card-art-poster-blur", item.poster);
    blur.setAttribute("aria-hidden", "true");
    return [blur, img(doc, "card-art-poster poster-img", item.poster)];
  }
  const placeholder = el(doc, "div", "card-art-placeholder");
  placeholder.append(icon(doc, "film", 18));
  return [placeholder];
}

/**
 * Landscape (16:9) Home shelf card, as on the desktop: TMDB's card backdrop, or the poster framed over
 * a blurred copy of itself; the title logo (or text); time left and a progress line when partly watched.
 * `resume` marks Continue Watching cards, which play right away.
 */
export function buildLandscapeCard(doc, item, idx, { resume = false } = {}) {
  const card = cardShell(doc, item, idx, "movie-card is-landscape");
  if (resume) card.dataset.resume = "true";
  const frame = el(doc, "div", "card-poster card-art");
  const media = el(doc, "div", "card-art-media");
  media.append(...buildCardArtMedia(doc, item));
  const overlay = el(doc, "div", "card-art-overlay");
  const titleSlot = el(doc, "div", "card-art-title");
  if (item.logo) titleSlot.append(img(doc, "card-art-logo", item.logo, displayTitle(item)));
  else titleSlot.append(el(doc, "span", "card-art-title-text", displayTitle(item)));
  overlay.append(titleSlot);
  const { progress, timeLeft } = cardProgress(item);
  if (timeLeft) {
    const row = el(doc, "div", "card-art-row");
    row.append(el(doc, "span", "card-art-meta", timeLeft));
    overlay.append(row);
  }
  if (progress) overlay.append(progressBar(doc, "card-art-progress", progress));
  frame.append(media, overlay);
  card.append(frame);
  return card;
}

/** A Home shelf: title, scroll arrows and a strip of landscape cards. Pushes each item to `rendered`. */
export function buildHomeRow(doc, id, title, items, rendered, { resume = false } = {}) {
  const section = el(doc, "section", "home-row");
  section.dataset.homeRow = id;
  const head = el(doc, "div", "home-section-head");
  const heading = el(doc, "h2", "home-row-title", title);
  heading.id = `homeRowTitle-${id}`;
  section.setAttribute("aria-labelledby", heading.id);
  const nav = el(doc, "div", "home-row-nav");
  nav.hidden = true;
  const prev = button(doc, "home-row-scroll-btn", `Scroll ${title} left`);
  prev.dataset.rowScroll = "prev";
  prev.title = "Scroll left";
  prev.append(icon(doc, "chevronLeft", 12));
  const next = button(doc, "home-row-scroll-btn", `Scroll ${title} right`);
  next.dataset.rowScroll = "next";
  next.title = "Scroll right";
  next.append(icon(doc, "chevronRight", 12));
  nav.append(prev, next);
  head.append(heading, nav);
  const strip = el(doc, "div", "home-row-strip is-landscape");
  for (const item of items) {
    strip.append(buildLandscapeCard(doc, item, rendered.length, { resume }));
    rendered.push(item);
  }
  section.append(head, strip);
  return section;
}

/** Home's All Movies section: a heading over the poster grid. */
export function buildHomeGrid(doc, id, title, items, rendered) {
  const section = el(doc, "section", "home-section");
  section.dataset.homeRow = id;
  const head = el(doc, "div", "home-section-head");
  const heading = el(doc, "h2", "home-row-title", title);
  heading.id = `homeRowTitle-${id}`;
  section.setAttribute("aria-labelledby", heading.id);
  head.append(heading);
  const grid = el(doc, "div", "home-grid");
  for (const item of items) {
    grid.append(buildPosterCard(doc, item, rendered.length));
    rendered.push(item);
  }
  section.append(head, grid);
  return section;
}

/** Cards for a list page (Favorites, a search…): poster cards, or landscape ones for Continue Watching. */
export function buildCards(doc, items, rendered, { landscape = false, resume = false } = {}) {
  return items.map((item) => {
    const card = landscape ? buildLandscapeCard(doc, item, rendered.length, { resume }) : buildPosterCard(doc, item, rendered.length);
    rendered.push(item);
    return card;
  });
}

export function buildEmpty(doc, title, hint, retryLabel = "") {
  const wrap = el(doc, "div", "empty");
  const iconBox = el(doc, "div", "empty-icon");
  iconBox.append(icon(doc, "film", 18));
  wrap.append(iconBox, el(doc, "strong", "", title));
  if (hint) wrap.append(el(doc, "span", "", hint));
  if (retryLabel) {
    const retry = button(doc, "btn btn-primary empty-action");
    retry.dataset.action = "retry-library";
    retry.textContent = retryLabel;
    wrap.append(retry);
  }
  return wrap;
}

// ---------- Movie page ----------

const FORMAT_LOGOS = Object.freeze({
  "Dolby Vision": "/assets/renderer/format-logos/dolby-vision.png",
  HDR: "/assets/renderer/format-logos/hdr.svg",
});

/** The hero's mono facts line: ★ 8.3 IMDb · 1995 · 2h 50m · 15 · 4K · Dolby Vision. */
function heroFacts(doc, item) {
  const parts = [];
  if (typeof item.rating === "number" && Number.isFinite(item.rating)) {
    const rating = el(doc, "span", "movie-page-imdb");
    rating.title = "IMDb rating";
    const star = el(doc, "span", "movie-rating-star", "★");
    star.setAttribute("aria-hidden", "true");
    rating.append(star, ` ${item.rating.toFixed(1)} `, el(doc, "span", "movie-page-imdb-label", "IMDb"));
    parts.push(rating);
  }
  for (const fact of factsFor(item)) parts.push(fact);
  if (item.certification) {
    const age = el(doc, "span", "movie-age-rating", item.certification);
    age.title = "Age rating (Sweden)";
    parts.push(age);
  }
  for (const badge of qualityBadges(item)) {
    if (badge === "4K") {
      parts.push(el(doc, "span", "movie-page-uhd", "4K"));
    } else if (FORMAT_LOGOS[badge]) {
      const logo = el(doc, "img", "movie-page-format-logo");
      logo.alt = badge;
      logo.decoding = "async";
      logo.src = FORMAT_LOGOS[badge];
      parts.push(logo);
    } else {
      parts.push(badge);
    }
  }
  if (!parts.length) return null;
  const line = el(doc, "p", "movie-page-facts");
  parts.forEach((part, i) => {
    if (i) line.append(" · ");
    line.append(part);
  });
  return line;
}

/** Bare icon toggle (Favorite, Watchlist) with aria-pressed; state shows only as icon color. */
function heroToggle(doc, action, on, { label, title, iconName, caption }) {
  const btn = button(doc, "btn movie-page-favorite", label);
  btn.dataset.action = action;
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.title = title;
  btn.append(icon(doc, iconName, 17), heroCaption(doc, caption));
  return btn;
}

function heroIconButton(doc, action, label, iconName, caption) {
  const btn = button(doc, "btn movie-page-icon-button", label);
  btn.dataset.action = action;
  btn.title = label;
  btn.append(icon(doc, iconName, 17), heroCaption(doc, caption));
  return btn;
}

/** A short word under the icon, shown only on phones (the button's aria-label already names it). */
function heroCaption(doc, text) {
  const caption = el(doc, "span", "movie-page-action-caption", text);
  caption.setAttribute("aria-hidden", "true");
  return caption;
}

const MOVIE_CAST_PREVIEW = 8;
const MOVIE_STUDIOS_PREVIEW = 2;

function buildCast(doc, roles, expanded) {
  const wrap = el(doc, "div", "movie-about-cast");
  const sub = el(doc, "div", "movie-about-subheading");
  sub.append(el(doc, "h3", "", "Cast"));
  if (roles.length > MOVIE_CAST_PREVIEW) {
    const more = button(doc, "btn movie-about-more");
    more.dataset.action = "toggle-cast";
    more.setAttribute("aria-expanded", expanded ? "true" : "false");
    more.setAttribute("aria-controls", "moviePageCast");
    more.textContent = expanded ? "Show less" : `Show all ${roles.length}`;
    sub.append(more);
  }
  const list = el(doc, "ul", "movie-cast-list");
  list.id = "moviePageCast";
  for (const { name, character, photo: photoUrl } of expanded ? roles : roles.slice(0, MOVIE_CAST_PREVIEW)) {
    const role = splitCastCharacter(character || "");
    const person = el(doc, "li", "movie-cast-person");
    const link = button(doc, "movie-cast-link");
    link.dataset.action = "search-person";
    link.dataset.person = name;
    link.title = `Find ${name} in the library`;
    const photo = el(doc, "span", "movie-cast-photo");
    photo.setAttribute("aria-hidden", "true");
    photo.append(el(doc, "span", "movie-cast-initials", castInitials(name)));
    // Over the initials, which stay visible until it loads and when the host has no photo.
    if (photoUrl) photo.append(img(doc, "movie-cast-image", photoUrl));
    link.append(photo, el(doc, "span", "movie-cast-name", name));
    if (role.name) link.append(el(doc, "span", "movie-cast-role", role.name));
    for (const note of role.notes) link.append(el(doc, "span", "movie-cast-note", note));
    person.append(link);
    list.append(person);
  }
  wrap.append(sub, list);
  return wrap;
}

function aboutFacts(doc, item, studiosExpanded) {
  const facts = [];
  const directors = String(item.director || "").split(/,\s*/).filter(Boolean);
  if (directors.length) facts.push([directors.length > 1 ? "Directors" : "Director", directors.join(", ")]);
  if (item.writers?.length) facts.push(["Writers", item.writers.join(", ")]);
  if (item.releaseDate) {
    const date = new Date(`${item.releaseDate}T00:00:00Z`);
    if (Number.isFinite(date.getTime())) {
      facts.push(["Released", new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(date)]);
    }
  }
  if (item.certification) facts.push(["Age rating (Sweden)", el(doc, "span", "movie-age-rating", item.certification)]);
  if (typeof item.rating === "number" && Number.isFinite(item.rating)) {
    const rating = el(doc, "span", "movie-about-rating");
    const star = el(doc, "span", "movie-rating-star", "★");
    star.setAttribute("aria-hidden", "true");
    rating.append(star, el(doc, "strong", "", item.rating.toFixed(1)), el(doc, "span", "movie-about-rating-scale", "/ 10"));
    facts.push(["IMDb rating", rating]);
  }
  if (item.originalLanguage) {
    let language = "";
    try {
      language = new Intl.DisplayNames(undefined, { type: "language", fallback: "none" }).of(item.originalLanguage) || "";
    } catch {
      // Unknown language code: leave the row out.
    }
    if (language) facts.push(["Original language", language]);
  }
  const studios = item.studios || [];
  if (studios.length) {
    const hidden = studiosExpanded ? 0 : Math.max(0, studios.length - MOVIE_STUDIOS_PREVIEW);
    const value = el(doc, "span", "", studios.slice(0, studios.length - hidden).join(", "));
    if (studios.length > MOVIE_STUDIOS_PREVIEW) {
      const more = button(doc, "btn movie-about-more is-inline");
      more.dataset.action = "toggle-studios";
      more.setAttribute("aria-expanded", studiosExpanded ? "true" : "false");
      more.textContent = hidden ? `+${hidden} more` : "Less";
      value.append(" ", more);
    }
    facts.push([studios.length > 1 ? "Studios" : "Studio", value]);
  }
  if (!facts.length) return null;
  const list = el(doc, "dl", "movie-about-facts");
  for (const [label, value] of facts) {
    const row = el(doc, "div", "movie-about-fact");
    const dd = el(doc, "dd");
    dd.append(value);
    row.append(el(doc, "dt", "", label), dd);
    list.append(row);
  }
  return list;
}

/** "About the movie": the cast (photos, or initials without one), then label/value facts. */
export function buildMovieAbout(doc, item, { castExpanded = false, studiosExpanded = false } = {}) {
  const roles = item.roles?.length ? item.roles : (item.cast || []).map((name) => ({ name, character: "" }));
  const facts = aboutFacts(doc, item, studiosExpanded);
  if (!roles.length && !facts) return null;
  const section = el(doc, "section", "movie-page-about movie-page-detail-section");
  section.setAttribute("aria-labelledby", "moviePageAboutTitle");
  const heading = el(doc, "div", "movie-page-detail-heading");
  const h2 = el(doc, "h2", "", "About the movie");
  h2.id = "moviePageAboutTitle";
  heading.append(h2);
  section.append(heading);
  if (roles.length) section.append(buildCast(doc, roles, castExpanded));
  if (facts) section.append(facts);
  if (typeof item.rating === "number" && Number.isFinite(item.rating)) {
    section.append(el(doc, "p", "movie-page-attribution", "Information courtesy of IMDb (https://www.imdb.com). Used with permission."));
  }
  if (item.roles?.length || item.releaseDate) {
    section.append(el(doc, "p", "movie-page-attribution", "Cast, credits and photos from TMDB. This product uses the TMDB API but is not endorsed or certified by TMDB."));
  }
  return section;
}

/** Every backdrop for the movie page hero, the main one first. */
export function movieBackdrops(item) {
  return [...new Set([item?.backdrop, ...(item?.backdrops || [])].filter(Boolean))];
}

/**
 * The desktop movie page (app/movie-page.js): backdrop hero with a 1 / N counter, title, genres, the
 * mono facts line, synopsis with More, Play plus bare icon toggles, Starring, and About the movie.
 * `ctx`: { role, screen, canEdit, canEditFavorites, canEditWatchlist, allowHistory, busy, synopsisExpanded,
 * castExpanded, studiosExpanded, backdrops, backdropIndex }. Actions carry data-action: play, play-start, favorite,
 * watchlist, choose-screen, close, toggle-synopsis, toggle-cast, toggle-studios, backdrop-next, search-person.
 */
export function buildMoviePage(doc, item, ctx = {}) {
  const allowHistory = ctx.allowHistory !== false;
  const canEditWatchlist = ctx.canEditWatchlist !== undefined ? Boolean(ctx.canEditWatchlist) : Boolean(ctx.canEdit);
  const canEditFavorites = ctx.canEditFavorites !== undefined ? Boolean(ctx.canEditFavorites) : Boolean(ctx.canEdit);
  const title = displayTitle(item);
  // The page passes its own (shuffled) order; it holds the same images as movieBackdrops(item).
  const backdrops = Array.isArray(ctx.backdrops) ? ctx.backdrops : movieBackdrops(item);
  const activeIndex = backdrops.length ? Math.min(Math.max(0, ctx.backdropIndex || 0), backdrops.length - 1) : 0;

  const overview = el(doc, "div", "movie-page-overview");
  const hero = el(doc, "div", backdrops.length ? "movie-page-hero has-backdrop" : "movie-page-hero");
  backdrops.forEach((url, i) => {
    const active = i === activeIndex;
    const backdrop = el(doc, "img", active ? "movie-page-backdrop is-active" : "movie-page-backdrop");
    backdrop.alt = "";
    backdrop.decoding = "async";
    // Only the shown backdrop loads now; the others load right before rotation shows them.
    if (active || loadedImageUrls.has(url)) backdrop.src = url;
    else backdrop.dataset.src = url;
    hero.append(backdrop);
  });
  if (backdrops.length > 1) {
    const nav = el(doc, "div", "movie-page-backdrop-nav");
    const count = button(doc, "movie-page-backdrop-count", `Next backdrop, showing ${activeIndex + 1} of ${backdrops.length}`);
    count.dataset.action = "backdrop-next";
    count.title = "Next backdrop";
    count.append(el(doc, "span", "movie-page-backdrop-current", String(activeIndex + 1)), ` / ${backdrops.length}`);
    nav.append(count);
    hero.append(nav);
  }
  const back = button(doc, "btn movie-page-back-button", "Back to library");
  back.dataset.action = "close";
  back.title = "Back to library";
  back.append(icon(doc, "back", 16));
  hero.append(back);

  const intro = el(doc, "div", "movie-page-intro");
  if (item.poster) intro.append(img(doc, "movie-page-poster", item.poster));
  const copy = el(doc, "div", "movie-page-copy");
  const summary = el(doc, "div", "movie-page-summary");
  const h1 = el(doc, "h1", "", title);
  h1.id = "moviePageTitle";
  h1.tabIndex = -1;
  summary.append(h1);
  if (item.genres?.length) summary.append(el(doc, "p", "movie-page-genres", item.genres.join(" · ")));
  const facts = heroFacts(doc, item);
  if (facts) summary.append(facts);
  const synopsisText = String(item.overview || "").trim();
  if (synopsisText) {
    const excerpt = synopsisExcerpt(synopsisText);
    const synopsis = el(doc, "p", "movie-page-synopsis");
    const textSpan = el(doc, "span", "", ctx.synopsisExpanded ? synopsisText : excerpt);
    textSpan.id = "moviePageSynopsis";
    synopsis.append(textSpan);
    if (excerpt !== synopsisText) {
      const more = button(doc, "btn movie-page-more");
      more.dataset.action = "toggle-synopsis";
      more.setAttribute("aria-controls", "moviePageSynopsis");
      more.setAttribute("aria-expanded", ctx.synopsisExpanded ? "true" : "false");
      more.textContent = ctx.synopsisExpanded ? "Less" : "More";
      synopsis.append(" ", more);
    }
    summary.append(synopsis);
  }

  const actions = el(doc, "div", "movie-page-actions movie-page-hero-actions");
  const resume = allowHistory ? resumePosition(item.progress) : 0;
  const play = button(doc, "btn btn-primary");
  play.dataset.action = "play";
  play.disabled = !item.playable || Boolean(ctx.busy);
  if (ctx.busy) play.setAttribute("aria-busy", "true");
  play.append(icon(doc, "play", 12), el(doc, "span", "", allowHistory ? playLabel(item) : "Play"));
  actions.append(play);
  if (resume && item.playable) {
    const restart = heroIconButton(doc, "play-start", "Play from the beginning", "restart", "Restart");
    restart.disabled = Boolean(ctx.busy);
    actions.append(restart);
  }
  if (canEditFavorites) {
    const on = item.favorite === true;
    actions.append(heroToggle(doc, "favorite", on, {
      label: "Favorite", title: on ? "Remove from Favorites" : "Add to Favorites", iconName: "star", caption: "Favorite",
    }));
  }
  if (canEditWatchlist) {
    const on = item.inWatchlist === true;
    const label = on ? "Remove from Watchlist" : "Add to Watchlist";
    actions.append(heroToggle(doc, "watchlist", on, { label, title: label, iconName: on ? "bookmarkFill" : "bookmark", caption: "Watchlist" }));
  }
  if (ctx.downloads?.length) {
    actions.append(heroIconButton(doc, "download", "Download to this device", "download", "Download"));
  }
  if (ctx.role === "remote") {
    actions.append(heroIconButton(doc, "choose-screen", ctx.screen?.name ? `Play on ${ctx.screen.name}` : "Choose a screen", "tv", "Screen"));
  }
  summary.append(actions);
  if (ctx.role === "remote") {
    const line = el(doc, "p", "movie-page-meta movie-page-screen");
    const name = ctx.screen?.name || "";
    line.append(
      el(doc, "span", ctx.screen?.online ? "status-dot is-online" : "status-dot"),
      el(doc, "span", "", name ? `Plays on ${name}${ctx.screen.online ? "" : " (offline)"}` : "Choose a screen to play on"),
    );
    summary.append(line);
  }
  if (!item.playable) {
    summary.append(el(doc, "p", "movie-page-meta movie-page-notice", item.unplayableReason || "This movie can't play in a browser."));
  }
  copy.append(summary);
  if (item.cast?.length) copy.append(el(doc, "p", "movie-page-starring", `Starring ${item.cast.join(", ")}`));
  intro.append(copy);
  hero.append(intro);
  overview.append(hero);
  const about = buildMovieAbout(doc, item, ctx);
  if (about) overview.append(about);
  return overview;
}

// ---------- Dialogs and transfers ----------

const DOWNLOAD_LABELS = Object.freeze({ "1080p": ["1080p", "Best for a phone"], "4k": ["4K", "Lower bitrate than the original"] });

/** The well-formed smaller copies in /api/movie/:id. */
export function movieDownloads(info) {
  return (Array.isArray(info?.downloads) ? info.downloads : [])
    .filter((copy) => Object.hasOwn(DOWNLOAD_LABELS, copy?.kind) && Number(copy.size) > 0);
}

/** A plain link, so the browser's own download manager saves the file and can pause it. */
export function buildDownloadChoice(doc, movieId, copy) {
  const [label, hint] = DOWNLOAD_LABELS[copy.kind];
  const link = el(doc, "a", "screen-choice download-choice");
  link.href = `/api/download/${movieId}/${copy.kind}`;
  link.setAttribute("download", "");
  const text = el(doc, "span", "screen-choice-text");
  text.append(el(doc, "strong", "", label), el(doc, "small", "", `${formatBytes(copy.size)} · ${hint}`));
  link.append(icon(doc, "download", 17), text);
  return link;
}

export function buildScreenChoice(doc, screen, selected) {
  const label = el(doc, "label", "screen-choice");
  const input = el(doc, "input");
  input.type = "radio";
  input.name = "screen";
  input.value = screen.deviceId;
  input.checked = Boolean(selected);
  const text = el(doc, "span", "screen-choice-text");
  text.append(el(doc, "strong", "", screen.name), el(doc, "small", "", screen.online ? "Online" : "Offline"));
  label.append(input, text, el(doc, "span", screen.online ? "status-dot is-online" : "status-dot"));
  return label;
}


const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];
const TRANSFER_STATUS_LABELS = Object.freeze({
  queued: "Queued",
  running: "Uploading",
  paused: "Paused",
  done: "Done",
  error: "Failed",
  cancelled: "Stopped",
});

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "";
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${BYTE_UNITS[unit]}`;
}

export function formatSpeed(bytesPerSec) {
  const formatted = formatBytes(bytesPerSec);
  return formatted ? `${formatted}/s` : "";
}

export function formatEta(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) return "";
  const total = Math.round(n);
  if (total < 60) return `${total}s left`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${m}m left`;
  return s > 0 ? `${m}m ${String(s).padStart(2, "0")}s left` : `${m}m left`;
}

export function transferMetaText(transfer) {
  const parts = [];
  const active = transfer.status === "queued" || transfer.status === "running" || transfer.status === "paused";
  if (typeof transfer.pct === "number" && Number.isFinite(transfer.pct) && active) {
    parts.push(`${Math.round(transfer.pct)}%`);
  }
  if (typeof transfer.bytes === "number" && transfer.bytes > 0) {
    const done = formatBytes(transfer.bytes);
    const total = typeof transfer.totalBytes === "number" && transfer.totalBytes > 0 ? formatBytes(transfer.totalBytes) : "";
    parts.push(total ? `${done} / ${total}` : done);
  }
  if (active && typeof transfer.speed === "number" && transfer.speed > 0) {
    parts.push(formatSpeed(transfer.speed));
  }
  if (active && typeof transfer.eta === "number" && transfer.eta >= 0) {
    const eta = formatEta(transfer.eta);
    if (eta) parts.push(transfer.exact === false ? `~${eta}` : eta);
  }
  if (parts.length) return parts.join(" · ");
  if (transfer.log) return transfer.log;
  if (transfer.stage) return transfer.stage;
  return TRANSFER_STATUS_LABELS[transfer.status] || transfer.status;
}

/** One row inside the Web Share Transfers popover. */
export function buildTransferRow(doc, transfer) {
  const row = el(doc, "div", "transfer-row");
  row.dataset.status = transfer.status;

  const head = el(doc, "div", "transfer-row-head");
  const titleWrap = el(doc, "div", "transfer-row-title-wrap");
  const title = el(doc, "strong", "transfer-row-title", transfer.title || transfer.filename || "Transfer");
  title.title = transfer.filename || transfer.title || "";
  titleWrap.append(title);
  if (transfer.remote) {
    titleWrap.append(el(doc, "span", "transfer-device-pill", transfer.deviceName || "Other desktop"));
  }
  head.append(titleWrap);

  const statusText = TRANSFER_STATUS_LABELS[transfer.status] || transfer.status;
  const statusEl = el(doc, "span", "transfer-row-status", statusText);
  statusEl.dataset.status = transfer.status;
  head.append(statusEl);

  if (transfer.canCancel) {
    const stop = button(doc, "btn btn-ghost transfer-stop-btn", `Stop ${transfer.title || "transfer"}`);
    stop.dataset.cancelJob = transfer.id;
    stop.textContent = "Stop";
    head.append(stop);
  }

  row.append(head);

  const active = transfer.status === "queued" || transfer.status === "running" || transfer.status === "paused";
  const hasPct = typeof transfer.pct === "number" && Number.isFinite(transfer.pct);
  if (active || transfer.status === "done") {
    const bar = el(doc, "div", "transfer-bar");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", transfer.title || "Transfer progress");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    const pct = transfer.status === "done" ? 100 : hasPct ? Math.max(0, Math.min(100, transfer.pct)) : 0;
    bar.setAttribute("aria-valuenow", String(Math.round(pct)));
    const fill = el(doc, "span", active && !hasPct ? "transfer-bar-fill is-indeterminate" : "transfer-bar-fill");
    if (transfer.status === "done" || hasPct) fill.style.width = `${pct.toFixed(1)}%`;
    bar.append(fill);
    row.append(bar);
  }

  row.append(el(doc, "div", "transfer-row-meta", transferMetaText(transfer)));
  return row;
}

export function buildTransfersEmpty(doc) {
  return el(doc, "p", "transfers-empty", "No active or recent transfers.");
}
