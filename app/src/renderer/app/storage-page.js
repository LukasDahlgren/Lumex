/**
 * Cloud Storage page: lists the Drive remote once per session when the page first opens (Refresh
 * lists it again, never polled), browses it by folder, file kind or name, and deletes selections.
 * Extracted from app.js; app.js calls `window.LumexStoragePage.init(host)` where this code used to
 * run, so listeners are registered in the same order. Library state is read and written through
 * `host` getters and setters.
 */
(() => {
"use strict";

function initStoragePage(host) {
const {
  $, lumex, ICONS, mainPane,
  escapeHtml, formatDate, humanSize, isLocalMovie, playEnter, showToast,
  closeMoviePage, closeSharingPage, setSidebarOpen,
  renderFooterStatus, renderMovies, updateStatsBar, validateLibrarySelection,
} = host;

let storagePage = null;
let storageCache = null;
let storageListing = null;

const STORAGE_VIDEO_RE = /\.(?:mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i;
const STORAGE_ROW_STEP = 300;
const STORAGE_KINDS = [
  ["movie", "Movies"],
  ["other", "Other files"],
  ["temp", "Working files"],
];
const STORAGE_ICONS = {
  folder: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  movie: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/></svg>`,
  other: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/></svg>`,
  temp: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
};

function storageParent(path) {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function storageKind(entry) {
  if (entry.isDir) return "folder";
  if (entry.lumexTemp) return "temp";
  return STORAGE_VIDEO_RE.test(entry.name) ? "movie" : "other";
}

function buildStorageIndex(entries) {
  const byPath = new Map();
  const children = new Map([["", []]]);
  const stats = new Map([["", { size: 0, files: 0 }]]);
  function add(entry) {
    byPath.set(entry.path, entry);
    const parent = storageParent(entry.path);
    if (parent && !byPath.has(parent)) {
      add({ path: parent, name: parent.slice(parent.lastIndexOf("/") + 1), size: 0, modTime: "", isDir: true, lumexTemp: false });
    }
    children.get(parent).push(entry);
    if (entry.isDir) {
      children.set(entry.path, []);
      stats.set(entry.path, { size: 0, files: 0 });
    }
  }
  for (const entry of entries) {
    const existing = byPath.get(entry.path);
    if (existing) {
      if (!existing.modTime) existing.modTime = entry.modTime;
      continue;
    }
    add({ ...entry });
  }
  const kinds = { movie: { count: 0, size: 0 }, other: { count: 0, size: 0 }, temp: { count: 0, size: 0 } };
  for (const entry of byPath.values()) {
    if (entry.isDir) continue;
    const kind = kinds[storageKind(entry)];
    kind.count++;
    kind.size += entry.size;
    let dir = storageParent(entry.path);
    for (;;) {
      const stat = stats.get(dir);
      stat.size += entry.size;
      stat.files++;
      if (!dir) break;
      dir = storageParent(dir);
    }
  }
  return { byPath, children, stats, kinds };
}

function storageLibraryMovies() {
  return new Map(host.allMovies.filter((movie) => !isLocalMovie(movie)).map((movie) => [movie.path, movie]));
}

function storageEntrySize(entry) {
  return entry.isDir ? storageCache.index.stats.get(entry.path)?.size || 0 : entry.size;
}

/** Selected paths minus anything inside a selected folder, so nothing is counted or deleted twice. */
function storageSelectionRoots() {
  const index = storageCache?.index;
  if (!index) return [];
  const paths = [...storagePage.selected].filter((path) => index.byPath.has(path)).sort((a, b) => a.length - b.length);
  const roots = [];
  for (const path of paths) {
    if (!roots.some((root) => index.byPath.get(root).isDir && path.startsWith(`${root}/`))) roots.push(path);
  }
  return roots.map((path) => index.byPath.get(path));
}

function storageIsFlat(page) {
  return page.mode === "files" || Boolean(page.filter.trim()) || page.kind !== "all";
}

function storageVisibleRows() {
  const page = storagePage;
  const index = storageCache?.index;
  if (!page || !index) return [];
  const query = page.filter.trim().toLowerCase();
  const flat = storageIsFlat(page);
  let rows;
  if (flat) {
    const scope = page.mode === "files" || !page.dir ? "" : `${page.dir}/`;
    rows = [...index.byPath.values()].filter((entry) =>
      !entry.isDir &&
      (!scope || entry.path.startsWith(scope)) &&
      (page.kind === "all" || storageKind(entry) === page.kind) &&
      (!query || entry.path.toLowerCase().includes(query)));
  } else {
    rows = [...(index.children.get(page.dir) || [])];
  }
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  rows.sort((a, b) => {
    if (!flat && a.isDir !== b.isDir && page.sortKey === "name") return a.isDir ? -1 : 1;
    let diff = 0;
    if (page.sortKey === "size") diff = storageEntrySize(a) - storageEntrySize(b);
    else if (page.sortKey === "modified") diff = (Date.parse(a.modTime) || 0) - (Date.parse(b.modTime) || 0);
    else diff = byName(a, b);
    return diff * page.sortDir || byName(a, b);
  });
  return rows;
}

function relativeListedAt(ms) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
}

function renderStorageUsage() {
  const space = host.driveSpace || {};
  const total = Number(space.total) || 0;
  const used = space.used != null ? Number(space.used) : (total > 0 && space.free != null ? Math.max(0, total - Number(space.free)) : null);
  const lumexBytes = storageCache ? storageCache.index.stats.get("").size : null;
  const parts = [];
  let bar = "";
  if (total > 0 && used != null) {
    const free = Math.max(0, total - used);
    const pct = (bytes) => Math.min(100, Math.max(0, (bytes / total) * 100)).toFixed(2);
    const lumex = lumexBytes == null ? 0 : Math.min(lumexBytes, used);
    const tone = used / total >= 0.92 ? "crit" : (used / total >= 0.8 ? "warn" : "");
    bar = `<div class="storage-usage-bar" role="img" aria-label="${escapeHtml(`${humanSize(used)} of ${humanSize(total)} used`)}">
      <span class="storage-usage-lumex" style="width:${pct(lumex)}%"></span>
      <span class="storage-usage-other" style="width:${pct(used - lumex)}%"></span>
    </div>`;
    parts.push(`<span class="storage-usage-total"><strong>${humanSize(used)}</strong> of ${humanSize(total)} used</span>`);
    if (lumexBytes != null) parts.push(`<span class="storage-legend"><i class="storage-swatch lumex"></i>Lumex ${humanSize(lumexBytes)}</span>`);
    if (lumexBytes != null && used > lumexBytes) parts.push(`<span class="storage-legend"><i class="storage-swatch other"></i>Rest of Drive ${humanSize(used - lumexBytes)}</span>`);
    parts.push(`<span class="storage-legend${tone ? ` is-${tone}` : ""}"><i class="storage-swatch free"></i>${humanSize(free)} free</span>`);
  } else if (lumexBytes != null) {
    parts.push(`<span class="storage-usage-total"><strong>${humanSize(lumexBytes)}</strong> in Lumex storage</span>`);
  }
  if (Number(space.trashed) > 0) parts.push(`<span class="storage-legend" title="Deleted files still use this space until Drive's Trash is emptied">${humanSize(space.trashed)} in Trash</span>`);
  $("storageUsage").innerHTML = bar + (parts.length ? `<div class="storage-usage-legend">${parts.join("")}</div>` : "");
  $("storageUsage").hidden = !bar && !parts.length;
}

function renderStorageKinds() {
  const page = storagePage;
  const kinds = storageCache?.index.kinds;
  $("storageKinds").hidden = !kinds;
  if (!kinds) return;
  $("storageKinds").innerHTML = STORAGE_KINDS.filter(([key]) => key !== "temp" || kinds.temp.count).map(([key, label]) => {
    const active = page.kind === key;
    const { count, size } = kinds[key];
    return `<button type="button" class="storage-kind kind-${key}${active ? " is-active" : ""}" data-storage-kind="${key}" aria-pressed="${active}" title="${active ? "Show all files" : `Show only ${label.toLowerCase()}`}">
      <span class="storage-kind-icon">${STORAGE_ICONS[key]}</span>
      <span class="storage-kind-label">${label}</span>
      <span class="storage-kind-meta">${count} · ${humanSize(size)}</span>
    </button>`;
  }).join("");
}

function renderStorageCrumbs() {
  const page = storagePage;
  const query = page.filter.trim();
  if (page.mode === "files" || page.kind !== "all") {
    const kindLabel = STORAGE_KINDS.find(([key]) => key === page.kind)?.[1];
    $("storageCrumbs").innerHTML = `<span class="storage-crumb is-current">${escapeHtml(kindLabel || "All files")}${query ? ` matching “${escapeHtml(query)}”` : ""}</span>`;
    return;
  }
  const crumbs = [["", host.remoteName.replace(/:$/, "") || "Cloud Storage"]];
  if (page.dir) {
    const parts = page.dir.split("/");
    parts.forEach((part, i) => crumbs.push([parts.slice(0, i + 1).join("/"), part]));
  }
  const sep = `<span class="storage-crumb-sep" aria-hidden="true">/</span>`;
  $("storageCrumbs").innerHTML = crumbs.map(([path, label], i) => {
    const current = i === crumbs.length - 1 && !query;
    return (i ? sep : "") + (current
      ? `<span class="storage-crumb is-current" aria-current="location">${escapeHtml(label)}</span>`
      : `<button type="button" class="storage-crumb" data-storage-dir="${escapeHtml(path)}">${escapeHtml(label)}</button>`);
  }).join("") + (query ? `${sep}<span class="storage-crumb is-current">Matching “${escapeHtml(query)}”</span>` : "");
}

function storageRowHtml(entry, flat, movies) {
  const kind = storageKind(entry);
  const selected = storagePage.selected.has(entry.path);
  const name = escapeHtml(entry.name);
  const details = [];
  if (entry.isDir) {
    const files = storageCache.index.stats.get(entry.path)?.files || 0;
    details.push(`${files} ${files === 1 ? "file" : "files"}`);
  }
  const movie = kind === "movie" ? movies.get(entry.path) : null;
  if (movie) details.push(`${movie._parsed.title}${movie._parsed.year ? ` (${movie._parsed.year})` : ""}`);
  if (flat && storageParent(entry.path)) details.push(storageParent(entry.path));
  const pill = kind === "temp"
    ? `<span class="storage-pill is-temp" title="An upload or clean that did not finish, or one still running">Working file</span>`
    : kind === "movie" && !movie ? `<span class="storage-pill" title="Not in your Lumex library. Sync to pick it up.">Not in library</span>` : "";
  const nameEl = entry.isDir
    ? `<button type="button" class="storage-name-btn" data-storage-open title="${escapeHtml(entry.path)}">${name}</button>`
    : `<span class="storage-name-text" title="${escapeHtml(entry.path)}">${name}</span>`;
  return `<div class="storage-row kind-${kind}${selected ? " is-selected" : ""}" data-path="${escapeHtml(entry.path)}">
    <span class="storage-cell-check"><input type="checkbox" data-storage-select ${selected ? "checked" : ""} aria-label="Select ${name}" /></span>
    <span class="storage-icon">${STORAGE_ICONS[kind]}</span>
    <span class="storage-cell-name">
      <span class="storage-name-line">${nameEl}${pill}</span>
      ${details.length ? `<span class="storage-detail">${escapeHtml(details.join(" · "))}</span>` : ""}
    </span>
    <span class="storage-cell-size">${humanSize(storageEntrySize(entry))}</span>
    <span class="storage-cell-date">${entry.modTime ? escapeHtml(formatDate(entry.modTime)) : "—"}</span>
    <span class="storage-cell-actions"><button type="button" class="btn btn-icon storage-row-delete" data-storage-delete title="Delete" aria-label="Delete ${name}">${ICONS.trash}</button></span>
  </div>`;
}

function renderStorageList() {
  const page = storagePage;
  const list = $("storageList");
  if (!storageCache) {
    page.rows = [];
    list.innerHTML = page.error
      ? `<div class="storage-empty is-error"><strong>Could not list cloud storage</strong><p>${escapeHtml(page.error)}</p><button class="btn" type="button" data-storage-retry>Try again</button></div>`
      : `<div class="storage-empty"><span class="storage-spinner" aria-hidden="true"></span><strong>Listing your cloud storage…</strong><p>Large libraries can take a little while.</p></div>`;
    return;
  }
  const rows = storageVisibleRows();
  const flat = storageIsFlat(page);
  page.rows = rows;
  if (!rows.length) {
    const empty = page.filter.trim() || page.kind !== "all" ? "No matching files" : (page.dir ? "This folder is empty" : "Your cloud storage is empty");
    list.innerHTML = `<div class="storage-empty"><strong>${empty}</strong></div>`;
    return;
  }
  const shown = rows.slice(0, page.rowLimit);
  const movies = storageLibraryMovies();
  const sortHead = (key, label, cls) => {
    const active = page.sortKey === key;
    const arrow = active ? (page.sortDir > 0 ? "↑" : "↓") : "";
    return `<button type="button" class="storage-sort ${cls}${active ? " is-active" : ""}" data-storage-sort="${key}" aria-label="Sort by ${label.toLowerCase()}">${label}<span aria-hidden="true">${arrow}</span></button>`;
  };
  list.innerHTML = `<div class="storage-row storage-head-row">
      <span class="storage-cell-check"><input type="checkbox" data-storage-select-all aria-label="Select all shown" /></span>
      <span class="storage-icon"></span>
      ${sortHead("name", "Name", "storage-cell-name")}
      ${sortHead("size", "Size", "storage-cell-size")}
      ${sortHead("modified", "Modified", "storage-cell-date")}
      <span class="storage-cell-actions"></span>
    </div>
    ${shown.map((entry) => storageRowHtml(entry, flat, movies)).join("")}
    ${rows.length > shown.length ? `<div class="storage-more"><button class="btn" type="button" data-storage-more>Show ${Math.min(STORAGE_ROW_STEP, rows.length - shown.length)} more of ${rows.length - shown.length}</button></div>` : ""}`;
}

function renderStorageSelection() {
  const page = storagePage;
  const roots = storageSelectionRoots();
  const shown = (page.rows || []).slice(0, page.rowLimit);
  const all = $("storageList").querySelector("[data-storage-select-all]");
  if (all) {
    const count = shown.filter((entry) => page.selected.has(entry.path)).length;
    all.checked = count > 0 && count === shown.length;
    all.indeterminate = count > 0 && count < shown.length;
  }
  $("storageSelection").hidden = !roots.length;
  if (!roots.length) return;
  const bytes = roots.reduce((acc, entry) => acc + storageEntrySize(entry), 0);
  $("storageSelectionText").innerHTML = `<strong>${roots.length}</strong> selected · ${humanSize(bytes)}`;
}

function renderStoragePage() {
  const page = storagePage;
  if (!page) return;
  $("storageRefreshBtn").disabled = Boolean(storageListing);
  $("storageRefreshBtn").querySelector("span").textContent = storageListing ? "Listing…" : "Refresh";
  const files = storageCache ? [...storageCache.index.byPath.values()].filter((entry) => !entry.isDir).length : 0;
  $("storageSubtitle").textContent = storageCache
    ? `${files} ${files === 1 ? "file" : "files"} in ${host.remoteName} · listed ${relativeListedAt(storageCache.listedAt)}`
    : "Every file Lumex keeps in your encrypted cloud folder.";
  document.querySelectorAll("[data-storage-mode]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.storageMode === (page.kind !== "all" ? "files" : page.mode)));
  });
  renderStorageUsage();
  renderStorageKinds();
  renderStorageCrumbs();
  renderStorageList();
  renderStorageSelection();
}

async function loadStorage(force = false) {
  if (!storagePage || storageListing || (storageCache && !force)) return renderStoragePage();
  storagePage.error = "";
  storageListing = Promise.all([lumex.listStorage(), lumex.getSpace(true).catch(() => null)]);
  renderStoragePage();
  $("storageStatus").textContent = "Listing cloud storage";
  try {
    const [res, space] = await storageListing;
    if (space && !space.error) {
      host.driveSpace = space;
      updateStatsBar((window._renderedMovies || []).length);
    }
    if (!res || !res.ok) throw new Error(res?.error || "Could not list cloud storage");
    storageCache = { listedAt: Date.now(), index: buildStorageIndex(res.entries || []) };
    if (storagePage) {
      for (const path of storagePage.selected) if (!storageCache.index.byPath.has(path)) storagePage.selected.delete(path);
      if (storagePage.dir && !storageCache.index.byPath.has(storagePage.dir)) storagePage.dir = "";
    }
    $("storageStatus").textContent = "Cloud storage listed";
  } catch (err) {
    if (storagePage) storagePage.error = err.message || String(err);
    if (storageCache) showToast(err.message || "Could not list cloud storage", "err");
  } finally {
    storageListing = null;
    renderStoragePage();
  }
}

function openStoragePage() {
  if (storagePage) {
    $("storagePageTitle").focus({ preventScroll: true });
    return;
  }
  host.lastBack.at = -Infinity;
  const returnScrollY = host.sharingPage ? host.sharingPage.returnScrollY : mainPane.scrollTop;
  closeMoviePage(false);
  closeSharingPage(false);
  setSidebarOpen(false);
  storagePage = {
    dir: "",
    mode: "folders",
    kind: "all",
    filter: "",
    sortKey: "size",
    sortDir: -1,
    selected: new Set(),
    rowLimit: STORAGE_ROW_STEP,
    rows: [],
    error: "",
    returnScrollY,
  };
  $("storageFilter").value = "";
  $("storagePage").hidden = false;
  playEnter($("storagePage"));
  $("moviePageBack").disabled = false;
  $("railBackBtn").hidden = false;
  mainPane.scrollTop = 0;
  renderStoragePage();
  $("storagePageTitle").focus({ preventScroll: true });
  loadStorage(false);
}

function closeStoragePage(restoreFocus = true) {
  if (!storagePage) return;
  const { returnScrollY } = storagePage;
  storagePage = null;
  if ($("storageDeleteDialog").open) $("storageDeleteDialog").close();
  $("storagePage").hidden = true;
  $("storageList").replaceChildren();
  $("moviePageBack").disabled = true;
  $("railBackBtn").hidden = true;
  playEnter(document.querySelector(".main-pane > .container"), "view-return");
  if (!restoreFocus) return;
  mainPane.scrollTop = returnScrollY;
  $("statsBar").focus({ preventScroll: true });
}

/** Back on the storage page clears a filter, then climbs one folder, then leaves the page. */
function storageNavigateBack() {
  const page = storagePage;
  if (storageIsFlat(page)) {
    // Leaving a kind or All files changes what is listed; a plain name filter keeps the selection.
    if (page.kind !== "all" || page.mode === "files") page.selected.clear();
    page.filter = "";
    page.kind = "all";
    page.mode = "folders";
    page.rowLimit = STORAGE_ROW_STEP;
    $("storageFilter").value = "";
    renderStoragePage();
  } else if (page.dir) {
    setStorageDir(storageParent(page.dir));
  } else {
    closeStoragePage();
  }
}

/** Folder, view and kind changes drop the selection, so Delete never acts on rows the user can't see. */
function setStorageDir(dir) {
  storagePage.selected.clear();
  storagePage.dir = dir;
  storagePage.mode = "folders";
  storagePage.kind = "all";
  storagePage.filter = "";
  storagePage.rowLimit = STORAGE_ROW_STEP;
  $("storageFilter").value = "";
  renderStoragePage();
  mainPane.scrollTop = 0;
  $("storageStatus").textContent = `Opened ${dir || "top level"}`;
}

let storageDeleteTargets = [];
let storageDeleteBusy = false;

function openStorageDelete(entries) {
  if (!entries.length || storageDeleteBusy) return;
  storageDeleteTargets = entries;
  const movies = storageLibraryMovies();
  const files = entries.reduce((acc, entry) => acc + (entry.isDir ? storageCache.index.stats.get(entry.path)?.files || 0 : 1), 0);
  const bytes = entries.reduce((acc, entry) => acc + storageEntrySize(entry), 0);
  const libraryCount = [...movies.keys()].filter((path) => entries.some((entry) => path === entry.path || (entry.isDir && path.startsWith(`${entry.path}/`)))).length;
  const folders = entries.filter((entry) => entry.isDir).length;
  const single = entries.length === 1 ? entries[0] : null;
  $("storageDeleteHeading").textContent = single ? `Delete ${single.isDir ? "folder" : "file"}?` : `Delete ${entries.length} items?`;
  const listed = entries.slice(0, 6).map((entry) =>
    `<li><span class="storage-icon">${STORAGE_ICONS[storageKind(entry)]}</span><span class="storage-delete-name" title="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</span><span class="storage-delete-size">${humanSize(storageEntrySize(entry))}</span></li>`).join("");
  $("storageDeleteItems").innerHTML = listed + (entries.length > 6 ? `<li class="storage-delete-more">and ${entries.length - 6} more</li>` : "");
  const hint = [`${files} ${files === 1 ? "file" : "files"}, ${humanSize(bytes)}.`];
  if (folders) hint.push(single ? "Everything inside the folder is deleted with it." : "Folders are deleted with everything inside them.");
  if (libraryCount) hint.push(`${libraryCount} ${libraryCount === 1 ? "movie leaves" : "movies leave"} your Lumex library, along with watch progress.`);
  if (entries.some((entry) => entry.lumexTemp)) hint.push("Working files can only be deleted while no transfer or clean is running.");
  $("storageDeleteHint").textContent = hint.join(" ");
  $("storageDeletePermanentCheck").checked = false;
  $("storageDeleteError").textContent = "";
  updateStorageDeleteButton();
  $("storageDeleteDialog").showModal();
  $("storageDeleteCancelBtn").focus();
}

function updateStorageDeleteButton() {
  const permanent = $("storageDeletePermanentCheck").checked;
  $("storageDeleteConfirmBtn").textContent = storageDeleteBusy
    ? (permanent ? "Deleting…" : "Moving to Trash…")
    : (permanent ? "Delete permanently" : "Move to Trash");
}

function setStorageDeleteBusy(busy) {
  storageDeleteBusy = busy;
  $("storageDeleteDialog").querySelectorAll("button, input").forEach((el) => { el.disabled = busy; });
  updateStorageDeleteButton();
}

async function confirmStorageDelete() {
  if (storageDeleteBusy || !storageDeleteTargets.length) return;
  const targets = storageDeleteTargets;
  const permanent = $("storageDeletePermanentCheck").checked;
  $("storageDeleteError").textContent = "";
  setStorageDeleteBusy(true);
  let data;
  try {
    data = await lumex.deleteStorage(targets.map((entry) => entry.path), permanent);
  } catch (err) {
    data = { ok: false, results: [], removedFiles: [], error: err.message || String(err) };
  }
  setStorageDeleteBusy(false);

  const removed = new Set(data?.removedFiles || []);
  const deletedDirs = (data?.results || []).filter((result) => result.ok && result.isDir).map((result) => result.path);
  if (removed.size || deletedDirs.length) {
    if (storageCache) {
      const gone = (entry) => removed.has(entry.path) || deletedDirs.some((dir) => entry.path === dir || entry.path.startsWith(`${dir}/`));
      storageCache.index = buildStorageIndex([...storageCache.index.byPath.values()].filter((entry) => !gone(entry)));
    }
    const before = host.allMovies.length;
    host.allMovies = host.allMovies.filter((movie) => isLocalMovie(movie) || !removed.has(movie.path));
    if (host.allMovies.length !== before) {
      host.totalBytes = host.allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
      if (host.expandedPath && removed.has(host.expandedPath)) host.expandedPath = null;
      validateLibrarySelection();
      renderMovies();
      renderFooterStatus();
    }
    lumex.getSpace(true).then((space) => {
      if (!space || space.error) return;
      host.driveSpace = space;
      updateStatsBar((window._renderedMovies || []).length);
      if (storagePage) renderStorageUsage();
    }).catch(() => {});
  }
  const failures = (data?.results || []).filter((result) => !result.ok);
  if (storagePage) {
    const failed = new Set(failures.map((result) => result.path));
    for (const entry of targets) if (!failed.has(entry.path)) storagePage.selected.delete(entry.path);
    if (storagePage.dir && storageCache && !storageCache.index.byPath.has(storagePage.dir)) storagePage.dir = "";
    renderStoragePage();
  }

  if (data?.ok) {
    $("storageDeleteDialog").close();
    const label = targets.length === 1 ? `“${targets[0].name}”` : `${targets.length} items`;
    showToast(permanent ? `Permanently deleted ${label}` : `Moved ${label} to Trash`, "ok");
    return;
  }
  if (!failures.length) {
    $("storageDeleteError").textContent = data?.error || "Could not delete";
    return;
  }
  const done = targets.length - failures.length;
  storageDeleteTargets = targets.filter((entry) => failures.some((result) => result.path === entry.path));
  const first = failures[0];
  $("storageDeleteError").textContent = `${done ? `Deleted ${done} of ${targets.length}. ` : ""}${failures.length > 1 ? `${failures.length} items failed. ` : ""}${first.path}: ${first.error || "Could not delete"}`;
  if (done) showToast(`Deleted ${done} of ${targets.length} items`, "ok");
}

$("statsBar").addEventListener("click", openStoragePage);
$("storageRefreshBtn").addEventListener("click", () => loadStorage(true));
$("storageFilter").addEventListener("input", () => {
  if (!storagePage) return;
  storagePage.filter = $("storageFilter").value;
  storagePage.rowLimit = STORAGE_ROW_STEP;
  renderStorageCrumbs();
  renderStorageList();
  renderStorageSelection();
});
document.querySelectorAll("[data-storage-mode]").forEach((button) => button.addEventListener("click", () => {
  if (!storagePage) return;
  if (storagePage.mode !== button.dataset.storageMode) storagePage.selected.clear();
  storagePage.mode = button.dataset.storageMode;
  if (storagePage.mode === "folders") storagePage.kind = "all";
  storagePage.rowLimit = STORAGE_ROW_STEP;
  renderStoragePage();
}));
$("storageKinds").addEventListener("click", (event) => {
  const button = event.target.closest("[data-storage-kind]");
  if (!button || !storagePage) return;
  const kind = button.dataset.storageKind;
  storagePage.selected.clear();
  storagePage.kind = storagePage.kind === kind ? "all" : kind;
  storagePage.mode = storagePage.kind === "all" ? "folders" : "files";
  storagePage.rowLimit = STORAGE_ROW_STEP;
  renderStoragePage();
});
$("storageCrumbs").addEventListener("click", (event) => {
  const button = event.target.closest("[data-storage-dir]");
  if (button && storagePage) setStorageDir(button.dataset.storageDir);
});
$("storageList").addEventListener("click", (event) => {
  const page = storagePage;
  if (!page) return;
  if (event.target.closest("[data-storage-retry]")) return loadStorage(true);
  if (event.target.closest("[data-storage-more]")) {
    page.rowLimit += STORAGE_ROW_STEP;
    renderStorageList();
    renderStorageSelection();
    return;
  }
  const sort = event.target.closest("[data-storage-sort]");
  if (sort) {
    const key = sort.dataset.storageSort;
    if (page.sortKey === key) page.sortDir = -page.sortDir;
    else {
      page.sortKey = key;
      page.sortDir = key === "name" ? 1 : -1;
    }
    renderStorageList();
    renderStorageSelection();
    $("storageList").querySelector(`[data-storage-sort="${key}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (event.target.closest("input[type=checkbox], .storage-head-row")) return;
  const row = event.target.closest(".storage-row[data-path]");
  const entry = row && storageCache?.index.byPath.get(row.dataset.path);
  if (!entry) return;
  if (event.target.closest("[data-storage-delete]")) return openStorageDelete([entry]);
  if (entry.isDir && (event.target.closest("[data-storage-open]") || event.detail >= 2)) return setStorageDir(entry.path);
  // A click elsewhere on the row toggles its selection, like a file manager's checkbox column.
  const box = row.querySelector("[data-storage-select]");
  box.checked = !box.checked;
  box.dispatchEvent(new Event("change", { bubbles: true }));
});
$("storageList").addEventListener("change", (event) => {
  const page = storagePage;
  if (!page) return;
  if (event.target.matches("[data-storage-select-all]")) {
    const shown = (page.rows || []).slice(0, page.rowLimit);
    for (const entry of shown) {
      if (event.target.checked) page.selected.add(entry.path);
      else page.selected.delete(entry.path);
    }
    $("storageList").querySelectorAll(".storage-row[data-path]").forEach((row) => {
      row.classList.toggle("is-selected", event.target.checked);
      row.querySelector("[data-storage-select]").checked = event.target.checked;
    });
    renderStorageSelection();
    return;
  }
  const box = event.target.closest("[data-storage-select]");
  const row = box?.closest(".storage-row[data-path]");
  if (!row) return;
  if (box.checked) page.selected.add(row.dataset.path);
  else page.selected.delete(row.dataset.path);
  row.classList.toggle("is-selected", box.checked);
  renderStorageSelection();
});
$("storageClearSelectionBtn").addEventListener("click", () => {
  if (!storagePage) return;
  storagePage.selected.clear();
  renderStorageList();
  renderStorageSelection();
});
$("storageDeleteSelectedBtn").addEventListener("click", () => {
  if (storagePage) openStorageDelete(storageSelectionRoots());
});
$("storageDeleteForm").addEventListener("submit", (event) => {
  event.preventDefault();
  confirmStorageDelete();
});
$("storageDeletePermanentCheck").addEventListener("change", updateStorageDeleteButton);
$("storageDeleteDialog").querySelectorAll("[data-close-storage-delete]").forEach((button) => button.addEventListener("click", () => {
  if (!storageDeleteBusy) $("storageDeleteDialog").close();
}));
$("storageDeleteDialog").addEventListener("cancel", (event) => { if (storageDeleteBusy) event.preventDefault(); });
$("storageDeleteDialog").addEventListener("close", () => {
  storageDeleteTargets = [];
  if (!storagePage) return;
  const next = $("storageSelection").hidden ? $("storagePageTitle") : $("storageDeleteSelectedBtn");
  next.focus({ preventScroll: true });
});


return {
  /** The open page's state ({ dir, returnScrollY, ... }), or null while the page is closed. */
  get page() { return storagePage; },
  openStoragePage,
  closeStoragePage,
  storageNavigateBack,
  setStorageDir,
};
}

window.LumexStoragePage = { init: initStoragePage };
})();
