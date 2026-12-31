/**
 * TV Sharing (DLNA), the Settings dialog, and Web Sharing. Extracted from app.js; app.js calls
 * `window.LumexTvSettings.init(host)` at the point where this code used to run, so listeners are
 * registered in the same order. Returns the actions the library card menu needs.
 */
(() => {
"use strict";

function initTvSettings(host) {
const {
  $,
  lumex,
  showToast,
  isLocalMovie,
  getAllMovies,
  resumePosition,
  isMovieCleaned,
  resumeStart,
  refreshDeepCleanQueue,
  getDeepCleanIdleOnly,
  setDeepCleanIdleOnly,
  getMovieCopyTempDisk,
  setMovieCopyTempDisk,
  getIndexSearchTemplate,
  isValidIndexTemplate,
  indexSearchUrlKey,
  renderMovies,
} = host;

let highQualityVideo = true;
const defaultSubtitleAppearance = { scale: 1, yellow: false, background: false };
let savedSubtitleAppearance = defaultSubtitleAppearance;

// TV app providers backed by the local Web Share server. Peer TV OS lab keys
// (e.g. "appleTv", "androidTv") can be added alongside "tizenTv".
const TV_APP_LAB_KEYS = ["tizenTv"];
const isTvAppEnabled = () => (window.LumexLabs ? TV_APP_LAB_KEYS.some((k) => window.LumexLabs.isEnabled(k)) : true);

function readSubtitleForm() {
  return {
    scale: Number($("subtitleScale").value) / 100,
    yellow: $("subtitleColor").value === "yellow",
    background: $("subtitleBackground").checked,
  };
}

function renderSubtitlePreview() {
  const { scale, yellow, background } = readSubtitleForm();
  const preview = $("subtitlePreview");
  preview.style.fontSize = scale * 18 + "px";
  preview.classList.toggle("is-yellow", yellow);
  preview.classList.toggle("has-background", background);
  $("subtitleScaleValue").textContent = Math.round(scale * 100) + "%";
}

let trackLanguages = { audio: [], subtitles: [], available: [] };
const languageControls = [
  { type: "audio", list: $("audioLanguages"), select: $("audioLanguageSelect"), add: $("audioLanguageAdd") },
  { type: "subtitles", list: $("subtitleLanguages"), select: $("subtitleLanguageSelect"), add: $("subtitleLanguageAdd") },
];

/** The kept languages as removable chips, and the rest in the menu. */
function renderTrackLanguages(onRemove) {
  const names = new Map(trackLanguages.available.map(({ code, name }) => [code, name]));
  for (const { type, list, select, add } of languageControls) {
    const kept = trackLanguages[type];
    list.replaceChildren(...kept.map((code) => {
      const name = names.get(code) || code;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "filter-chip";
      chip.title = `Remove ${name}`;
      chip.setAttribute("aria-label", `Remove ${name}`);
      const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      for (const [key, value] of Object.entries({ width: 10, height: 10, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2.5, "stroke-linecap": "round", "aria-hidden": "true" })) icon.setAttribute(key, String(value));
      const cross = document.createElementNS("http://www.w3.org/2000/svg", "path");
      cross.setAttribute("d", "M18 6 6 18M6 6l12 12");
      icon.append(cross);
      chip.append(name, icon);
      chip.addEventListener("click", () => onRemove(type, code));
      return chip;
    }));
    const option = (value, label) => {
      const item = document.createElement("option");
      item.value = value;
      item.textContent = label;
      return item;
    };
    select.replaceChildren(option("", "Choose language…"),
      ...trackLanguages.available.filter(({ code }) => !kept.includes(code)).map(({ code, name }) => option(code, name)));
    select.value = "";
    add.disabled = true;
  }
}

const sharingToggleBtn = $("sharingToggleBtn");
const sharingToggleLabel = $("sharingToggleLabel");
const sharingDlnaToggleBtn = $("sharingDlnaToggleBtn");
const dlnaApprovalBanner = $("dlnaApprovalBanner");
const dlnaPendingList = $("dlnaPendingList");
const settingsDialog = $("settingsDialog");
const dlnaNameInput = $("dlnaNameInput");
const dlnaRequireApprovalCheck = $("dlnaRequireApprovalCheck");
const dlnaDeepCleanedOnlyCheck = $("dlnaDeepCleanedOnlyCheck");
const dlnaCleanedOnlyCheck = $("dlnaCleanedOnlyCheck");
const dlnaSelectedOnlyCheck = $("dlnaSelectedOnlyCheck");
const dlnaSelectedSection = $("dlnaSelectedSection");
const dlnaSelectedMoviesList = $("dlnaSelectedMoviesList");
const dlnaPickedCount = $("dlnaPickedCount");
const dlnaClearPickedBtn = $("dlnaClearPickedBtn");
const sharingFiltersSummary = $("sharingFiltersSummary");
const dlnaIdleTimeoutSelect = $("dlnaIdleTimeoutSelect");
const dlnaMaxResolutionSelect = $("dlnaMaxResolutionSelect");
const dlnaMaxBitrateSlider = $("dlnaMaxBitrateSlider");
const dlnaMaxBitrateValue = $("dlnaMaxBitrateValue");
const dlnaMaxBitrateHint = $("dlnaMaxBitrateHint");
const DLNA_BITRATE_MIN_MBPS = 8;
const DLNA_BITRATE_MAX_MBPS = 200;
const DLNA_BITRATE_ORIGINAL_SLIDER_VALUE = 201;
const dlnaStartTimeInput = $("dlnaStartTimeInput");
const dlnaResumeProgressCheck = $("dlnaResumeProgressCheck");
const dlnaBurnSubtitlesCheck = $("dlnaBurnSubtitlesCheck");
const dlnaAllowedList = $("dlnaAllowedList");
const dlnaBlockedSection = $("dlnaBlockedSection");
const dlnaBlockedList = $("dlnaBlockedList");
const dlnaAddIpInput = $("dlnaAddIpInput");
const dlnaAddLabelInput = $("dlnaAddLabelInput");
const dlnaAddDeviceBtn = $("dlnaAddDeviceBtn");
const dlnaDeviceError = $("dlnaDeviceError");
const dlnaNameKey = "lumex.dlnaName";
let dlnaName = localStorage.getItem(dlnaNameKey) || "Lumex";
let dlnaSettings = {
  name: dlnaName,
  requireApproval: true,
  cleanedOnly: false,
  deepCleanedOnly: false,
  selectedOnly: false,
  selectedPaths: [],
  idleTimeoutMinutes: 30,
  maxBitrateMbps: 0,
  startAtSeconds: 0,
  resumeFromProgress: false,
  burnImageSubtitles: true,
  allowedIps: [],
  blockedIps: [],
};
let dlnaState = { status: "stopped", name: dlnaName };
let showingSharingStop = false;
let webShareTransition = null;
let dlnaTransition = null;
let prevDlnaStatus = "stopped";
let prevDlnaStopReason = null;
let prevDlnaError = null;

function isPrivateIpv4(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4) return false;
  const nums = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith("0")) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = nums;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseDlnaStartTimeInput(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return 0;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(86_400, Math.round(secs * 1000) / 1000) : null;
  }
  const hms = trimmed.match(/^(\d+):([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/);
  if (hms) {
    const secs = Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(86_400, Math.round(secs * 1000) / 1000) : null;
  }
  const ms = trimmed.match(/^(\d+):([0-5]?\d(?:\.\d+)?)$/);
  if (ms) {
    const secs = Number(ms[1]) * 60 + Number(ms[2]);
    return Number.isFinite(secs) && secs >= 0 ? Math.min(86_400, Math.round(secs * 1000) / 1000) : null;
  }
  return null;
}

function formatDlnaStartTimeInput(seconds) {
  const secs = Number(seconds);
  if (!Number.isFinite(secs) || secs <= 0) return "";
  const whole = Math.floor(secs);
  const frac = Math.round((secs - whole) * 1000) / 1000;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const pad = (n) => String(n).padStart(2, "0");
  const secPart = frac > 0 ? `${pad(s)}.${String(frac).slice(2)}` : pad(s);
  return `${pad(h)}:${pad(m)}:${secPart}`;
}

function dlnaBitrateSliderToMbps(rawSliderValue) {
  const n = Math.trunc(Number(rawSliderValue));
  if (!Number.isFinite(n)) return 0;
  if (n >= DLNA_BITRATE_ORIGINAL_SLIDER_VALUE) return 0;
  return Math.max(DLNA_BITRATE_MIN_MBPS, Math.min(DLNA_BITRATE_MAX_MBPS, n));
}

function renderDlnaMaxBitrateReadout(mbps, valueEl = dlnaMaxBitrateValue, hintEl = dlnaMaxBitrateHint) {
  if (valueEl) {
    valueEl.textContent = mbps <= 0 ? "Original (Direct Play)" : `${mbps} Mbps`;
  }
  if (hintEl) {
    const isMainSettings = hintEl === dlnaMaxBitrateHint;
    hintEl.textContent = mbps <= 0
      ? isMainSettings
        ? "Web Sharing always transcodes at constant quality; TV (DLNA) streams the original file."
        : "Streams the original file without bitrate-based transcoding."
      : isMainSettings
        ? `Maximum bitrate ceiling (${mbps} Mbps). Web Sharing always transcodes up to this limit; TV (DLNA) transcodes above it.`
        : `Transcodes videos above ${mbps} Mbps to fit TV bandwidth.`;
  }
}

function setDlnaMaxBitrateSlider(
  rawMbps,
  sliderEl = dlnaMaxBitrateSlider,
  valueEl = dlnaMaxBitrateValue,
  hintEl = dlnaMaxBitrateHint,
) {
  const n = rawMbps === undefined || rawMbps === null ? 0 : Math.trunc(Number(rawMbps));
  const mbps = !Number.isFinite(n) ? 0 : n <= 0 ? 0 : Math.max(DLNA_BITRATE_MIN_MBPS, Math.min(DLNA_BITRATE_MAX_MBPS, n));
  if (sliderEl) {
    sliderEl.value = String(mbps <= 0 ? DLNA_BITRATE_ORIGINAL_SLIDER_VALUE : mbps);
  }
  renderDlnaMaxBitrateReadout(mbps, valueEl, hintEl);
}

function normalizeDlnaSettings(raw) {
  const name = typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : dlnaName;
  const idle = Number(raw?.idleTimeoutMinutes);
  const maxBitrate = raw?.maxBitrateMbps === undefined || raw?.maxBitrateMbps === null ? 0 : Number(raw.maxBitrateMbps);
  const startAt = Number(raw?.startAtSeconds);
  return {
    name,
    requireApproval: raw?.requireApproval !== false,
    cleanedOnly: Boolean(raw?.cleanedOnly),
    deepCleanedOnly: Boolean(raw?.deepCleanedOnly),
    selectedOnly: Boolean(raw?.selectedOnly),
    selectedPaths: Array.isArray(raw?.selectedPaths) ? raw.selectedPaths.filter((p) => typeof p === "string") : [],
    idleTimeoutMinutes: Number.isFinite(idle) && idle >= 0 ? idle : 30,
    maxResolution: [720, 1080].includes(raw?.maxResolution) ? raw.maxResolution : 0,
    maxBitrateMbps: Number.isFinite(maxBitrate) && maxBitrate >= 0 ? maxBitrate : 0,
    startAtSeconds: Number.isFinite(startAt) && startAt > 0 ? Math.min(86_400, startAt) : 0,
    resumeFromProgress: Boolean(raw?.resumeFromProgress),
    burnImageSubtitles: raw?.burnImageSubtitles !== false,
    allowedIps: Array.isArray(raw?.allowedIps) ? raw.allowedIps : [],
    blockedIps: Array.isArray(raw?.blockedIps) ? raw.blockedIps : [],
  };
}

async function loadDlnaSettings() {
  if (typeof lumex.getDlnaSettings !== "function") return dlnaSettings;
  try {
    const loaded = normalizeDlnaSettings(await lumex.getDlnaSettings());
    dlnaSettings = loaded;
    dlnaName = loaded.name;
    localStorage.setItem(dlnaNameKey, dlnaName);
  } catch {
    // Fall back to current in-memory settings
  }
  return dlnaSettings;
}

function renderDlnaPendingBanner(state) {
  if (!dlnaApprovalBanner || !dlnaPendingList) return;
  const pending = state.status === "running" && Array.isArray(state.pendingDevices)
    ? state.pendingDevices
    : [];
  dlnaPendingList.replaceChildren();
  dlnaApprovalBanner.hidden = pending.length === 0;
  if (pending.length === 0) return;

  for (const dev of pending) {
    const row = document.createElement("div");
    row.className = "dlna-pending-row";

    const info = document.createElement("div");
    info.className = "dlna-pending-info";
    const ipEl = document.createElement("strong");
    ipEl.className = "dlna-pending-ip";
    ipEl.textContent = dev.ip || "";
    info.appendChild(ipEl);
    if (dev.macChanged) {
      const changedEl = document.createElement("span");
      changedEl.className = "dlna-pending-ua";
      changedEl.textContent = "A different device is using this approved address.";
      info.appendChild(changedEl);
    }
    if (dev.userAgent) {
      const uaEl = document.createElement("span");
      uaEl.className = "dlna-pending-ua";
      uaEl.textContent = dev.userAgent;
      info.appendChild(uaEl);
    }
    if (dev.mac) {
      const macEl = document.createElement("span");
      macEl.className = "dlna-pending-ua";
      macEl.textContent = `MAC ${dev.mac}`;
      info.appendChild(macEl);
    }

    const actions = document.createElement("div");
    actions.className = "dlna-pending-actions";
    const buttons = [];
    const specs = [
      { decision: "allow-once", label: "Allow once", cls: "btn" },
      { decision: "remember", label: "Remember", cls: "btn btn-primary" },
      { decision: "block", label: "Block", cls: "btn btn-danger-ghost" },
    ];
    for (const spec of specs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = spec.cls;
      btn.textContent = spec.label;
      btn.addEventListener("click", async () => {
        if (typeof lumex.respondDlnaDevice !== "function") return;
        for (const b of buttons) b.disabled = true;
        try {
          const nextState = await lumex.respondDlnaDevice(dev.ip, spec.decision);
          renderDlnaState(nextState);
          const verb = spec.decision === "allow-once"
            ? "Allowed once"
            : spec.decision === "remember"
              ? "Remembered"
              : "Blocked";
          showToast(`${verb}: ${dev.ip}`, "ok");
        } catch (err) {
          for (const b of buttons) b.disabled = false;
          showToast(err?.message || "Could not update device approval", "err");
        }
      });
      buttons.push(btn);
      actions.appendChild(btn);
    }

    row.appendChild(info);
    row.appendChild(actions);
    dlnaPendingList.appendChild(row);
  }
}

function renderDlnaDeviceLists(settings = dlnaSettings) {
  if (dlnaAllowedList) {
    dlnaAllowedList.replaceChildren();
    const allowed = Array.isArray(settings.allowedIps) ? settings.allowedIps : [];
    if (allowed.length === 0) {
      const empty = document.createElement("p");
      empty.className = "folder-hint dlna-device-empty";
      empty.textContent = "No remembered TVs yet.";
      dlnaAllowedList.appendChild(empty);
    } else {
      for (const dev of allowed) {
        const row = document.createElement("div");
        row.className = "dlna-device-row";

        const info = document.createElement("div");
        info.className = "dlna-device-info";
        const ipEl = document.createElement("strong");
        ipEl.textContent = dev.ip || "";
        info.appendChild(ipEl);
        const detail = [dev.label || dev.userAgent || "", dev.mac ? `MAC ${dev.mac}` : ""].filter(Boolean).join(" · ");
        if (detail) {
          const metaEl = document.createElement("span");
          metaEl.textContent = detail;
          info.appendChild(metaEl);
        }

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn";
        removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          if (typeof lumex.respondDlnaDevice !== "function") return;
          removeBtn.disabled = true;
          try {
            const nextState = await lumex.respondDlnaDevice(dev.ip, "remove");
            renderDlnaState(nextState);
            await loadDlnaSettings();
            renderDlnaDeviceLists(dlnaSettings);
            showToast(`Removed ${dev.ip}`, "ok");
          } catch (err) {
            removeBtn.disabled = false;
            showToast(err?.message || "Could not remove device", "err");
          }
        });

        row.appendChild(info);
        row.appendChild(removeBtn);
        dlnaAllowedList.appendChild(row);
      }
    }
  }

  if (dlnaBlockedSection && dlnaBlockedList) {
    dlnaBlockedList.replaceChildren();
    const blocked = Array.isArray(settings.blockedIps) ? settings.blockedIps : [];
    dlnaBlockedSection.hidden = blocked.length === 0;
    for (const dev of blocked) {
      const row = document.createElement("div");
      row.className = "dlna-device-row";

      const info = document.createElement("div");
      info.className = "dlna-device-info";
      const ipEl = document.createElement("strong");
      ipEl.textContent = dev.ip || "";
      info.appendChild(ipEl);
      const detail = [dev.label || dev.userAgent || "", dev.mac ? `MAC ${dev.mac}` : ""].filter(Boolean).join(" · ");
      if (detail) {
        const metaEl = document.createElement("span");
        metaEl.textContent = detail;
        info.appendChild(metaEl);
      }

      const unblockBtn = document.createElement("button");
      unblockBtn.type = "button";
      unblockBtn.className = "btn";
      unblockBtn.textContent = "Unblock";
      unblockBtn.addEventListener("click", async () => {
        if (typeof lumex.respondDlnaDevice !== "function") return;
        unblockBtn.disabled = true;
        try {
          const nextState = await lumex.respondDlnaDevice(dev.ip, "remove");
          renderDlnaState(nextState);
          await loadDlnaSettings();
          renderDlnaDeviceLists(dlnaSettings);
          showToast(`Unblocked ${dev.ip}`, "ok");
        } catch (err) {
          unblockBtn.disabled = false;
          showToast(err?.message || "Could not unblock device", "err");
        }
      });

      row.appendChild(info);
      row.appendChild(unblockBtn);
      dlnaBlockedList.appendChild(row);
    }
  }
}

let webShareRunning = false;
let webShareUrl = "";

/** Start TV (DLNA) sharing with the saved settings (Sharing page DLNA toggle). */
async function startDlnaWithSettings() {
  await loadDlnaSettings();
  return lumex.setDlnaRunning(true, {
    name: dlnaSettings.name,
    cleanedOnly: Boolean(dlnaSettings.cleanedOnly),
    deepCleanedOnly: Boolean(dlnaSettings.deepCleanedOnly),
    selectedOnly: Boolean(dlnaSettings.selectedOnly),
    selectedPaths: dlnaSettings.selectedPaths,
    idleTimeoutMinutes: dlnaSettings.idleTimeoutMinutes,
    requireApproval: dlnaSettings.requireApproval,
    maxBitrateMbps: dlnaSettings.maxBitrateMbps,
    maxResolution: dlnaSettings.maxResolution,
    startAtSeconds: dlnaSettings.startAtSeconds,
    resumeFromProgress: Boolean(dlnaSettings.resumeFromProgress),
  });
}

function renderDlnaState(state = dlnaState) {
  dlnaState = state;
  const rawDlnaStatus = state.status || "stopped";
  const effectiveDlnaStatus = dlnaTransition || rawDlnaStatus;
  const dlnaRunning = rawDlnaStatus === "running";
  const localStopping = showingSharingStop || webShareTransition === "stopping";
  const localStarting = !localStopping && webShareTransition === "starting";
  const localOn = !localStopping && webShareRunning;
  const pendingCount = Array.isArray(state.pendingDevices) ? state.pendingDevices.length : 0;

  sharingToggleBtn.classList.toggle("is-running", localOn);
  sharingToggleBtn.classList.toggle("is-stopping", localStopping);
  sharingToggleBtn.disabled = localStarting || localStopping;
  const localLabel = localStopping
    ? "Stopping…"
    : localStarting
      ? "Starting…"
      : localOn
        ? "Disable TV access"
        : "Enable TV access";
  (sharingToggleLabel || sharingToggleBtn).textContent = localLabel;
  sharingToggleBtn.title = localOn
    ? (webShareUrl || "Stop the TV app and phone remotes from connecting")
    : "Let the TV app and phone remotes connect on your home network";

  const localPill = $("sharingLocalStatusPill");
  if (localPill) {
    localPill.textContent = localStarting ? "Starting…" : localStopping ? "Stopping…" : localOn ? "On" : "Off";
    localPill.dataset.state = localOn ? "on" : (localStarting || localStopping) ? "warn" : "off";
  }

  if (sharingDlnaToggleBtn) {
    const dlnaStarting = effectiveDlnaStatus === "starting";
    const dlnaStopping = effectiveDlnaStatus === "stopping";
    const dlnaOn = dlnaRunning && !dlnaStopping;
    sharingDlnaToggleBtn.classList.toggle("is-running", dlnaOn);
    sharingDlnaToggleBtn.disabled = dlnaStarting || dlnaStopping;
    const baseDlnaLabel = dlnaStarting
      ? "Starting…"
      : dlnaStopping
        ? "Stopping…"
        : dlnaOn
          ? "Stop DLNA"
          : "Start DLNA";
    sharingDlnaToggleBtn.textContent = dlnaOn && pendingCount > 0
      ? `${baseDlnaLabel} (${pendingCount})`
      : baseDlnaLabel;
    if (dlnaOn) {
      const parts = [state.name || dlnaName];
      if (state.lanIp && state.port) parts.push(`${state.lanIp}:${state.port}`);
      if (state.mode === "single-movie") {
        parts.push(`Single movie: ${state.singleMovieTitle || state.singleMoviePath || ""}`);
      } else if (["cleaned-only", "deep-cleaned-only"].includes(state.mode)) {
        parts.push(state.mode === "deep-cleaned-only" ? "Deep Cleaned only" : "Cleaned only");
      }
      if (pendingCount > 0) {
        parts.push(`${pendingCount} pending ${pendingCount === 1 ? "device" : "devices"}`);
      }
      sharingDlnaToggleBtn.title = parts.join(" · ");
    } else {
      sharingDlnaToggleBtn.title = "Turn on TV (DLNA) sharing";
    }
  }

  renderDlnaPendingBanner(state);
  if (settingsDialog?.open && (Array.isArray(state.allowedIps) || Array.isArray(state.blockedIps))) {
    dlnaSettings = {
      ...dlnaSettings,
      allowedIps: Array.isArray(state.allowedIps) ? state.allowedIps : dlnaSettings.allowedIps,
      blockedIps: Array.isArray(state.blockedIps) ? state.blockedIps : dlnaSettings.blockedIps,
    };
    renderDlnaDeviceLists(dlnaSettings);
  }
}

let draftSelectedPaths = new Set();
/** Saves part of the sharing settings; set up with the Settings form. */
let saveDlnaPatch = () => {};

function updateSharingFiltersSummary() {
  if (!sharingFiltersSummary) return;
  const active = [];
  if (dlnaDeepCleanedOnlyCheck?.checked) active.push("Deep Cleaned only");
  else if (dlnaCleanedOnlyCheck?.checked) active.push("Cleaned only");
  if (dlnaSelectedOnlyCheck?.checked) {
    active.push(`${draftSelectedPaths.size} picked`);
  }
  sharingFiltersSummary.textContent = active.length > 0 ? active.join(" · ") : "Everything is shared";
}

function renderDlnaPickedMoviesList() {
  if (!dlnaSelectedMoviesList || !dlnaSelectedSection) return;
  const showSection = Boolean(dlnaSelectedOnlyCheck?.checked);
  dlnaSelectedSection.hidden = !showSection;
  if (dlnaPickedCount) {
    dlnaPickedCount.textContent = `${draftSelectedPaths.size} picked`;
  }
  updateSharingFiltersSummary();
  dlnaSelectedMoviesList.replaceChildren();
  const driveVideos = getAllMovies()
    .filter((m) => !isLocalMovie(m) && m.isVideo)
    .sort((a, b) => (a._parsed?.title || a.name || "").localeCompare(b._parsed?.title || b.name || ""));
  if (driveVideos.length === 0) {
    const empty = document.createElement("p");
    empty.className = "folder-hint dlna-device-empty";
    empty.textContent = "No cloud movies in your library yet.";
    dlnaSelectedMoviesList.appendChild(empty);
    return;
  }
  for (const movie of driveVideos) {
    const label = document.createElement("label");
    label.className = "dlna-picked-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = draftSelectedPaths.has(movie.path);
    cb.addEventListener("change", () => {
      if (cb.checked) draftSelectedPaths.add(movie.path);
      else draftSelectedPaths.delete(movie.path);
      if (dlnaPickedCount) dlnaPickedCount.textContent = `${draftSelectedPaths.size} picked`;
      updateSharingFiltersSummary();
      saveDlnaPatch({ selectedPaths: Array.from(draftSelectedPaths) });
    });
    const text = document.createElement("span");
    const t = movie._parsed?.title || movie.name || movie.path;
    text.textContent = movie._parsed?.year ? `${t} (${movie._parsed.year})` : t;
    label.append(cb, text);
    dlnaSelectedMoviesList.appendChild(label);
  }
}

const dlnaShareDialog = $("dlnaShareDialog");
const dlnaShareForm = $("dlnaShareForm");
const dlnaShareMovieTitle = $("dlnaShareMovieTitle");
const dlnaShareMovieBadge = $("dlnaShareMovieBadge");
const dlnaShareTargetList = $("dlnaShareTargetList");
const dlnaShareCustomIpPanel = $("dlnaShareCustomIpPanel");
const dlnaShareCustomIpInput = $("dlnaShareCustomIpInput");
const dlnaShareCustomLabelInput = $("dlnaShareCustomLabelInput");
const dlnaShareRememberIpCheck = $("dlnaShareRememberIpCheck");
const dlnaShareIpError = $("dlnaShareIpError");
const dlnaShareResolutionSelect = $("dlnaShareResolutionSelect");
const dlnaShareBitrateSlider = $("dlnaShareBitrateSlider");
const dlnaShareBitrateValue = $("dlnaShareBitrateValue");
const dlnaShareBitrateHint = $("dlnaShareBitrateHint");
const dlnaShareResumeOption = $("dlnaShareResumeOption");
const dlnaShareResumeLabel = $("dlnaShareResumeLabel");
const dlnaShareCustomTimePanel = $("dlnaShareCustomTimePanel");
const dlnaShareStartTimeInput = $("dlnaShareStartTimeInput");
const dlnaShareNameInput = $("dlnaShareNameInput");
const dlnaShareIdleTimeoutSelect = $("dlnaShareIdleTimeoutSelect");
const dlnaShareSaveDefaultsCheck = $("dlnaShareSaveDefaultsCheck");
const dlnaShareCancelBtn = $("dlnaShareCancelBtn");
const dlnaShareSubmitBtn = $("dlnaShareSubmitBtn");
let pendingShareMovie = null;

function createDlnaShareRadioCard(name, value, title, subtitle, checked = false) {
  const label = document.createElement("label");
  label.className = "dlna-share-radio-card";
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = name;
  radio.value = value;
  radio.checked = checked;
  const textWrap = document.createElement("span");
  textWrap.className = "dlna-share-radio-text";
  const strong = document.createElement("strong");
  strong.textContent = title;
  textWrap.appendChild(strong);
  if (subtitle) {
    const hint = document.createElement("span");
    hint.className = "folder-hint";
    hint.textContent = subtitle;
    textWrap.appendChild(hint);
  }
  label.append(radio, textWrap);
  return label;
}

function getSelectedRadioValue(container, name, fallback = "") {
  const checked = container?.querySelector(`input[name="${name}"]:checked`);
  return checked ? checked.value : fallback;
}

function syncDlnaShareCustomPanels() {
  const targetVal = getSelectedRadioValue(dlnaShareTargetList, "dlnaShareTarget", "any-remembered");
  if (dlnaShareCustomIpPanel) dlnaShareCustomIpPanel.hidden = targetVal !== "custom-ip";
  if (dlnaShareIpError) dlnaShareIpError.textContent = "";
  const startVal = getSelectedRadioValue(dlnaShareForm, "dlnaShareStartMode", "beginning");
  if (dlnaShareCustomTimePanel) dlnaShareCustomTimePanel.hidden = startVal !== "custom";
}

function renderDlnaShareTargets(settings) {
  if (!dlnaShareTargetList) return;
  dlnaShareTargetList.replaceChildren();
  const allowed = Array.isArray(settings.allowedIps) ? settings.allowedIps : [];
  let defaultVal = "any-remembered";
  if (settings.requireApproval === false) defaultVal = "any-wifi";
  else if (allowed.length === 1) defaultVal = `ip:${allowed[0].ip}`;

  for (const dev of allowed) {
    const val = `ip:${dev.ip}`;
    const title = dev.label ? `${dev.label} (${dev.ip})` : dev.ip;
    const sub = dev.userAgent ? `Only allow this TV · ${dev.userAgent}` : "Only allow this TV";
    dlnaShareTargetList.appendChild(createDlnaShareRadioCard("dlnaShareTarget", val, title, sub, defaultVal === val));
  }
  dlnaShareTargetList.appendChild(
    createDlnaShareRadioCard(
      "dlnaShareTarget",
      "custom-ip",
      "Specific TV IP address…",
      "Enter a private LAN IPv4 address for this share",
      defaultVal === "custom-ip",
    ),
  );
  dlnaShareTargetList.appendChild(
    createDlnaShareRadioCard(
      "dlnaShareTarget",
      "any-remembered",
      "Any remembered TV (prompt for new)",
      "Allows saved TVs and asks before allowing new devices",
      defaultVal === "any-remembered",
    ),
  );
  dlnaShareTargetList.appendChild(
    createDlnaShareRadioCard(
      "dlnaShareTarget",
      "any-wifi",
      "Any TV on Wi-Fi (no approval)",
      "Any device on your local network can browse and play",
      defaultVal === "any-wifi",
    ),
  );
}

async function waitForDlnaStopped(timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (typeof lumex.getDlnaState !== "function") return;
    const s = await lumex.getDlnaState().catch(() => null);
    if (!s || s.status === "stopped") return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function shareMovieToTv(movie, btn = null) {
  if (!movie || isLocalMovie(movie) || typeof lumex.setDlnaRunning !== "function") return;
  const displayTitle = movie._parsed?.title || movie.name || movie.path;
  if (!dlnaShareDialog || !dlnaShareForm) {
    if (btn) btn.disabled = true;
    try {
      await loadDlnaSettings();
      if (dlnaState.status === "running" || dlnaState.status === "starting") {
        await lumex.setDlnaRunning(false);
        await waitForDlnaStopped();
      }
      await lumex.setDlnaRunning(true, {
        name: dlnaSettings.name,
        singleMoviePath: movie.path,
        singleMovieTitle: displayTitle,
        idleTimeoutMinutes: dlnaSettings.idleTimeoutMinutes,
        requireApproval: dlnaSettings.requireApproval,
        maxBitrateMbps: dlnaSettings.maxBitrateMbps,
        maxResolution: dlnaSettings.maxResolution,
        ...(dlnaSettings.startAtSeconds > 0 ? { startAtSeconds: dlnaSettings.startAtSeconds } : {}),
      });
      if (typeof lumex.getDlnaState === "function") {
        renderDlnaState(await lumex.getDlnaState());
      }
    } catch (err) {
      showToast(err?.message || "Could not share movie to TV", "err");
    } finally {
      if (btn) btn.disabled = false;
    }
    return;
  }

  if (btn) btn.disabled = true;
  try {
    const settings = await loadDlnaSettings();
    pendingShareMovie = movie;
    const yearLabel = movie._parsed?.year ? ` (${movie._parsed.year})` : "";
    if (dlnaShareMovieTitle) dlnaShareMovieTitle.textContent = `${displayTitle}${yearLabel}`;
    const resumeSec = Math.floor(resumePosition(movie.progress));
    if (dlnaShareMovieBadge) {
      if (isMovieCleaned(movie)) {
        dlnaShareMovieBadge.textContent = "Cleaned";
        dlnaShareMovieBadge.hidden = false;
      } else if (resumeSec > 0) {
        dlnaShareMovieBadge.textContent = `Saved ${formatDlnaStartTimeInput(resumeSec)}`;
        dlnaShareMovieBadge.hidden = false;
      } else {
        dlnaShareMovieBadge.hidden = true;
      }
    }

    renderDlnaShareTargets(settings);
    if (dlnaShareCustomIpInput) dlnaShareCustomIpInput.value = "";
    if (dlnaShareCustomLabelInput) dlnaShareCustomLabelInput.value = "";
    if (dlnaShareRememberIpCheck) dlnaShareRememberIpCheck.checked = true;
    if (dlnaShareIpError) dlnaShareIpError.textContent = "";

    dlnaShareResolutionSelect.value = String(settings.maxResolution ?? 0);
    setDlnaMaxBitrateSlider(
      settings.maxBitrateMbps ?? 0,
      dlnaShareBitrateSlider,
      dlnaShareBitrateValue,
      dlnaShareBitrateHint,
    );

    if (dlnaShareResumeOption) dlnaShareResumeOption.hidden = resumeSec <= 0;
    if (dlnaShareResumeLabel && resumeSec > 0) {
      dlnaShareResumeLabel.textContent = `Resume at ${formatDlnaStartTimeInput(resumeSec)}`;
    }
    let startMode = "beginning";
    if (settings.startAtSeconds > 0) {
      startMode = "custom";
    } else if (resumeSec > 0 && settings.resumeFromProgress) {
      startMode = "resume";
    }
    for (const radio of dlnaShareForm.querySelectorAll('input[name="dlnaShareStartMode"]')) {
      radio.checked = radio.value === startMode;
    }
    if (dlnaShareStartTimeInput) {
      dlnaShareStartTimeInput.value = settings.startAtSeconds > 0 ? formatDlnaStartTimeInput(settings.startAtSeconds) : "";
      dlnaShareStartTimeInput.setCustomValidity("");
    }
    if (dlnaShareNameInput) {
      dlnaShareNameInput.value = settings.name || dlnaName;
      dlnaShareNameInput.setCustomValidity("");
    }
    if (dlnaShareIdleTimeoutSelect) {
      const val = String(settings.idleTimeoutMinutes);
      dlnaShareIdleTimeoutSelect.value = ["0", "15", "30", "60", "120"].includes(val) ? val : "30";
    }
    if (dlnaShareSaveDefaultsCheck) dlnaShareSaveDefaultsCheck.checked = false;

    syncDlnaShareCustomPanels();
    dlnaShareDialog.showModal();
  } catch (err) {
    showToast(err?.message || "Could not open TV Sharing options", "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

if (dlnaShareDialog && dlnaShareForm) {
  dlnaShareCancelBtn?.addEventListener("click", () => {
    pendingShareMovie = null;
    dlnaShareDialog.close();
  });
  dlnaShareDialog.addEventListener("close", () => {
    pendingShareMovie = null;
  });
  dlnaShareBitrateSlider?.addEventListener("input", () => {
    renderDlnaMaxBitrateReadout(
      dlnaBitrateSliderToMbps(dlnaShareBitrateSlider.value),
      dlnaShareBitrateValue,
      dlnaShareBitrateHint,
    );
  });
  dlnaShareTargetList?.addEventListener("change", syncDlnaShareCustomPanels);
  dlnaShareForm.addEventListener("change", (e) => {
    if (e.target?.name === "dlnaShareStartMode") syncDlnaShareCustomPanels();
  });
  dlnaShareCustomIpInput?.addEventListener("input", () => {
    if (dlnaShareIpError) dlnaShareIpError.textContent = "";
  });
  dlnaShareStartTimeInput?.addEventListener("input", () => dlnaShareStartTimeInput.setCustomValidity(""));
  dlnaShareNameInput?.addEventListener("input", () => dlnaShareNameInput.setCustomValidity(""));

  dlnaShareForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const movie = pendingShareMovie;
    if (!movie || isLocalMovie(movie) || typeof lumex.setDlnaRunning !== "function") return;

    const name = dlnaShareNameInput ? dlnaShareNameInput.value.trim() : dlnaSettings.name;
    if (!name || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(name)) {
      dlnaShareNameInput?.setCustomValidity("Enter a name without control characters.");
      dlnaShareNameInput?.reportValidity();
      return;
    }

    const startMode = getSelectedRadioValue(dlnaShareForm, "dlnaShareStartMode", "beginning");
    let startAtSeconds = 0;
    if (startMode === "resume") {
      startAtSeconds = Math.floor(resumeStart(movie.progress));
    } else if (startMode === "custom") {
      const parsedStart = parseDlnaStartTimeInput(dlnaShareStartTimeInput?.value ?? "");
      if (parsedStart === null) {
        dlnaShareStartTimeInput?.setCustomValidity("Enter seconds (e.g. 90) or HH:MM:SS (e.g. 01:23:45).");
        dlnaShareStartTimeInput?.reportValidity();
        return;
      }
      startAtSeconds = parsedStart;
    }

    const targetChoice = getSelectedRadioValue(dlnaShareTargetList, "dlnaShareTarget", "any-remembered");
    let targetIp;
    let requireApproval = true;
    let rememberCustomIp = false;
    let customLabel = "";
    if (targetChoice === "custom-ip") {
      const ip = dlnaShareCustomIpInput ? dlnaShareCustomIpInput.value.trim() : "";
      customLabel = dlnaShareCustomLabelInput ? dlnaShareCustomLabelInput.value.trim() : "";
      if (!isPrivateIpv4(ip)) {
        if (dlnaShareIpError) {
          dlnaShareIpError.textContent = "Enter a private IPv4 address (10.x.x.x, 172.16-31.x.x, or 192.168.x.x).";
        }
        dlnaShareCustomIpInput?.focus();
        return;
      }
      targetIp = ip;
      rememberCustomIp = Boolean(dlnaShareRememberIpCheck?.checked);
    } else if (targetChoice.startsWith("ip:")) {
      targetIp = targetChoice.slice(3);
    } else if (targetChoice === "any-wifi") {
      requireApproval = false;
    }

    const maxBitrateMbps = dlnaShareBitrateSlider ? dlnaBitrateSliderToMbps(dlnaShareBitrateSlider.value) : 0;
    const idleTimeoutMinutes = dlnaShareIdleTimeoutSelect ? Number(dlnaShareIdleTimeoutSelect.value) : 30;
    const displayTitle = movie._parsed?.title || movie.name || movie.path;

    if (dlnaShareSubmitBtn) dlnaShareSubmitBtn.disabled = true;
    try {
      if (rememberCustomIp && targetIp && typeof lumex.respondDlnaDevice === "function") {
        await lumex.respondDlnaDevice(targetIp, "remember", customLabel || undefined);
      }
      if (dlnaShareSaveDefaultsCheck?.checked && typeof lumex.updateDlnaSettings === "function") {
        dlnaSettings = normalizeDlnaSettings(await lumex.updateDlnaSettings({
          name,
          maxBitrateMbps,
          maxResolution: Number(dlnaShareResolutionSelect.value),
          idleTimeoutMinutes,
          requireApproval,
          startAtSeconds,
        }));
      }
      if (dlnaState.status === "running" || dlnaState.status === "starting") {
        await lumex.setDlnaRunning(false);
        await waitForDlnaStopped();
      }
      await lumex.setDlnaRunning(true, {
        name,
        singleMoviePath: movie.path,
        singleMovieTitle: displayTitle,
        idleTimeoutMinutes,
        requireApproval,
        maxBitrateMbps,
        maxResolution: Number(dlnaShareResolutionSelect.value),
        startAtSeconds,
        ...(targetIp ? { targetIp } : {}),
      });
      if (typeof lumex.getDlnaState === "function") {
        renderDlnaState(await lumex.getDlnaState());
      }
      dlnaShareDialog.close();
    } catch (err) {
      showToast(err?.message || "Could not share movie to TV", "err");
    } finally {
      if (dlnaShareSubmitBtn) dlnaShareSubmitBtn.disabled = false;
    }
  });
}

if (settingsDialog) {
  // Sections are driven by markup: each nav tab's data-settings-tab matches a pane's
  // data-settings-pane, so adding a section needs no JS changes.
  const settingsTabs = Array.from(settingsDialog.querySelectorAll("[data-settings-tab]"));
  const settingsPanes = Array.from(settingsDialog.querySelectorAll("[data-settings-pane]"));
  let settingsActivePane = settingsTabs[0]?.dataset.settingsTab || "";
  const showSettingsPane = (name, { focusTab = false, animate = true } = {}) => {
    if (!settingsPanes.some((pane) => pane.dataset.settingsPane === name)) return;
    for (const tab of settingsTabs) {
      const selected = tab.dataset.settingsTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focusTab) tab.focus();
      // At narrow widths the nav is a horizontal strip; keep the selected tab visible.
      if (selected) tab.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
    for (const pane of settingsPanes) {
      const active = pane.dataset.settingsPane === name;
      const appearing = active && pane.hidden;
      pane.hidden = !active;
      if (appearing && animate) {
        pane.classList.remove("is-entering");
        void pane.offsetWidth;
        pane.classList.add("is-entering");
      }
    }
    if (name !== settingsActivePane) {
      const content = $("settingsContent");
      if (content) content.scrollTop = 0;
    }
    settingsActivePane = name;
  };
  for (const pane of settingsPanes) {
    pane.addEventListener("animationend", () => pane.classList.remove("is-entering"));
  }
  for (const tab of settingsTabs) {
    tab.addEventListener("click", () => showSettingsPane(tab.dataset.settingsTab));
  }
  $("settingsNav")?.addEventListener("keydown", (event) => {
    const index = settingsTabs.indexOf(document.activeElement);
    if (index < 0) return;
    let next = -1;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % settingsTabs.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = (index - 1 + settingsTabs.length) % settingsTabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = settingsTabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    showSettingsPane(settingsTabs[next].dataset.settingsTab, { focusTab: true });
  });
  // Clicking the backdrop closes Settings. The press must also start on the
  // backdrop, so dragging a slider or selecting text and releasing outside doesn't close it.
  let settingsPressOnBackdrop = false;
  const isSettingsBackdropEvent = (event) => {
    if (event.target !== settingsDialog) return false;
    const r = settingsDialog.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };
  settingsDialog.addEventListener("pointerdown", (event) => { settingsPressOnBackdrop = isSettingsBackdropEvent(event); });
  settingsDialog.addEventListener("click", (event) => {
    if (settingsPressOnBackdrop && isSettingsBackdropEvent(event)) settingsDialog.close();
    settingsPressOnBackdrop = false;
  });

  const textFields = [];
  /** Shows the saved values: when Settings opens, and again after a change that could not be saved. */
  async function loadSettingsForm() {
    const settings = await loadDlnaSettings();
    dlnaNameInput.value = settings.name;
    dlnaNameInput.setCustomValidity("");
    if (dlnaRequireApprovalCheck) dlnaRequireApprovalCheck.checked = settings.requireApproval !== false;
    if (dlnaCleanedOnlyCheck) dlnaCleanedOnlyCheck.checked = Boolean(settings.cleanedOnly);
    if (dlnaDeepCleanedOnlyCheck) dlnaDeepCleanedOnlyCheck.checked = Boolean(settings.deepCleanedOnly);
    if (dlnaSelectedOnlyCheck) dlnaSelectedOnlyCheck.checked = Boolean(settings.selectedOnly);
    draftSelectedPaths = new Set(Array.isArray(settings.selectedPaths) ? settings.selectedPaths : []);
    renderDlnaPickedMoviesList();
    if (dlnaIdleTimeoutSelect) {
      const val = String(settings.idleTimeoutMinutes);
      dlnaIdleTimeoutSelect.value = ["0", "15", "30", "60", "120"].includes(val) ? val : "30";
    }
    dlnaMaxResolutionSelect.value = String(settings.maxResolution ?? 0);
    setDlnaMaxBitrateSlider(settings.maxBitrateMbps ?? 0);
    if (dlnaStartTimeInput) {
      dlnaStartTimeInput.value = formatDlnaStartTimeInput(settings.startAtSeconds);
      dlnaStartTimeInput.setCustomValidity("");
    }
    if (dlnaResumeProgressCheck) {
      dlnaResumeProgressCheck.checked = Boolean(settings.resumeFromProgress);
    }
    if (dlnaBurnSubtitlesCheck) dlnaBurnSubtitlesCheck.checked = settings.burnImageSubtitles !== false;
    if (dlnaAddIpInput) dlnaAddIpInput.value = "";
    if (dlnaAddLabelInput) dlnaAddLabelInput.value = "";
    if (dlnaDeviceError) dlnaDeviceError.textContent = "";
    renderDlnaDeviceLists(settings);
    await refreshDeepCleanQueue();
    $("deepCleanIdleOnlyCheck").checked = getDeepCleanIdleOnly();
    $("movieCopyTempDiskCheck").checked = getMovieCopyTempDisk();
    try { trackLanguages = (await lumex.getTrackLanguages()) ?? trackLanguages; } catch { /* Keep the last known value. */ }
    renderTrackLanguages(removeLanguage);
    try { highQualityVideo = (await lumex.getVideoQuality())?.high !== false; } catch { /* Keep the last known value. */ }
    $("highQualityVideoCheck").checked = highQualityVideo;
    try { savedSubtitleAppearance = (await lumex.getSubtitleAppearance()) ?? defaultSubtitleAppearance; } catch { /* Keep the last value. */ }
    $("subtitleScale").value = String(Math.round(savedSubtitleAppearance.scale * 100));
    $("subtitleColor").value = savedSubtitleAppearance.yellow ? "yellow" : "white";
    $("subtitleBackground").checked = savedSubtitleAppearance.background;
    renderSubtitlePreview();
    $("indexSearchUrlInput").value = getIndexSearchTemplate();
    $("indexSearchUrlInput").setCustomValidity("");
    await window.LumexDiscoverWatchlist?.loadSettingsIntoForm?.();
    for (const field of textFields) field.reset();
  }

  $("settingsBtn").addEventListener("click", async () => {
    await loadSettingsForm();
    // Reopen on the section the user last viewed, without replaying its entry animation.
    showSettingsPane(settingsActivePane, { animate: false });
    settingsDialog.showModal();
    settingsTabs.find((tab) => tab.dataset.settingsTab === settingsActivePane)?.focus();
  });
  for (const id of ["subtitleScale", "subtitleColor", "subtitleBackground"]) {
    $(id).addEventListener("input", renderSubtitlePreview);
  }
  $("settingsCloseBtn").addEventListener("click", () => settingsDialog.close());
  if (dlnaMaxBitrateSlider) {
    dlnaMaxBitrateSlider.addEventListener("input", () => {
      renderDlnaMaxBitrateReadout(dlnaBitrateSliderToMbps(dlnaMaxBitrateSlider.value));
    });
  }
  dlnaCleanedOnlyCheck?.addEventListener("change", updateSharingFiltersSummary);
  dlnaDeepCleanedOnlyCheck?.addEventListener("change", updateSharingFiltersSummary);
  dlnaSelectedOnlyCheck?.addEventListener("change", renderDlnaPickedMoviesList);
  if (dlnaClearPickedBtn) {
    dlnaClearPickedBtn.addEventListener("click", () => {
      draftSelectedPaths.clear();
      renderDlnaPickedMoviesList();
      saveDlnaPatch({ selectedPaths: [] });
    });
  }

  const handleAddDlnaDevice = async () => {
    if (!dlnaAddIpInput || typeof lumex.respondDlnaDevice !== "function") return;
    const ip = dlnaAddIpInput.value.trim();
    const label = dlnaAddLabelInput ? dlnaAddLabelInput.value.trim() : "";
    if (dlnaDeviceError) dlnaDeviceError.textContent = "";
    if (!isPrivateIpv4(ip)) {
      if (dlnaDeviceError) {
        dlnaDeviceError.textContent = "Enter a private IPv4 address (10.x.x.x, 172.16-31.x.x, or 192.168.x.x).";
      }
      dlnaAddIpInput.focus();
      return;
    }
    if (dlnaAddDeviceBtn) dlnaAddDeviceBtn.disabled = true;
    try {
      const nextState = await lumex.respondDlnaDevice(ip, "remember", label || undefined);
      renderDlnaState(nextState);
      await loadDlnaSettings();
      renderDlnaDeviceLists(dlnaSettings);
      dlnaAddIpInput.value = "";
      if (dlnaAddLabelInput) dlnaAddLabelInput.value = "";
      showToast(`Added ${ip}`, "ok");
    } catch (err) {
      if (dlnaDeviceError) dlnaDeviceError.textContent = err?.message || "Could not add device.";
    } finally {
      if (dlnaAddDeviceBtn) dlnaAddDeviceBtn.disabled = false;
    }
  };
  if (dlnaAddDeviceBtn) dlnaAddDeviceBtn.addEventListener("click", handleAddDlnaDevice);
  if (dlnaAddIpInput) {
    dlnaAddIpInput.addEventListener("input", () => {
      if (dlnaDeviceError) dlnaDeviceError.textContent = "";
    });
    dlnaAddIpInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleAddDlnaDevice();
      }
    });
  }
  if (dlnaAddLabelInput) {
    dlnaAddLabelInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        handleAddDlnaDevice();
      }
    });
  }

  // Switches, menus and sliders save as they change. Text fields wait for their own Save button.
  const checked = (result, message) => { if (!result?.ok) throw new Error(result?.error || message); };
  const saveOnChange = (control, save) => control?.addEventListener("change", () => saveSetting(() => save(control)));
  const dlnaSwitch = (control, key) => saveOnChange(control, () => updateDlna({ [key]: control.checked }));
  dlnaSwitch(dlnaRequireApprovalCheck, "requireApproval");
  dlnaSwitch(dlnaCleanedOnlyCheck, "cleanedOnly");
  dlnaSwitch(dlnaDeepCleanedOnlyCheck, "deepCleanedOnly");
  dlnaSwitch(dlnaSelectedOnlyCheck, "selectedOnly");
  dlnaSwitch(dlnaResumeProgressCheck, "resumeFromProgress");
  dlnaSwitch(dlnaBurnSubtitlesCheck, "burnImageSubtitles");
  saveOnChange(dlnaIdleTimeoutSelect, (select) => updateDlna({ idleTimeoutMinutes: Number(select.value) }));
  // One limit at a time: the menu bar panel can change the other while Settings is open.
  saveOnChange(dlnaMaxResolutionSelect, (select) => updateDlna({ maxResolution: Number(select.value) }));
  saveOnChange(dlnaMaxBitrateSlider, (slider) => updateDlna({ maxBitrateMbps: dlnaBitrateSliderToMbps(slider.value) }));
  saveOnChange($("deepCleanIdleOnlyCheck"), async ({ checked: idleOnly }) => {
    checked(await lumex.setDeepCleanIdleOnly(idleOnly), "Could not save the Deep Clean setting");
    setDeepCleanIdleOnly(idleOnly);
  });
  saveOnChange($("movieCopyTempDiskCheck"), async ({ checked: tempDisk }) => {
    checked(await lumex.setMovieCopyTempDisk(tempDisk), "Could not save the smaller copies setting");
    setMovieCopyTempDisk(tempDisk);
  });
  // Arrow keys and typing change a closed menu at once on Windows, so adding takes its own button.
  for (const { type, select, add } of languageControls) {
    select?.addEventListener("change", () => { add.disabled = !select.value; });
    add?.addEventListener("click", () => {
      const code = select.value;
      if (code) void changeLanguages(type, (kept) => [...kept, code]).then(() => select.focus());
    });
  }
  saveOnChange($("highQualityVideoCheck"), async ({ checked: high }) => {
    checked(await lumex.setVideoQuality(high), "Could not save the video quality setting");
    highQualityVideo = high;
  });
  for (const id of ["subtitleScale", "subtitleColor", "subtitleBackground"]) {
    saveOnChange($(id), async () => {
      const appearance = readSubtitleForm();
      checked(await lumex.setSubtitleAppearance(appearance), "Could not save subtitle appearance");
      savedSubtitleAppearance = appearance;
    });
  }
  saveOnChange($("discoverEnabledCheck"), () => window.LumexDiscoverWatchlist?.saveSettingsFromForm?.());

  textFields.push(
    // `check` returns the value to save, or { error } to show at the field.
    textField(dlnaNameInput, (text) => !text || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(text)
      ? { error: "Enter a name without control characters." } : { value: text }, async (name) => {
      await updateDlna({ name });
      localStorage.setItem(dlnaNameKey, name);
      dlnaName = name;
    }),
    textField(dlnaStartTimeInput, (text) => {
      const value = parseDlnaStartTimeInput(text);
      return value === null ? { error: "Enter seconds (e.g. 90) or HH:MM:SS (e.g. 01:23:45)." } : { value };
    }, (startAtSeconds) => updateDlna({ startAtSeconds })),
    textField($("indexSearchUrlInput"), (text) => text && !isValidIndexTemplate(text)
      ? { error: "Enter an http(s) address, e.g. https://example.com/search?q={query}" } : { value: text }, (url) => {
      try {
        if (url) localStorage.setItem(indexSearchUrlKey, url);
        else localStorage.removeItem(indexSearchUrlKey);
      } catch { throw new Error("Could not save the index search URL"); }
      renderMovies();
    }),
  );

  /** A text field with its own Save button, which is only live while the text differs from what is saved. */
  function textField(input, check, save) {
    const saveBtn = settingsDialog.querySelector(`[data-save-field="${input.id}"]`);
    let saved = input.value;
    const reset = () => { saved = input.value; saveBtn.disabled = true; };
    const submit = async () => {
      const { value, error } = check(input.value.trim());
      input.setCustomValidity(error || "");
      if (error) { input.reportValidity(); return; }
      const text = input.value;
      if (!await saveSetting(() => save(value), { reload: false })) return;
      saved = text;
      saveBtn.disabled = input.value === saved;
      showToast("Saved", "ok");
    };
    input.addEventListener("input", () => {
      input.setCustomValidity("");
      saveBtn.disabled = input.value === saved;
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || saveBtn.disabled) return;
      event.preventDefault();
      void submit();
    });
    saveBtn.addEventListener("click", () => void submit());
    return { reset };
  }

  /** `change` gets the list as it is when its turn comes, so quick clicks add up. */
  function changeLanguages(type, change) {
    return saveSetting(async () => {
      const next = [...new Set(change(trackLanguages[type]))];
      checked(await lumex.setTrackLanguages({ [type]: next }), "Could not save the languages to keep");
      trackLanguages = { ...trackLanguages, [type]: next };
      renderTrackLanguages(removeLanguage);
    });
  }

  function removeLanguage(type, code) {
    // The chip goes away, so keyboard focus moves to the menu beside it.
    void changeLanguages(type, (kept) => kept.filter((other) => other !== code))
      .then(() => languageControls.find((control) => control.type === type).select.focus());
  }

  async function updateDlna(patch) {
    dlnaSettings = typeof lumex.updateDlnaSettings === "function"
      ? normalizeDlnaSettings(await lumex.updateDlnaSettings(patch)) : { ...dlnaSettings, ...patch };
  }

  // One at a time and in order, so two quick changes cannot overtake each other.
  let saving = Promise.resolve();
  /** Resolves to whether it was saved. After a failure the form goes back to the saved values. */
  function saveSetting(save, { reload = true } = {}) {
    const result = saving.then(async () => {
      try { await save(); return true; } catch (err) {
        showToast(err?.message || "Could not save this setting", "err");
        if (reload) await loadSettingsForm().catch(() => {});
        return false;
      }
    });
    saving = result;
    return result;
  }
  saveDlnaPatch = (patch) => void saveSetting(() => updateDlna(patch));

  $("settingsForm").addEventListener("submit", (event) => event.preventDefault());
}

