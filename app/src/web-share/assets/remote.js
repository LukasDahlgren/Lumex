/**
 * Lumex Web Sharing — Phone Remote (GET /remote).
 * Displays the receiver's CONFIRMED WebSharePlayerState from SSE `state` events (never optimistic).
 */

import {
  clearSessionState,
  connectEvents,
  createCheckIcon,
  formatClock,
  formatDurationHuman,
  getLibrary,
  getMovieInfo,
  getScreens,
  getSession,
  onUnpaired,
  pad2,
  safeHostUrl,
  sendCommand,
  setRangeFill,
  setupKeyboardNav,
  showToast,
  unpairDevice,
} from "/assets/api.js";
import {
  createKeepAwake,
  createMediaMetadataSetter,
  mediaSessionSupported,
  setMediaAction,
  setMediaPosition,
  silentWavUrl,
} from "/assets/keep-awake.js";

const $ = (id) => document.getElementById(id);
const SELECTED_SCREEN_KEY = "lumex_selected_screen_id";
const LOCK_CONTROLS_KEY = "lumex_lock_screen_controls";
// The screen stays on while the remote is in use, then sleeps normally after this long untouched.
const KEEP_AWAKE_IDLE_MS = 10 * 60_000;

const PLAY_PATH = "M6 4Q6 2 8 3L21 11Q23 12 21 13L8 21Q6 22 6 20Z";
const PAUSE_PATH = "M5 4Q5 3 6 3H9Q10 3 10 4V20Q10 21 9 21H6Q5 21 5 20ZM14 4Q14 3 15 3H18Q19 3 19 4V20Q19 21 18 21H15Q14 21 14 20Z";
const WAVES_PATH = "M16 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12";
const MUTED_PATH = "M16 9l6 6m0-6-6 6";

const seekInput = $("seek");
const previewEl = $("preview");
const volumeInput = $("volume");
const dialog = $("remoteDialog");
const jumpForm = $("jumpForm");
const dialogOptions = $("dialogOptions");

// Rapid skip taps stack on the last requested target (the confirmed position lags by a state echo)
// and go out as one seek, so three taps on +10 jump 30 s with one fetch on the screen.
const SKIP_SEND_DELAY_MS = 300;
const SKIP_STACK_MS = 1500;

const state = {
  session: null,
  moviesById: new Map(),
  screens: [],
  screenStates: new Map(), // screenId -> confirmed WebSharePlayerState
  lastNonZeroVolumeByScreen: new Map(), // screenId -> 0..1
  selectedScreenId: "",
  draggingSeek: false,
  draggingVolume: false,
  connected: false,
  renderedArtworkKey: "",
  events: null,
  infoById: new Map(), // movieId -> WebShareMovieInfo | null (null = unavailable)
  infoPending: new Set(),
  trackDialog: null, // "audio" | "subtitle" while the track dialog is open
  skip: null, // { screenId, movieId, target, timer, sentAt } for stacked back/forward taps
};

function requestMovieInfo(movieId) {
  if (!movieId || state.infoById.has(movieId) || state.infoPending.has(movieId)) return;
  state.infoPending.add(movieId);
  getMovieInfo(movieId)
    .then((info) => state.infoById.set(movieId, info || null))
    .catch(() => state.infoById.set(movieId, null))
    .finally(() => {
      state.infoPending.delete(movieId);
      render();
    });
}

function currentTrackContext() {
  const confirmed = getConfirmedState();
  const info = confirmed && confirmed.movieId ? state.infoById.get(confirmed.movieId) : null;
  return { confirmed, info: info || null };
}

/** Option lists for the pickers; labels come from the host, ids are echoed back verbatim. */
function trackOptions(kind, ctx) {
  const { confirmed, info } = ctx;
  if (!info) return [];
  if (kind === "audio") {
    if (info.delivery !== "hls" || info.audioTracks.length < 2) return [];
    return info.audioTracks.map((t) => ({ id: t.id, label: t.label, selected: t.id === confirmed.audioTrackId }));
  }
  const options = [{ id: null, label: "Off", selected: !confirmed.subtitleTrackId }];
  for (const t of info.subtitleTracks) {
    options.push({
      id: t.id,
      label: t.label,
      note: t.available ? "" : "Not available in browser",
      disabled: !t.available,
      selected: t.id === confirmed.subtitleTrackId,
    });
  }
  return options;
}

