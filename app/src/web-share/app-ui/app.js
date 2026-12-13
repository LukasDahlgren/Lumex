/**
 * Lumex Web Sharing: the app-style library page (app.html).
 *
 * Glue between the paired-device API (/assets/api.js, used read-only), the read-only bridge, the
 * desktop's Home shelf ranking (window.LumexShelves from /assets/renderer/home-shelves.js) and the
 * desktop-markup builders in view.js. Desktop-only actions (download, clean, delete, settings, Drive)
 * have no markup here at all. Pairing happens on "/", so an unpaired browser is sent there.
 */

import {
  connectEvents,
  getScreens,
  getSession,
  onUnpaired,
  sendCommand,
  setupKeyboardNav,
  unpairDevice,
} from "/assets/api.js";
import { createWebBridge } from "./bridge.js";
import * as view from "./view.js";

const $ = (id) => document.getElementById(id);
const SELECTED_SCREEN_KEY = "lumex_selected_screen_id"; // shared with assets/library.js
const mainPane = $("mainPane");

// The only `lumex` this page has: read-only, everything else rejects without touching the network.
const lumex = createWebBridge({ fetch: window.fetch.bind(window) });
Object.defineProperty(window, "lumex", { value: lumex, writable: false, configurable: false });

const shelfMemo = window.LumexShelves?.createShelfMemo?.() || null;

const state = {
  session: null,
  items: [],
  continueIds: [],
  screens: [],
  selectedScreenId: readStoredScreen(),
  view: "home", // "home" | "continue" | "favorites"
  query: "",
  rendered: [],
  page: null, // { id, scrollTop }
  events: null,
};

function readStoredScreen() {
  try { return sessionStorage.getItem(SELECTED_SCREEN_KEY) || ""; } catch { return ""; }
}

function storeScreen(id) {
  try { sessionStorage.setItem(SELECTED_SCREEN_KEY, id); } catch { /* kept for this page only */ }
}

function goPair() {
  state.events?.close();
  window.location.replace("/");
}

// ---------- Toast (desktop markup, CSSOM only) ----------

