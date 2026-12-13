/**
 * Lumex Web Sharing — Pairing screen & Shared Library (GET /).
 */

import {
  PAIRING_CODE_LENGTH,
  clearSessionState,
  connectEvents,
  createCheckIcon,
  createFilmIcon,
  defaultDeviceName,
  describePairError,
  formatClock,
  formatDurationHuman,
  getLibrary,
  getScreens,
  getSession,
  onUnpaired,
  pairDevice,
  safeHostUrl,
  sendCommand,
  setupKeyboardNav,
  showToast,
  unpairDevice,
} from "/assets/api.js";

const $ = (id) => document.getElementById(id);
const SELECTED_SCREEN_KEY = "lumex_selected_screen_id";

const params = new URLSearchParams(window.location.search);
const requestedRole = params.get("role") === "player" || params.get("role") === "remote" ? params.get("role") : null;

const state = {
  session: null,
  library: { movies: [], continueWatching: [] },
  screens: [],
  selectedScreenId: sessionStorage.getItem(SELECTED_SCREEN_KEY) || "",
  searchQuery: "",
  activeSection: "home", // "home" | "continue"
  selectedMovieId: null,
  events: null,
  userEditedDeviceName: false,
};

function maybeRedirectForRole(session) {
  if (!session || !session.paired || !requestedRole) return false;
  if (requestedRole === "player" && session.role === "player") {
    window.location.replace("/player");
    return true;
  }
  if (requestedRole === "remote" && session.role === "remote") {
    window.location.replace("/remote");
    return true;
  }
  return false;
}

function showPairingView(hostName) {
  if (state.events) {
    state.events.close();
    state.events = null;
  }
  state.session = null;
  state.selectedMovieId = null;

  $("bootScreen").hidden = true;
  $("libraryView").hidden = true;
  $("pairView").hidden = false;

  const host = hostName || "Lumex";
  $("pairHostSubtitle").textContent = `Enter the 6-digit code shown on ${host}.`;

  const initialRole = requestedRole || "player";
  setSelectedRole(initialRole);
  $("pairError").hidden = true;
  $("pairCodeInput").value = "";
  $("pairCodeInput").focus();
}

function setSelectedRole(role) {
  const isPlayer = role !== "remote";
  $("rolePlayerInput").checked = isPlayer;
  $("roleRemoteInput").checked = !isPlayer;
  $("rolePlayerCard").classList.toggle("is-selected", isPlayer);
  $("roleRemoteCard").classList.toggle("is-selected", !isPlayer);

  if (!state.userEditedDeviceName || !$("deviceNameInput").value.trim()) {
    $("deviceNameInput").value = defaultDeviceName(isPlayer ? "player" : "remote");
  }
}

function getSelectedRole() {
  return $("roleRemoteInput").checked ? "remote" : "player";
}

function pickDefaultScreen() {
  if (!state.screens.length) {
    state.selectedScreenId = "";
    return;
  }
  const existing = state.screens.find((s) => s.deviceId === state.selectedScreenId);
  if (existing) return;
  const firstOnline = state.screens.find((s) => s.online);
  state.selectedScreenId = (firstOnline || state.screens[0]).deviceId;
  sessionStorage.setItem(SELECTED_SCREEN_KEY, state.selectedScreenId);
}

function getSelectedScreen() {
  if (!state.selectedScreenId) return null;
  return state.screens.find((s) => s.deviceId === state.selectedScreenId) || null;
}

function renderScreenIndicators() {
  const isRemote = state.session && state.session.role === "remote";
  $("sidebarScreens").hidden = !isRemote;
  $("mobileScreenBtn").hidden = !isRemote;

  if (!isRemote) return;

  pickDefaultScreen();
  const screen = getSelectedScreen();
  const label = screen ? screen.name : "No screens";
  const online = Boolean(screen && screen.online);

  $("sidebarScreenName").textContent = label;
  $("sidebarScreenDot").className = online ? "status-dot is-online" : "status-dot";

  $("mobileScreenName").textContent = label;
  $("mobileScreenDot").className = online ? "status-dot is-online" : "status-dot";

  if (state.selectedMovieId) {
    renderMovieDetail();
  }
}