function renderTrackPickers(controlsActive) {
  const ctx = currentTrackContext();
  if (controlsActive) requestMovieInfo(ctx.confirmed && ctx.confirmed.movieId);
  for (const kind of ["audio", "subtitle"]) {
    const options = controlsActive ? trackOptions(kind, ctx) : [];
    const selected = options.find((o) => o.selected);
    $(`${kind}Pick`).disabled = options.length === 0;
    $(`${kind}PickLabel`).textContent = options.length === 0 ? "--" : (selected ? selected.label : kind === "audio" ? "Default" : "Off");
  }
  if (state.trackDialog && dialog.open) renderTrackDialog();
}

function openTrackDialog(kind) {
  if (trackOptions(kind, currentTrackContext()).length === 0) return;
  state.trackDialog = kind;
  jumpForm.hidden = true;
  dialogOptions.hidden = false;
  renderTrackDialog();
  if (!dialog.open) dialog.showModal();
}

function renderTrackDialog() {
  const kind = state.trackDialog;
  const options = trackOptions(kind, currentTrackContext());
  $("dialogTitle").textContent = kind === "audio" ? "Audio" : "Subtitles";
  dialogOptions.replaceChildren();
  for (const option of options) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dialog-choice";
    btn.setAttribute("aria-pressed", String(Boolean(option.selected)));
    if (option.disabled) btn.setAttribute("aria-disabled", "true");

    const main = document.createElement("span");
    main.className = "dialog-choice-main";
    const text = document.createElement("span");
    text.className = "dialog-choice-text";
    const strong = document.createElement("strong");
    strong.textContent = option.label;
    text.appendChild(strong);
    if (option.note) {
      const small = document.createElement("small");
      small.textContent = option.note;
      text.appendChild(small);
    }
    main.appendChild(text);
    const check = createCheckIcon();
    check.classList.add("dialog-choice-check");
    btn.append(main, check);
    btn.addEventListener("click", async () => {
      if (option.disabled) return;
      const screen = getSelectedScreen();
      if (!screen) return;
      // The selection is only reflected once the receiver confirms it via its next state report.
      const command = kind === "audio"
        ? { type: "audio", screenId: screen.deviceId, trackId: option.id }
        : { type: "subtitle", screenId: screen.deviceId, trackId: option.id };
      dialog.close();
      await dispatchCommand(command);
    });
    dialogOptions.appendChild(btn);
  }
}

// ---------- Keep the phone awake + lock-screen controls ----------

let lastInteractionAt = performance.now();
const keepAwake = createKeepAwake({
  wanted: () => !$("remoteView").hidden && performance.now() - lastInteractionAt < KEEP_AWAKE_IDLE_MS,
  allowVideoFallback: true,
});

const lockControls = {
  wanted: readLockControlsPref(),
  audio: null,
  setMetadata: createMediaMetadataSetter(),
};

function readLockControlsPref() {
  try { return localStorage.getItem(LOCK_CONTROLS_KEY) === "1"; } catch { return false; }
}

function writeLockControlsPref(on) {
  try { localStorage.setItem(LOCK_CONTROLS_KEY, on ? "1" : "0"); } catch { /* session only */ }
}

/** Phones show lock-screen controls only for a page that is playing audio, so play a silent loop. */
function startLockControls() {
  if (!mediaSessionSupported()) return;
  if (!lockControls.audio) {
    const audio = document.createElement("audio");
    audio.src = silentWavUrl(10);
    audio.loop = true;
    audio.preload = "auto";
    audio.setAttribute("aria-hidden", "true");
    lockControls.audio = audio;
    // Every lock-screen button maps to the same on-screen control, so the TV's confirmed state decides.
    setMediaAction("play", () => $("toggle").click());
    setMediaAction("pause", () => $("toggle").click());
    setMediaAction("seekbackward", () => $("back").click());
    setMediaAction("seekforward", () => $("forward").click());
    setMediaAction("stop", () => $("stopBtn").click());
    setMediaAction("seekto", (details) => {
      const screen = getSelectedScreen();
      const target = Number(details && details.seekTime);
      if (!screen || !screen.online || !Number.isFinite(target) || seekInput.disabled) return;
      dispatchCommand({ type: "seek", screenId: screen.deviceId, positionSec: Math.max(0, target) });
    });
  }
  if (lockControls.audio.paused) lockControls.audio.play()?.catch?.(() => {});
  renderLockControls();
}

