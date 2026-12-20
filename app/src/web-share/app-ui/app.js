/**
 * Lumex Web Sharing: the home page (app.html) for paired browsers.
 *
 * A simple, top-bar take on the desktop library: a hero, Continue Watching / Watchlist / Favorites /
 * Recently Added rows, an All Movies grid, search, and a detail sheet. Favorites and Watchlist toggles
 * go to the host, which applies them through the desktop's Railway-synced stores. This is also the
 * landing page: an unpaired browser sees a placeholder home with the pairing form in a popup, and
 * loads the library only once paired.
 */

import {
  PAIRING_CODE_LENGTH,
  apiFetch,
  classifyPlaybackError,
  clearMovieInfoCache,
  clearSessionState,
  connectEvents,
  connectWithInvite,
  createQrSvg,
  defaultDeviceName,
  describePairError,
  getCachedSession,
  getScreens,
  getSession,
  getSessionCapabilities,
  isBrowserSession,
  logoutSession,
  onUnpaired,
  pairDevice,
  requestScreenInvite,
  sendCommand,
  setLoginNotice,
  setupKeyboardNav,
  takeLinkSecret,
  unpairDevice,
} from "/assets/api.js";
import { readSubtitleAppearance, renderSubtitleAppearance, saveSubtitleAppearance } from "/assets/subtitle-appearance.js";
import { createWebBridge } from "./bridge.js";
import { createPrefetcher } from "./prefetch.js";
import { hlsPrewarmParams, loadQuality, mediaEnv } from "/assets/hls-choice.js";
import * as view from "./view.js";

const $ = (id) => document.getElementById(id);
const SELECTED_SCREEN_KEY = "lumex_selected_screen_id";
const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
// /player and /remote send unpaired browsers to /?role=… so the popup preselects that role.
const requestedRole = (() => {
  const role = new URLSearchParams(window.location.search).get("role");
  return role === "player" || role === "remote" ? role : "";
})();

const lumex = createWebBridge({
  fetch: window.fetch.bind(window),
  csrfToken: () => getCachedSession()?.csrfToken || "",
  refreshCsrf: async () => state.capabilities.isBrowser ? (await getSession())?.csrfToken || "" : "",
  capabilities: () => state.capabilities,
});
Object.defineProperty(window, "lumex", { value: lumex, writable: false, configurable: false });

/** /api/movie/:id once per movie per page load (badges and the HLS prewarm share it). */
const movieInfoRequests = new Map();
function movieInfo(movieId) {
  if (!movieInfoRequests.has(movieId)) {
    const request = lumex.getMovieInfo(movieId).catch((err) => {
      movieInfoRequests.delete(movieId);
      throw err;
    });
    movieInfoRequests.set(movieId, request);
  }
  return movieInfoRequests.get(movieId);
}

// Capability probes for the prewarm's ?video=/?sound= choice, same as the player's <video>.
let probeVideo = null;
async function hlsParamsFor(item) {
  const info = await movieInfo(item.id);
  probeVideo ||= document.createElement("video");
  // The same start Play uses (play(): resume position, whole seconds).
  const startSec = Math.floor(view.resumePosition(item.progress));
  return hlsPrewarmParams(info, startSec, loadQuality(), mediaEnv(probeVideo, window));
}

// Player devices ask the host to warm a movie before Play: its Drive bytes, and for HLS movies the
// exact pipeline the player will request (see prefetch.js).
const prefetcher = createPrefetcher({
  post: (body) => apiFetch("/api/prefetch", { method: "POST", body, skipUnpairedRedirect: true }),
  role: () => state.session?.role,
  hidden: () => document.visibilityState === "hidden",
  hlsParams: hlsParamsFor,
});

const state = {
  session: null,
  capabilities: getSessionCapabilities(null),
  items: [],
  continueIds: [],
  watchlistIds: [],
  screens: [],
  transfers: [],
  selectedScreenId: readStoredScreen(),
  query: "",
  rendered: [],
  heroId: "",
  detailId: "",
  busy: false,
  events: null,
  sessionExpiryTimer: null,
  subtitleAppearance: null,
  lastFocus: null,
  userEditedDeviceName: false,
  // Set when a QR link (#pair=<code>) is pairing this browser as a Remote.
  linkPairing: false,
  invite: null, // { expiresAt, timer } while the "Connect phone" QR is shown
};

function readStoredScreen() {
  try { return sessionStorage.getItem(SELECTED_SCREEN_KEY) || ""; } catch { return ""; }
}

function storeScreen(id) {
  try { sessionStorage.setItem(SELECTED_SCREEN_KEY, id); } catch { /* kept for this page only */ }
}

function clearExpiryTimer() {
  if (state.sessionExpiryTimer !== null) {
    window.clearTimeout(state.sessionExpiryTimer);
    state.sessionExpiryTimer = null;
  }
}

function clearSessionUi() {
  closeEmbeddedPlayer();
  $("standbyPlayerFrame")?.remove();
  closeDetail(false);
  setMenuOpen(false);
  setTransfersOpen(false);
  for (const id of ["settingsDialog", "screenDialog", "connectDialog", "uploadDialog"]) {
    const dlg = $(id);
    if (dlg && dlg.open) dlg.close();
  }
  state.items = [];
  state.continueIds = [];
  state.watchlistIds = [];
  state.screens = [];
  state.transfers = [];
  state.rendered = [];
  state.heroId = "";
  state.detailId = "";
  state.subtitleAppearance = null;
  movieInfoRequests.clear();
  clearMovieInfoCache();
  $("home")?.replaceChildren();
}

/** Browser session ended (expired, revoked, or signed out): stop playback, clear view and return to login. */
function goLogin(notice = "expired") {
  clearExpiryTimer();
  state.events?.close();
  state.events = null;
  clearSessionUi();
  state.session = null;
  state.capabilities = getSessionCapabilities(null);
  clearSessionState();
  if (notice) setLoginNotice(notice);
  window.location.replace("/login");
}

function handleAuthLost(err) {
  if (state.capabilities.isBrowser || err?.code === "unauthenticated") {
    goLogin("expired");
    return;
  }
  goPair();
}

function scheduleExpiryCheck(session) {
  clearExpiryTimer();
  if (!isBrowserSession(session)) return;
  const expiresAtMs = Number(session.expiresAtMs);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return;
  const delay = Math.min(2_147_483_647, Math.max(1000, expiresAtMs - Date.now() + 250));
  state.sessionExpiryTimer = window.setTimeout(async () => {
    state.sessionExpiryTimer = null;
    if (!isBrowserSession(state.session)) return;
    try {
      const fresh = await getSession();
      if (!isBrowserSession(fresh)) {
        goLogin("expired");
        return;
      }
      state.session = fresh;
      state.capabilities = getSessionCapabilities(fresh);
      scheduleExpiryCheck(fresh);
    } catch (err) {
      if (err?.status === 401) goLogin("expired");
    }
  }, delay);
}