if (sharingToggleBtn && lumex.getDlnaState) {
  loadDlnaSettings().catch(() => {});
  lumex.onDlnaState((state) => {
    const wasStatus = prevDlnaStatus;
    const wasStopReason = prevDlnaStopReason;
    const wasError = prevDlnaError;
    prevDlnaStatus = state.status;
    prevDlnaStopReason = state.stopReason || null;
    prevDlnaError = state.error || null;

    renderDlnaState(state);

    if (state.error && state.error !== wasError) {
      showToast(state.error, "err");
    } else if (state.status === "running" && wasStatus !== "running") {
      showToast(`Select ${state.name} on your TV`, "ok");
    } else if (state.status === "stopped" && (wasStatus !== "stopped" || state.stopReason !== wasStopReason)) {
      if (state.stopReason === "idle") {
        showToast("TV Sharing stopped automatically after being idle.", "ok");
      } else if (state.stopReason === "network-changed") {
        showToast("TV Sharing stopped because your network changed.", "ok");
      }
    }
  });
  lumex.getDlnaState().then((state) => {
    prevDlnaStatus = state.status;
    prevDlnaStopReason = state.stopReason || null;
    prevDlnaError = state.error || null;
    renderDlnaState(state);
  }).catch(() => {});
  sharingToggleBtn.addEventListener("click", async () => {
    if (!isTvAppEnabled()) return;
    const stopping = webShareRunning;
    const stopAnimation = stopping ? new Promise((resolve) => setTimeout(resolve, 500)) : null;
    if (stopping) {
      showingSharingStop = true;
      webShareTransition = "stopping";
    } else {
      webShareTransition = "starting";
    }
    renderDlnaState();
    try {
      if (typeof lumex.setWebShareRunning !== "function") {
        throw new Error("TV app & remote sharing is unavailable");
      }
      const nextWeb = await lumex.setWebShareRunning(!stopping);
      if (nextWeb && typeof nextWeb.running === "boolean") {
        webShareRunning = nextWeb.running;
        webShareUrl = nextWeb.running && Array.isArray(nextWeb.urls) && nextWeb.urls[0] ? nextWeb.urls[0] : "";
      }
    } catch (err) {
      showToast(err?.message || "Could not change TV app sharing state", "err");
    } finally {
      if (stopAnimation) await stopAnimation;
      showingSharingStop = false;
      webShareTransition = null;
      renderDlnaState();
    }
  });
  sharingDlnaToggleBtn?.addEventListener("click", async () => {
    const stopping = dlnaState.status === "running" || dlnaState.status === "starting";
    dlnaTransition = stopping ? "stopping" : "starting";
    renderDlnaState();
    try {
      if (stopping) {
        await lumex.setDlnaRunning(false);
      } else {
        await startDlnaWithSettings();
      }
      dlnaTransition = null;
      renderDlnaState(await lumex.getDlnaState());
    } catch (err) {
      dlnaTransition = null;
      renderDlnaState();
      showToast(err?.message || "Could not change TV (DLNA) state", "err");
    }
  });
}