function stopLockControls() {
  if (lockControls.audio) {
    lockControls.audio.pause();
    for (const action of ["play", "pause", "seekbackward", "seekforward", "stop", "seekto"]) setMediaAction(action, null);
    URL.revokeObjectURL(lockControls.audio.src);
    lockControls.audio.removeAttribute("src");
    lockControls.audio = null;
  }
  if (mediaSessionSupported()) {
    lockControls.setMetadata(null);
    navigator.mediaSession.playbackState = "none";
  }
  renderLockControls();
}

function renderLockControls() {
  const btn = $("lockControlsBtn");
  btn.hidden = !mediaSessionSupported();
  btn.setAttribute("aria-pressed", String(lockControls.wanted));
}

/** Mirror the TV's confirmed state onto the phone's lock screen. */
function renderMediaSession(screen, confirmed, movie, hasActiveMovie) {
  if (!lockControls.audio || !mediaSessionSupported()) return;
  const title = hasActiveMovie ? (movie && movie.title) || "Playing movie" : "Ready to play";
  const posterUrl = hasActiveMovie && movie ? safeHostUrl(movie.posterUrl) : "";
  lockControls.setMetadata({
    title,
    artist: screen ? screen.name : "Lumex",
    album: "Lumex remote",
    ...(posterUrl ? { artworkUrl: posterUrl } : {}),
  });
  navigator.mediaSession.playbackState = hasActiveMovie && confirmed.status === "playing" ? "playing" : "paused";
  const duration = hasActiveMovie ? getEffectiveDuration(confirmed, movie) : 0;
  setMediaPosition(duration, hasActiveMovie ? Number(confirmed.positionSec) || 0 : 0);
}

function noteInteraction() {
  lastInteractionAt = performance.now();
  keepAwake.refresh();
  // A tap may start audio, so resume lock-screen controls the user left on last time.
  if (lockControls.wanted && (!lockControls.audio || lockControls.audio.paused)) startLockControls();
}

function bindKeepAwake() {
  document.addEventListener("pointerdown", noteInteraction, { capture: true, passive: true });
  document.addEventListener("keydown", noteInteraction, { capture: true });
  // Let the idle timeout release the lock even when nothing else changes.
  window.setInterval(() => keepAwake.refresh(), 30_000);
  $("lockControlsBtn").addEventListener("click", () => {
    lockControls.wanted = !lockControls.wanted;
    writeLockControlsPref(lockControls.wanted);
    if (lockControls.wanted) {
      startLockControls();
      render();
      showToast("Lock screen controls on. Lock your phone to use them.");
    } else {
      stopLockControls();
    }
  });
  renderLockControls();
}

function redirectToPairing() {
  if (state.events) {
    state.events.close();
    state.events = null;
  }
  window.location.replace("/?role=remote");
}

function getSelectedScreen() {
  if (!state.selectedScreenId) return null;
  return state.screens.find((s) => s.deviceId === state.selectedScreenId) || null;
}

function getConfirmedState() {
  if (!state.selectedScreenId) return null;
  return state.screenStates.get(state.selectedScreenId) || null;
}

function pickInitialScreen(preferredId) {
  if (preferredId && state.screens.some((s) => s.deviceId === preferredId)) {
    state.selectedScreenId = preferredId;
    sessionStorage.setItem(SELECTED_SCREEN_KEY, preferredId);
    return;
  }
  if (state.selectedScreenId && state.screens.some((s) => s.deviceId === state.selectedScreenId)) {
    return;
  }
  const saved = sessionStorage.getItem(SELECTED_SCREEN_KEY);
  if (saved && state.screens.some((s) => s.deviceId === saved)) {
    state.selectedScreenId = saved;
    return;
  }
  const firstOnline = state.screens.find((s) => s.online);
  state.selectedScreenId = firstOnline ? firstOnline.deviceId : (state.screens[0] ? state.screens[0].deviceId : "");
  if (state.selectedScreenId) {
    sessionStorage.setItem(SELECTED_SCREEN_KEY, state.selectedScreenId);
  }
}

