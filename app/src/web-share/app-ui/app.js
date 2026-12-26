/**
 * Lumex Web Sharing: the home page (app.html) for paired browsers and signed-in viewers.
 *
 * The desktop library in a browser: the same sidebar (Home, Continue Watching, and the Library lists),
 * Home shelves of landscape cards over an All Movies poster grid, sidebar search, and the desktop movie
 * page with its TMDB facts. Favorites and Watchlist toggles go to the host, which applies them through
 * the desktop's Railway-synced stores. This is also the landing page: an unpaired browser sees a
 * placeholder home with the pairing form in a popup, and loads the library only once paired.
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
  getStreamToken,
  forBrowser,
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
import { createAmbient } from "./ambient.js";
import { createPrefetcher } from "./prefetch.js";
import { hlsPrewarmParams, loadQuality, mediaEnv, planHlsPreload } from "/assets/hls-choice.js";
import { detectBufferProfile } from "/assets/playback-buffer.js";
import { createDetailPreloader } from "/assets/detail-preload.js";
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
  return hlsPrewarmParams(info, startSec, loadQuality(), mediaEnv(probeVideo, window), item.id);
}

// Player devices ask the host to warm a movie before Play: its Drive bytes, and for HLS movies the
// exact pipeline the player will request (see prefetch.js).
const prefetcher = createPrefetcher({
  post: (body) => apiFetch("/api/prefetch", { method: "POST", body, skipUnpairedRedirect: true }),
  role: () => state.session?.role,
  hidden: () => document.visibilityState === "hidden",
  hlsParams: hlsParamsFor,
});

/**
 * A/B switch for the Continue Watching preload and the Safari (native HLS) host warm-up. On by
 * default; open the site as /#preload=off (or /#preload=on) to change it for this browser. A
 * fragment, not a query: Browser access rejects unknown query keys on "/", and fragments never
 * reach the server. routeFromHash ignores a fragment with "=" in it.
 */
const PRELOAD_EXPERIMENT_KEY = "lumex_preload_experiment";
const preloadExperimentOn = (() => {
  let on = true;
  try {
    const param = /^#\/?preload=(on|off)$/.exec(window.location.hash || "")?.[1];
    if (param === "off" || param === "on") localStorage.setItem(PRELOAD_EXPERIMENT_KEY, param);
    on = localStorage.getItem(PRELOAD_EXPERIMENT_KEY) !== "off";
  } catch {
    on = true;
  }
  return () => on;
})();

/**
 * Exact HLS master URL plan matching player.js (hls-choice.js planHlsPreload). Safari (native HLS)
 * gets a warm-only plan: the host starts the pipeline and hands it to Play, no bytes kept here.
 */
async function detailPreloadPlanFor(item) {
  const info = await movieInfo(item.id);
  const delivery = (info && info.delivery) || item.delivery || "original";
  if (delivery !== "hls") return { eligible: false };
  probeVideo ||= document.createElement("video");
  const env = mediaEnv(probeVideo, window);
  if (env.nativeHls && !preloadExperimentOn()) return { eligible: false };
  const isBrowser = Boolean(state.capabilities.isBrowser);
  const startSec = state.capabilities.allowHistory ? Math.floor(view.resumePosition(item.progress)) : 0;
  const plan = await planHlsPreload({ ...info, delivery }, {
    startSec,
    isBrowser,
    quality: isBrowser ? "auto" : loadQuality(),
    env,
    movieId: item.id,
    supportsVideoReason: state.session?.supportsVideoReason === true,
  });
  if (!plan) return { eligible: false };
  return {
    eligible: true,
    warmOnly: plan.warmOnly,
    startSec,
    masterUrlForToken(token) {
      return `/s/${encodeURIComponent(token)}/hls/${encodeURIComponent(item.id)}/master.m3u8?${plan.query}`;
    },
  };
}

/**
 * After this long a Continue Watching warm-up may run again for the same movie (on the next Home
 * render or tab return): the host parks a released warm pipeline for 60 s (HANDOFF_IDLE_MS).
 */
const CONTINUE_WARM_REARM_MS = 75_000;

/**
 * Browser access: warm the first Continue Watching movie at its resume point while Home is on
 * screen, the same way its movie page would (RAM preload with hls.js, host warm-up on Safari), so a
 * Continue Watching tap starts warm. One movie at a time; opening another movie's page replaces it.
 */
function continueWarmTarget() {
  if (!preloadExperimentOn() || !state.capabilities.isBrowser || !state.capabilities.canPlay) return null;
  const item = continueItems()[0];
  return item && item.playable === true ? item : null;
}

function warmContinueWatching() {
  if (document.visibilityState === "hidden" || state.detailId || $("playerFrame") || state.query.trim()) return;
  if (state.view !== "all" && state.view !== "continue") return;
  const item = continueWarmTarget();
  if (!item) return;
  if (detailPreloader.activeMovieId === item.id) {
    // Bytes already in RAM (hls.js) stay usable; only a Safari warm-up, which lives in the host's
    // 60 s parked pipeline, or an empty run goes stale and is worth repeating.
    const diag = detailPreloader.getDiagnostics();
    const stale = !diag || diag.warmOnly || !(diag.cachedBytes > 0);
    if (!stale || performance.now() - detailPreloader.activeStartedAt < CONTINUE_WARM_REARM_MS) return;
    detailPreloader.clear("continue-rearm");
  }
  // Still wanted while Home or this movie's own page is showing, and no player is open.
  detailPreloader.detailOpened(item, () => !$("playerFrame") && (!state.detailId || state.detailId === item.id) &&
    document.visibilityState !== "hidden");
}