/** Session ended (unpaired, revoked, expired): reload "/", which opens the pairing popup. */
function goPair() {
  clearExpiryTimer();
  state.events?.close();
  window.location.replace("/");
}

// ---------- Pairing popup ----------

/** A placeholder home (poster-shaped blocks) behind the pairing popup; no library data is loaded. */
function renderPlaceholderHome() {
  const rows = document.createElement("div");
  rows.className = "rows is-plain";
  rows.setAttribute("aria-hidden", "true");
  for (const count of [7, 7, 7]) {
    const row = document.createElement("div");
    row.className = "placeholder-row";
    const title = document.createElement("span");
    title.className = "placeholder-title";
    const strip = document.createElement("div");
    strip.className = "placeholder-strip";
    for (let i = 0; i < count; i += 1) {
      const card = document.createElement("span");
      card.className = "placeholder-card";
      strip.append(card);
    }
    row.append(title, strip);
    rows.append(row);
  }
  $("home").replaceChildren(rows);
}

function setPairRole(role) {
  const isPlayer = role !== "remote";
  $("rolePlayerInput").checked = isPlayer;
  $("roleRemoteInput").checked = !isPlayer;
  $("rolePlayerCard").classList.toggle("is-selected", isPlayer);
  $("roleRemoteCard").classList.toggle("is-selected", !isPlayer);
  if (!state.userEditedDeviceName || !$("deviceNameInput").value.trim()) {
    $("deviceNameInput").value = defaultDeviceName(isPlayer ? "player" : "remote");
  }
}

function showPairDialog(hostName, role = requestedRole) {
  document.body.classList.add("is-unpaired");
  renderPlaceholderHome();
  syncTopbar();
  $("pairHostSubtitle").textContent = `Enter the 6-digit code shown on ${hostName || "Lumex"}.`;
  setPairRole($("rolePlayerInput").disabled ? "remote" : role || "player");
  $("pairError").hidden = true;
  $("pairCodeInput").value = "";
  if (!$("pairDialog").open) $("pairDialog").showModal();
  $("pairCodeInput").focus();
}

function showPairError(message, focusId) {
  $("pairError").textContent = message;
  $("pairError").hidden = false;
  if (focusId) $(focusId).focus();
}

async function submitPair(e) {
  e.preventDefault();
  $("pairError").hidden = true;
  const code = $("pairCodeInput").value.replace(/\D/g, "");
  const deviceName = $("deviceNameInput").value.trim();
  if (code.length !== PAIRING_CODE_LENGTH) return showPairError("Enter the 6-digit pairing code.", "pairCodeInput");
  if (!deviceName) return showPairError("Enter a name for this device.", "deviceNameInput");

  const role = $("roleRemoteInput").checked ? "remote" : "player";
  const submit = $("pairSubmitBtn");
  submit.disabled = true;
  submit.textContent = "Pairing…";
  try {
    const result = await pairDevice({ code, role, deviceName, guest: $("guestCheckbox").checked });
    if (!result.ok || !result.session) {
      showPairError(describePairError(result.error));
      $("pairCodeInput").select();
      return;
    }
    // Came from /remote or a QR link: go to the remote. Players stay here; /player opens only for a movie.
    if ((requestedRole === "remote" || state.linkPairing || $("rolePlayerInput").disabled) && result.session.role === "remote") {
      window.location.replace("/remote");
      return;
    }
    if (requestedRole) history.replaceState(null, "", "/");
    document.body.classList.remove("is-unpaired");
    $("pairDialog").close();
    $("home").replaceChildren(Object.assign(document.createElement("div"), { className: "loading", textContent: "Loading library…" }));
    // Fresh session (pairing sets the cookie); it carries the CSRF token for later POSTs.
    await enterHome(await getSession());
  } catch {
    showPairError(describePairError("network"));
  } finally {
    submit.disabled = false;
    submit.textContent = "Pair device";
  }
}

function bindPairDialog() {
  // Nothing on the page works until this device is paired, so the popup can't be dismissed.
  $("pairDialog").addEventListener("cancel", (e) => e.preventDefault());
  // Browsers may still close a modal on repeated Escape; reopen it while unpaired.
  $("pairDialog").addEventListener("close", () => {
    if (document.body.classList.contains("is-unpaired")) $("pairDialog").showModal();
  });
  $("rolePlayerInput").addEventListener("change", () => setPairRole("player"));
  $("roleRemoteInput").addEventListener("change", () => setPairRole("remote"));
  $("deviceNameInput").addEventListener("input", () => { state.userEditedDeviceName = true; });
  $("pairCodeInput").addEventListener("input", (e) => {
    e.target.value = e.target.value.replace(/\D/g, "").slice(0, PAIRING_CODE_LENGTH);
  });
  $("pairForm").addEventListener("submit", submitPair);
}

// ---------- QR links ----------

/**
 * Handle a scanned QR link before anything else. Returns true when this page is navigating away.
 * `#pair=<code>` (desktop pairing card) pairs this browser as a Remote; `#connect=<invite>` (a screen's
 * "Connect phone" QR) pairs it if needed and opens the remote for that screen.
 */
async function handleLink(link, session) {
  if (link.kind === "invalid") {
    showToast("That pairing link is incomplete. Scan the QR code again.", "error");
    return false;
  }
  if (session?.paired && session.role === "player") {
    showToast("This browser is paired as a Player. Disconnect it first to use it as a remote.", "error");
    return false;
  }
  if (link.kind === "pair") {
    if (session?.paired) {
      window.location.replace("/remote");
      return true;
    }
    state.linkPairing = true;
    showPairDialog(session?.hostName, "remote");
    $("pairCodeInput").value = link.code;
    $("pairForm").requestSubmit();
    return true;
  }
  // link.kind === "connect"
  $("home").replaceChildren(Object.assign(document.createElement("div"), { className: "loading", textContent: "Connecting to the screen…" }));
  let result;
  try {
    result = await connectWithInvite({ invite: link.invite, deviceName: defaultDeviceName("remote") });
  } catch {
    result = { ok: false, error: "network" };
  }
  if (result.ok) {
    window.location.replace(`/remote?screenId=${encodeURIComponent(result.screenId)}`);
    return true;
  }
  const reason = result.error === "invalid_code" || result.error === "expired" ? "invite_used" : result.error;
  if (session?.paired) {
    showToast(describePairError(reason), "error");
    return false;
  }
  showPairDialog(session?.hostName, "remote");
  showPairError(describePairError(reason));
  return true;
}