function openScreenDialog() {
  const list = $("screenChoiceList");
  const empty = $("screenChoiceEmpty");
  list.replaceChildren();

  if (!state.screens.length) {
    empty.hidden = false;
  } else {
    empty.hidden = true;
    for (const screen of state.screens) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "screen-choice";
      const isSelected = screen.deviceId === state.selectedScreenId;
      btn.setAttribute("aria-pressed", String(isSelected));

      const info = document.createElement("span");
      info.className = "screen-choice-info";

      const dot = document.createElement("span");
      dot.className = screen.online ? "status-dot is-online" : "status-dot";

      const text = document.createElement("span");
      text.className = "screen-choice-text";
      const strong = document.createElement("strong");
      strong.textContent = screen.name;
      const small = document.createElement("small");
      small.textContent = screen.online ? "Online · Ready" : "Offline";
      text.append(strong, small);

      info.append(dot, text);

      const check = createCheckIcon();
      check.classList.add("screen-choice-check");

      btn.append(info, check);
      btn.addEventListener("click", () => {
        state.selectedScreenId = screen.deviceId;
        sessionStorage.setItem(SELECTED_SCREEN_KEY, screen.deviceId);
        renderScreenIndicators();
        $("screenDialog").close();
      });
      list.appendChild(btn);
    }
  }

  $("screenDialog").showModal();
}

function buildPosterElement(movie) {
  const url = safeHostUrl(movie.posterUrl);
  if (!url) {
    return buildPosterFallback(movie);
  }
  const img = document.createElement("img");
  img.src = url;
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.addEventListener("error", () => {
    img.replaceWith(buildPosterFallback(movie));
  });
  return img;
}

function buildPosterFallback(movie) {
  const wrap = document.createElement("div");
  wrap.className = "poster-fallback";
  wrap.appendChild(createFilmIcon());

  const title = document.createElement("span");
  title.className = "poster-fallback-title";
  title.textContent = movie.title;
  wrap.appendChild(title);

  if (movie.year) {
    const year = document.createElement("span");
    year.className = "poster-fallback-year";
    year.textContent = String(movie.year);
    wrap.appendChild(year);
  }
  return wrap;
}

function buildContinueCard(movie) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "movie-card is-landscape";
  btn.setAttribute("aria-label", movie.year ? `${movie.title} (${movie.year})` : movie.title);

  const frame = document.createElement("div");
  frame.className = "card-poster";

  const url = safeHostUrl(movie.posterUrl);
  if (url) {
    const blur = document.createElement("img");
    blur.className = "card-art-blur";
    blur.src = url;
    blur.alt = "";
    blur.loading = "lazy";
    blur.addEventListener("error", () => blur.remove());

    const side = document.createElement("img");
    side.className = "card-art-side-poster";
    side.src = url;
    side.alt = "";
    side.loading = "lazy";
    side.addEventListener("error", () => side.remove());

    frame.append(blur, side);
  }

  const overlay = document.createElement("div");
  overlay.className = "card-art-overlay";

  const title = document.createElement("div");
  title.className = "card-art-title";
  title.textContent = movie.title;
  overlay.appendChild(title);

  const resumeSec = Number(movie.resumeSec) || 0;
  const durationSec = Number(movie.durationSec) || 0;
  const meta = document.createElement("div");
  meta.className = "card-art-meta";
  if (durationSec > resumeSec && resumeSec > 0) {
    const remaining = formatDurationHuman(Math.max(60, durationSec - resumeSec));
    meta.textContent = `${formatClock(resumeSec)} · ${remaining} left`;
  } else if (resumeSec > 0) {
    meta.textContent = `Resume at ${formatClock(resumeSec)}`;
  } else if (durationSec > 0) {
    meta.textContent = formatDurationHuman(durationSec);
  }
  overlay.appendChild(meta);

  if (durationSec > 0 && resumeSec > 0) {
    const pct = Math.max(2, Math.min(100, (resumeSec / durationSec) * 100));
    const bar = document.createElement("div");
    bar.className = "card-art-progress";
    const fill = document.createElement("div");
    fill.className = "card-art-progress-fill";
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    overlay.appendChild(bar);
  }

  frame.appendChild(overlay);
  btn.appendChild(frame);
  btn.addEventListener("click", () => openMovieDetail(movie.id));
  return btn;
}

function buildPosterCard(movie) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "movie-card";
  const label = movie.year ? `${movie.title} (${movie.year})` : movie.title;
  btn.title = label;
  btn.setAttribute("aria-label", label);

  const frame = document.createElement("div");
  frame.className = "card-poster";
  frame.appendChild(buildPosterElement(movie));

  if (!movie.playable) {
    const badge = document.createElement("span");
    badge.className = "card-badge-unsupported";
    badge.textContent = "Desktop only";
    frame.appendChild(badge);
  }

  btn.appendChild(frame);
  btn.addEventListener("click", () => openMovieDetail(movie.id));
  return btn;
}