// Movie detail page -> Play bounded JS RAM preload (80 MiB desktop / 32 MiB mobile at resume).
const detailPreloader = createDetailPreloader({
  getBufferProfile: () => detectBufferProfile(),
  capabilities: () => state.capabilities,
  hidden: () => document.visibilityState === "hidden",
  resolvePlan: detailPreloadPlanFor,
  acquireToken: (movieId) => getStreamToken(movieId),
  releaseToken: (token) => apiFetch("/api/playback", {
    method: "POST",
    body: { token, stop: true },
    keepalive: true,
    skipUnpairedRedirect: true,
  }),
  onAuthLost: (err) => handleAuthLost(err),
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
  // The sidebar list on show: "all" (Home), "continue", "favorites", "watchlist", "recent", "unwatched".
  view: "all",
  libraryExpanded: true,
  homeShelves: [],
  rendered: [],
  detailId: "",
  // Movie page state: { id, synopsisExpanded, castExpanded, studiosExpanded, backdrops, backdropIndex }.
  page: null,
  backdropTimer: 0,
  libraryScrollY: 0,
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
  detailPreloader.clear("session-cleared");
  closeEmbeddedPlayer();
  $("standbyPlayerFrame")?.remove();
  closeDetail(false);
  setMenuOpen(false);
  setTransfersOpen(false);
  for (const id of ["settingsDialog", "screenDialog", "downloadDialog", "connectDialog", "uploadDialog"]) {
    const dlg = $(id);
    if (dlg && dlg.open) dlg.close();
  }
  state.items = [];
  state.continueIds = [];
  state.watchlistIds = [];
  state.homeShelves = [];
  state.screens = [];
  state.transfers = [];
  state.rendered = [];
  state.detailId = "";
  state.page = null;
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
  for (const count of [5, 5, 5]) {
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
  $("home").className = "movie-sheet is-grid is-home";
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
    $("meBadge").hidden = true;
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
  $("meBadge").hidden = activeCount === 0;
  $("meBadge").textContent = String(activeCount);

  const summary = $("transfersSummary");
  if (activeCount > 0) summary.textContent = `${activeCount} active`;
  else if (list.length > 0) summary.textContent = `${list.length} recent`;
  else summary.textContent = "";

  const container = $("transfersList");
  if (!list.length) container.replaceChildren(view.buildTransfersEmpty(document));
  else container.replaceChildren(...list.map((transfer) => view.buildTransferRow(document, transfer)));
  refreshMePage();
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
  $("transfersList").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-cancel-job]");
    if (btn) void cancelTransferFrom(btn);
  });
}

/** A transfer's Stop button, in the sidebar popover or on the Me page. */
async function cancelTransferFrom(btn) {
  if (!canCancelTransfer() || btn.disabled) return;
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
const showRecent = () => state.capabilities.allowHistory;
const recentItems = () => showRecent()
  ? state.items.filter((item) => view.isRecentMovie(item)).sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)))
  : [];
const unwatchedItems = () => state.capabilities.allowHistory
  ? view.sortByTitle(state.items.filter((item) => !item.watched))
  : [];

/** Sidebar lists and the header title each one shows, as on the desktop. */
const VIEW_TITLES = Object.freeze({
  continue: "Continue Watching",
  favorites: "Favorites",
  watchlist: "Watchlist",
  recent: "Recently Added",
  unwatched: "Unwatched",
  // Phone tabs (no sidebar row): the Search screen with its field, and Me.
  search: "Search",
  me: "Me",
});
/** The lists that live under Me on a phone, so the Me tab stays lit while one is open. */
const ME_LISTS = new Set(["continue", "favorites", "watchlist", "recent", "unwatched"]);
const VIEW_EMPTY = Object.freeze({
  continue: ["Nothing in progress", "Movies you start watching show up here."],
  favorites: ["No favorites yet", "Star a movie on its page to add it here."],
  watchlist: ["Your watchlist is empty", "Bookmark a movie on its page to watch it next."],
  recent: ["Nothing new", "Movies added in the past few days show up here."],
  unwatched: ["All caught up", "Every movie here has been watched."],
});

function itemsForView(id) {
  if (id === "continue") return continueItems();
  if (id === "favorites") return favoriteItems();
  if (id === "watchlist") return watchlistItems();
  if (id === "recent") return recentItems();
  if (id === "unwatched") return unwatchedItems();
  return view.sortByTitle(state.items);
}

/** The sidebar nav: Home and Continue Watching, then the Library lists with their counts. */
function renderSidebar() {
  const nav = $("sidebarNav");
  if (!nav) return;
  const allowHistory = state.capabilities.allowHistory;
  nav.replaceChildren(...view.buildSidebarNav(document, {
    active: state.query.trim() ? "" : state.view,
    libraryExpanded: state.libraryExpanded,
    show: { continue: allowHistory, recent: showRecent(), unwatched: allowHistory },
    counts: {
      all: state.items.length,
      continue: continueItems().length,
      favorites: favoriteItems().length,
      watchlist: watchlistItems().length,
      recent: recentItems().length,
      unwatched: unwatchedItems().length,
    },
  }));
}

/**
 * The Me page: the Library lists and the sidebar footer's settings, as rows. Labels and visibility
 * come from the sidebar's own controls, which enterHome/syncUploadUi/renderScreenChip keep current.
 */
function mePage() {
  const allowHistory = state.capabilities.allowHistory;
  const lists = [
    { id: "continue", label: "Continue Watching", iconName: "playCircle", count: continueItems().length, show: allowHistory },
    { id: "favorites", label: "Favorites", iconName: "star", count: favoriteItems().length, always: true },
    { id: "watchlist", label: "Watchlist", iconName: "bookmark", count: watchlistItems().length, always: true },
    { id: "recent", label: "Recently Added", iconName: "clock", count: recentItems().length, show: showRecent() },
    { id: "unwatched", label: "Unwatched", iconName: "eye", count: unwatchedItems().length, show: allowHistory },
  ].filter((list) => list.always || (list.show && list.count > 0));

  const settings = [];
  if (!$("screenChip").hidden) {
    const screen = currentScreen();
    settings.push({ action: "screen", label: "Play on", iconName: "tv", detail: screen ? screen.name : "No screens", online: Boolean(screen?.online) });
  }
  if (!$("connectPhoneBtn").hidden) settings.push({ action: "connect-phone", label: "Connect phone", iconName: "phone" });
  if (canUpload()) settings.push({ action: "add-movie", label: "Add movie", iconName: "plus" });
  settings.push({ action: "settings", label: "Subtitle appearance", iconName: "captions" });
  if (!$("modeLink").hidden) {
    settings.push({ href: $("modeLink").getAttribute("href") || "/remote", label: $("modeLinkLabel").textContent, iconName: "playCircle" });
  }

  const transfers = canViewTransfers()
    ? {
        summary: $("transfersSummary").textContent,
        nodes: state.transfers.length
          ? state.transfers.map((transfer) => view.buildTransferRow(document, transfer))
          : [view.buildTransfersEmpty(document)],
      }
    : null;

  const status = $("connectionStatus");
  return view.buildMePage(document, {
    account: {
      initial: $("avatarInitial").textContent,
      name: $("menuDeviceName").textContent,
      host: $("menuHostName").textContent,
      status: status.hidden ? null : { tone: status.dataset.tone, text: $("connectionText").textContent },
    },
    lists,
    settings,
    transfers,
    signOut: $("disconnectBtnLabel").textContent,
  });
}