function statusLabel(status) {
  switch (status) {
    case "playing": return "Playing";
    case "paused": return "Paused";
    case "buffering": return "Buffering";
    case "loading": return "Loading";
    case "ended": return "Ended";
    case "error": return "Error";
    case "ready": return "Ready to play";
    case "idle": return "Idle";
    default: return "Ready to play";
  }
}

function renderArtwork(movie, screenOnline, hasActiveMovie) {
  const posterUrl = movie ? safeHostUrl(movie.posterUrl) : "";
  const key = `${movie ? movie.id : ""}|${posterUrl}|${screenOnline}|${hasActiveMovie}`;
  if (state.renderedArtworkKey === key) return;
  state.renderedArtworkKey = key;

  const container = $("remoteArt");
  container.replaceChildren();

  if (movie && posterUrl) {
    const blur = document.createElement("img");
    blur.className = "remote-art-blur";
    blur.src = posterUrl;
    blur.alt = "";
    blur.addEventListener("error", () => blur.remove());

    const poster = document.createElement("img");
    poster.className = "remote-art-poster";
    poster.src = posterUrl;
    poster.alt = "";
    poster.addEventListener("error", () => {
      state.renderedArtworkKey = "";
      renderArtwork(null, screenOnline, hasActiveMovie);
    });

    container.append(blur, poster);
    return;
  }

  const empty = document.createElement("div");
  empty.className = "remote-art-empty";

  const label = document.createElement("span");
  if (!screenOnline) {
    label.textContent = "Screen offline";
  } else if (hasActiveMovie && movie) {
    label.textContent = movie.title;
  } else {
    label.textContent = "No movie playing";
  }
  empty.appendChild(label);
  container.appendChild(empty);
}

function getEffectiveDuration(confirmed, movie) {
  if (confirmed && Number.isFinite(confirmed.durationSec) && confirmed.durationSec > 0) {
    return confirmed.durationSec;
  }
  if (movie && Number.isFinite(movie.durationSec) && movie.durationSec > 0) {
    return movie.durationSec;
  }
  return 0;
}