// ---------- "Connect phone" QR (player screens) ----------

function stopInviteTimer() {
  if (state.invite?.timer) clearInterval(state.invite.timer);
  state.invite = null;
}

function renderInviteExpiry() {
  const left = state.invite ? Math.max(0, Math.round((state.invite.expiresAt - Date.now()) / 1000)) : 0;
  if (state.invite && left <= 0) {
    // Expired while open: fetch a fresh one so the screen never shows a dead code.
    void showInvite();
    return;
  }
  $("connectExpiry").textContent = state.invite
    ? `New code in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}. Works once.`
    : "";
}

async function showInvite() {
  stopInviteTimer();
  const box = $("connectQr");
  box.replaceChildren(Object.assign(document.createElement("span"), { className: "connect-qr-loading", textContent: "Creating code…" }));
  let res;
  try {
    res = await requestScreenInvite();
  } catch (err) {
    if (err?.status === 401) return goPair();
    res = null;
  }
  if (!$("connectDialog").open) return;
  if (!res?.ok || !res.qr) {
    box.replaceChildren(Object.assign(document.createElement("span"), { className: "connect-qr-loading", textContent: "Could not create a code. Close and try again." }));
    return;
  }
  box.replaceChildren(createQrSvg(res.qr, "QR code that connects a phone to this screen"));
  const expiresAt = Date.parse(res.expiresAt);
  // Refresh a little early so a scan never lands on an expired code.
  state.invite = { expiresAt: Number.isFinite(expiresAt) ? expiresAt - 5000 : Date.now() + 60_000, timer: setInterval(renderInviteExpiry, 1000) };
  renderInviteExpiry();
}

function openConnectDialog() {
  if (state.session?.role !== "player") return;
  if (!$("connectDialog").open) $("connectDialog").showModal();
  void showInvite();
}

function closeConnectDialog() {
  if ($("connectDialog").open) $("connectDialog").close();
}

function bindConnectDialog() {
  $("connectPhoneBtn").addEventListener("click", openConnectDialog);
  $("connectDialogClose").addEventListener("click", closeConnectDialog);
  $("connectDialog").addEventListener("close", () => {
    const hadInvite = Boolean(state.invite);
    stopInviteTimer();
    $("connectQr").replaceChildren();
    if (hadInvite) requestScreenInvite({ cancel: true }).catch(() => {});
  });
}

const canEdit = () => state.capabilities.isBrowser
  ? (state.capabilities.canEditFavorites || state.capabilities.canEditWatchlist)
  : Boolean(state.session?.paired) && state.session?.guest !== true;
const canEditFavorites = () => state.capabilities.canEditFavorites;
const canEditWatchlist = () => state.capabilities.canEditWatchlist;
const canViewTransfers = () => state.capabilities.canViewTransfers;
const canUpload = () => state.capabilities.canUpload;
const canCancelTransfer = () => state.capabilities.canCancelTransfer;

// ---------- URL Uploads & Live Transfers (reserved for future administrator access) ----------

function syncUploadUi() {
  const allowUpload = canUpload();
  const allowTransfers = canViewTransfers();
  $("addMovieBtn").hidden = !allowUpload;
  $("transfersWrap").hidden = !allowTransfers;
  if (!allowTransfers) {
    state.transfers = [];
    setTransfersOpen(false);
  }
  if (!allowUpload && $("uploadDialog").open) {
    $("uploadDialog").close();
  }
}

function setTransfersOpen(open) {
  const show = Boolean(open) && canViewTransfers();
  $("transfersPopover").hidden = !show;
  $("transfersBtn").setAttribute("aria-expanded", String(show));
}

function renderTransfers() {
  if (!canViewTransfers()) return;
  const list = Array.isArray(state.transfers) ? state.transfers : [];
  const activeCount = list.filter((t) => t.status === "queued" || t.status === "running" || t.status === "paused").length;
  const badge = $("transfersBadge");
  badge.hidden = activeCount === 0;
  badge.textContent = String(activeCount);

  const summary = $("transfersSummary");
  if (activeCount > 0) summary.textContent = `${activeCount} active`;
  else if (list.length > 0) summary.textContent = `${list.length} recent`;
  else summary.textContent = "";

  const container = $("transfersList");
  if (!list.length) {
    container.replaceChildren(view.buildTransfersEmpty(document));
    return;
  }
  container.replaceChildren(...list.map((transfer) => view.buildTransferRow(document, transfer)));
}

function revokeTransferCapabilities() {
  if (!state.session) return;
  if (Array.isArray(state.session.permissions)) {
    state.session = {
      ...state.session,
      permissions: state.session.permissions.filter((p) => p !== "viewTransfers" && p !== "upload" && p !== "cancelTransfer"),
    };
  } else {
    state.session.canUpload = false;
  }
  state.capabilities = getSessionCapabilities(state.session);
  syncUploadUi();
}

async function loadTransfers() {
  if (!canViewTransfers()) return;
  try {
    state.transfers = await lumex.getTransfers();
    renderTransfers();
  } catch (err) {
    if (err?.status === 401) return handleAuthLost(err);
    if (err?.status === 403) revokeTransferCapabilities();
  }
}

function describeUploadError(code) {
  switch (code) {
    case "invalid_url":
      return "Enter a valid http:// or https:// direct video URL.";
    case "invalid_filename":
      return "Use a valid video filename without path separators (for example Movie.mkv or Movie.mp4).";
    case "forbidden":
      return "This device does not have upload permission. Enable uploads on the Lumex host.";
    default:
      return "Could not start the upload. Check the URL and try again.";
  }
}

function showUploadError(message, focusId) {
  $("uploadError").textContent = message;
  $("uploadError").hidden = false;
  if (focusId) $(focusId).focus();
}

function openUploadDialog() {
  if (!canUpload()) return;
  setMenuOpen(false);
  setTransfersOpen(false);
  $("uploadForm").reset();
  $("uploadError").hidden = true;
  if (!$("uploadDialog").open) $("uploadDialog").showModal();
  $("uploadUrlInput").focus();
}