let toastTimer = 0;
function showToast(message, tone = "info") {
  const toast = $("toast");
  $("toastText").textContent = message;
  toast.classList.remove("ok", "err");
  if (tone === "ok") toast.classList.add("ok");
  if (tone === "error") toast.classList.add("err");
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

// ---------- Library rendering ----------

const byId = () => new Map(state.items.map((item) => [item.id, item]));

function continueItems() {
  const map = byId();
  return state.continueIds.map((id) => map.get(id)).filter(Boolean);
}

/** Favorites in title order, as the desktop's Favorites shelf and filter. */
function favoriteItems() {
  return view.sortByTitle(state.items.filter((item) => item.favorite));
}

function statsBar(shown, total) {
  const bar = $("statsBar");
  const count = document.createElement("span");
  const strong = document.createElement("strong");
  strong.textContent = String(shown);
  count.append(strong, document.createTextNode(shown !== total ? ` of ${total}` : ` ${total === 1 ? "movie" : "movies"}`));
  const sep = document.createElement("span");
  sep.className = "sep";
  sep.textContent = "·";
  const host = document.createElement("span");
  host.textContent = `Streaming from ${state.session?.hostName || "Lumex"}`;
  bar.replaceChildren(count, sep, host);
}

function renderSidebar() {
  const active = state.query ? "" : state.view;
  $("folderNav").replaceChildren(view.buildSidebarNav(document, {
    homeCount: state.items.length,
    continueCount: continueItems().length,
    favoritesCount: favoriteItems().length,
    active,
  }));
}

function renderMovies() {
  renderSidebar();
  const list = $("movieList");
  const rendered = [];
  const query = state.query.trim();
  const total = state.items.length;
  list.classList.remove("is-home", "is-continue-page");
  document.body.classList.toggle("library-home", !query && state.view === "home");

  if (query) {
    $("pageTitle").textContent = "";
    const matches = view.sortByTitle(view.searchItems(state.items, query));
    statsBar(matches.length, total);
    if (!matches.length) {
      const p = document.createElement("p");
      p.className = "search-no-match";
      p.textContent = `No movies in your library match "${query}"`;
      list.replaceChildren(p);
    } else {
      list.replaceChildren(...matches.map((item) => {
        const card = view.buildPosterCard(document, item, rendered.length);
        rendered.push(item);
        return card;
      }));
    }
  } else if (state.view === "continue") {
    $("pageTitle").textContent = "Continue Watching";
    const items = continueItems();
    statsBar(items.length, items.length);
    list.classList.add("is-continue-page");
    list.replaceChildren(...items.map((item) => {
      const card = view.buildLandscapeCard(document, item, rendered.length);
      rendered.push(item);
      return card;
    }));
    if (!items.length) list.replaceChildren(view.buildEmpty(document, "Nothing in progress", "Movies you start watching show up here."));
  } else if (state.view === "favorites") {
    $("pageTitle").textContent = "Favorites";
    const items = favoriteItems();
    statsBar(items.length, items.length);
    list.replaceChildren(...items.map((item) => {
      const card = view.buildPosterCard(document, item, rendered.length);
      rendered.push(item);
      return card;
    }));
    if (!items.length) list.replaceChildren(view.buildEmpty(document, "No favorites yet", "Movies marked as favorites in Lumex on the host show up here."));
  } else {
    $("pageTitle").textContent = "";
    statsBar(total, total);
    if (!total) {
      list.replaceChildren(view.buildEmpty(document, "No shared movies yet", "Choose movies to share in Lumex on the host computer."));
    } else {
      list.classList.add("is-home");
      const sections = [];
      const cont = continueItems();
      if (cont.length) sections.push(view.buildHomeRow(document, "continue", "Continue Watching", cont, rendered));
      const favs = favoriteItems();
      if (favs.length) sections.push(view.buildHomeRow(document, "favorites", "Favorites", favs, rendered));
      // Desktop Home shelves, never repeating Continue Watching or Favorites. Row ids are prefixed as on the desktop.
      const shelves = shelfMemo ? shelfMemo(state.items, { now: Date.now(), exclude: [...cont, ...favs] }) : [];
      for (const shelf of shelves) {
        sections.push(view.buildHomeRow(document, `shelf-${shelf.id}`, shelf.title, shelf.items, rendered));
      }
      sections.push(view.buildAllMoviesSection(document, view.sortByTitle(state.items), rendered));
      list.replaceChildren(...sections);
      list.querySelectorAll(".home-row-strip").forEach((strip) => {
        strip.addEventListener("scroll", syncRowScrollButtons, { passive: true });
      });
      queueMicrotask(syncRowScrollButtons);
    }
  }
  state.rendered = rendered;
}

/** Shows a shelf's scroll arrows only when it overflows (syncHomeRowScrollButtons). */
function syncRowScrollButtons() {
  document.querySelectorAll("#movieList .home-row").forEach((section) => {
    const strip = section.querySelector(".home-row-strip");
    const nav = section.querySelector(".home-row-nav");
    if (!strip || !nav) return;
    const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
    nav.hidden = maxScroll <= 2;
    if (nav.hidden) return;
    const prev = nav.querySelector('[data-row-scroll="prev"]');
    const next = nav.querySelector('[data-row-scroll="next"]');
    if (prev) prev.disabled = strip.scrollLeft <= 1;
    if (next) next.disabled = strip.scrollLeft >= maxScroll - 1;
  });
}

function scrollRowStrip(btn) {
  const strip = btn.closest(".home-row")?.querySelector(".home-row-strip");
  if (!strip) return;
  const delta = Math.max(240, Math.round(strip.clientWidth * 0.8));
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  strip.scrollBy({ left: btn.dataset.rowScroll === "next" ? delta : -delta, behavior: reduced ? "auto" : "smooth" });
}

// ---------- Movie page ----------

function currentScreen() {
  return state.screens.find((s) => s.deviceId === state.selectedScreenId) || null;
}

function pickDefaultScreen() {
  if (currentScreen() || !state.screens.length) {
    if (!state.screens.length) state.selectedScreenId = "";
    return;
  }
  const first = state.screens.find((s) => s.online) || state.screens[0];
  state.selectedScreenId = first.deviceId;
  storeScreen(first.deviceId);
}

function renderMoviePage() {
  if (!state.page) return;
  const item = byId().get(state.page.id);
  if (!item) return closeMoviePage(false);
  const focusedAction = document.activeElement?.dataset?.pageAction;
  $("moviePageContent").replaceChildren(view.buildMoviePage(document, item, {
    role: state.session?.role,
    screen: currentScreen(),
  }));
  if (focusedAction) $("moviePageContent").querySelector(`[data-page-action="${focusedAction}"]`)?.focus({ preventScroll: true });
}

/** Adds what /api/movie/:id knows about the picture (4K, HDR) to the facts row; optional. */
function loadMovieInfo(item) {
  lumex.getMovieInfo(item.id).then((info) => {
    const pb = info?.playback;
    if (!pb) return;
    const badges = new Set(item.badges);
    if (Number(pb.width) >= 3200) badges.add("4K");
    else if (Number(pb.width) >= 1200) badges.add("HD");
    if (typeof pb.hdr === "string" && pb.hdr !== "SDR") badges.add(pb.hdr);
    item.badges = [...badges];
    if (state.page?.id === item.id) renderMoviePage();
  }).catch(() => {});
}

function openMoviePage(item, { push = true } = {}) {
  if (!item) return;
  const wasOpen = Boolean(state.page);
  state.page = { id: item.id, scrollTop: wasOpen ? state.page.scrollTop : mainPane.scrollTop };
  $("moviePage").classList.add("slide-in");
  $("moviePage").hidden = false;
  $("moviePageBack").disabled = false;
  $("railBackBtn").hidden = false;
  renderMoviePage();
  loadMovieInfo(item);
  if (push) history.pushState({ movieId: item.id }, "");
  $("moviePageTitle")?.focus({ preventScroll: true });
  mainPane.scrollTo(0, 0);
}

function closeMoviePage(restoreFocus = true) {
  if (!state.page) return;
  const { id, scrollTop } = state.page;
  state.page = null;
  $("moviePage").hidden = true;
  $("moviePage").classList.remove("slide-in");
  $("moviePageContent").replaceChildren();
  $("moviePageBack").disabled = true;
  $("railBackBtn").hidden = true;
  mainPane.scrollTo(0, scrollTop);
  if (restoreFocus) {
    const idx = state.rendered.findIndex((m) => m.id === id);
    ($("movieList").querySelector(`.movie-card[data-idx="${idx}"]`) || $("searchInput")).focus({ preventScroll: true });
  }
}

/** UI back: unwind the history entry the page pushed, so browser Back and our Back agree. */
function navigateBack() {
  if (!state.page) return;
  if (history.state?.movieId) history.back();
  else closeMoviePage();
}

// ---------- Playback (same flow as assets/library.js) ----------

async function play(item, fromStart) {
  if (!item) return;
  if (!item.playable) {
    showToast(item.unplayableReason || "This movie can't play in a browser.", "error");
    return;
  }
  const startSec = fromStart ? 0 : Math.floor(view.resumePosition(item.progress));

  if (state.session?.role === "player") {
    const target = new URL("/player", window.location.origin);
    target.searchParams.set("movieId", item.id);
    if (startSec > 0) target.searchParams.set("startSec", String(startSec));
    window.location.href = target.pathname + target.search;
    return;
  }

  const screen = currentScreen();
  if (!screen) {
    openScreenDialog();
    return;
  }
  if (!screen.online) {
    showToast(`${screen.name} is offline.`, "error");
    return;
  }
  const buttons = $("moviePageContent").querySelectorAll("[data-page-action^='play']");
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const command = { type: "play", screenId: screen.deviceId, movieId: item.id };
    if (startSec > 0) command.startSec = startSec;
    const res = await sendCommand(command);
    if (res && res.ok === false) {
      showToast(res.error || `Could not start playback on ${screen.name}.`, "error");
      renderMoviePage();
      return;
    }
    const remote = new URL("/remote", window.location.origin);
    remote.searchParams.set("screenId", screen.deviceId);
    window.location.href = remote.pathname + remote.search;
  } catch (err) {
    if (err?.status !== 401) {
      showToast("Failed to send the play command.", "error");
      renderMoviePage();
    }
  }
}

