/**
 * Add drawer, "Encrypt from cloud" mode: list rclone remotes, scan one for videos, and queue the
 * selected files for cloud-to-cloud encryption. Extracted from app.js, which calls
 * `window.LumexCloudImport.init(host)` and uses the returned functions.
 */
(() => {
"use strict";

function initCloudImport(host) {
const {
  $,
  lumex,
  syncCloudRemoteDropdown,
  humanSize,
  showToast,
  selectedAddFolderId,
  selectedMovieCopies,
  getRemoteName,
  setAddMovieDialog,
  pollJobs,
} = host;

let cloudImportFiles = [];
let cloudImportSelected = new Set();
let cloudImportRemotesLoaded = false;

async function loadCloudImportRemotes() {
  const select = $("cloudImportRemote");
  if (!select || !lumex?.listSourceRemotes) return;
  select.disabled = true;
  select.replaceChildren();
  const loadingOpt = document.createElement("option");
  loadingOpt.value = "";
  loadingOpt.textContent = "Loading remotes…";
  select.appendChild(loadingOpt);
  syncCloudRemoteDropdown();
  try {
    const res = await lumex.listSourceRemotes();
    select.replaceChildren();
    const remotes = res?.ok && Array.isArray(res.remotes) ? res.remotes : [];
    if (!remotes.length) {
      const emptyOpt = document.createElement("option");
      emptyOpt.value = "";
      emptyOpt.textContent = res?.error ? "Could not list remotes" : "No other remotes found";
      select.appendChild(emptyOpt);
      cloudImportRemotesLoaded = false;
      return;
    }
    for (const r of remotes) {
      const opt = document.createElement("option");
      opt.value = r;
      opt.textContent = r;
      select.appendChild(opt);
    }
    cloudImportRemotesLoaded = true;
  } catch {
    select.replaceChildren();
    const errOpt = document.createElement("option");
    errOpt.value = "";
    errOpt.textContent = "Could not list remotes";
    select.appendChild(errOpt);
  } finally {
    select.disabled = false;
    syncCloudRemoteDropdown();
  }
}

function updateCloudImportButton() {
  const btn = $("startCloudImportBtn");
  const label = $("startCloudImportBtnLabel");
  const count = cloudImportSelected.size;
  if (btn) btn.disabled = count === 0;
  if (label) label.textContent = count > 0 ? `Encrypt & Import (${count})` : "Encrypt & Import";
}

function renderCloudImportList(statusMessage = "") {
  const box = $("cloudImportList");
  if (!box) return;
  box.replaceChildren();
  if (statusMessage) {
    box.hidden = false;
    const msg = document.createElement("div");
    msg.style.padding = "8px 10px";
    msg.style.color = "var(--muted)";
    msg.style.fontSize = "12.5px";
    msg.textContent = statusMessage;
    box.appendChild(msg);
    updateCloudImportButton();
    return;
  }
  if (!cloudImportFiles.length) {
    box.hidden = true;
    updateCloudImportButton();
    return;
  }
  box.hidden = false;
  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.justifyContent = "space-between";
  header.style.alignItems = "center";
  header.style.padding = "4px 6px 8px";
  header.style.fontSize = "12px";
  header.style.color = "var(--muted)";
  const summary = document.createElement("span");
  summary.textContent = `${cloudImportFiles.length} video ${cloudImportFiles.length === 1 ? "file" : "files"} found`;
  const actions = document.createElement("span");
  actions.style.display = "flex";
  actions.style.gap = "8px";
  const selectAllBtn = document.createElement("button");
  selectAllBtn.type = "button";
  selectAllBtn.className = "btn";
  selectAllBtn.style.padding = "2px 8px";
  selectAllBtn.style.fontSize = "11.5px";
  selectAllBtn.textContent = cloudImportSelected.size === cloudImportFiles.length ? "Clear selection" : "Select all";
  selectAllBtn.onclick = () => {
    if (cloudImportSelected.size === cloudImportFiles.length) cloudImportSelected.clear();
    else cloudImportFiles.forEach((f) => cloudImportSelected.add(f.path));
    renderCloudImportList();
  };
  actions.appendChild(selectAllBtn);
  header.append(summary, actions);
  box.appendChild(header);

  const listWrap = document.createElement("div");
  listWrap.style.maxHeight = "200px";
  listWrap.style.overflowY = "auto";
  listWrap.style.display = "flex";
  listWrap.style.flexDirection = "column";
  listWrap.style.gap = "4px";
  for (const file of cloudImportFiles) {
    const row = document.createElement("label");
    row.style.display = "flex";
    row.style.alignItems = "center";
    row.style.gap = "8px";
    row.style.padding = "5px 8px";
    row.style.borderRadius = "6px";
    row.style.cursor = "default";
    row.style.fontSize = "12.5px";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = cloudImportSelected.has(file.path);
    cb.onchange = () => {
      if (cb.checked) cloudImportSelected.add(file.path);
      else cloudImportSelected.delete(file.path);
      updateCloudImportButton();
    };
    const nameEl = document.createElement("span");
    nameEl.style.flex = "1";
    nameEl.style.overflow = "hidden";
    nameEl.style.textOverflow = "ellipsis";
    nameEl.style.whiteSpace = "nowrap";
    nameEl.title = file.path;
    nameEl.textContent = file.path;
    const sizeEl = document.createElement("span");
    sizeEl.style.color = "var(--muted)";
    sizeEl.style.fontSize = "11.5px";
    sizeEl.textContent = humanSize(file.size || 0);
    row.append(cb, nameEl, sizeEl);
    listWrap.appendChild(row);
  }
  box.appendChild(listWrap);
  updateCloudImportButton();
}

async function scanCloudImportRemote() {
  const remote = $("cloudImportRemote")?.value?.trim();
  const subpath = $("cloudImportSubpath")?.value?.trim() || "";
  if (!remote) {
    showToast("Select a source cloud remote first", "err");
    return;
  }
  const scanBtn = $("scanCloudRemoteBtn");
  scanBtn.disabled = true;
  cloudImportFiles = [];
  cloudImportSelected.clear();
  renderCloudImportList(`Scanning ${remote}${subpath}…`);
  try {
    const res = await lumex.listSourceRemoteVideos(remote, subpath);
    if (!res?.ok) throw new Error(res?.error || `Could not scan ${remote}`);
    cloudImportFiles = Array.isArray(res.files) ? res.files : [];
    if (!cloudImportFiles.length) {
      renderCloudImportList(`No unencrypted video files found in ${remote}${subpath}.`);
    } else {
      renderCloudImportList();
    }
  } catch (err) {
    renderCloudImportList(err.message || `Could not scan ${remote}`);
  } finally {
    scanBtn.disabled = false;
  }
}

async function startCloudImport() {
  const sourceRemote = $("cloudImportRemote")?.value?.trim();
  const paths = [...cloudImportSelected];
  if (!sourceRemote || !paths.length) return false;
  const dest = $("cloudImportDestInput")?.value?.trim() || "";
  const removeSource = Boolean($("cloudImportRemoveCheck")?.checked);
  const deepClean = Boolean($("cloudImportDeepCleanCheck")?.checked);
  const btn = $("startCloudImportBtn");
  btn.disabled = true;
  try {
    const res = await lumex.importFromCloud({ sourceRemote, paths, dest, removeSource, deepClean, copies: selectedMovieCopies("cloud"), folderId: selectedAddFolderId() });
    if (!res?.ok) throw new Error(res?.error || "Could not start cloud import");
    showToast(`Queued ${paths.length} ${paths.length === 1 ? "video" : "videos"} to encrypt into ${getRemoteName()}`, "ok");
    cloudImportFiles = cloudImportFiles.filter((f) => !cloudImportSelected.has(f.path));
    cloudImportSelected.clear();
    renderCloudImportList();
    setAddMovieDialog(false);
    pollJobs();
    return true;
  } catch (err) {
    showToast(err.message || "Could not start cloud import", "err");
    updateCloudImportButton();
    return false;
  }
}

return {
  loadCloudImportRemotes,
  scanCloudImportRemote,
  startCloudImport,
  remotesLoaded: () => cloudImportRemotesLoaded,
};
}

window.LumexCloudImport = { init: initCloudImport };
})();