// Web Sharing pairing card and address (Sharing page): state comes from the main process via
// lumex:web-share-state. Paired devices are listed by sharing-page.js next to live activity.
{
  const wsCard = $("webShareCard");
  if (wsCard && typeof lumex.getWebShareState === "function") {
    const wsError = $("webShareError");
    const wsOffHint = $("webShareOffHint");
    const wsDetails = $("webShareDetails");
    const wsUrls = $("webShareUrls");
    const wsLanRow = $("webShareLanRow");
    const wsLanUrl = $("webShareLanUrl");
    const wsCode = $("webShareCode");
    const wsCodeHint = $("webShareCodeHint");
    const wsExpiry = $("webShareCodeExpiry");
    const wsNewCode = $("webShareNewCodeBtn");
    const wsCopy = $("webShareCopyBtn");
    const wsQr = $("webShareQr");
    let wsQrPath = "";
    // One-scan pairing: the host draws the QR (pairingQr) for pairingLink, which carries the code in
    // its #fragment and pairs the phone as a Remote. Drawn with createElementNS and setAttribute only.
    const renderQr = (qr) => {
      const path = qr && typeof qr.path === "string" && Number(qr.size) > 0 ? qr.path : "";
      wsQr.hidden = !path;
      if (path === wsQrPath) return;
      wsQrPath = path;
      if (!path) {
        wsQr.replaceChildren();
        return;
      }
      const ns = "http://www.w3.org/2000/svg";
      const size = String(Number(qr.size));
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
      svg.setAttribute("shape-rendering", "crispEdges");
      svg.setAttribute("role", "img");
      svg.setAttribute("aria-label", "QR code: scan with your phone to pair it as a remote");
      const bg = document.createElementNS(ns, "rect");
      bg.setAttribute("width", size);
      bg.setAttribute("height", size);
      bg.setAttribute("fill", "#fff");
      const dots = document.createElementNS(ns, "path");
      dots.setAttribute("d", path);
      dots.setAttribute("fill", "#000");
      svg.append(bg, dots);
      wsQr.replaceChildren(svg);
    };
    let wsState = null;
    let wsTimer = null;
    let copyResetTimer = null;

    const wsTick = () => {
      const exp = wsState?.running && wsState.pairingCode && wsState.pairingCodeExpiresAt
        ? Date.parse(wsState.pairingCodeExpiresAt)
        : NaN;
      if (!Number.isFinite(exp)) {
        wsExpiry.textContent = "";
        return;
      }
      const left = Math.max(0, Math.round((exp - Date.now()) / 1000));
      wsExpiry.textContent = left > 0
        ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}.`
        : "Expired. Press New code.";
    };
    const wsRender = (state) => {
      wsState = state;
      const running = !!state.running;
      webShareRunning = running;
      webShareUrl = running && Array.isArray(state.urls) && state.urls[0] ? state.urls[0] : "";
      renderDlnaState();
      wsCard.classList.toggle("is-running", running);
      wsError.textContent = state.error || "";
      wsOffHint.hidden = running;
      wsDetails.hidden = !running;
      const display = webShareUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
      wsUrls.textContent = running ? display || `Port ${state.port ?? ""}`.trim() : "Off";
      wsUrls.title = (state.urls || []).join("\n");
      // The raw LAN IP (for typing on a TV) when the primary link is a name (lumex.local).
      const lanUrl = running && Array.isArray(state.urls)
        ? state.urls.find((u) => u !== webShareUrl && /^http:\/\/\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\/$/.test(u)) || ""
        : "";
      wsLanUrl.textContent = lanUrl.replace(/^http:\/\//, "").replace(/\/$/, "");
      wsLanUrl.title = lanUrl;
      wsLanRow.hidden = !lanUrl;
      wsCopy.disabled = !webShareUrl;
      const hasCode = Boolean(state.pairingCode);
      wsCode.textContent = hasCode ? state.pairingCode.replace(/^(\d{3})(\d{3})$/, "$1 $2") : "––– –––";
      wsCode.classList.toggle("is-empty", !hasCode);
      renderQr(running && hasCode ? state.pairingQr : null);
      wsCodeHint.textContent = hasCode
        ? (state.pairingQr
          ? "Scan with your phone to use it as a remote, or open the link on any device and enter the code."
          : "Open the link on your device and enter the code.")
        : "Get a one-time code, then enter it on the device.";
      wsNewCode.textContent = hasCode ? "New code" : "Get code";
      wsTick();
      if (running && !wsTimer) wsTimer = setInterval(wsTick, 1000);
      if (!running && wsTimer) {
        clearInterval(wsTimer);
        wsTimer = null;
      }
    };

    wsCopy.addEventListener("click", async () => {
      if (!webShareUrl) return;
      try {
        await navigator.clipboard.writeText(webShareUrl);
        wsCopy.textContent = "Copied";
        clearTimeout(copyResetTimer);
        copyResetTimer = setTimeout(() => { wsCopy.textContent = "Copy link"; }, 1400);
      } catch {
        showToast("Could not copy address", "err");
      }
    });
    wsNewCode.addEventListener("click", async () => {
      if (!isTvAppEnabled()) return;
      wsNewCode.disabled = true;
      try {
        wsRender(await lumex.newWebSharePairingCode());
      } catch (err) {
        showToast(err?.message || "Could not create a new code", "err");
      } finally {
        wsNewCode.disabled = false;
      }
    });
    const syncTvAppCard = () => {
      const enabled = isTvAppEnabled();
      wsCard.hidden = !enabled;
      if (!enabled) {
        if (wsTimer) {
          clearInterval(wsTimer);
          wsTimer = null;
        }
        webShareRunning = false;
        webShareUrl = "";
        renderDlnaState();
      }
    };
    syncTvAppCard();
    lumex.onWebShareState((state) => {
      if (!isTvAppEnabled()) return;
      wsRender(state);
    });
    if (isTvAppEnabled()) {
      lumex.getWebShareState().then(wsRender).catch(() => {});
    }
    window.LumexLabs?.onChange?.((_features, _state, changed) => {
      syncTvAppCard();
      if (Array.isArray(changed) && changed.some((k) => TV_APP_LAB_KEYS.includes(k)) && isTvAppEnabled()) {
        lumex.getWebShareState().then(wsRender).catch(() => {});
      }
    });
  }
}

return { shareMovieToTv };
}

window.LumexTvSettings = { init: initTvSettings };
})();
