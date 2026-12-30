/**
 * Add Movie drawer: Direct URL copies (with the URL chip), the local library, local uploads with
 * their file queue, and cloud-to-cloud imports (cloud-import.js), plus the drawer's mode menu and
 * Transfer options. Extracted from app.js; app.js calls `window.LumexAddMovie.init(host)` where
 * the drawer functions used to be, which also registers the drawer's listeners. Library state is
 * read through `host` getters.
 */
(() => {
"use strict";

function initAddMovie(host) {
const {
  $, lumex, ICONS, VIDEO_EXT_RE, customSelect, folderPickers,
  basenameFromPath, escapeHtml, humanSize, showToast,
  acceptFolderResult, closeCustomSelect, closeMoviePage, loadLibrary, pollJobs, wireCustomSelect,
  APP_FOLDER_INPUT, ALL_FOLDER_PICKER_IDS, renderDestPickers, selectedAddFolderId, setNewFolderMode, wireDestPicker,
} = host;

let pendingUrl = "";
let addMode = "url";
let queuedUploadPaths = [];
let preferRemoteHostUrl = true;

function summarizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    const segs = u.pathname.split("/").filter(Boolean);
    let tail = "";
    let detectedFile = "";
    if (segs.length) {
      let last = segs[segs.length - 1];
      try { last = decodeURIComponent(last); } catch {}
      tail = segs.length > 1 ? `/…/${last}` : `/${last}`;
      if (VIDEO_EXT_RE.test(last)) {
        detectedFile = last;
      }
    }
    const meta = u.search
      ? (rawUrl.length > 100 ? `signed · ${rawUrl.length} chars` : "query hidden")
      : (rawUrl.length > 70 ? `${rawUrl.length} chars` : "");
    return { host, tail, meta, detectedFile, label: `${host}${tail}` };
  } catch {
    return null;
  }
}

function setUrlChip(rawUrl) {
  const clean = (rawUrl || "").trim();
  const info = summarizeUrl(clean);
  if (!info || !/^https?:\/\//i.test(clean)) return false;

  pendingUrl = clean;
  $("urlInput").value = clean;
  $("urlChipHost").textContent = info.host;
  $("urlChipPath").textContent = info.tail || "/";
  $("urlChipMeta").textContent = info.meta;
  $("urlChipMeta").style.display = info.meta ? "" : "none";
  $("urlChipTitle").title = `${info.host}${info.tail || "/"} (${clean.length} characters)`;
  $("urlFieldBox").classList.add("has-chip");
  $("nameInput").placeholder = info.detectedFile ? `Auto: ${info.detectedFile}` : "Auto-detect from URL";
  return true;
}

function clearUrlChip(focusInput = true) {
  pendingUrl = "";
  $("urlInput").value = "";
  $("urlFieldBox").classList.remove("has-chip");
  $("nameInput").placeholder = "Auto-detect from URL";
  if (focusInput) $("urlInput").focus();
}

function revealRawUrl() {
  $("urlFieldBox").classList.remove("has-chip");
  $("urlInput").value = pendingUrl;
  $("urlInput").focus();
  $("urlInput").select();
}

function getActiveUrl() {
  return ($("urlFieldBox").classList.contains("has-chip") ? pendingUrl : $("urlInput").value).trim();
}

function syncAddModeDropdown() {
  const menu = $("addModeMenu");
  const triggerText = $("addModeTriggerText");
  const triggerIcon = $("addModeTriggerIcon");
  if (!menu || !triggerText || !triggerIcon) return;
  const options = [...menu.querySelectorAll('[role="option"]')];
  for (const opt of options) {
    const active = opt.dataset?.value === addMode;
    opt.setAttribute("aria-selected", String(active));
    if (active) {
      const titleEl = opt.querySelector?.(".custom-select-option-title");
      const iconEl = opt.querySelector?.(".custom-select-option-icon");
      if (titleEl) triggerText.textContent = titleEl.textContent;
      if (iconEl) triggerIcon.innerHTML = iconEl.innerHTML;
    }
  }
}

function syncCloudRemoteDropdown() {
  const select = $("cloudImportRemote");
  const trigger = $("cloudImportRemoteTrigger");
  const triggerText = $("cloudImportRemoteTriggerText");
  const menu = $("cloudImportRemoteMenu");
  if (!select || !trigger || !triggerText || !menu) return;
  const options = Array.from(select.options || []);
  const selected = options.find((opt) => opt.value === select.value) || options[0];
  triggerText.textContent = selected ? selected.textContent : "Select remote";
  const hasChoices = options.some((opt) => opt.value);
  trigger.disabled = Boolean(select.disabled || !hasChoices);
  if (typeof menu.replaceChildren !== "function") return;
  menu.replaceChildren();
  for (const opt of options) {
    if (!opt.value) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "custom-select-option";
    btn.setAttribute("role", "option");
    btn.dataset.value = opt.value;
    btn.setAttribute("aria-selected", String(opt.value === select.value));
    const title = document.createElement("span");
    title.className = "custom-select-option-title";
    title.textContent = opt.textContent;
    btn.appendChild(title);
    btn.insertAdjacentHTML("beforeend", '<svg class="custom-select-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>');
    menu.appendChild(btn);
  }
}

/* Animated Transfer options disclosure */
function setAddOptionsOpen(toggleId, panelId, open) {
  const toggle = $(toggleId);
  const panel = $(panelId);
  if (!toggle || !panel) return;
  if (!open && folderPickers.activeNewFolderPicker && panel.contains(document.activeElement)) {
    setNewFolderMode(folderPickers.activeNewFolderPicker, false, false);
    toggle.focus({ preventScroll: true });
  }
  toggle.setAttribute("aria-expanded", String(open));
  panel.classList.toggle("is-open", open);
  panel.inert = !open;
  if (panel._revealOnOpen) panel.removeEventListener("transitionend", panel._revealOnOpen);
  panel._revealOnOpen = null;
  if (open && typeof panel.scrollIntoView === "function") {
    const reveal = () => {
      if (panel.classList.contains("is-open")) panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
    };
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      reveal();
    } else {
      panel._revealOnOpen = (e) => {
        if (e.target !== panel || e.propertyName !== "grid-template-rows") return;
        panel.removeEventListener("transitionend", panel._revealOnOpen);
        panel._revealOnOpen = null;
        reveal();
      };
      panel.addEventListener("transitionend", panel._revealOnOpen);
    }
  }
}

function wireAddOptions(toggleId, panelId) {
  $(toggleId)?.addEventListener("click", () => {
    setAddOptionsOpen(toggleId, panelId, $(toggleId).getAttribute("aria-expanded") !== "true");
  });
}

function setAddMode(mode) {
  addMode = ["url", "local", "upload", "cloud"].includes(mode) ? mode : "url";
  closeCustomSelect(false);
  if (folderPickers.activeNewFolderPicker) setNewFolderMode(folderPickers.activeNewFolderPicker, false, false);
  for (const [key, suffix] of [["url", "Url"], ["local", "Local"], ["upload", "Upload"], ["cloud", "Cloud"]]) {
    const active = key === addMode;
    $(`addPane${suffix}`).hidden = !active;
  }
  $("addModeSelect").value = addMode;
  syncAddModeDropdown();
  $("startCopyBtn").hidden = addMode !== "url";
  $("startUploadBtn").hidden = addMode !== "upload";
  $("startCloudImportBtn").hidden = addMode !== "cloud";
  if (addMode === "cloud" && !cloudImportRemotesLoaded()) {
    void loadCloudImportRemotes();
  }
}

const { loadCloudImportRemotes, scanCloudImportRemote, startCloudImport, remotesLoaded: cloudImportRemotesLoaded } = window.LumexCloudImport.init({
  $,
  lumex,
  syncCloudRemoteDropdown,
  humanSize,
  showToast,
  selectedAddFolderId,
  selectedMovieCopies,
  getRemoteName: () => host.remoteName,
  setAddMovieDialog,
  pollJobs,
});

function syncRemoteHostOption() {
  const row = $("urlRemoteHostRow");
  const check = $("urlRemoteHostCheck");
  const label = $("urlRemoteHostLabel");
  if (!row || !check || !label) return;
  const state = host.remoteHostState;
  if (!state?.enabled) {
    row.hidden = true;
    check.checked = false;
    check.disabled = true;
    return;
  }
  const hostName = state.hostLabel || "remote host";
  const connected = state.status === "connected";
  row.hidden = false;
  check.disabled = !connected;
  check.checked = connected && preferRemoteHostUrl;
  label.textContent = connected ? `Download on ${hostName}` : `Download on ${hostName} (offline)`;
}

function setAddMovieDialog(open) {
  const dialog = $("addMovieDialog");
  if (dialog.open === open) return;
  closeCustomSelect(false);
  if (folderPickers.activeNewFolderPicker) setNewFolderMode(folderPickers.activeNewFolderPicker, false, false);
  if (open) {
    $(APP_FOLDER_INPUT).value = host.activeFolder && Object.hasOwn(host.movieFolders, host.activeFolder) ? host.activeFolder : "";
    renderDestPickers();
    syncRemoteHostOption();
    closeMoviePage();
    dialog.append($("dropOverlay"), $("toast"));
    dialog.showModal();
    const focusTarget = addMode === "url" && !$("urlFieldBox").classList.contains("has-chip")
      ? $("urlInput")
      : $("addModeTrigger");
    focusTarget.focus();
  } else {
    dialog.close();
    dialog.after($("dropOverlay"), $("toast"));
    // The add trigger lives in the re-rendered sidebar nav, so look it up fresh.
    const trigger = $("sidebar").inert ? $("sidebarOpenBtn") : $("toggleAddBtn");
    trigger?.focus({ preventScroll: true });
  }
  $("toggleAddBtn")?.setAttribute("aria-expanded", String(open));
}

async function addLocalMovies(paths) {
  if (!paths || !paths.length) return;
  try {
    const data = await lumex.addLocalMovies({ paths });
    if (!data || !data.ok) throw new Error((data && data.error) || "Could not add local movies");
    const folderId = selectedAddFolderId();
    if (folderId) {
      let failed = 0;
      for (const file of data.files || []) {
        try { acceptFolderResult(await lumex.setFolderMembership(folderId, file.path, true)); }
        catch { failed += 1; }
      }
      if (failed) showToast(`Added, but ${failed} could not be put in “${host.movieFolders[folderId]?.name || "the folder"}”`, "err");
    }
    await loadLibrary(false);
    const count = data.added || 0;
    const updated = data.updated || 0;
    const parts = [`Added ${count} local ${count === 1 ? "movie" : "movies"}`];
    if (updated) parts.push(`${updated} already in library`);
    if (data.skipped) parts.push(`${data.skipped} skipped`);
    showToast(parts.join(" · "), "ok");
  } catch (err) {
    showToast(err.message || "Could not add local movies", "err");
  }
}

async function pickLocalMovies(folder = false) {
  const btn = $(folder ? "pickLocalFolderBtn" : "pickLocalFilesBtn");
  btn.disabled = true;
  try {
    const paths = await (folder ? lumex.pickLocalFolder() : lumex.pickLocalFiles());
    await addLocalMovies(paths);
  } catch (err) {
    showToast(err.message || "Could not open file picker", "err");
  } finally {
    btn.disabled = false;
  }
}

function renderUploadQueue() {
  const queueEl = $("uploadFileQueue");
  const startBtn = $("startUploadBtn");
  const labelEl = $("startUploadBtnLabel");
  const uploadPane = $("addPaneUpload");

  if (!queuedUploadPaths.length) {
    uploadPane?.classList.remove("has-files");
    queueEl.hidden = true;
    queueEl.innerHTML = "";
    startBtn.disabled = true;
    labelEl.textContent = "Encrypt & Upload";
    return;
  }

  uploadPane?.classList.add("has-files");
  queueEl.hidden = false;
  startBtn.disabled = false;
  labelEl.textContent = queuedUploadPaths.length === 1
    ? "Encrypt & Upload"
    : `Upload ${queuedUploadPaths.length} files`;

  const chips = queuedUploadPaths.map((p, idx) => `
    <span class="upload-file-chip" title="${escapeHtml(p)}">
      <span class="upload-file-chip-name">${escapeHtml(basenameFromPath(p))}</span>
      <button class="url-chip-btn" type="button" data-remove-upload-idx="${idx}" title="Remove file" aria-label="Remove file">
        ${ICONS.closeSm}
      </button>
    </span>
  `).join("");

  queueEl.innerHTML = `
    <div class="upload-queue-head">
      <span>${queuedUploadPaths.length} ${queuedUploadPaths.length === 1 ? "file" : "files"} selected</span>
      <button class="link-btn" type="button" data-clear-upload-queue="1">Clear all</button>
    </div>
    <div class="upload-queue-items">${chips}</div>
  `;
}

function addPathsToUploadQueue(paths) {
  if (!Array.isArray(paths) || !paths.length) return 0;
  const existing = new Set(queuedUploadPaths);
  let added = 0;
  for (const p of paths) {
    if (typeof p === "string" && p.trim() && !existing.has(p)) {
      queuedUploadPaths.push(p);
      existing.add(p);
      added++;
    }
  }
  renderUploadQueue();
  return added;
}

async function pickUploadFiles() {
  try {
    const picked = await lumex.pickFilesToUpload();
    if (Array.isArray(picked) && picked.length) {
      addPathsToUploadQueue(picked);
    }
  } catch (err) {
    showToast(err.message || "Could not open file picker", "err");
  }
}

/** The smaller copies ticked in one Add Movie pane ("url", "upload" or "cloud"). */
function selectedMovieCopies(pane) {
  return Array.from(document.querySelectorAll(`[data-copy-checks="${pane}"] input:checked`), (input) => input.value);
}

async function startLocalUpload(paths, dest = "", move = false, deepClean = false, copies = []) {
  if (!paths || !paths.length) {
    showToast("Select at least one video file first", "err");
    return false;
  }
  try {
    const data = await lumex.uploadFiles({ paths, dest, move, deepClean, copies, folderId: selectedAddFolderId() });
    if (!data || !data.ok) {
      throw new Error((data && data.error) || "Failed to start upload");
    }
    const count = (data.jobIds && data.jobIds.length) || paths.length;
    showToast(
      `Queued ${count} ${count === 1 ? "movie" : "movies"} for encrypted upload`,
      "ok"
    );
    pollJobs();
    return true;
  } catch (err) {
    showToast(err.message || "Failed to start upload", "err");
    return false;
  }
}

$("closeAddBtn").addEventListener("click", () => setAddMovieDialog(false));

$("cancelAddBtn").addEventListener("click", () => setAddMovieDialog(false));
$("addMovieDialog").addEventListener("cancel", event => {
  event.preventDefault();
  if (customSelect.openCustomSelect) {
    closeCustomSelect(true);
    return;
  }
  if (folderPickers.activeNewFolderPicker) {
    setNewFolderMode(folderPickers.activeNewFolderPicker, false);
    return;
  }
  setAddMovieDialog(false);
});
$("addModeSelect").addEventListener("change", event => setAddMode(event.target.value));
$("cloudImportRemote").addEventListener("change", () => syncCloudRemoteDropdown());
wireCustomSelect({
  triggerId: "addModeTrigger",
  menuId: "addModeMenu",
  onSelect: (value) => setAddMode(value),
});
wireCustomSelect({
  triggerId: "cloudImportRemoteTrigger",
  menuId: "cloudImportRemoteMenu",
  onSelect: (value) => {
    const select = $("cloudImportRemote");
    if (!select) return;
    select.value = value;
    syncCloudRemoteDropdown();
  },
});

wireAddOptions("transferOptionsToggle", "transferOptions");
wireAddOptions("uploadOptionsToggle", "uploadOptions");
wireAddOptions("cloudImportOptionsToggle", "cloudImportOptions");
ALL_FOLDER_PICKER_IDS.forEach(wireDestPicker);
$("scanCloudRemoteBtn").addEventListener("click", () => { void scanCloudImportRemote(); });
$("cloudImportSubpath").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void scanCloudImportRemote();
  }
});
$("startCloudImportBtn").addEventListener("click", () => { void startCloudImport(); });
$("pickLocalFilesBtn").addEventListener("click", () => pickLocalMovies());
$("pickLocalFolderBtn").addEventListener("click", () => pickLocalMovies(true));
$("pickUploadFilesBtn").addEventListener("click", pickUploadFiles);