/** Re-renders Me when something it shows changes (screens, transfers, the connection). */
function refreshMePage() {
  if (state.view === "me" && !state.query.trim() && !state.detailId) renderHome();
}

function runMeAction(action) {
  if (action === "screen") openScreenDialog();
  else if (action === "connect-phone") openConnectDialog();
  else if (action === "add-movie") openUploadDialog();
  else if (action === "settings") $("settingsBtn").click();
  else if (action === "sign-out") $("disconnectBtn").click();
}

// ---------- Page scroll ----------

// The pane card scrolls on its own, like the desktop's; phones scroll the window. Same query as app.css.
const paneLayout = window.matchMedia?.("(min-width: 641px) and (min-height: 500px)") || null;
const paneScrolls = () => Boolean(paneLayout?.matches);

function pageScroll() {
  return (paneScrolls() ? $("mainPane").scrollTop : window.scrollY) || 0;
}

function setPageScroll(top) {
  if (paneScrolls()) $("mainPane").scrollTop = top;
  else window.scrollTo(0, top);
}

// ---------- Phone tab bar (640px and narrower, in place of the sidebar) ----------

const phoneLayout = window.matchMedia?.("(max-width: 640px)") || null;
const isPhoneLayout = () => Boolean(phoneLayout?.matches);

function activeTab() {
  if (state.query || state.view === "search") return "search";
  if (state.view === "me" || ME_LISTS.has(state.view)) return "me";
  return "home";
}