function render() {
  const screen = getSelectedScreen();
  const screenOnline = Boolean(screen && screen.online);
  const confirmed = screenOnline ? getConfirmedState() : null;
  const movie = confirmed && confirmed.movieId ? state.moviesById.get(confirmed.movieId) : null;

  // Header screen indicator
  $("screenNameLabel").textContent = screen ? screen.name : "No screens";
  $("screenDot").className = screenOnline ? "status-dot is-online" : "status-dot";

  // Banner
  const banner = $("statusBanner");
  banner.hidden = true;
  banner.className = "remote-banner";
  if (!screen) {
    banner.hidden = false;
    banner.textContent = "No player screens are paired yet. Open this server on a playback screen and pair it as a Player.";
  } else if (!screenOnline) {
    banner.hidden = false;
    banner.className = "remote-banner is-warn";
    banner.textContent = `${screen.name} is offline. Controls are disabled until it reconnects.`;
  } else if (confirmed && confirmed.error) {
    banner.hidden = false;
    banner.className = "remote-banner is-error";
    banner.textContent = confirmed.error;
  } else if (confirmed && confirmed.needsGesture) {
    banner.hidden = false;
    banner.className = "remote-banner is-warn";
    banner.textContent = `Tap "Play fullscreen" on ${screen.name} to start playback.`;
  }

  const activeMovieId = confirmed && confirmed.movieId ? confirmed.movieId : null;
  const hasActiveMovie = Boolean(
    screenOnline &&
    confirmed &&
    activeMovieId &&
    confirmed.status !== "idle" &&
    confirmed.status !== "ready"
  );

  renderArtwork(movie, screenOnline, hasActiveMovie);

  // Title & meta (strictly from confirmed state)
  if (!screen) {
    $("movieTitle").textContent = "No screen selected";
    $("movieMeta").textContent = "Pair a player screen to begin.";
  } else if (!screenOnline) {
    $("movieTitle").textContent = screen.name;
    $("movieMeta").textContent = "Offline";
  } else if (!hasActiveMovie) {
    $("movieTitle").textContent = "Ready to play";
    $("movieMeta").textContent = `Connected to ${screen.name} · Choose a movie in Library`;
  } else {
    $("movieTitle").textContent = (movie && movie.title) || "Playing movie";
    const parts = [statusLabel(confirmed.status)];
    if (movie && movie.year) parts.push(String(movie.year));
    const dur = getEffectiveDuration(confirmed, movie);
    if (dur > 0) parts.push(formatDurationHuman(dur));
    $("movieMeta").textContent = parts.join(" · ");
  }

  // Timeline (confirmed state; do not overwrite slider while actively dragging)
  const duration = hasActiveMovie ? getEffectiveDuration(confirmed, movie) : 0;
  const position = hasActiveMovie && Number.isFinite(confirmed.positionSec) ? Math.max(0, confirmed.positionSec) : 0;
  const canSeek = hasActiveMovie && duration > 0;

  seekInput.disabled = !canSeek;
  seekInput.max = String(Math.max(0, Math.floor(duration)));
  if (!state.draggingSeek) {
    const clampedPos = duration > 0 ? Math.min(Math.floor(duration), Math.floor(position)) : 0;
    seekInput.value = String(clampedPos);
    setRangeFill(seekInput);
    $("position").textContent = formatClock(position, true);
    seekInput.setAttribute("aria-valuetext", formatClock(position, true));
  }
  $("duration").textContent = formatClock(duration, true);
  $("jump").disabled = !canSeek;

  // Transport controls
  const controlsActive = screenOnline && hasActiveMovie;
  $("back").disabled = !controlsActive;
  $("forward").disabled = !controlsActive;
  $("toggle").disabled = !controlsActive;
  $("stopBtn").disabled = !controlsActive;
  renderTrackPickers(controlsActive);

  const isPlaying = Boolean(confirmed && confirmed.status === "playing");
  const isEnded = Boolean(confirmed && confirmed.status === "ended");
  $("playIcon").setAttribute("d", isPlaying ? PAUSE_PATH : PLAY_PATH);
  $("toggle").setAttribute("aria-label", isPlaying ? "Pause" : isEnded ? "Replay" : "Play");

  // Volume controls (enabled whenever screen is online and has reported state)
  const canControlVolume = screenOnline && Boolean(confirmed);
  $("mute").disabled = !canControlVolume;
  volumeInput.disabled = !canControlVolume;

  if (canControlVolume) {
    const vol = Number.isFinite(confirmed.volume) ? Math.max(0, Math.min(1, confirmed.volume)) : 1;
    const muted = Boolean(confirmed.muted) || vol === 0;
    const pct = muted ? 0 : Math.round(vol * 100);
    if (!state.draggingVolume) {
      volumeInput.value = String(pct);
      setRangeFill(volumeInput);
      $("level").textContent = String(pct);
    }
    $("sound").setAttribute("d", muted ? MUTED_PATH : WAVES_PATH);
    $("mute").setAttribute("aria-label", muted ? "Unmute" : "Mute");
  } else {
    volumeInput.value = "0";
    setRangeFill(volumeInput);
    $("level").textContent = "--";
    $("sound").setAttribute("d", WAVES_PATH);
    $("mute").setAttribute("aria-label", "Mute");
  }

  $("connText").textContent = state.connected ? "Live updates active" : "Reconnecting…";
  renderMediaSession(screen, confirmed, movie, hasActiveMovie);
}

async function dispatchCommand(command) {
  const screen = getSelectedScreen();
  if (!screen || !screen.online) {
    showToast("Selected screen is offline.", "error");
    return false;
  }
  try {
    const res = await sendCommand(command);
    if (res && res.ok === false) {
      showToast(res.error || "Command was rejected by the host.", "error");
      return false;
    }
    return true;
  } catch (err) {
    if (err && err.status !== 401) {
      showToast(err.message || "Could not reach the host.", "error");
    }
    return false;
  }
}