$("uploadFileQueue").addEventListener("click", (e) => {
  const removeBtn = e.target.closest("button[data-remove-upload-idx]");
  if (removeBtn) {
    const idx = Number(removeBtn.dataset.removeUploadIdx);
    if (Number.isInteger(idx) && idx >= 0 && idx < queuedUploadPaths.length) {
      queuedUploadPaths.splice(idx, 1);
      renderUploadQueue();
    }
    return;
  }
  if (e.target.closest("button[data-clear-upload-queue]")) {
    queuedUploadPaths = [];
    renderUploadQueue();
  }
});

$("startUploadBtn").addEventListener("click", async () => {
  const dest = $("uploadDestInput").value.trim();
  const move = $("uploadMoveCheck").checked;
  const deepClean = Boolean($("uploadDeepCleanCheck")?.checked);
  const btn = $("startUploadBtn");
  btn.disabled = true;
  try {
    const ok = await startLocalUpload([...queuedUploadPaths], dest, move, deepClean, selectedMovieCopies("upload"));
    if (ok) {
      queuedUploadPaths = [];
      renderUploadQueue();
      setAddMovieDialog(false);
    }
  } finally {
    if (queuedUploadPaths.length) btn.disabled = false;
  }
});

$("urlInput").addEventListener("paste", (e) => {
  const pasted = (e.clipboardData || window.clipboardData)?.getData("text")?.trim() || "";
  if (pasted && /^https?:\/\//i.test(pasted) && (pasted.length > 48 || pasted.includes("?"))) {
    e.preventDefault();
    setUrlChip(pasted);
  }
});