async function submitUpload(e) {
  e.preventDefault();
  if (!canUpload()) return;
  $("uploadError").hidden = true;
  const url = $("uploadUrlInput").value.trim();
  const filename = $("uploadFilenameInput").value.trim();
  const deepClean = $("uploadDeepClean").checked;
  if (!url) return showUploadError("Enter a direct video URL.", "uploadUrlInput");

  const submit = $("uploadSubmitBtn");
  submit.disabled = true;
  submit.textContent = "Starting…";
  try {
    await lumex.uploadUrl({
      url,
      ...(filename ? { filename } : {}),
      ...(deepClean ? { deepClean: true } : {}),
    });
    $("uploadDialog").close();
    showToast("Upload started", "ok");
    if (canViewTransfers()) {
      setTransfersOpen(true);
      void loadTransfers();
    }
  } catch (err) {
    if (err?.status === 401) return handleAuthLost(err);
    if (err?.status === 403) {
      revokeTransferCapabilities();
      showToast(describeUploadError("forbidden"), "error");
      return;
    }
    showUploadError(describeUploadError(err?.code), err?.code === "invalid_filename" ? "uploadFilenameInput" : "uploadUrlInput");
  } finally {
    submit.disabled = false;
    submit.textContent = "Start upload";
  }
}

function bindUploadUi() {
  $("addMovieBtn").addEventListener("click", openUploadDialog);
  $("uploadDialogClose").addEventListener("click", () => $("uploadDialog").close());
  $("uploadCancelBtn").addEventListener("click", () => $("uploadDialog").close());
  $("uploadForm").addEventListener("submit", submitUpload);
  $("transfersBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    if (!canViewTransfers()) return;
    const next = $("transfersPopover").hidden;
    setMenuOpen(false);
    setTransfersOpen(next);
    if (next) void loadTransfers();
  });
  $("transfersList").addEventListener("click", async (e) => {
    if (!canCancelTransfer()) return;
    const btn = e.target.closest("button[data-cancel-job]");
    if (!btn || btn.disabled) return;
    const jobId = btn.dataset.cancelJob;
    if (!jobId) return;
    btn.disabled = true;
    try {
      await lumex.cancelTransfer(jobId);
      showToast("Transfer stopped", "info");
      void loadTransfers();
    } catch (err) {
      if (err?.status === 401) return handleAuthLost(err);
      btn.disabled = false;
      showToast(err?.code === "forbidden" ? "Only transfers on this host can be stopped." : "Could not stop transfer.", "error");
    }
  });
}

// ---------- Toast ----------