function getContinueMovies() {
  const byId = new Map(state.library.movies.map((m) => [m.id, m]));
  const result = [];
  for (const id of state.library.continueWatching || []) {
    const movie = byId.get(id);
    if (movie) result.push(movie);
  }
  return result;
}

function renderLibrary() {
  const allMovies = state.library.movies || [];
  const continueMovies = getContinueMovies();
  const query = state.searchQuery.trim().toLowerCase();

  $("navHomeCount").textContent = allMovies.length ? String(allMovies.length) : "";
  $("navContinueBtn").hidden = continueMovies.length === 0;
  $("navContinueCount").textContent = continueMovies.length ? String(continueMovies.length) : "";

  $("navHomeBtn").classList.toggle("active", state.activeSection === "home");
  $("navContinueBtn").classList.toggle("active", state.activeSection === "continue");

  const showContinueShelf = !query && state.activeSection === "home" && continueMovies.length > 0;
  $("continueSection").hidden = !showContinueShelf;

  if (showContinueShelf) {
    const strip = $("continueStrip");
    strip.replaceChildren();
    for (const movie of continueMovies) {
      strip.appendChild(buildContinueCard(movie));
    }
  }

  let visibleMovies = state.activeSection === "continue" && !query ? continueMovies : allMovies;
  if (query) {
    visibleMovies = allMovies.filter((m) => {
      const titleMatch = (m.title || "").toLowerCase().includes(query);
      const yearMatch = m.year ? String(m.year).includes(query) : false;
      return titleMatch || yearMatch;
    });
  }

  if (query) {
    $("browseTitle").textContent = `Search results`;
    $("browseSubtitle").textContent = `${visibleMovies.length} ${visibleMovies.length === 1 ? "movie" : "movies"} matching "${state.searchQuery.trim()}"`;
    $("moviesHeading").textContent = "Matches";
  } else if (state.activeSection === "continue") {
    $("browseTitle").textContent = "Continue Watching";
    $("browseSubtitle").textContent = "Pick up where you left off.";
    $("moviesHeading").textContent = "In progress";
  } else {
    $("browseTitle").textContent = "Shared Library";
    const host = (state.session && state.session.hostName) || "Host";
    $("browseSubtitle").textContent = `Streaming from ${host}`;
    $("moviesHeading").textContent = "All Movies";
  }

  $("moviesCountLabel").textContent = visibleMovies.length ? `${visibleMovies.length}` : "";

  const grid = $("moviesGrid");
  grid.replaceChildren();

  if (visibleMovies.length === 0) {
    $("emptyState").hidden = false;
    if (query) {
      $("emptyTitle").textContent = "No matching movies";
      $("emptyHint").textContent = "Try a different title or clear the search filter.";
    } else {
      $("emptyTitle").textContent = "No shared movies yet";
      $("emptyHint").textContent = "Choose movies to share in Lumex on the host computer.";
    }
  } else {
    $("emptyState").hidden = true;
    for (const movie of visibleMovies) {
      grid.appendChild(buildPosterCard(movie));
    }
  }
}

function openMovieDetail(movieId) {
  state.selectedMovieId = movieId;
  $("browseContent").hidden = true;
  $("detailContent").hidden = false;
  renderMovieDetail();
  $("mainPane").scrollTo?.({ top: 0 });
  window.scrollTo({ top: 0 });
}

function closeMovieDetail() {
  state.selectedMovieId = null;
  $("detailContent").hidden = true;
  $("browseContent").hidden = false;
}

/** Unplayable movies get the host's reason instead of a Play button. */
function showUnplayable(movie, primaryBtn, secondaryBtn, notice) {
  primaryBtn.hidden = true;
  secondaryBtn.hidden = true;
  notice.hidden = false;
  notice.className = "detail-notice is-warn";
  notice.textContent = movie.unplayableReason || "This movie can't be played in a browser. Play it in the Lumex desktop app.";
}