$("urlInput").addEventListener("blur", () => {
  const val = $("urlInput").value.trim();
  if (val && /^https?:\/\//i.test(val) && (val.length > 48 || val.includes("?"))) {
    setUrlChip(val);
  }
});

$("editUrlChipBtn").addEventListener("click", revealRawUrl);
$("clearUrlChipBtn").addEventListener("click", () => clearUrlChip(true));
$("urlRemoteHostCheck")?.addEventListener("change", (e) => {
  preferRemoteHostUrl = Boolean(e.target.checked);
});

$("startCopyBtn").addEventListener("click", async () => {
  const url = getActiveUrl();
  if (!url) {
    showToast("Paste a direct HTTP/HTTPS URL first", "err");
    $("urlInput").focus();
    return;
  }
  const onRemoteHost = Boolean(
    !$("urlRemoteHostRow")?.hidden && !$("urlRemoteHostCheck")?.disabled && $("urlRemoteHostCheck")?.checked,
  );
  const payload = {
    url,
    filename: $("nameInput").value.trim(),
    dest: $("destInput").value.trim(),
    folderId: selectedAddFolderId(),
    cookie: $("cookieInput").value.trim(),
    deepClean: Boolean($("urlDeepCleanCheck")?.checked),
    copies: selectedMovieCopies("url"),
    ...(onRemoteHost ? { onRemoteHost: true } : {}),
  };
  $("cookieInput").value = "";
  try {
    const data = await lumex.copyUrl(payload);
    if (!data || !data.ok) {
      showToast((data && data.error) || "Failed to start transfer", "err");
      return;
    }
    clearUrlChip(false);
    $("nameInput").value = "";
    setAddMovieDialog(false);
    const hostName = host.remoteHostState?.hostLabel || "remote host";
    showToast(onRemoteHost ? `Transfer started on ${hostName}` : "Transfer started in background", "ok");
    pollJobs();
  } catch (err) {
    showToast(err.message || "Failed to start transfer", "err");
  } finally {
    $("cookieInput").value = "";
  }
});

["urlInput", "nameInput", "cookieInput"].forEach((id) => {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("startCopyBtn").click();
  });
});


return {
  /** The drawer's current tab: "url", "local", "upload" or "cloud". */
  get addMode() { return addMode; },
  summarizeUrl,
  setAddMode,
  setAddMovieDialog,
  addLocalMovies,
  addPathsToUploadQueue,
  pickLocalMovies,
  pickUploadFiles,
  renderUploadQueue,
  selectedMovieCopies,
  startLocalUpload,
  syncRemoteHostOption,
};
}

window.LumexAddMovie = { init: initAddMovie };
})();