let toastTimer = 0;
function showToast(message, tone = "info") {
  const toast = $("toast");
  $("toastText").textContent = message;
  toast.dataset.tone = tone;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

// ---------- Library ----------

const byId = () => new Map(state.items.map((item) => [item.id, item]));

function listFrom(ids) {
  const map = byId();
  return ids.map((id) => map.get(id)).filter(Boolean);
}

const continueItems = () => state.capabilities.allowHistory
  ? listFrom(state.continueIds).filter((item) => view.resumePosition(item.progress) > 0)
  : [];
const watchlistItems = () => listFrom(state.watchlistIds).filter((item) => item.inWatchlist);
const favoriteItems = () => view.sortByTitle(state.items.filter((item) => item.favorite));

function chooseHero() {
  const lists = {
    continueItems: continueItems(),
    watchlistItems: watchlistItems(),
    favoriteItems: favoriteItems(),
    allItems: state.items,
  };
  // Keep the same hero across re-renders (toggles, tab refocus) while it still qualifies.
  const current = state.heroId && byId().get(state.heroId);
  if (current?.backdrop) return current;
  const hero = view.pickHero(lists, (list) => list[Math.floor(Math.random() * Math.min(list.length, 8))]);
  state.heroId = hero?.id || "";
  return hero;
}

function renderHome() {
  const home = $("home");
  const rendered = [];
  const query = state.query.trim();
  const sections = [];
  document.body.classList.toggle("has-hero", false);

  if (query) {
    const matches = view.sortByTitle(view.searchItems(state.items, query));
    if (matches.length) {
      sections.push(view.buildGrid(document, "search", `Results for "${query}"`, matches, rendered,
        `${matches.length} ${matches.length === 1 ? "movie" : "movies"}`));
    } else {
      sections.push(view.buildEmpty(document, `No matches for "${query}"`, "Try a different title or genre."));
    }
  } else if (!state.items.length) {
    sections.push(view.buildEmpty(document, "No shared movies yet", "Choose movies to share in Lumex on the host computer."));
  } else {
    const hero = chooseHero();
    if (hero) {
      sections.push(view.buildHero(document, hero, rendered.length));
      rendered.push(hero);
      document.body.classList.add("has-hero");
    }
    const cont = continueItems();
    if (cont.length) sections.push(view.buildRow(document, "continue", "Continue Watching", cont, rendered, { wide: true }));
    const wl = watchlistItems();
    if (wl.length) sections.push(view.buildRow(document, "watchlist", state.capabilities.isBrowser ? "Watchlist" : "My Watchlist", wl, rendered));
    const favs = favoriteItems();
    if (favs.length) sections.push(view.buildRow(document, "favorites", "Favorites", favs, rendered));
    const recent = view.recentlyAdded(state.items);
    if (recent.length >= 4) sections.push(view.buildRow(document, "recent", "Recently Added", recent, rendered));
    sections.push(view.buildGrid(document, "all", "All Movies", view.sortByTitle(state.items), rendered,
      `${state.items.length} ${state.items.length === 1 ? "movie" : "movies"}`));
  }

  const rows = document.createElement("div");
  rows.className = "rows";
  const [first, ...rest] = sections;
  if (first?.classList?.contains("hero")) {
    rows.append(...rest);
    home.replaceChildren(first, rows);
  } else {
    rows.classList.add("is-plain");
    rows.append(...sections);
    home.replaceChildren(rows);
  }
  state.rendered = rendered;
  home.querySelectorAll(".row-strip").forEach((strip) => strip.addEventListener("scroll", syncRowArrows, { passive: true }));
  queueMicrotask(syncRowArrows);
  syncTopbar();
}

/** Arrows show only when a row overflows, and disable at either end. */
function syncRowArrows() {
  document.querySelectorAll("#home .row").forEach((row) => {
    const strip = row.querySelector(".row-strip");
    const nav = row.querySelector(".row-nav");
    if (!strip || !nav) return;
    const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
    nav.hidden = max <= 2;
    const [prev, next] = nav.querySelectorAll("button");
    if (prev) prev.disabled = strip.scrollLeft <= 1;
    if (next) next.disabled = strip.scrollLeft >= max - 1;
  });
}

function scrollRow(btn) {
  const strip = btn.closest(".row")?.querySelector(".row-strip");
  if (!strip) return;
  const delta = Math.max(240, Math.round(strip.clientWidth * 0.85));
  strip.scrollBy({ left: btn.dataset.rowScroll === "next" ? delta : -delta, behavior: reducedMotion() ? "auto" : "smooth" });
}

// ---------- Detail sheet ----------

function currentScreen() {
  return state.screens.find((s) => s.deviceId === state.selectedScreenId) || null;
}

function pickDefaultScreen() {
  if (!state.screens.length) {
    state.selectedScreenId = "";
    return;
  }
  if (currentScreen()) return;
  const first = state.screens.find((s) => s.online) || state.screens[0];
  state.selectedScreenId = first.deviceId;
  storeScreen(first.deviceId);
}

function renderDetail() {
  if (!state.detailId) return;
  const item = byId().get(state.detailId);
  if (!item) return closeDetail(false);
  const focused = document.activeElement?.dataset?.action;
  const sheet = $("detailSheet");
  sheet.replaceChildren(view.buildDetail(document, item, {
    role: state.session?.role,
    screen: currentScreen(),
    canEdit: canEdit(),
    canEditFavorites: canEditFavorites(),
    canEditWatchlist: canEditWatchlist(),
    allowHistory: state.capabilities.allowHistory,
    busy: state.busy,
  }));
  if (focused) sheet.querySelector(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
}

/** Adds what /api/movie/:id knows about the picture (4K, HDR); optional. */
function loadMovieInfo(item) {
  movieInfo(item.id).then((info) => {
    const pb = info?.playback;
    if (!pb) return;
    const badges = new Set(item.badges);
    if (Number(pb.width) >= 3200) badges.add("4K");
    else if (Number(pb.width) >= 1200) badges.add("HD");
    if (typeof pb.hdr === "string" && pb.hdr !== "SDR") badges.add(pb.hdr);
    item.badges = [...badges];
    if (state.detailId === item.id) renderDetail();
  }).catch((err) => {
    if (err?.status === 401) handleAuthLost(err);
  });
}

function openDetail(item, { push = true } = {}) {
  if (!item) return;
  if (!state.detailId) state.lastFocus = document.activeElement;
  state.detailId = item.id;
  $("detailLayer").hidden = false;
  document.body.classList.add("detail-open");
  renderDetail();
  $("detailSheet").scrollTop = 0;
  loadMovieInfo(item);
  prefetcher.detailOpened(item, () => state.detailId === item.id && !$("playerFrame"));
  if (push) history.pushState({ movieId: item.id }, "");
  $("detailSheet").focus({ preventScroll: true });
}

function closeDetail(restoreFocus = true) {
  if (!state.detailId) return;
  state.detailId = "";
  prefetcher.detailClosed();
  $("detailLayer").hidden = true;
  $("detailSheet").replaceChildren();
  document.body.classList.remove("detail-open");
  if (restoreFocus && state.lastFocus?.isConnected) state.lastFocus.focus({ preventScroll: true });
  state.lastFocus = null;
}

/** UI close: unwind the history entry the sheet pushed, so browser Back and our close agree. */
function navigateBack() {
  if (!state.detailId) return;
  if (history.state?.movieId) history.back();
  else closeDetail();
}

// ---------- Favorites & Watchlist ----------

async function toggleList(item, kind) {
  const allowed = kind === "favorite" ? canEditFavorites() : canEditWatchlist();
  if (!item || !allowed) return;
  const field = kind === "favorite" ? "favorite" : "inWatchlist";
  const next = !item[field];
  const prevWatchlist = state.watchlistIds;
  // Optimistic: flip now, put it back if the host refuses.
  item[field] = next;
  if (kind === "watchlist") {
    state.watchlistIds = next ? [item.id, ...prevWatchlist.filter((id) => id !== item.id)] : prevWatchlist.filter((id) => id !== item.id);
  }
  renderDetail();
  renderHome();
  try {
    await (kind === "favorite" ? lumex.setFavorite(item.id, next) : lumex.setWatchlist(item.id, next));
    const label = kind === "favorite" ? "Favorites" : "Watchlist";
    showToast(next ? `Added to ${label}` : `Removed from ${label}`, "ok");
  } catch (err) {
    if (err?.status === 401) return handleAuthLost(err);
    item[field] = !next;
    if (kind === "watchlist") state.watchlistIds = prevWatchlist;
    renderDetail();
    renderHome();
    if (err?.status === 404 || err?.code === "not_found") {
      showToast("This movie is no longer available.", "error");
      void loadLibrary();
      return;
    }
    if (err?.status === 429 || err?.status === 503 || err?.code === "rate_limited" || err?.code === "unavailable") {
      showToast(classifyPlaybackError(err, "Couldn't save that change.", "Couldn't save that change.").message, "error");
      return;
    }
    showToast(err?.code === "guest" ? "Guest sessions can't change lists." : "Couldn't save that change.", "error");
  }
}

// ---------- Playback ----------

/**
 * Plays on this device in a fullscreen /player frame over the home page. It must run synchronously
 * inside the click: a page navigation would drop the click's user activation, so the browser would
 * block fullscreen and audible autoplay and the player would open paused behind its "Play" prompt.
 */
function openEmbeddedPlayer(item, startSec) {
  // The same-origin player can read this snapshot from its frame after checking its session.
  const movie = {
    id: item.id,
    title: item.name,
    year: Number(item._parsed.year) || undefined,
    durationSec: item.meta?.duration,
    posterUrl: item.poster,
    delivery: item.delivery,
    badges: [...item.badges],
  };
  if (startStandbyPlayer(movie, startSec)) return;
  closeEmbeddedPlayer();
  const target = new URL("/player", window.location.origin);
  target.searchParams.set("movieId", movie.id);
  if (startSec > 0) target.searchParams.set("startSec", String(Math.floor(startSec)));

  // The player keeps its own event stream for this device while it is open.
  state.events?.close();
  state.events = null;

  const frame = document.createElement("iframe");
  frame.id = "playerFrame";
  frame.className = "player-frame";
  frame.title = "Player";
  frame.allow = "autoplay; fullscreen";
  frame.allowFullscreen = true;
  frame.lumexInitialMovie = movie;
  if (state.subtitleAppearance) frame.lumexSubtitleAppearance = { ...state.subtitleAppearance };
  frame.src = target.pathname + target.search;
  // If the frame did not end up on the player (blocked, or redirected to login/pairing), handle it cleanly.
  frame.addEventListener("load", () => {
    let framePath = "";
    try { framePath = frame.contentWindow?.location.pathname || ""; } catch { /* cross-origin or blocked */ }
    if (framePath === "/player" || $("playerFrame") !== frame) return;
    if (framePath === "/login") {
      goLogin("expired");
      return;
    }
    closeEmbeddedPlayer();
    window.location.href = target.pathname + target.search;
  });
  document.body.append(frame);
  document.body.classList.add("player-open");
  try {
    const request = frame.requestFullscreen?.() ?? frame.webkitRequestFullscreen?.();
    // Phones (Android Chrome) can hold landscape while fullscreen; desktops and iOS just refuse.
    request?.then?.(() => screen.orientation?.lock?.("landscape"))?.catch?.(() => {});
  } catch {
    // No element fullscreen (iPhone): the frame still covers the viewport.
  }
  frame.focus();
}

/**
 * iPhone: no element fullscreen, and a frame's <video> plays audibly only if play() runs inside the tap
 * (see standby). The player stays inline in our HUD; its fullscreen button fills the screen instead.
 */
const nativeVideoFullscreenOnly = typeof HTMLVideoElement !== "undefined" &&
  typeof HTMLVideoElement.prototype.webkitEnterFullscreen === "function" &&
  typeof document.documentElement.requestFullscreen !== "function" &&
  typeof document.documentElement.webkitRequestFullscreen !== "function";

/**
 * On iPhone a player frame is loaded ahead of time, hidden, with no movie. Play hands it the tap
 * synchronously so its own <video> can start audibly, inline in the player's HUD.
 */
function prepareStandbyPlayer() {
  if (!nativeVideoFullscreenOnly || (!state.capabilities.canPlay && state.session?.role !== "player")) return;
  if ($("standbyPlayerFrame") || $("playerFrame")) return;
  const frame = document.createElement("iframe");
  frame.id = "standbyPlayerFrame";
  frame.className = "player-frame is-standby";
  frame.title = "Player";
  frame.allow = "autoplay; fullscreen";
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.src = "/player?standby=1";
  document.body.append(frame);
}

function startStandbyPlayer(movie, startSec) {
  const frame = $("standbyPlayerFrame");
  let start = null;
  try { start = frame?.contentWindow?.lumexStartFromHost; } catch { /* not loaded yet */ }
  if (typeof start !== "function") return false;
  closeEmbeddedPlayer();
  frame.id = "playerFrame";
  frame.classList.remove("is-standby");
  frame.removeAttribute("aria-hidden");
  frame.removeAttribute("tabindex");
  document.body.classList.add("player-open");
  state.events?.close();
  state.events = null;
  frame.lumexSubtitleAppearance = state.subtitleAppearance ? { ...state.subtitleAppearance } : null;
  frame.lumexInitialMovie = movie;
  start(movie.id, startSec > 0 ? Math.floor(startSec) : 0);
  return true;
}

/** iPhone pseudo-fullscreen in the player frame: size the frame to the screen and stop page scrolling. */
function setPlayerFramePseudoFullscreen(active) {
  $("playerFrame")?.classList.toggle("is-pseudo-fullscreen", active);
  document.documentElement.classList.toggle("player-pseudo-fullscreen", active);
  if (active) window.scrollTo(0, 0);
}

function closeEmbeddedPlayer() {
  setPlayerFramePseudoFullscreen(false);
  const frame = $("playerFrame");
  if (!frame) return false;
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (fsEl === frame) {
    try {
      const exit = document.exitFullscreen?.() ?? document.webkitExitFullscreen?.();
      exit?.catch?.(() => {});
    } catch {
      // Already left fullscreen.
    }
  }
  frame.remove();
  document.body.classList.remove("player-open");
  return true;
}

window.addEventListener("message", (e) => {
  if (e.origin !== window.location.origin) return;
  const fromPlayer = e.source === $("playerFrame")?.contentWindow;
  const fromStandby = e.source === $("standbyPlayerFrame")?.contentWindow;
  if (!fromPlayer && !fromStandby) return;
  const type = e.data?.type;
  if (type === "lumex-player-closed" && fromPlayer) {
    closeEmbeddedPlayer();
    if (state.session && state.capabilities.useEvents && !state.events) startEvents(state.session);
    loadLibrary(); // resume points or catalog may have changed while it played
    prepareStandbyPlayer();
  } else if (type === "lumex-player-fullscreen" && fromPlayer) {
    setPlayerFramePseudoFullscreen(e.data?.active === true);
  } else if (type === "lumex-player-expired") {
    goLogin("expired");
  } else if (type === "lumex-player-unpaired") {
    closeEmbeddedPlayer();
    $("standbyPlayerFrame")?.remove();
    handleAuthLost();
  }
});

async function play(item, fromStart) {
  if (!item) return;
  if (!item.playable) {
    showToast(item.unplayableReason || "This movie can't play in a browser.", "error");
    return;
  }
  const startSec = fromStart ? 0 : Math.floor(view.resumePosition(item.progress));
  prefetcher.playing(item); // the host keeps warming this movie for the player

  if (state.capabilities.canPlay || state.session?.role === "player") {
    openEmbeddedPlayer(item, startSec);
    return;
  }
  if (!state.capabilities.allowRemoteControls) {
    showToast("Playback is not available for this session.", "error");
    return;
  }

  const screen = currentScreen();
  if (!screen) {
    if (!state.detailId) openDetail(item);
    openScreenDialog();
    return;
  }
  if (!screen.online) {
    showToast(`${screen.name} is offline.`, "error");
    return;
  }
  state.busy = true;
  renderDetail();
  try {
    const command = { type: "play", screenId: screen.deviceId, movieId: item.id };
    if (startSec > 0) command.startSec = startSec;
    const res = await sendCommand(command);
    if (res && res.ok === false) {
      showToast(res.error || `Could not start playback on ${screen.name}.`, "error");
      return;
    }
    const remote = new URL("/remote", window.location.origin);
    remote.searchParams.set("screenId", screen.deviceId);
    window.location.href = remote.pathname + remote.search;
  } catch (err) {
    if (err?.status !== 401) showToast("Failed to send the play command.", "error");
  } finally {
    state.busy = false;
    renderDetail();
  }
}

// ---------- Screens (remote role) ----------

function renderScreenChip() {
  const isRemote = state.session?.role === "remote";
  $("screenChip").hidden = !isRemote;
  if (!isRemote) return;
  pickDefaultScreen();
  const screen = currentScreen();
  $("screenChipName").textContent = screen ? screen.name : "No screens";
  $("screenChipDot").classList.toggle("is-online", Boolean(screen?.online));
  renderDetail();
}

function openScreenDialog() {
  $("screenChoices").replaceChildren(...state.screens.map((s) => view.buildScreenChoice(document, s, s.deviceId === state.selectedScreenId)));
  $("screenChoicesEmpty").hidden = state.screens.length > 0;
  if (!$("screenDialog").open) $("screenDialog").showModal();
}

// ---------- Top bar, search, menu ----------

function syncTopbar() {
  const solid = window.scrollY > 24 || !document.body.classList.contains("has-hero");
  $("topbar").classList.toggle("is-solid", solid);
}

function setQuery(value) {
  state.query = value;
  if ($("searchInput").value !== value) $("searchInput").value = value;
  $("searchClear").hidden = !value;
  if (state.detailId && value) navigateBack();
  renderHome();
  window.scrollTo(0, 0);
}

function setSearchOpen(open) {
  $("searchBox").classList.toggle("is-open", open);
  if (open) $("searchInput").focus();
}

function goHome() {
  if (state.detailId) navigateBack();
  setQuery("");
  setSearchOpen(false);
}

function setMenuOpen(open) {
  $("menu").hidden = !open;
  $("menuBtn").setAttribute("aria-expanded", String(open));
}

function setConnection(connected) {
  $("connectionStatus").dataset.tone = connected ? "ok" : "warn";
  $("connectionText").textContent = connected ? "Connected" : "Reconnecting";
}

// ---------- Images ----------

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
    const title = img.alt || "";
    if (/(?:^|\s)(?:hero-title-logo|detail-title-logo)(?:\s|$)/.test(img.className)) {
      img.replaceWith(document.createTextNode(title));
    } else if (img.classList.contains("wide-logo")) {
      const text = document.createElement("span");
      text.className = "wide-title-text";
      text.textContent = title;
      img.replaceWith(text);
    } else if (img.classList.contains("poster-img") || img.classList.contains("wide-img") || img.classList.contains("wide-poster")) {
      const card = img.closest("[data-idx]");
      const item = card ? state.rendered[Number(card.dataset.idx)] : null;
      img.replaceWith(view.buildPosterFallback(document, view.titleOf(item)));
    } else {
      img.remove();
    }
  }, true);
}