// ---------- Screens (remote devices) ----------

function renderScreenPicker() {
  const isRemote = state.session?.role === "remote";
  $("screenPickerWrap").hidden = !isRemote;
  if (!isRemote) return;
  pickDefaultScreen();
  const screen = currentScreen();
  $("screenPickerName").textContent = screen ? screen.name : "No screens";
  $("screenPickerDot").style.background = screen?.online ? "var(--green)" : "";
  renderMoviePage();
}

function openScreenDialog() {
  const list = $("screenChoices");
  list.replaceChildren(...state.screens.map((s) => view.buildScreenChoice(document, s, s.deviceId === state.selectedScreenId)));
  $("screenChoicesEmpty").hidden = state.screens.length > 0;
  $("screenDialog").showModal();
}

// ---------- Search & sidebar ----------

function setQuery(value) {
  state.query = value;
  if ($("searchInput").value !== value) $("searchInput").value = value;
  $("clearSearchBtn").classList.toggle("visible", Boolean(value));
  $("searchKbd").style.display = value ? "none" : "";
  if (state.page && value) navigateBack();
  renderMovies();
}

function goHome() {
  state.view = "home";
  if (state.page) navigateBack();
  setQuery("");
}

const collapseQuery = window.matchMedia("(max-width: 959px)");