function syncTabBar() {
  const tab = activeTab();
  document.body.classList.toggle("tab-search", tab === "search");
  document.querySelectorAll("#tabBar [data-tab]").forEach((btn) => {
    if (btn.dataset.tab === tab) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
}

/** On a phone the search field lives on the Search screen; elsewhere it goes back above the sidebar lists. */
function syncPhoneLayout() {
  const phone = isPhoneLayout();
  document.body.classList.toggle("phone-tabs", phone);
  const box = $("searchBox");
  if (phone && box.parentElement !== $("phoneSearchSlot")) $("phoneSearchSlot").append(box);
  else if (!phone && box.parentElement === $("phoneSearchSlot")) $("sidebar").insertBefore(box, $("sidebar").querySelector(".sidebar-scroll"));
  if (phone) setSidebarOpen(false);
  syncTabBar();
}

/** The Search tab: back to the results if there are some, otherwise the empty field with the keyboard up. */
function openSearchTab() {
  const route = { view: "search", query: state.query, movie: "", player: false };
  if (sameRoute(route, currentRoute())) setPageScroll(0);
  else navigate(route, { search: Boolean(route.query) });
  // Inside the tap, so iOS raises the keyboard.
  if (!state.query) $("searchInput").focus();
}

function selectTab(tab) {
  if (tab === "home") setView("all");
  else if (tab === "me") setView("me");
  else if (tab === "search") openSearchTab();
}

/** Home's shelves, as on the desktop: Continue Watching, Favorites, Watchlist, the host's generated shelves, then All Movies. */
function homeSections(rendered) {
  const sections = [];
  const cont = continueItems();
  if (cont.length) sections.push(view.buildHomeRow(document, "continue", "Continue Watching", cont, rendered, { resume: true }));
  const favs = favoriteItems();
  if (favs.length) sections.push(view.buildHomeRow(document, "favorites", "Favorites", favs, rendered));
  const wl = watchlistItems();
  if (wl.length) sections.push(view.buildHomeRow(document, "watchlist", "Watchlist", wl, rendered));
  // Generated shelves (paired devices only); ids are prefixed so none can match "continue".
  for (const shelf of state.homeShelves) {
    const items = listFrom(shelf.movieIds);
    if (items.length) sections.push(view.buildHomeRow(document, `shelf-${shelf.id}`, shelf.title, items, rendered));
  }
  sections.push(view.buildHomeGrid(document, "all", "All Movies", view.sortByTitle(state.items), rendered));
  return sections;
}

function renderHome() {
  const home = $("home");
  const rendered = [];
  const query = state.query.trim();
  let className = "movie-sheet is-grid";
  let nodes;

  if (query) {
    const matches = view.sortByTitle(view.searchItems(state.items, query));
    nodes = matches.length
      ? view.buildCards(document, matches, rendered)
      : [view.buildEmpty(document, `No matches for "${query}"`, "Try a different title, genre or name.")];
  } else if (state.view === "me") {
    className += " is-me";
    nodes = [mePage()];
  } else if (state.view === "search") {
    nodes = [view.buildEmpty(document, "Search your library", "Find movies by title, genre or cast.")];
  } else if (!state.items.length) {
    nodes = [view.buildEmpty(document, "No shared movies yet", "Choose movies to share in Lumex on the host computer.")];
  } else if (state.view === "all") {
    className += " is-home";
    nodes = homeSections(rendered);
  } else {
    const items = itemsForView(state.view);
    const landscape = state.view === "continue";
    if (landscape) className += " is-continue-page";
    const [title, hint] = VIEW_EMPTY[state.view] || ["Nothing here", ""];
    nodes = items.length
      ? view.buildCards(document, items, rendered, { landscape, resume: landscape })
      : [view.buildEmpty(document, title, hint)];
  }

  home.className = className;
  home.replaceChildren(...nodes);
  state.rendered = rendered;
  // Home's shelves carry their own headings; every other list shows its title in the header.
  document.body.classList.toggle("library-home", state.view === "all");
  $("pageTitle").textContent = state.view === "all" ? "" : VIEW_TITLES[state.view] || "";
  renderSidebar();
  syncTabBar();
  home.querySelectorAll(".home-row-strip").forEach((strip) => strip.addEventListener("scroll", syncRowArrows, { passive: true }));
  queueMicrotask(syncRowArrows);
  warmContinueWatching();
}

/** Shows one sidebar list (or Home), leaving any search and movie page. */
function setView(id) {
  const next = id === "all" || VIEW_TITLES[id] ? id : "all";
  setSidebarOpen(false);
  const route = { view: next, query: "", movie: "", player: false };
  if (sameRoute(route, currentRoute())) {
    setPageScroll(0);
    return;
  }
  navigate(route);
}

// ---------- Address bar routes ----------
// Each screen has its own address and history entry, so browser Back/Forward, reload and links work:
//   /                Home              /#/favorites   a sidebar list
//   /#/search/<q>    search results    /#/movie/<id>  a movie page
// Routes live in the fragment: the host serves app.html only at "/" (its viewer policy refuses query
// strings there), and a fragment never reaches the server. #pair= / #connect= QR links are separate
// (takeLinkSecret). Playing adds an entry with the same address, so Back closes the player first.

/** True once the library is loaded and routes can be shown (a movie route needs its movie). */
let routesReady = false;

function routeFromHash(hash = window.location.hash) {
  const route = { view: "all", query: "", movie: "", player: false };
  const path = String(hash || "").replace(/^#\/?/, "");
  if (!path || path.includes("=")) return route;
  const slash = path.indexOf("/");
  const head = slash < 0 ? path : path.slice(0, slash);
  let arg = "";
  try { arg = slash < 0 ? "" : decodeURIComponent(path.slice(slash + 1)); } catch { arg = ""; }
  if (head === "movie" && arg) route.movie = arg;
  else if (head === "search" && arg) {
    route.view = "search";
    route.query = arg;
  }
  else if (VIEW_TITLES[head]) route.view = head;
  return route;
}

function routeFromHistory() {
  const saved = history.state?.lumexRoute;
  if (!saved || typeof saved !== "object") return routeFromHash();
  return {
    view: VIEW_TITLES[saved.view] ? saved.view : "all",
    query: typeof saved.query === "string" ? saved.query : "",
    movie: typeof saved.movie === "string" ? saved.movie : "",
    player: saved.player === true,
  };
}

function urlForRoute(route) {
  let hash = "";
  if (route.movie) hash = `#/movie/${encodeURIComponent(route.movie)}`;
  else if (route.query) hash = `#/search/${encodeURIComponent(route.query)}`;
  else if (route.view !== "all") hash = `#/${route.view}`;
  return window.location.pathname + window.location.search + hash;
}

function currentRoute() {
  return { view: state.view, query: state.query, movie: state.detailId, player: Boolean($("playerFrame")) };
}

function sameRoute(a, b) {
  return a.view === b.view && a.query === b.query && a.movie === b.movie && a.player === b.player;
}

/** Writes a route to the address bar. `idx` counts entries this tab pushed, so we know when Back stays in the app. */
function writeRoute(route, { push = false, search = false } = {}) {
  const idx = Number(history.state?.idx) || 0;
  const entry = { lumexRoute: { ...route }, idx: push ? idx + 1 : idx };
  if (search || (!push && history.state?.search)) entry.search = true;
  try {
    if (push) history.pushState(entry, "", urlForRoute(route));
    else history.replaceState(entry, "", urlForRoute(route));
  } catch {
    // History is unavailable (sandboxed frame): the screens still work, just without Back.
  }
}

/** Keeps the list's scroll position in its history entry, for Back and reload. */
function saveListScroll() {
  if (state.detailId || !history.state?.lumexRoute) return;
  try { history.replaceState({ ...history.state, scrollY: pageScroll() }, ""); } catch { /* not needed */ }
}

/** Opens a new screen: remembers the list's scroll position, adds a history entry and shows it. */
function navigate(route, { search = false } = {}) {
  saveListScroll();
  writeRoute(route, { push: true, search });
  applyRoute(route);
}

/** Makes the page match a route (from a click, Back/Forward or a reload) without touching history. */
function applyRoute(route) {
  if (!route.player && $("playerFrame")) requestPlayerClose();
  // A player entry can't restart playback by itself (Forward, reload): show the screen under it.
  if (route.player && !$("playerFrame")) {
    route = { ...route, player: false };
    writeRoute(route);
  }
  const item = route.movie ? byId().get(route.movie) : null;
  if (route.movie && !item) {
    // The movie is gone (unshared, or a stale link): show the list it was opened from.
    route = { ...route, movie: "" };
    writeRoute(route);
  }
  const baseChanged = route.view !== state.view || route.query !== state.query;
  if (!item && state.detailId) closeDetail(!baseChanged);
  if (baseChanged) {
    state.view = route.view;
    state.query = route.query;
    if ($("searchInput").value !== route.query) $("searchInput").value = route.query;
    $("searchClear").classList.toggle("visible", Boolean(route.query));
    renderHome();
    if (!item) setPageScroll(Number(history.state?.scrollY) || 0);
  }
  if (item && state.detailId !== item.id) openDetail(item);
  setSidebarOpen(false);
}

/** Shows the route in the address bar once the library is loaded (first load, reload, deep link). */
function startRoutes() {
  const first = !routesReady;
  routesReady = true;
  if (!first) return;
  const route = { ...routeFromHistory(), player: false };
  const scroll = Number(history.state?.scrollY) || 0;
  writeRoute(route);
  applyRoute(route);
  // The browser restores the window's scroll on a reload, but not the pane's. Focus lets the keys scroll it.
  if (!paneScrolls()) return;
  if (!state.detailId) setPageScroll(scroll);
  if (document.activeElement === document.body) $("mainPane").focus({ preventScroll: true });
}

/** Arrows show only when a shelf overflows, and disable at either end. */
function syncRowArrows() {
  // Measure every shelf before changing any: a write between reads lays out the whole page again.
  const rows = [];
  document.querySelectorAll("#home .home-row").forEach((row) => {
    const strip = row.querySelector(".home-row-strip");
    const nav = row.querySelector(".home-row-nav");
    if (!strip || !nav) return;
    rows.push({ nav, max: Math.max(0, strip.scrollWidth - strip.clientWidth), scrollLeft: strip.scrollLeft });
  });
  rows.forEach(({ nav, max, scrollLeft }) => {
    nav.hidden = max <= 2;
    const [prev, next] = nav.querySelectorAll("button");
    if (prev) prev.disabled = scrollLeft <= 1;
    if (next) next.disabled = scrollLeft >= max - 1;
  });
}

function scrollRow(btn) {
  const strip = btn.closest(".home-row")?.querySelector(".home-row-strip");
  if (!strip) return;
  const delta = Math.max(240, Math.round(strip.clientWidth * 0.8));
  strip.scrollBy({ left: btn.dataset.rowScroll === "next" ? delta : -delta, behavior: reducedMotion() ? "auto" : "smooth" });
}

// ---------- Sidebar (collapses into an overlay below 960px, like the desktop) ----------

const narrowLayout = window.matchMedia?.("(max-width: 959px)") || null;

function setSidebarOpen(open) {
  // Phones have the tab bar instead of the overlay.
  const collapsed = document.body.classList.contains("sidebar-collapsed") && !document.body.classList.contains("phone-tabs");
  const show = Boolean(open) && collapsed;
  document.body.classList.toggle("sidebar-open", show);
  $("sidebarOpenBtn")?.setAttribute("aria-expanded", String(show));
}

function syncSidebarLayout() {
  document.body.classList.toggle("sidebar-collapsed", Boolean(narrowLayout?.matches));
  if (!narrowLayout?.matches) setSidebarOpen(false);
}

// ---------- Movie page ----------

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

/** Backdrops in a random order, like the desktop, so the page doesn't always open on the same one. */
function shuffledBackdrops(item) {
  const list = view.movieBackdrops(item);
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

const ambient = createAmbient(document);

function renderDetail() {
  if (!state.detailId) return;
  const item = byId().get(state.detailId);
  if (!item) {
    closeDetail(false);
    if (routesReady) writeRoute(currentRoute());
    return;
  }
  const page = state.page;
  // A library refresh can add or drop backdrops; keep the shuffled order while it still matches.
  const backdrops = view.movieBackdrops(item);
  if (page.backdrops.length !== backdrops.length || !backdrops.every((url) => page.backdrops.includes(url))) {
    page.backdrops = shuffledBackdrops(item);
    page.backdropIndex = 0;
  }
  const focused = document.activeElement?.dataset?.action;
  const content = $("moviePageContent");
  content.replaceChildren(view.buildMoviePage(document, item, {
    role: state.session?.role,
    screen: currentScreen(),
    canEdit: canEdit(),
    canEditFavorites: canEditFavorites(),
    canEditWatchlist: canEditWatchlist(),
    allowHistory: state.capabilities.allowHistory,
    busy: state.busy,
    synopsisExpanded: page.synopsisExpanded,
    castExpanded: page.castExpanded,
    studiosExpanded: page.studiosExpanded,
    backdrops: page.backdrops,
    backdropIndex: page.backdropIndex,
    downloads: page.downloads,
  }));
  if (focused) content.querySelector(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
  // One tint per page, from the backdrop it opened on: retinting on every rotation would repaint the window.
  if (!page.backdrops.includes(page.glowBackdrop)) page.glowBackdrop = page.backdrops[page.backdropIndex] || "";
  ambient.tint(page.glowBackdrop);
  scheduleBackdropRotation();
}

// Backdrops rotate every 8 s while the page is visible, as on the desktop (app/ambient.js).
const BACKDROP_INTERVAL_MS = 8000;

function scheduleBackdropRotation() {
  clearTimeout(state.backdropTimer);
  state.backdropTimer = 0;
  const page = state.page;
  if (!page || state.detailId !== page.id || page.backdrops.length < 2) return;
  if (reducedMotion() || document.visibilityState === "hidden" || $("playerFrame")) return;
  state.backdropTimer = setTimeout(() => {
    if (state.page !== page || state.detailId !== page.id || $("playerFrame")) return;
    const next = (page.backdropIndex + 1) % page.backdrops.length;
    const img = $("moviePageContent").querySelectorAll(".movie-page-backdrop")[next];
    if (img && !img.getAttribute("src") && img.dataset.src) img.src = img.dataset.src;
    // Swap once decoded, so the fade never starts on a blank frame.
    const decoded = typeof img?.decode === "function" ? img.decode().catch(() => {}) : Promise.resolve();
    decoded.then(() => {
      if (state.page === page && state.detailId === page.id) showBackdrop(next);
    });
  }, BACKDROP_INTERVAL_MS);
}

/** Steps the hero to backdrop `index` in place: the images stay, only the active one changes. */
function showBackdrop(index) {
  const page = state.page;
  const count = page?.backdrops.length || 0;
  if (count < 2) return;
  page.backdropIndex = ((index % count) + count) % count;
  const content = $("moviePageContent");
  content.querySelectorAll(".movie-page-backdrop").forEach((img, i) => {
    if (i === page.backdropIndex && !img.getAttribute("src") && img.dataset.src) img.src = img.dataset.src;
    img.classList.toggle("is-active", i === page.backdropIndex);
  });
  const counter = content.querySelector(".movie-page-backdrop-count");
  if (counter) {
    counter.setAttribute("aria-label", `Next backdrop, showing ${page.backdropIndex + 1} of ${count}`);
    const current = counter.querySelector(".movie-page-backdrop-current");
    if (current) current.textContent = String(page.backdropIndex + 1);
  }
  scheduleBackdropRotation();
}

/** Adds what /api/movie/:id knows about the picture (4K, HDR); optional. */
function loadMovieInfo(item) {
  movieInfo(item.id).then((info) => {
    const pb = info?.playback;
    if (!pb) return;
    const downloads = view.movieDownloads(info);
    const changed = state.page?.id === item.id && downloads.length !== state.page.downloads.length;
    if (changed) state.page.downloads = downloads;
    const badges = new Set(item.badges);
    if (Number(pb.width) >= 3200) badges.add("4K");
    else if (Number(pb.width) >= 1200) badges.add("HD");
    if (typeof pb.hdr === "string" && pb.hdr !== "SDR") badges.add(pb.hdr);
    const next = [...badges];
    if (next.length === item.badges.length && !changed) return;
    item.badges = next;
    if (state.detailId === item.id) renderDetail();
  }).catch((err) => {
    if (err?.status === 401) handleAuthLost(err);
  });
}

/** A click on a movie: its page gets its own address and history entry. */
function showMovie(item) {
  if (!item || state.detailId === item.id) return;
  navigate({ view: state.view, query: state.query, movie: item.id, player: false });
}

/** Opens the desktop movie page in the pane, in place of the library (routing goes through showMovie). */
function openDetail(item) {
  if (!item) return;
  if (!state.detailId) {
    state.lastFocus = document.activeElement;
    state.libraryScrollY = pageScroll();
  }
  if (state.page?.id !== item.id) {
    state.page = { id: item.id, synopsisExpanded: false, castExpanded: false, studiosExpanded: false, backdrops: shuffledBackdrops(item), backdropIndex: 0, downloads: [] };
  }
  state.detailId = item.id;
  $("moviePage").hidden = false;
  document.body.classList.add("detail-open");
  $("sidebarBackBtn").disabled = false;
  setSidebarOpen(false);
  renderDetail();
  setPageScroll(0);
  loadMovieInfo(item);
  prefetcher.detailOpened(item, () => state.detailId === item.id && !$("playerFrame"));
  detailPreloader.detailOpened(item, () => state.detailId === item.id && !$("playerFrame"));
  $("moviePageTitle")?.focus({ preventScroll: true });
}

function closeDetail(restoreFocus = true) {
  if (!state.detailId) return;
  const closedId = state.detailId;
  state.detailId = "";
  clearTimeout(state.backdropTimer);
  state.backdropTimer = 0;
  prefetcher.detailClosed();
  // Back to Home from the Continue Watching movie's own page: keep its warm-up for the card.
  if (continueWarmTarget()?.id !== closedId) detailPreloader.detailClosed();
  $("moviePage").hidden = true;
  $("moviePageContent").replaceChildren();
  document.body.classList.remove("detail-open");
  ambient.tint("");
  $("sidebarBackBtn").disabled = true;
  setPageScroll(state.libraryScrollY || 0);
  if (restoreFocus) {
    // The card that opened the page, or another card for the same movie after a library refresh.
    const idx = state.rendered.findIndex((entry) => entry.id === closedId);
    const target = state.lastFocus?.isConnected ? state.lastFocus : $("home").querySelector(`[data-idx="${idx}"]`);
    target?.focus({ preventScroll: true });
  }
  state.lastFocus = null;
  warmContinueWatching();
}

/** UI close: unwind the history entry the page pushed, so browser Back and our Back agree. */
function navigateBack() {
  if (!state.detailId) return;
  // Opened from a list in this tab: step back to it. Opened from a link or reload: replace with its list.
  if (history.state?.lumexRoute?.movie && Number(history.state.idx) > 0) {
    history.back();
    return;
  }
  const route = { ...currentRoute(), movie: "", player: false };
  writeRoute(route);
  applyRoute(route);
}

/** A cast name on the movie page searches the library for it, like the desktop; Back returns to the movie. */
function searchPerson(name) {
  if (!name) return;
  navigate({ view: state.view, query: name, movie: "", player: false }, { search: true });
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
function openEmbeddedPlayer(item, startSec, tapAt = Date.now()) {
  // The same-origin player can read this snapshot from its frame after checking its session.
  const movie = {
    id: item.id,
    title: item.name,
    year: Number(item._parsed.year) || undefined,
    durationSec: item.meta?.duration,
    posterUrl: item.poster,
    delivery: item.delivery,
    badges: [...item.badges],
    originalLanguage: item.originalLanguage,
  };
  const preload = detailPreloader.claimForPlay(movie.id, startSec);
  // The player times its start-up from this tap (stream log "sinceTapMs").
  const tap = { movieId: movie.id, at: tapAt };
  if (startStandbyPlayer(movie, startSec, tap)) {
    preload?.releaseOrClear?.();
    pushPlayerEntry();
    return;
  }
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
  frame.lumexTap = tap;
  if (preload) frame.lumexPreload = preload;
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
  pushPlayerEntry();
}

/** The open player gets a history entry with the same address, so browser Back closes it. */
function pushPlayerEntry() {
  if (!routesReady || history.state?.lumexRoute?.player) return;
  writeRoute({ ...currentRoute(), player: true }, { push: true });
}

/** Back while playing: stop the way the player's own Stop does (it saves the resume point, then reports closed). */
function requestPlayerClose() {
  const frame = $("playerFrame");
  if (!frame || frame.lumexClosing) return;
  frame.lumexClosing = true;
  let stop = null;
  try { stop = frame.contentWindow?.lumexStopFromHost; } catch { /* not loaded */ }
  if (typeof stop === "function") {
    try { stop(); } catch { stop = null; }
  }
  // Not loaded, or it never answers: close the frame ourselves.
  const force = () => {
    if ($("playerFrame") !== frame) return;
    closeEmbeddedPlayer();
    afterPlayerClosed();
  };
  if (typeof stop === "function") window.setTimeout(force, 4000);
  else force();
}

function afterPlayerClosed() {
  scheduleBackdropRotation();
  if (state.session && state.capabilities.useEvents && !state.events) startEvents(state.session);
  loadLibrary(); // resume points or catalog may have changed while it played
  prepareStandbyPlayer();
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

function startStandbyPlayer(movie, startSec, tap = null) {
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
  frame.lumexTap = tap;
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
  frame.lumexPreload?.releaseOrClear?.();
  frame.lumexPreload = null;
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
    const closedByBack = Boolean($("playerFrame")?.lumexClosing);
    closeEmbeddedPlayer();
    afterPlayerClosed();
    // Closed from the player's own Stop: drop its history entry so Back doesn't land on it again.
    if (!closedByBack && history.state?.lumexRoute?.player) history.back();
  } else if (type === "lumex-player-tracks" && fromPlayer && typeof e.data?.movieId === "string") {
    movieInfoRequests.delete(e.data.movieId); // The remembered tracks changed: the next Play preload re-reads them.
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
  const tapAt = Date.now();
  if (!item) return;
  if (!item.playable) {
    showToast(item.unplayableReason || "This movie can't play in a browser.", "error");
    return;
  }
  const startSec = fromStart ? 0 : Math.floor(view.resumePosition(item.progress));
  prefetcher.playing(item); // the host keeps warming this movie for the player

  if (state.capabilities.canPlay || state.session?.role === "player") {
    openEmbeddedPlayer(item, startSec, tapAt);
    return;
  }
  if (!state.capabilities.allowRemoteControls) {
    detailPreloader.clear("unplayable");
    showToast("Playback is not available for this session.", "error");
    return;
  }
  detailPreloader.clear("remote-play");

  const screen = currentScreen();
  if (!screen) {
    if (!state.detailId) showMovie(item);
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
  if (!isRemote) return refreshMePage();
  pickDefaultScreen();
  const screen = currentScreen();
  $("screenChipName").textContent = screen ? screen.name : "No screens";
  $("screenChipDot").classList.toggle("is-online", Boolean(screen?.online));
  renderDetail();
  refreshMePage();
}

function openScreenDialog() {
  $("screenChoices").replaceChildren(...state.screens.map((s) => view.buildScreenChoice(document, s, s.deviceId === state.selectedScreenId)));
  $("screenChoicesEmpty").hidden = state.screens.length > 0;
  if (!$("screenDialog").open) $("screenDialog").showModal();
}

function openDownloadDialog(movieId, downloads) {
  $("downloadChoices").replaceChildren(...downloads.map((copy) => view.buildDownloadChoice(document, movieId, copy)));
  if (!$("downloadDialog").open) $("downloadDialog").showModal();
}

// ---------- Search, menu ----------

/** Typing a search: the first letter adds a history entry, later edits update it, clearing steps back. */
function setQuery(value) {
  if (value === state.query && !state.detailId) return;
  const route = { view: state.view, query: value, movie: "", player: false };
  if (!value && history.state?.search && Number(history.state.idx) > 0) {
    history.back();
    return;
  }
  if (value && !state.query) navigate(route, { search: true });
  else {
    writeRoute(route);
    applyRoute(route);
    setPageScroll(0);
  }
}

/** "/": the Search tab on a phone; a collapsed sidebar opens its overlay first, then focus the field. */
function focusSearch() {
  if (isPhoneLayout()) return openSearchTab();
  if (document.body.classList.contains("sidebar-collapsed")) setSidebarOpen(true);
  $("searchInput").focus();
  $("searchInput").select();
}

function goHome() {
  setView("all");
}

function setMenuOpen(open) {
  $("menu").hidden = !open;
  $("menuBtn").setAttribute("aria-expanded", String(open));
}

function setConnection(connected) {
  $("connectionStatus").dataset.tone = connected ? "ok" : "warn";
  $("connectionText").textContent = connected ? "Connected" : "Reconnecting";
  refreshMePage();
}

// ---------- Images ----------

function wireImages(root) {
  root.addEventListener("load", (e) => {
    if (e.target?.tagName !== "IMG") return;
    const url = e.target.getAttribute("src");
    if (url) view.loadedImageUrls.add(url);
    e.target.classList.add("is-loaded");
  }, true);
  // The desktop's fallbacks (app/card-art.js): a logo becomes its title text, a card backdrop the
  // framed poster, a poster the film placeholder; format logos become their name.
  root.addEventListener("error", (e) => {
    const img = e.target;
    if (img?.tagName !== "IMG") return;
    const title = img.alt || "";
    const card = img.closest("[data-idx]");
    const item = card ? state.rendered[Number(card.dataset.idx)] : null;
    if (img.classList.contains("card-art-logo")) {
      const text = document.createElement("span");
      text.className = "card-art-title-text";
      text.textContent = title;
      img.replaceWith(text);
    } else if (img.classList.contains("card-art-backdrop") || img.classList.contains("card-art-poster")) {
      const fallback = { cardBackdrop: "", poster: img.classList.contains("card-art-poster") ? "" : item?.poster || "" };
      img.closest(".card-art-media")?.replaceChildren(...view.buildCardArtMedia(document, fallback));
    } else if (img.classList.contains("movie-page-format-logo")) {
      img.replaceWith(document.createTextNode(title));
    } else if (img.classList.contains("poster-img")) {
      img.replaceWith(view.buildPosterFallback(document, view.displayTitle(item)));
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
  wireImages($("moviePageContent"));

  $("home").addEventListener("click", (e) => {
    const meView = e.target.closest("[data-me-view]");
    if (meView) return setView(meView.dataset.meView);
    const meAction = e.target.closest("button[data-me-action]");
    if (meAction) return runMeAction(meAction.dataset.meAction);
    const cancel = e.target.closest("button[data-cancel-job]");
    if (cancel) return void cancelTransferFrom(cancel);
    const retry = e.target.closest('[data-action="retry-library"]');
    if (retry) {
      if (state.session) void loadLibrary();
      else void initSession();
      return;
    }
    const arrow = e.target.closest("button[data-row-scroll]");
    if (arrow) return scrollRow(arrow);
    const card = e.target.closest("[data-idx]");
    if (!card) return;
    const item = state.rendered[Number(card.dataset.idx)];
    // Continue Watching cards resume right away, like the desktop.
    if (card.dataset.resume === "true" && view.resumePosition(item?.progress) > 0) play(item, false);
    else showMovie(item);
  });
  window.addEventListener("resize", syncRowArrows);

  $("moviePageContent").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn || btn.disabled) return;
    const item = state.detailId && byId().get(state.detailId);
    const page = state.page;
    const action = btn.dataset.action;
    if (action === "close") navigateBack();
    else if (action === "play") play(item, false);
    else if (action === "play-start") play(item, true);
    else if (action === "favorite" || action === "watchlist") toggleList(item, action);
    else if (action === "choose-screen") openScreenDialog();
    else if (action === "download" && item) openDownloadDialog(item.id, page.downloads);
    else if (action === "backdrop-next") showBackdrop((page?.backdropIndex || 0) + 1);
    else if (action === "search-person") searchPerson(btn.dataset.person);
    else if (page && (action === "toggle-synopsis" || action === "toggle-cast" || action === "toggle-studios")) {
      const key = { "toggle-synopsis": "synopsisExpanded", "toggle-cast": "castExpanded", "toggle-studios": "studiosExpanded" }[action];
      page[key] = !page[key];
      renderDetail();
    }
  });
  window.addEventListener("pagehide", saveListScroll);
  // Back/Forward, and an address edited by hand (which arrives without our state: stamp it).
  window.addEventListener("popstate", () => {
    if (!routesReady) return;
    const route = routeFromHistory();
    if (!history.state?.lumexRoute) writeRoute(route);
    applyRoute(route);
  });

  // Sidebar: lists, Library section, brand (Home), Back, and the overlay on narrow windows.
  $("sidebarNav").addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-toggle-library]");
    if (toggle) {
      state.libraryExpanded = !state.libraryExpanded;
      renderSidebar();
      return;
    }
    const item = e.target.closest("[data-sidebar-filter]");
    if (item) setView(item.dataset.sidebarFilter);
  });
  $("brandBtn").addEventListener("click", goHome);
  $("sidebarBackBtn").addEventListener("click", navigateBack);
  $("sidebarOpenBtn").addEventListener("click", () => setSidebarOpen(true));
  $("sidebarCloseBtn").addEventListener("click", () => setSidebarOpen(false));
  $("sidebarScrim").addEventListener("click", () => setSidebarOpen(false));
  syncSidebarLayout();
  narrowLayout?.addEventListener?.("change", syncSidebarLayout);
  $("tabBar").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-tab]");
    if (tab) selectTab(tab.dataset.tab);
  });
  syncPhoneLayout();
  phoneLayout?.addEventListener?.("change", syncPhoneLayout);

  $("searchInput").addEventListener("input", (e) => setQuery(e.target.value));
  // On a phone the sidebar overlay covers the results: the keyboard's Search key closes it.
  // On the phone Search screen it just puts the keyboard away.
  $("searchInput").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !(document.body.classList.contains("sidebar-open") || isPhoneLayout())) return;
    e.preventDefault();
    setSidebarOpen(false);
    $("searchInput").blur();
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
      $("downloadDialog").open ||
      $("pairDialog").open ||
      $("connectDialog").open ||
      $("uploadDialog").open ||
      $("playerFrame")
    ) return;
    const inInput = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || "");
    if (e.key === "/" && !inInput) {
      e.preventDefault();
      focusSearch();
    } else if (e.key === "Escape") {
      if (!$("menu").hidden) setMenuOpen(false);
      else if (!$("transfersPopover").hidden) setTransfersOpen(false);
      else if (inInput && state.query) setQuery("");
      else if (document.body.classList.contains("sidebar-open")) setSidebarOpen(false);
      else if (state.detailId) navigateBack();
      else if (inInput) $("searchInput").blur();
    }
  });

  const updateSubtitlePreview = () => {
    const appearance = { color: $("subtitleColor").value, background: $("subtitleBackground").checked };
    renderSubtitleAppearance($("subtitlePreview"), appearance);
    return appearance;
  };
  $("settingsBtn").addEventListener("click", () => {
    const saved = state.capabilities.persistTrackChoices ? readSubtitleAppearance() : state.subtitleAppearance;
    const appearance = saved || { color: "white", background: false };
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
  $("downloadDialogClose").addEventListener("click", () => $("downloadDialog").close());
  $("downloadChoices").addEventListener("click", (e) => {
    if (e.target.closest("a")) $("downloadDialog").close();
  });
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
    // The backdrop rotation stops itself while the tab is hidden (scheduleBackdropRotation).
    if (document.visibilityState === "hidden") return prefetcher.paused();
    if (!state.session) return;
    scheduleBackdropRotation();
    loadLibrary();
    if (canViewTransfers()) void loadTransfers();
    if (state.capabilities.usePrefetch) {
      const item = state.detailId && byId().get(state.detailId);
      if (item) prefetcher.detailOpened(item, () => state.detailId === item.id && !$("playerFrame"));
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      detailPreloader.paused();
      return;
    }
    if (!state.session) return;
    const item = state.detailId && byId().get(state.detailId);
    if (item && !$("playerFrame")) {
      detailPreloader.detailOpened(item, () => state.detailId === item.id && !$("playerFrame"));
    }
  });
  window.addEventListener("pagehide", () => detailPreloader.clear("pagehide"));
}

async function loadLibrary() {
  try {
    const data = await lumex.getLibrary();
    state.items = data.files.map(forBrowser);
    state.continueIds = state.capabilities.allowHistory ? data.continueWatching : [];
    state.watchlistIds = data.watchlist;
    state.homeShelves = Array.isArray(data.homeShelves) ? data.homeShelves : [];
    renderHome();
    renderDetail();
    startRoutes(); // first successful load: show the address's screen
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