// ---------- Wiring ----------

function bindEvents() {
  setupKeyboardNav();
  onUnpaired(handleAuthLost);
  wireImages($("home"));
  wireImages($("detailSheet"));

  $("home").addEventListener("click", (e) => {
    const retry = e.target.closest('[data-action="retry-library"]');
    if (retry) {
      if (state.session) void loadLibrary();
      else void initSession();
      return;
    }
    const arrow = e.target.closest("button[data-row-scroll]");
    if (arrow) return scrollRow(arrow);
    const heroAction = e.target.closest(".hero [data-action]");
    if (heroAction) {
      const item = state.rendered[Number(heroAction.closest(".hero").dataset.idx)];
      return heroAction.dataset.action === "play" ? play(item, false) : openDetail(item);
    }
    const card = e.target.closest("[data-idx]:not(.hero)");
    if (!card) return;
    const item = state.rendered[Number(card.dataset.idx)];
    // Continue Watching cards resume right away, like the desktop.
    if (card.dataset.resume === "true" && view.resumePosition(item?.progress) > 0) play(item, false);
    else openDetail(item);
  });
  window.addEventListener("resize", syncRowArrows);
  window.addEventListener("scroll", syncTopbar, { passive: true });

  $("detailSheet").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn || btn.disabled) return;
    const item = state.detailId && byId().get(state.detailId);
    const action = btn.dataset.action;
    if (action === "close") navigateBack();
    else if (action === "play") play(item, false);
    else if (action === "play-start") play(item, true);
    else if (action === "favorite" || action === "watchlist") toggleList(item, action);
    else if (action === "choose-screen") openScreenDialog();
  });
  $("detailScrim").addEventListener("click", navigateBack);
  window.addEventListener("popstate", (e) => {
    const item = e.state?.movieId && byId().get(e.state.movieId);
    if (item) openDetail(item, { push: false });
    else closeDetail();
  });

  $("brandBtn").addEventListener("click", goHome);
  $("searchToggle").addEventListener("click", () => setSearchOpen(true));
  $("searchInput").addEventListener("input", (e) => setQuery(e.target.value));
  $("searchInput").addEventListener("blur", () => {
    if (!state.query) setSearchOpen(false);
  });
  $("searchClear").addEventListener("click", () => {
    setQuery("");
    $("searchInput").focus();
  });

  $("menuBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    setTransfersOpen(false);
    setMenuOpen($("menu").hidden);
  });
  document.addEventListener("click", (e) => {
    if (!$("menu").hidden && !e.target.closest(".menu-wrap")) setMenuOpen(false);
    if (!$("transfersPopover").hidden && !e.target.closest(".transfers-wrap")) setTransfersOpen(false);
  });

  document.addEventListener("keydown", (e) => {
    if (
      $("settingsDialog").open ||
      $("screenDialog").open ||
      $("pairDialog").open ||
      $("connectDialog").open ||
      $("uploadDialog").open ||
      $("playerFrame")
    ) return;
    const inInput = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "");
    if (e.key === "/" && !inInput) {
      e.preventDefault();
      setSearchOpen(true);
      $("searchInput").select();
    } else if (e.key === "Escape") {
      if (!$("menu").hidden) setMenuOpen(false);
      else if (!$("transfersPopover").hidden) setTransfersOpen(false);
      else if (state.detailId) navigateBack();
      else if (inInput) {
        setQuery("");
        $("searchInput").blur();
      }
    }
  });

  const updateSubtitlePreview = () => {
    const size = Number($("subtitleSize").value);
    const appearance = { size: size / 100, color: $("subtitleColor").value, background: $("subtitleBackground").checked };
    $("subtitleSizeValue").textContent = size + "%";
    renderSubtitleAppearance($("subtitlePreview"), appearance);
    return appearance;
  };
  $("settingsBtn").addEventListener("click", () => {
    const saved = state.capabilities.persistTrackChoices ? readSubtitleAppearance() : state.subtitleAppearance;
    const appearance = saved || { size: 1, color: "white", background: false };
    $("subtitleSize").value = String(Math.round(appearance.size * 100));
    $("subtitleColor").value = appearance.color;
    $("subtitleBackground").checked = appearance.background;
    $("subtitleSettingsError").hidden = true;
    updateSubtitlePreview();
    setMenuOpen(false);
    $("settingsDialog").showModal();
  });
  $("settingsClose").addEventListener("click", () => $("settingsDialog").close());
  $("settingsDialog").addEventListener("close", () => $("menuBtn").focus());
  $("subtitleSettings").addEventListener("input", updateSubtitlePreview);
  $("subtitleSettings").addEventListener("submit", (event) => {
    event.preventDefault();
    const appearance = updateSubtitlePreview();
    if (!state.capabilities.persistTrackChoices) {
      // Viewer sessions keep preferences in page memory only (no shared-browser persistence).
      state.subtitleAppearance = appearance;
      $("settingsDialog").close();
      return;
    }
    try {
      saveSubtitleAppearance(appearance);
      $("settingsDialog").close();
    } catch {
      const error = $("subtitleSettingsError");
      error.textContent = "Could not save subtitle appearance in this browser.";
      error.hidden = false;
    }
  });

  $("screenChip").addEventListener("click", openScreenDialog);
  $("screenDialogClose").addEventListener("click", () => $("screenDialog").close());
  $("screenChoices").addEventListener("change", (e) => {
    if (e.target?.name !== "screen") return;
    state.selectedScreenId = e.target.value;
    storeScreen(e.target.value);
    $("screenDialog").close();
    renderScreenChip();
  });

  $("disconnectBtn").addEventListener("click", async () => {
    if (state.capabilities.isBrowser) {
      try { await logoutSession(); } catch { /* clear local state either way */ }
      goLogin("signed_out");
      return;
    }
    state.events?.close();
    try { await unpairDevice(); } catch { /* the session is cleared either way */ }
    goPair();
  });

  // Resume points and lists change elsewhere (desktop, other devices); refresh when the tab comes back.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") return prefetcher.paused();
    if (!state.session) return;
    loadLibrary();
    if (canViewTransfers()) void loadTransfers();
    if (state.capabilities.usePrefetch) {
      const item = state.detailId && byId().get(state.detailId);
      if (item) prefetcher.detailOpened(item, () => state.detailId === item.id && !$("playerFrame"));
    }
  });
}