function setSidebarOpen(open) {
  const collapsed = document.body.classList.contains("sidebar-collapsed");
  const next = Boolean(open) && collapsed;
  document.body.classList.toggle("sidebar-open", next);
  $("sidebarOpenBtn").setAttribute("aria-expanded", String(next));
  $("sidebarCloseBtn").tabIndex = next ? 0 : -1;
  $("sidebar").inert = collapsed && !next;
}

function applySidebarCollapse() {
  document.body.classList.toggle("sidebar-collapsed", collapseQuery.matches);
  setSidebarOpen(false);
}

function setConnection(connected) {
  $("connectionStatus").dataset.tone = connected ? "ok" : "warn";
  $("connectionText").textContent = connected ? "Connected" : "Reconnecting";
}

// ---------- Wiring ----------

function cardItem(target) {
  const card = target.closest?.(".movie-card[data-idx]");
  return card ? { card, item: state.rendered[Number(card.dataset.idx)] } : null;
}

function activateCard(target) {
  const info = target.closest?.("[data-action='open-page']");
  if (info) return openMoviePage(state.rendered[Number(info.dataset.idx)]);
  const hit = cardItem(target);
  if (!hit?.item) return;
  // Continue Watching cards resume on click, like the desktop; the info button opens the page.
  const resumes = hit.card.closest("[data-home-row='continue'], #movieList.is-continue-page");
  if (resumes && view.resumePosition(hit.item.progress) > 0) play(hit.item, false);
  else openMoviePage(hit.item);
}

function wireImages(root) {
  root.addEventListener("load", (e) => {
    if (e.target?.tagName !== "IMG") return;
    const url = e.target.getAttribute("src");
    if (url) view.loadedImageUrls.add(url);
    e.target.classList.add("is-loaded");
  }, true);
  root.addEventListener("error", (e) => {
    const img = e.target;
    if (img?.tagName !== "IMG") return;
    img.classList.add("is-failed");
    // Title logos fall back to text, as the desktop's handleCardArtImageError does.
    if (img.dataset.titleLogo) return img.replaceWith(document.createTextNode(img.alt || ""));
    if (img.classList.contains("card-art-logo")) {
      const text = document.createElement("span");
      text.className = "card-art-title-text";
      text.textContent = img.alt || "";
      return img.replaceWith(text);
    }
    if (img.classList.contains("movie-page-backdrop")) {
      img.closest(".movie-page-hero")?.classList.remove("has-backdrop");
      return img.remove();
    }
    const media = img.closest(".card-art-media");
    if (media) {
      // A failed card backdrop drops to the framed poster, then to the placeholder.
      const hit = cardItem(img);
      if (img.classList.contains("card-art-backdrop") && hit?.item?.poster) {
        return media.replaceWith(view.buildCardArtMedia(document, { ...hit.item, cardBackdrop: "" }));
      }
      return media.replaceChildren(view.buildArtPlaceholder(document));
    }
    if (img.classList.contains("poster-img")) {
      const hit = cardItem(img);
      return img.replaceWith(view.buildPosterFallback(document, view.titleOf(hit?.item)));
    }
    img.remove();
  }, true);
}