function openScreenDialog() {
  state.trackDialog = null;
  $("dialogTitle").textContent = "Choose screen";
  jumpForm.hidden = true;
  dialogOptions.hidden = false;
  dialogOptions.replaceChildren();

  if (!state.screens.length) {
    const empty = document.createElement("p");
    empty.className = "dialog-empty";
    empty.textContent = "No player screens are paired yet.";
    dialogOptions.appendChild(empty);
  } else {
    for (const screen of state.screens) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dialog-choice";
      btn.setAttribute("aria-pressed", String(screen.deviceId === state.selectedScreenId));

      const main = document.createElement("span");
      main.className = "dialog-choice-main";

      const dot = document.createElement("span");
      dot.className = screen.online ? "status-dot is-online" : "status-dot";

      const text = document.createElement("span");
      text.className = "dialog-choice-text";
      const strong = document.createElement("strong");
      strong.textContent = screen.name;
      const small = document.createElement("small");
      const knownState = state.screenStates.get(screen.deviceId);
      if (!screen.online) {
        small.textContent = "Offline";
      } else if (knownState && knownState.movieId && knownState.status !== "ready" && knownState.status !== "idle") {
        const movie = state.moviesById.get(knownState.movieId);
        small.textContent = `${statusLabel(knownState.status)}${movie ? ` · ${movie.title}` : ""}`;
      } else {
        small.textContent = "Online · Ready to play";
      }
      text.append(strong, small);
      main.append(dot, text);

      const check = createCheckIcon();
      check.classList.add("dialog-choice-check");

      btn.append(main, check);
      btn.addEventListener("click", () => {
        state.selectedScreenId = screen.deviceId;
        sessionStorage.setItem(SELECTED_SCREEN_KEY, screen.deviceId);
        dialog.close();
        render();
      });
      dialogOptions.appendChild(btn);
    }
  }

  dialog.showModal();
}

function openJumpDialog() {
  const confirmed = getConfirmedState();
  const movie = confirmed && confirmed.movieId ? state.moviesById.get(confirmed.movieId) : null;
  const duration = getEffectiveDuration(confirmed, movie);
  if (!confirmed || duration <= 0) return;

  const current = Math.max(0, Math.floor(Number(confirmed.positionSec) || 0));
  const h = Math.floor(current / 3600);
  const m = Math.floor((current % 3600) / 60);
  const s = current % 60;

  state.trackDialog = null;
  $("dialogTitle").textContent = "Jump to time";
  dialogOptions.hidden = true;
  dialogOptions.replaceChildren();
  jumpForm.hidden = false;

  $("jumpHours").value = pad2(h);
  $("jumpMinutes").value = pad2(m);
  $("jumpSeconds").value = pad2(s);

  const hint = $("jumpHint");
  hint.className = "jump-hint";
  hint.textContent = `Duration ${formatClock(duration, true)}`;

  dialog.showModal();
  $("jumpHours").focus();
  $("jumpHours").select();
}

async function ensureMovieLoaded(movieId) {
  if (!movieId || state.moviesById.has(movieId)) return;
  try {
    const library = await getLibrary();
    state.moviesById.clear();
    for (const movie of (library && library.movies) || []) {
      state.moviesById.set(movie.id, movie);
    }
    render();
  } catch {
    // Ignore metadata refresh errors
  }
}