async function loadLibrary() {
  try {
    const data = await lumex.getLibrary();
    state.items = data.files;
    state.continueIds = state.capabilities.allowHistory ? data.continueWatching : [];
    state.watchlistIds = data.watchlist;
    renderHome();
    renderDetail();
  } catch (err) {
    if (err?.status === 401) return handleAuthLost(err);
    const info = classifyPlaybackError(err, "Could not load the shared library", "Check that Lumex is still running on the host.");
    $("home").replaceChildren(view.buildEmpty(document, info.title, info.message, "Try again"));
  }
}

let initialLink = null;

async function initSession() {
  $("home").replaceChildren(Object.assign(document.createElement("div"), { className: "loading", textContent: "Loading library…" }));
  let session;
  try {
    session = await getSession(); // also caches the CSRF token for POSTs
  } catch (err) {
    if (err?.status === 401) return goLogin("expired");
    const info = classifyPlaybackError(err, "Unable to reach the Lumex host", "Make sure Lumex is running on the host.");
    $("home").replaceChildren(view.buildEmpty(document, info.title, info.message, "Try again"));
    return;
  }
  if (isBrowserSession(session)) {
    await enterHome(session);
    return;
  }
  if (session?.remoteOnly) {
    $("rolePlayerInput").disabled = true;
    $("rolePlayerCard").hidden = true;
  }
  const link = initialLink;
  initialLink = null;
  if (link && await handleLink(link, session)) return;
  if (!session?.paired) return showPairDialog(session?.hostName);
  await enterHome(session);
}