function bindEvents() {
  setupKeyboardNav();
  onUnpaired(goPair);
  wireImages($("movieList"));
  wireImages($("moviePageContent"));

  $("movieList").addEventListener("click", (e) => {
    const scrollBtn = e.target.closest("button[data-row-scroll]");
    if (scrollBtn) return scrollRowStrip(scrollBtn);
    activateCard(e.target);
  });
  $("movieList").addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".movie-card")) {
      e.preventDefault();
      activateCard(e.target);
    }
  });
  window.addEventListener("resize", syncRowScrollButtons);

  $("moviePageContent").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-page-action]");
    if (!btn || btn.disabled) return;
    const item = state.page && byId().get(state.page.id);
    const action = btn.dataset.pageAction;
    if (action === "play") play(item, false);
    else if (action === "play-start") play(item, true);
    else if (action === "choose-screen") openScreenDialog();
  });

  $("folderNav").addEventListener("click", (e) => {
    const btn = e.target.closest(".sidebar-item");
    if (!btn) return;
    const filter = btn.dataset.sidebarFilter;
    state.view = filter === "continue" || filter === "favorites" ? filter : "home";
    if (state.page) navigateBack();
    setSidebarOpen(false);
    setQuery("");
  });
  $("sidebarHomeBtn").addEventListener("click", goHome);
  $("moviePageBack").addEventListener("click", navigateBack);
  $("railBackBtn").addEventListener("click", navigateBack);
  window.addEventListener("popstate", (e) => {
    const id = e.state?.movieId;
    const item = id && byId().get(id);
    if (item) openMoviePage(item, { push: false });
    else closeMoviePage();
  });

  $("searchInput").addEventListener("input", (e) => setQuery(e.target.value));
  $("clearSearchBtn").addEventListener("click", () => {
    setQuery("");
    $("searchInput").focus();
  });
  document.addEventListener("keydown", (e) => {
    if ($("screenDialog").open) return;
    const inInput = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "");
    if (e.key === "/" && !inInput) {
      e.preventDefault();
      if (document.body.classList.contains("sidebar-collapsed")) setSidebarOpen(true);
      $("searchInput").focus();
      $("searchInput").select();
    } else if (e.key === "Escape") {
      if (inInput && state.query) setQuery("");
      else if (state.page) navigateBack();
      else if (document.body.classList.contains("sidebar-open")) setSidebarOpen(false);
    }
  });

  applySidebarCollapse();
  collapseQuery.addEventListener("change", applySidebarCollapse);
  $("sidebarOpenBtn").addEventListener("click", () => setSidebarOpen(true));
  $("sidebarCloseBtn").addEventListener("click", () => setSidebarOpen(false));
  $("sidebarScrim").addEventListener("click", () => setSidebarOpen(false));

  $("screenPickerBtn").addEventListener("click", openScreenDialog);
  $("screenDialogClose").addEventListener("click", () => $("screenDialog").close());
  $("screenChoices").addEventListener("change", (e) => {
    if (e.target?.name !== "screen") return;
    state.selectedScreenId = e.target.value;
    storeScreen(e.target.value);
    $("screenDialog").close();
    renderScreenPicker();
  });

  $("disconnectBtn").addEventListener("click", async () => {
    state.events?.close();
    try { await unpairDevice(); } catch { /* the session is cleared either way */ }
    goPair();
  });

  // Resume points change while watching elsewhere; refresh when the tab comes back.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.session) loadLibrary();
  });
}

async function loadLibrary() {
  try {
    const data = await lumex.getLibrary();
    state.items = data.files;
    state.continueIds = data.continueWatching;
    renderMovies();
    renderMoviePage();
  } catch (err) {
    if (err?.status === 401) return goPair();
    $("statsBar").textContent = "Could not load the shared library.";
    showToast("Could not load the shared library.", "error");
  }
}

async function init() {
  bindEvents();
  let session;
  try {
    session = await getSession(); // also caches the CSRF token sendCommand needs
  } catch {
    $("statsBar").textContent = "Unable to reach the Lumex host.";
    return;
  }
  if (!session?.paired) return goPair();
  state.session = session;

  const isPlayer = session.role === "player";
  $("modeLink").href = isPlayer ? "/player" : "/remote";
  $("modeLinkLabel").textContent = isPlayer ? "Open Player" : "Open Remote";

  const screens = session.role === "remote" ? getScreens().catch(() => []) : Promise.resolve([]);
  await loadLibrary();
  state.screens = Array.isArray(await screens) ? await screens : [];
  renderScreenPicker();

  state.events = connectEvents({
    onConnectionChange: setConnection,
    onScreens: (list) => {
      state.screens = list;
      renderScreenPicker();
    },
    onRevoked: goPair,
  });
}

init();
