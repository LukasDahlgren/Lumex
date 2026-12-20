/**
 * DOM builders for the Web Sharing home page (app.html, styled by app-ui/app.css).
 *
 * A deliberately simple take on the desktop library: a hero, horizontal rows (Continue Watching,
 * Watchlist, Favorites, Recently Added), an All Movies grid and a detail sheet. Untrusted text only
 * ever goes through textContent; icons are built with createElementNS from the constant path data
 * below, and dynamic sizes use CSSOM (`el.style.width`), which the site's CSP (style-src 'self') allows.
 *
 * No imports, so Node tests can load it with a tiny DOM stub.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

/** Line icons (24×24 viewBox). Only these constants become SVG; nothing is parsed as HTML. */
const ICON_PATHS = Object.freeze({
  play: { fill: true, d: ["M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"] },
  info: { d: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z", "M12 16v-4", "M12 8h.01"] },
  film: { d: ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z", "M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"] },
  heart: { d: ["M19.5 12.6 12 20l-7.5-7.4A4.8 4.8 0 0 1 12 6.3a4.8 4.8 0 0 1 7.5 6.3Z"] },
  heartFilled: { fill: true, d: ["M19.5 12.6 12 20l-7.5-7.4A4.8 4.8 0 0 1 12 6.3a4.8 4.8 0 0 1 7.5 6.3Z"] },
  plus: { d: ["M12 5v14", "M5 12h14"] },
  check: { d: ["m5 12.5 4.5 4.5L19 7.5"] },
  restart: { d: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"] },
  close: { d: ["M18 6 6 18", "M6 6l12 12"] },
  chevronLeft: { d: ["m15 18-6-6 6-6"] },
  chevronRight: { d: ["m9 18 6-6-6-6"] },
  tv: { d: ["M4 7h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z", "m17 2-5 5-5-5"] },
});

export function icon(doc, name, size = 18) {
  const spec = ICON_PATHS[name];
  if (!spec) throw new Error(`Unknown icon ${name}`);
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon");
  // tokens.css sizes every .icon at 18px; CSSOM (CSP-safe) keeps the size asked for.
  svg.style.width = `${size}px`;
  svg.style.height = `${size}px`;
  if (spec.fill) {
    svg.setAttribute("fill", "currentColor");
  } else {
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.9");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
  }
  for (const d of spec.d) {
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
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

/** "Resume" when there is a resume point, else "Play". */
export function playLabel(item) {
  return resumePosition(item?.progress) ? "Resume" : "Play";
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

export function sortByTitle(items) {
  return [...items].sort((a, b) => titleOf(a).localeCompare(titleOf(b), undefined, { sensitivity: "base", numeric: true }));
}

/** Newest first by the date the movie joined the library; undated movies are left out. */
export function recentlyAdded(items, limit = 20) {
  return items
    .filter((item) => item.addedAt)
    .sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)))
    .slice(0, limit);
}

/** Search over title, year, overview and genres. */
export function searchItems(items, query) {
  const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...items];
  return items.filter((item) => {
    const text = [titleOf(item), item?._parsed?.year, item?.overview, ...(item?.genres || [])]
      .filter(Boolean).join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

/** Short facts: year · runtime · 4K/HD · HDR/DV. */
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

/**
 * The hero movie: something in progress with art first, then the Watchlist, Favorites, and finally
 * anything with a backdrop. `pick` chooses within a tier (tests pass a fixed one).
 */
export function pickHero({ continueItems = [], watchlistItems = [], favoriteItems = [], allItems = [] }, pick = (list) => list[0]) {
  const hasArt = (item) => Boolean(item?.backdrop);
  for (const tier of [continueItems.slice(0, 1), watchlistItems, favoriteItems, allItems]) {
    const withArt = tier.filter(hasArt);
    if (withArt.length) return pick(withArt);
  }
  return null;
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

export function buildPosterFallback(doc, title) {
  const wrap = el(doc, "div", "art-fallback");
  wrap.append(icon(doc, "film", 22), el(doc, "span", "art-fallback-title", title));
  return wrap;
}

function progressBar(doc, fraction) {
  const bar = el(doc, "div", "progress");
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

function cardShell(doc, item, idx, className) {
  const card = el(doc, "button", className);
  card.type = "button";
  card.dataset.idx = String(idx);
  const title = titleOf(item);
  card.setAttribute("aria-label", item?._parsed?.year ? `${title} (${item._parsed.year})` : title);
  return card;
}

/** Portrait poster card: artwork only, with a thin progress bar when partly watched. */
export function buildPosterCard(doc, item, idx) {
  const card = cardShell(doc, item, idx, "poster-card");
  const frame = el(doc, "div", "poster-frame");
  if (item.poster) frame.append(img(doc, "poster-img", item.poster));
  else frame.append(buildPosterFallback(doc, titleOf(item)));
  const { progress } = cardProgress(item);
  if (progress) frame.append(progressBar(doc, progress));
  card.append(frame);
  return card;
}

/** Continue Watching card: wide art with a title logo, progress and time left. Clicking resumes. */
export function buildWideCard(doc, item, idx) {
  const card = cardShell(doc, item, idx, "wide-card");
  card.dataset.resume = "true";
  const frame = el(doc, "div", "wide-frame");
  const art = item.cardBackdrop || item.backdrop;
  if (art) {
    frame.append(img(doc, "wide-img", art));
    if (item.logo) frame.append(img(doc, "wide-logo", item.logo, titleOf(item)));
    else frame.append(el(doc, "span", "wide-title-text", titleOf(item)));
  } else if (item.poster) {
    frame.classList.add("is-poster");
    frame.append(img(doc, "wide-poster", item.poster), el(doc, "span", "wide-title-text", titleOf(item)));
  } else {
    frame.append(buildPosterFallback(doc, titleOf(item)));
  }
  const play = el(doc, "span", "wide-play");
  play.append(icon(doc, "play", 16));
  frame.append(play);
  const { progress, timeLeft } = cardProgress(item);
  if (progress) frame.append(progressBar(doc, progress));
  const caption = el(doc, "span", "wide-caption");
  caption.append(el(doc, "span", "wide-caption-title", titleOf(item)));
  if (timeLeft) caption.append(el(doc, "span", "wide-caption-meta", timeLeft));
  card.append(frame, caption);
  return card;
}

/** A titled, horizontally scrolling row. Pushes each item to `rendered` so data-idx stays in order. */
export function buildRow(doc, id, title, items, rendered, { wide = false } = {}) {
  const section = el(doc, "section", "row");
  section.dataset.row = id;
  const head = el(doc, "div", "row-head");
  const heading = el(doc, "h2", "row-title", title);
  heading.id = `row-${id}`;
  section.setAttribute("aria-labelledby", heading.id);
  const nav = el(doc, "div", "row-nav");
  const prev = button(doc, "row-arrow", `Scroll ${title} left`);
  prev.dataset.rowScroll = "prev";
  prev.append(icon(doc, "chevronLeft", 18));
  const next = button(doc, "row-arrow", `Scroll ${title} right`);
  next.dataset.rowScroll = "next";
  next.append(icon(doc, "chevronRight", 18));
  nav.append(prev, next);
  head.append(heading, nav);
  const strip = el(doc, "div", wide ? "row-strip is-wide" : "row-strip");
  for (const item of items) {
    strip.append(wide ? buildWideCard(doc, item, rendered.length) : buildPosterCard(doc, item, rendered.length));
    rendered.push(item);
  }
  section.append(head, strip);
  return section;
}

/** Poster grid (All Movies, search results). */
export function buildGrid(doc, id, title, items, rendered, countLabel = "") {
  const section = el(doc, "section", "grid-section");
  section.dataset.row = id;
  const head = el(doc, "div", "row-head");
  const heading = el(doc, "h2", "row-title", title);
  heading.id = `row-${id}`;
  section.setAttribute("aria-labelledby", heading.id);
  head.append(heading);
  if (countLabel) head.append(el(doc, "span", "row-count", countLabel));
  const grid = el(doc, "div", "poster-grid");
  for (const item of items) {
    grid.append(buildPosterCard(doc, item, rendered.length));
    rendered.push(item);
  }
  section.append(head, grid);
  return section;
}

export function buildEmpty(doc, title, hint, retryLabel = "") {
  const wrap = el(doc, "div", "empty");
  wrap.append(icon(doc, "film", 28), el(doc, "p", "empty-title", title));
  if (hint) wrap.append(el(doc, "p", "empty-hint", hint));
  if (retryLabel) {
    const retry = button(doc, "btn btn-quiet");
    retry.dataset.action = "retry-library";
    retry.textContent = retryLabel;
    wrap.append(retry);
  }
  return wrap;
}

function titleBlock(doc, item, className, headingTag) {
  const heading = el(doc, headingTag, className);
  if (item.logo) heading.append(img(doc, `${className}-logo`, item.logo, titleOf(item)));
  else heading.textContent = titleOf(item);
  return heading;
}

function metaLine(doc, item) {
  const line = el(doc, "div", "meta-line");
  if (typeof item.rating === "number" && Number.isFinite(item.rating)) {
    line.append(el(doc, "span", "meta-rating", `★ ${item.rating.toFixed(1)}`));
  }
  for (const fact of factsFor(item)) line.append(el(doc, "span", "meta-fact", fact));
  for (const badge of qualityBadges(item)) line.append(el(doc, "span", "meta-badge", badge));
  return line;
}

/** Labelled icon toggle for Favorites / Watchlist. `on` sets aria-pressed. */
function listToggle(doc, action, on, labels) {
  const btn = button(doc, "btn btn-round");
  btn.dataset.action = action;
  btn.setAttribute("aria-pressed", on ? "true" : "false");
  btn.setAttribute("aria-label", on ? labels.on : labels.off);
  btn.title = on ? labels.on : labels.off;
  btn.append(icon(doc, on ? labels.iconOn : labels.iconOff, 18));
  return btn;
}

/** Big home hero: backdrop, logo or title, facts, short overview, Play/Resume and More Info. */
export function buildHero(doc, item, idx) {
  const hero = el(doc, "section", "hero");
  hero.dataset.idx = String(idx);
  hero.setAttribute("aria-label", `Featured: ${titleOf(item)}`);
  const media = el(doc, "div", "hero-media");
  media.append(img(doc, "hero-img", item.backdrop));
  hero.append(media, el(doc, "div", "hero-shade"));
  const body = el(doc, "div", "hero-body");
  body.append(titleBlock(doc, item, "hero-title", "h1"), metaLine(doc, item));
  if (item.overview) body.append(el(doc, "p", "hero-overview", item.overview));
  const actions = el(doc, "div", "hero-actions");
  const play = button(doc, "btn btn-primary");
  play.dataset.action = "play";
  play.append(icon(doc, "play", 16), el(doc, "span", "", playLabel(item)));
  const info = button(doc, "btn btn-glass");
  info.dataset.action = "info";
  info.append(icon(doc, "info", 18), el(doc, "span", "", "More info"));
  actions.append(play, info);
  const { progress, timeLeft } = cardProgress(item);
  if (progress) {
    const wrap = el(doc, "div", "hero-progress");
    wrap.append(progressBar(doc, progress), el(doc, "span", "", timeLeft));
    body.append(actions, wrap);
  } else {
    body.append(actions);
  }
  hero.append(body);
  return hero;
}

/**
 * Detail sheet content. `ctx`: { role, screen, canEdit, canEditFavorites, canEditWatchlist, allowHistory, busy }.
 * Actions carry data-action: play, play-start, favorite, watchlist, choose-screen, close.
 */
export function buildDetail(doc, item, ctx = {}) {
  const allowHistory = ctx.allowHistory !== false;
  const canEditWatchlist = ctx.canEditWatchlist !== undefined ? Boolean(ctx.canEditWatchlist) : Boolean(ctx.canEdit);
  const canEditFavorites = ctx.canEditFavorites !== undefined ? Boolean(ctx.canEditFavorites) : Boolean(ctx.canEdit);

  const wrap = el(doc, "div", "detail-inner");
  const top = el(doc, "div", item.backdrop ? "detail-art" : "detail-art is-empty");
  if (item.backdrop) top.append(img(doc, "detail-img", item.backdrop));
  else if (item.poster) top.append(img(doc, "detail-img is-poster", item.poster));
  top.append(el(doc, "div", "detail-shade"));
  const close = button(doc, "btn btn-round detail-close", "Close");
  close.dataset.action = "close";
  close.append(icon(doc, "close", 18));
  top.append(close);

  const head = el(doc, "div", "detail-head");
  const title = titleBlock(doc, item, "detail-title", "h2");
  title.id = "detailTitle";
  head.append(title);

  const actions = el(doc, "div", "detail-actions");
  const resume = allowHistory ? resumePosition(item.progress) : 0;
  const play = button(doc, "btn btn-primary");
  play.dataset.action = "play";
  play.disabled = !item.playable || Boolean(ctx.busy);
  play.append(icon(doc, "play", 16), el(doc, "span", "", allowHistory ? playLabel(item) : "Play"));
  actions.append(play);
  if (resume && item.playable) {
    const restart = button(doc, "btn btn-round", "Play from the beginning");
    restart.title = "Play from the beginning";
    restart.dataset.action = "play-start";
    restart.disabled = Boolean(ctx.busy);
    restart.append(icon(doc, "restart", 18));
    actions.append(restart);
  }
  if (canEditWatchlist) {
    actions.append(
      listToggle(doc, "watchlist", item.inWatchlist === true, {
        on: "Remove from Watchlist", off: "Add to Watchlist", iconOn: "check", iconOff: "plus",
      }),
    );
  }
  if (canEditFavorites) {
    actions.append(
      listToggle(doc, "favorite", item.favorite === true, {
        on: "Remove from Favorites", off: "Add to Favorites", iconOn: "heartFilled", iconOff: "heart",
      }),
    );
  }
  head.append(actions);
  top.append(head);
  wrap.append(top);

  const body = el(doc, "div", "detail-body");
  body.append(metaLine(doc, item));
  if (allowHistory) {
    const { progress, timeLeft } = cardProgress(item);
    if (progress) {
      const p = el(doc, "div", "detail-progress");
      p.append(progressBar(doc, progress), el(doc, "span", "", timeLeft));
      body.append(p);
    }
  }
  if (item.tagline) body.append(el(doc, "p", "detail-tagline", item.tagline));
  if (item.overview) body.append(el(doc, "p", "detail-overview", item.overview));
  if (item.genres?.length) body.append(el(doc, "p", "detail-genres", item.genres.join(" · ")));
  if (!item.playable) {
    body.append(el(doc, "p", "detail-notice", item.unplayableReason || "This movie can't play in a browser."));
  }
  if (ctx.role === "remote") {
    const row = el(doc, "div", "detail-screen");
    row.append(el(doc, "span", "detail-screen-label", "Play on"));
    const pick = button(doc, "btn btn-quiet");
    pick.dataset.action = "choose-screen";
    const dot = el(doc, "span", ctx.screen?.online ? "status-dot is-online" : "status-dot");
    pick.append(icon(doc, "tv", 16), el(doc, "span", "", ctx.screen?.name || "Choose a screen"), dot);
    row.append(pick);
    body.append(row);
  }
  wrap.append(body);
  return wrap;
}

/** One row of the screen picker dialog. */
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