function renderMovieDetail() {
  const movie = (state.library.movies || []).find((m) => m.id === state.selectedMovieId);
  if (!movie) {
    closeMovieDetail();
    return;
  }

  const posterBox = $("detailPoster");
  posterBox.replaceChildren(buildPosterElement(movie));

  $("detailTitle").textContent = movie.title;

  const metaParts = [];
  if (movie.year) metaParts.push(String(movie.year));
  if (movie.durationSec) metaParts.push(formatDurationHuman(movie.durationSec));
  if (!movie.playable) metaParts.push("Not browser-playable");
  $("detailMeta").textContent = metaParts.join(" · ");

  const badgeList = $("detailBadges");
  badgeList.replaceChildren();
  for (const badge of movie.badges || []) {
    const li = document.createElement("li");
    li.className = "pill detail-badge";
    li.textContent = String(badge);
    badgeList.appendChild(li);
  }
  badgeList.hidden = badgeList.children.length === 0;
  const overview = $("detailOverview");
  overview.textContent = movie.overview || "";
  overview.hidden = !movie.overview;

  const resumeSec = Number(movie.resumeSec) || 0;
  const durationSec = Number(movie.durationSec) || 0;
  const hasResume = resumeSec > 0;
  $("detailProgressWrap").hidden = !hasResume;
  if (hasResume) {
    const pct = durationSec > 0 ? Math.max(2, Math.min(100, (resumeSec / durationSec) * 100)) : 0;
    $("detailProgressFill").style.width = `${pct}%`;
    $("detailProgressText").textContent = durationSec > 0
      ? `Stopped at ${formatClock(resumeSec)} of ${formatClock(durationSec)}`
      : `Stopped at ${formatClock(resumeSec)}`;
  }

  const isRemote = state.session && state.session.role === "remote";
  const primaryBtn = $("detailPrimaryBtn");
  const secondaryBtn = $("detailSecondaryBtn");
  const notice = $("detailNotice");
  const screenRow = $("detailScreenRow");

  notice.hidden = true;
  notice.className = "detail-notice";
  primaryBtn.hidden = false;
  primaryBtn.disabled = false;
  secondaryBtn.disabled = false;

  if (!isRemote) {
    screenRow.hidden = true;
    if (hasResume) {
      primaryBtn.textContent = `Resume from ${formatClock(resumeSec)}`;
      secondaryBtn.textContent = "Play from beginning";
      secondaryBtn.hidden = false;
    } else {
      primaryBtn.textContent = "Play";
      secondaryBtn.hidden = true;
    }

    if (!movie.playable) {
      showUnplayable(movie, primaryBtn, secondaryBtn, notice);
    }
    return;
  }

  // Remote role: pick a screen and "Play on <screen name>"
  screenRow.hidden = false;
  pickDefaultScreen();
  const screen = getSelectedScreen();
  const screenName = screen ? screen.name : "a screen";
  const screenOnline = Boolean(screen && screen.online);

  $("detailScreenName").textContent = screen ? screen.name : "No screens paired";
  $("detailScreenDot").className = screenOnline ? "status-dot is-online" : "status-dot";

  if (hasResume) {
    primaryBtn.textContent = `Resume on ${screenName}`;
    secondaryBtn.textContent = `Play from beginning on ${screenName}`;
    secondaryBtn.hidden = false;
  } else {
    primaryBtn.textContent = `Play on ${screenName}`;
    secondaryBtn.hidden = true;
  }

  if (!movie.playable) {
    showUnplayable(movie, primaryBtn, secondaryBtn, notice);
  } else if (!screen) {
    primaryBtn.disabled = true;
    secondaryBtn.disabled = true;
    notice.hidden = false;
    notice.textContent = "No player screen is paired yet. Open this server on a screen and pair it as a Player.";
  } else if (!screenOnline) {
    primaryBtn.disabled = true;
    secondaryBtn.disabled = true;
    notice.hidden = false;
    notice.className = "detail-notice is-warn";
    notice.textContent = `${screen.name} is offline. Open /player on that screen to start playback.`;
  }
}