async function init() {
  bindEvents();
  bindPairDialog();
  bindConnectDialog();
  bindUploadUi();
  // Strip any QR secret from the address bar before anything can record it.
  initialLink = takeLinkSecret();
  await initSession();
}

async function enterHome(session) {
  const caps = getSessionCapabilities(session);
  if (!caps.authenticated) return handleAuthLost();
  state.session = session;
  state.capabilities = caps;

  // A Player or Viewer plays from this page; only legacy remotes have a separate page.
  $("modeLink").hidden = !caps.allowRemoteControls;
  $("connectPhoneBtn").hidden = caps.isBrowser || session.role !== "player";
  $("connectionStatus").hidden = !caps.useEvents;
  $("disconnectBtnLabel").textContent = caps.isBrowser ? "Sign out" : "Disconnect";
  if (caps.isBrowser) {
    $("menuDeviceName").textContent = caps.isAdmin ? "Administrator" : "Shared viewer";
    $("menuHostName").textContent = "Shared library";
    $("avatarInitial").textContent = "L";
  } else {
    $("menuDeviceName").textContent = session.deviceName || "This device";
    $("menuHostName").textContent = `${session.guest ? "Guest · " : ""}Streaming from ${session.hostName || "Lumex"}`;
    $("avatarInitial").textContent = (session.deviceName || "L").trim().charAt(0).toUpperCase() || "L";
  }
  syncUploadUi();

  const screens = caps.allowRemoteControls ? getScreens().catch(() => []) : Promise.resolve([]);
  await loadLibrary();
  if (!state.session) return;
  if (canViewTransfers()) void loadTransfers();
  const list = await screens;
  state.screens = Array.isArray(list) ? list : [];
  renderScreenChip();

  if (caps.useEvents) startEvents(session);
  scheduleExpiryCheck(session);
  prepareStandbyPlayer();
}

function startEvents(session) {
  if (!state.capabilities.useEvents) return;
  state.events = connectEvents({
    onConnectionChange: setConnection,
    onScreens: (next) => {
      state.screens = next;
      renderScreenChip();
    },
    onTransfers: (next) => {
      if (!canViewTransfers()) return;
      state.transfers = Array.isArray(next) ? next : [];
      renderTransfers();
    },
    onLibrary: () => {
      void loadLibrary();
    },
    onRevoked: handleAuthLost,
    onPhoneConnected: ({ name } = {}) => {
      closeConnectDialog();
      showToast(`${typeof name === "string" && name ? name : "Phone"} connected as a remote`, "info");
    },
    // A remote picked a movie for this screen: open the player with it.
    // No user gesture here, so the player may still ask for a tap to start audibly.
    onCommand: (cmd) => {
      if (session.role !== "player" || cmd?.type !== "play" || typeof cmd.movieId !== "string") return;
      if (cmd.screenId && cmd.screenId !== session.deviceId) return;
      if ($("playerFrame")) return; // the open player handles its own commands
      const target = new URL("/player", window.location.origin);
      target.searchParams.set("movieId", cmd.movieId);
      const startSec = Number(cmd.startSec);
      if (Number.isFinite(startSec) && startSec > 0) target.searchParams.set("startSec", String(Math.floor(startSec)));
      state.events?.close();
      window.location.href = target.pathname + target.search;
    },
  });
}

init();