function bindEvents() {
  setupKeyboardNav();
  onUnpaired(redirectToPairing);

  $("screenBtn").addEventListener("click", openScreenDialog);
  $("jump").addEventListener("click", openJumpDialog);
  $("audioPick").addEventListener("click", () => openTrackDialog("audio"));
  $("subtitlePick").addEventListener("click", () => openTrackDialog("subtitle"));
  dialog.addEventListener("close", () => {
    state.trackDialog = null;
  });

  $("dialogClose").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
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

  // Jump to exact time form — stays open if invalid or target > duration
  for (const field of [$("jumpHours"), $("jumpMinutes"), $("jumpSeconds")]) {
    field.addEventListener("focus", () => field.select());
    field.addEventListener("input", () => {
      field.value = field.value.replace(/\D/g, "").slice(0, 2);
    });
  }

  jumpForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const screen = getSelectedScreen();
    const confirmed = getConfirmedState();
    const movie = confirmed && confirmed.movieId ? state.moviesById.get(confirmed.movieId) : null;
    const duration = getEffectiveDuration(confirmed, movie);

    const hours = Number($("jumpHours").value || "0");
    const minutes = Number($("jumpMinutes").value || "0");
    const seconds = Number($("jumpSeconds").value || "0");
    const target = hours * 3600 + minutes * 60 + seconds;

    const hint = $("jumpHint");
    if (
      !Number.isFinite(hours) ||
      !Number.isFinite(minutes) ||
      !Number.isFinite(seconds) ||
      minutes > 59 ||
      seconds > 59 ||
      target < 0 ||
      target > duration
    ) {
      hint.className = "jump-hint is-error";
      hint.textContent = `Enter a valid time up to ${formatClock(duration, true)}.`;
      return;
    }

    if (!screen || !screen.online) {
      hint.className = "jump-hint is-error";
      hint.textContent = "Selected screen is offline.";
      return;
    }

    const ok = await dispatchCommand({
      type: "seek",
      screenId: screen.deviceId,
      positionSec: target,
    });
    if (ok) {
      dialog.close();
    }
  });

  // Timeline drag preview + ONE seek on release (never optimistically mutating confirmed state)
  seekInput.addEventListener("input", () => {
    if (state.skip && state.skip.timer !== null) {
      window.clearTimeout(state.skip.timer);
    }
    state.skip = null;
    state.draggingSeek = true;
    const target = Number(seekInput.value) || 0;
    const max = Number(seekInput.max) || 0;
    const pct = max > 0 ? (100 * target) / max : 0;

    setRangeFill(seekInput);
    $("position").textContent = formatClock(target, true);
    previewEl.hidden = false;
    previewEl.textContent = formatClock(target, true);
    previewEl.style.left = `clamp(42px, ${pct}%, calc(100% - 42px))`;
  });

  function finishSeek(commit) {
    if (!state.draggingSeek) return;
    state.draggingSeek = false;
    previewEl.hidden = true;
    const target = Number(seekInput.value) || 0;
    // Revert visual immediately to confirmed position until receiver confirms new state
    render();
    if (commit && state.selectedScreenId) {
      dispatchCommand({
        type: "seek",
        screenId: state.selectedScreenId,
        positionSec: target,
      });
    }
  }

  seekInput.addEventListener("change", () => finishSeek(true));
  seekInput.addEventListener("pointerup", () => finishSeek(true));
  seekInput.addEventListener("pointercancel", () => finishSeek(false));
  seekInput.addEventListener("blur", () => finishSeek(true));

  // Transport buttons (confirmed state driven, no optimistic flips)
  $("toggle").addEventListener("click", () => {
    const screen = getSelectedScreen();
    const confirmed = getConfirmedState();
    if (!screen || !screen.online || !confirmed || !confirmed.movieId) return;

    if (confirmed.status === "playing") {
      dispatchCommand({ type: "pause", screenId: screen.deviceId });
    } else if (confirmed.status === "ended") {
      dispatchCommand({
        type: "play",
        screenId: screen.deviceId,
        movieId: confirmed.movieId,
        startSec: 0,
      });
    } else {
      dispatchCommand({ type: "resume", screenId: screen.deviceId });
    }
  });

  function queueSkip(deltaSec) {
    const screen = getSelectedScreen();
    const confirmed = getConfirmedState();
    if (!screen || !screen.online || !confirmed || !confirmed.movieId) return;
    const movie = state.moviesById.get(confirmed.movieId);
    const duration = getEffectiveDuration(confirmed, movie);
    const prev = state.skip;
    const stacking = prev && prev.screenId === screen.deviceId && prev.movieId === confirmed.movieId &&
      (prev.timer !== null || performance.now() - prev.sentAt < SKIP_STACK_MS);
    const base = stacking ? prev.target : (Number(confirmed.positionSec) || 0);
    let target = Math.max(0, base + deltaSec);
    if (duration > 0) target = Math.min(duration, target);
    if (prev && prev.timer !== null) window.clearTimeout(prev.timer);

    const max = Number(seekInput.max) || 0;
    previewEl.hidden = false;
    previewEl.textContent = formatClock(target, true);
    previewEl.style.left = `clamp(42px, ${max > 0 ? (100 * target) / max : 0}%, calc(100% - 42px))`;

    const skip = { screenId: screen.deviceId, movieId: confirmed.movieId, target, timer: null, sentAt: 0 };
    skip.timer = window.setTimeout(() => {
      skip.timer = null;
      skip.sentAt = performance.now();
      if (!state.draggingSeek) previewEl.hidden = true;
      if (state.selectedScreenId === skip.screenId) {
        dispatchCommand({ type: "seek", screenId: skip.screenId, positionSec: skip.target });
      }
    }, SKIP_SEND_DELAY_MS);
    state.skip = skip;
  }

  $("back").addEventListener("click", () => queueSkip(-10));
  $("forward").addEventListener("click", () => queueSkip(10));

  // Volume & Mute (restores previous level on unmute; waits for confirmed state)
  volumeInput.addEventListener("input", () => {
    state.draggingVolume = true;
    const pct = Number(volumeInput.value) || 0;
    $("level").textContent = String(pct);
    setRangeFill(volumeInput);
  });

  function commitVolume() {
    if (!state.draggingVolume) return;
    state.draggingVolume = false;
    const pct = Number(volumeInput.value) || 0;
    const level = Math.max(0, Math.min(1, pct / 100));
    const screen = getSelectedScreen();
    render();
    if (screen && screen.online) {
      dispatchCommand({
        type: "volume",
        screenId: screen.deviceId,
        level,
        muted: level === 0,
      });
    }
  }

  volumeInput.addEventListener("change", commitVolume);
  volumeInput.addEventListener("pointerup", commitVolume);
  volumeInput.addEventListener("pointercancel", () => {
    state.draggingVolume = false;
    render();
  });

  $("mute").addEventListener("click", () => {
    const screen = getSelectedScreen();
    const confirmed = getConfirmedState();
    if (!screen || !screen.online || !confirmed) return;

    const currentVol = Number.isFinite(confirmed.volume) ? confirmed.volume : 1;
    const isMuted = Boolean(confirmed.muted) || currentVol === 0;
    const saved = state.lastNonZeroVolumeByScreen.get(screen.deviceId) || 1;

    if (isMuted) {
      dispatchCommand({
        type: "volume",
        screenId: screen.deviceId,
        level: saved > 0 ? saved : 1,
        muted: false,
      });
    } else {
      state.lastNonZeroVolumeByScreen.set(screen.deviceId, currentVol);
      dispatchCommand({
        type: "volume",
        screenId: screen.deviceId,
        level: currentVol,
        muted: true,
      });
    }
  });

  // Stop playback
  $("stopBtn").addEventListener("click", () => {
    const screen = getSelectedScreen();
    if (!screen || !screen.online) return;
    dispatchCommand({ type: "stop", screenId: screen.deviceId });
  });

  // Disconnect / unpair
  $("unpairBtn").addEventListener("click", async () => {
    try {
      await unpairDevice();
    } catch {
      clearSessionState();
    }
    redirectToPairing();
  });
}