async function triggerPlayback(fromBeginning) {
  const movie = (state.library.movies || []).find((m) => m.id === state.selectedMovieId);
  if (!movie || !movie.playable) return;

  const startSec = fromBeginning ? 0 : (Number(movie.resumeSec) || 0);

  if (state.session.role === "player") {
    const target = new URL("/player", window.location.origin);
    target.searchParams.set("movieId", movie.id);
    if (startSec > 0) {
      target.searchParams.set("startSec", String(Math.floor(startSec)));
    }
    window.location.href = target.pathname + target.search;
    return;
  }

  const screen = getSelectedScreen();
  if (!screen || !screen.online) {
    showToast("Selected screen is offline.", "error");
    return;
  }

  const primaryBtn = $("detailPrimaryBtn");
  const secondaryBtn = $("detailSecondaryBtn");
  primaryBtn.disabled = true;
  secondaryBtn.disabled = true;

  try {
    const command = {
      type: "play",
      screenId: screen.deviceId,
      movieId: movie.id,
    };
    if (startSec > 0) {
      command.startSec = Math.floor(startSec);
    }
    const res = await sendCommand(command);
    if (res && res.ok === false) {
      showToast(res.error || `Could not start playback on ${screen.name}.`, "error");
      renderMovieDetail();
      return;
    }
    const remoteUrl = new URL("/remote", window.location.origin);
    remoteUrl.searchParams.set("screenId", screen.deviceId);
    window.location.href = remoteUrl.pathname + remoteUrl.search;
  } catch (err) {
    if (err && err.status !== 401) {
      showToast(err.message || "Failed to send play command.", "error");
      renderMovieDetail();
    }
  }
}

function updateConnectionUi(connected) {
  $("connectionDot").className = connected ? "status-dot is-online" : "status-dot is-warn";
  $("connectionLabel").textContent = connected ? "Connected" : "Reconnecting";
  $("connectionPill").className = connected ? "pill is-online" : "pill is-warn";
}

async function enterLibrary(session) {
  if (maybeRedirectForRole(session)) return;

  state.session = session;
  $("bootScreen").hidden = true;
  $("pairView").hidden = true;
  $("libraryView").hidden = false;

  const isPlayer = session.role === "player";
  $("sidebarHostName").textContent = session.hostName || "Host";
  $("deviceBadgeName").textContent = session.deviceName || (isPlayer ? "Player" : "Remote");
  $("deviceRolePill").textContent = isPlayer ? "Player" : "Remote";

  $("navModeLink").href = isPlayer ? "/player" : "/remote";
  $("navModeLabel").textContent = isPlayer ? "Open Player" : "Open Remote";
  $("mobileModeLink").href = isPlayer ? "/player" : "/remote";
  $("mobileModeLink").textContent = isPlayer ? "Player" : "Remote";

  try {
    const [library, screens] = await Promise.all([
      getLibrary(),
      getScreens().catch(() => []),
    ]);
    state.library = library || { movies: [], continueWatching: [] };
    state.screens = Array.isArray(screens) ? screens : [];
    renderScreenIndicators();
    renderLibrary();
  } catch (err) {
    if (err && err.status === 401) return;
    showToast("Could not load shared library.", "error");
  }

  if (state.events) {
    state.events.close();
  }
  state.events = connectEvents({
    onConnectionChange: updateConnectionUi,
    onScreens: (screens) => {
      state.screens = screens;
      renderScreenIndicators();
    },
    onRevoked: () => {
      showToast("This device was disconnected by the host.", "error");
      showPairingView(state.session && state.session.hostName);
    },
  });
}

function syncSearchInputs(value) {
  state.searchQuery = value;
  if ($("searchInput").value !== value) $("searchInput").value = value;
  if ($("mobileSearchInput").value !== value) $("mobileSearchInput").value = value;
  const hasQuery = value.length > 0;
  $("clearSearchBtn").hidden = !hasQuery;
  $("mobileClearSearchBtn").hidden = !hasQuery;
  if (state.selectedMovieId && hasQuery) {
    closeMovieDetail();
  }
  renderLibrary();
}

function bindEvents() {
  setupKeyboardNav();

  onUnpaired(() => {
    showPairingView(state.session && state.session.hostName);
  });

  // Pairing form
  $("rolePlayerInput").addEventListener("change", () => setSelectedRole("player"));
  $("roleRemoteInput").addEventListener("change", () => setSelectedRole("remote"));
  $("deviceNameInput").addEventListener("input", () => {
    state.userEditedDeviceName = true;
  });

  $("pairCodeInput").addEventListener("input", (event) => {
    const digits = event.target.value.replace(/\D/g, "").slice(0, PAIRING_CODE_LENGTH);
    event.target.value = digits;
  });

  $("pairForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorEl = $("pairError");
    errorEl.hidden = true;

    const code = $("pairCodeInput").value.replace(/\D/g, "");
    const deviceName = $("deviceNameInput").value.trim();
    const role = getSelectedRole();
    const guest = $("guestCheckbox").checked;

    if (code.length !== PAIRING_CODE_LENGTH) {
      errorEl.textContent = "Enter the 6-digit pairing code.";
      errorEl.hidden = false;
      $("pairCodeInput").focus();
      return;
    }

    if (!deviceName) {
      errorEl.textContent = "Enter a name for this device.";
      errorEl.hidden = false;
      $("deviceNameInput").focus();
      return;
    }

    const submitBtn = $("pairSubmitBtn");
    submitBtn.disabled = true;
    submitBtn.textContent = "Pairing…";

    try {
      const result = await pairDevice({ code, role, deviceName, guest });
      if (result.ok && result.session) {
        if (!maybeRedirectForRole(result.session)) {
          window.location.replace("/");
        }
      } else {
        errorEl.textContent = describePairError(result.error);
        errorEl.hidden = false;
        $("pairCodeInput").select();
      }
    } catch {
      errorEl.textContent = describePairError("network");
      errorEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = "Pair device";
    }
  });

  // Navigation & search
  $("brandHomeBtn").addEventListener("click", () => {
    state.activeSection = "home";
    closeMovieDetail();
    syncSearchInputs("");
  });
  $("mobileHomeBtn").addEventListener("click", () => {
    state.activeSection = "home";
    closeMovieDetail();
    syncSearchInputs("");
  });
  $("navHomeBtn").addEventListener("click", () => {
    state.activeSection = "home";
    closeMovieDetail();
    renderLibrary();
  });
  $("navContinueBtn").addEventListener("click", () => {
    state.activeSection = "continue";
    closeMovieDetail();
    renderLibrary();
  });

  $("searchInput").addEventListener("input", (e) => syncSearchInputs(e.target.value));
  $("mobileSearchInput").addEventListener("input", (e) => syncSearchInputs(e.target.value));
  $("clearSearchBtn").addEventListener("click", () => {
    syncSearchInputs("");
    $("searchInput").focus();
  });
  $("mobileClearSearchBtn").addEventListener("click", () => {
    syncSearchInputs("");
    $("mobileSearchInput").focus();
  });

  // "/" shortcut for search, Escape to clear/close detail
  document.addEventListener("keydown", (event) => {
    if ($("libraryView").hidden || $("screenDialog").open) return;
    const tag = document.activeElement && document.activeElement.tagName;
    const inInput = tag === "INPUT" || tag === "TEXTAREA";

    if (event.key === "/" && !inInput) {
      event.preventDefault();
      $("searchInput").focus();
    } else if (event.key === "Escape") {
      if (inInput && state.searchQuery) {
        syncSearchInputs("");
      } else if (state.selectedMovieId) {
        closeMovieDetail();
      }
    }
  });

  // Continue Watching shelf scroll controls
  $("continuePrevBtn").addEventListener("click", () => {
    $("continueStrip").scrollBy({ left: -300, behavior: "smooth" });
  });
  $("continueNextBtn").addEventListener("click", () => {
    $("continueStrip").scrollBy({ left: 300, behavior: "smooth" });
  });

  // Movie detail actions
  $("detailBackBtn").addEventListener("click", closeMovieDetail);
  $("detailPrimaryBtn").addEventListener("click", () => triggerPlayback(false));
  $("detailSecondaryBtn").addEventListener("click", () => triggerPlayback(true));

  // Screen picker dialog
  $("sidebarScreenBtn").addEventListener("click", openScreenDialog);
  $("mobileScreenBtn").addEventListener("click", openScreenDialog);
  $("detailScreenBtn").addEventListener("click", openScreenDialog);
  $("screenDialogClose").addEventListener("click", () => $("screenDialog").close());
  $("screenDialog").addEventListener("click", (event) => {
    const dialog = $("screenDialog");
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    ) {
      dialog.close();
    }
  });

  // Disconnect / unpair
  async function handleDisconnect() {
    const hostName = state.session && state.session.hostName;
    if (state.events) {
      state.events.close();
      state.events = null;
    }
    try {
      await unpairDevice();
    } catch {
      clearSessionState();
    }
    showPairingView(hostName);
  }
  $("disconnectBtn").addEventListener("click", handleDisconnect);
  $("mobileDisconnectBtn").addEventListener("click", handleDisconnect);
}

async function init() {
  bindEvents();
  try {
    const session = await getSession();
    if (session && session.paired) {
      await enterLibrary(session);
    } else {
      showPairingView(session && session.hostName);
    }
  } catch {
    showPairingView("Lumex");
    showToast("Unable to reach the Lumex host.", "error");
  }
}

init();