async function init() {
  bindEvents();

  let session;
  try {
    session = await getSession();
  } catch {
    showToast("Could not connect to the Lumex host.", "error");
    redirectToPairing();
    return;
  }

  if (!session || !session.paired) {
    redirectToPairing();
    return;
  }

  if (session.role !== "remote") {
    $("roleMismatchView").hidden = false;
    return;
  }

  state.session = session;
  $("remoteView").hidden = false;
  bindKeepAwake();
  keepAwake.refresh();

  const query = new URLSearchParams(window.location.search);
  const preferredScreenId = query.get("screenId") || "";

  try {
    const [library, screens] = await Promise.all([
      getLibrary().catch(() => ({ movies: [], continueWatching: [] })),
      getScreens().catch(() => []),
    ]);
    for (const movie of (library && library.movies) || []) {
      state.moviesById.set(movie.id, movie);
    }
    state.screens = Array.isArray(screens) ? screens : [];
    pickInitialScreen(preferredScreenId);
    render();
  } catch (err) {
    if (err && err.status === 401) return;
  }

  state.events = connectEvents({
    onConnectionChange: (connected) => {
      state.connected = connected;
      render();
    },
    onScreens: (screens) => {
      state.screens = screens;
      pickInitialScreen(state.selectedScreenId);
      render();
    },
    onState: (playerState) => {
      if (!playerState || !playerState.screenId) return;
      state.screenStates.set(playerState.screenId, playerState);
      if (Number.isFinite(playerState.volume) && playerState.volume > 0) {
        state.lastNonZeroVolumeByScreen.set(playerState.screenId, playerState.volume);
      }
      if (playerState.movieId && !state.moviesById.has(playerState.movieId)) {
        ensureMovieLoaded(playerState.movieId);
      }
      render();
    },
    onRevoked: () => {
      showToast("This remote was disconnected by the host.", "error");
      redirectToPairing();
    },
  });
}

init();
