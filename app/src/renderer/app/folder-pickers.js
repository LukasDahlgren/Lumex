/**
 * Folder pickers in the Add Movie drawer: "Add to folder" picks one of the app's own library
 * folders, and the destination pickers pick a cloud folder for copies, uploads and imports. Both
 * can create a new folder inline. Extracted from app.js; app.js calls
 * `window.LumexFolderPickers.init(host)` where this code used to run and wires the pickers with
 * `ALL_FOLDER_PICKER_IDS.forEach(wireDestPicker)` where it always did.
 */
(() => {
"use strict";

function initFolderPickers(host) {
const {
  $, lumex,
  acceptFolderResult, closeCustomSelect, isLocalMovie, refreshFolderLibrary, showToast, wireCustomSelect,
} = host;

/* Folder pickers. "Add to folder" (footer) picks one of the app's own library folders,
   the sidebar collections; the movie joins it once the transfer finishes. "Drive location"
   (Transfer options) picks a real cloud directory, derived from the library snapshot so
   opening the dialog never scans Drive, plus directories created in this session. */
const APP_FOLDER_INPUT = "addFolderInput";
const DEST_PICKER_IDS = ["destInput", "uploadDestInput", "cloudImportDestInput"];
const ALL_FOLDER_PICKER_IDS = [APP_FOLDER_INPUT, ...DEST_PICKER_IDS];
const sessionDestFolders = new Set();
let activeNewFolderPicker = null;
const DEST_NONE_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/></svg>';
const DEST_ROOT_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a5 5 0 1 1 .8-9.94A7 7 0 0 1 21 11a3.5 3.5 0 0 1-1.5 7Z"/></svg>';
const DEST_FOLDER_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>';
const DEST_FRANCHISE_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h10"/><path d="M5 7h14"/><rect width="18" height="11" x="3" y="11" rx="2"/></svg>';

function normalizeDestFolder(raw) {
  const s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "";
  const parts = s.split("/").map((part) => part.trim());
  if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))) return null;
  return parts.join("/");
}

function compareDestFolders(a, b) {
  const aParts = a.split("/");
  const bParts = b.split("/");
  for (let i = 0; i < Math.min(aParts.length, bParts.length); i++) {
    const diff = aParts[i].localeCompare(bParts[i], undefined, { sensitivity: "base", numeric: true });
    if (diff) return diff;
  }
  return aParts.length - bParts.length;
}

function cloudLibraryFolders() {
  const folders = new Set(sessionDestFolders);
  for (const movie of host.allMovies) {
    if (isLocalMovie(movie) || typeof movie.path !== "string") continue;
    const parts = movie.path.replace(/^\/+/, "").split("/");
    parts.pop();
    // Register every ancestor so nested folders always have a visible parent.
    for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }
  folders.delete("");
  return [...folders].sort(compareDestFolders);
}

function destPickerParts(inputId) {
  const input = $(inputId);
  const root = input?.closest?.("[data-dest-picker]");
  if (!input || !root) return null;
  return {
    input,
    root,
    trigger: $(inputId.replace(/Input$/, "Trigger")),
    triggerText: $(inputId.replace(/Input$/, "TriggerText")),
    menu: $(inputId.replace(/Input$/, "Menu")),
    select: root.querySelector("[data-dest-select]"),
    form: root.querySelector("[data-new-folder-form]"),
    nameInput: root.querySelector("[data-new-folder-input]"),
    newBtn: root.querySelector("[data-new-folder-btn]"),
  };
}

function appFolderEntries() {
  return Object.entries(host.movieFolders)
    .map(([id, folder]) => [id, folder.name])
    .sort((a, b) => a[1].localeCompare(b[1], undefined, { sensitivity: "base", numeric: true }));
}

function renderDestPicker(inputId) {
  const parts = destPickerParts(inputId);
  if (!parts || !parts.menu) return;
  if (inputId === APP_FOLDER_INPUT) {
    renderAppFolderPicker(parts);
    return;
  }
  const current = parts.input.value;
  const folders = cloudLibraryFolders();
  if (current && !folders.includes(current)) folders.push(current);
  parts.triggerText.textContent = current ? current.split("/").join(" / ") : "Top level";
  parts.trigger.title = current ? `Drive: ${current}` : "Save at the top level of your cloud library";
  if (typeof parts.menu.replaceChildren !== "function") return;
  parts.menu.replaceChildren();
  const addOption = (value, label, depth, meta = "") => appendFolderOption(parts.menu, current, value, label, depth, meta);
  addOption("", "Top level", 0);
  for (const folder of folders.sort(compareDestFolders)) {
    const segments = folder.split("/");
    addOption(folder, segments[segments.length - 1], segments.length, sessionDestFolders.has(folder) ? "New" : "");
  }
}

function renderAppFolderPicker(parts) {
  const entries = appFolderEntries();
  if (parts.input.value && !Object.hasOwn(host.movieFolders, parts.input.value)) parts.input.value = "";
  const current = parts.input.value;
  const name = current ? host.movieFolders[current].name : "";
  parts.triggerText.textContent = name || "No folder";
  parts.trigger.title = name ? `Add to folder: ${name}` : "Add to one of your folders";
  parts.root.classList.toggle("has-value", Boolean(current));
  if (typeof parts.menu.replaceChildren !== "function") return;
  parts.menu.replaceChildren();
  appendFolderOption(parts.menu, current, "", "No folder", 0, "", DEST_NONE_ICON);
  for (const [id, folderName] of entries) {
    const icon = host.movieFolders[id]?.kind === "franchise" ? DEST_FRANCHISE_ICON : "";
    appendFolderOption(parts.menu, current, id, folderName, 0, "", icon);
  }
}

function appendFolderOption(menu, current, value, label, depth, meta = "", iconHtml = "") {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "custom-select-option dest-option";
  btn.setAttribute("role", "option");
  btn.dataset.value = value;
  btn.setAttribute("aria-selected", String(value === current));
  btn.title = label;
  btn.style.setProperty("--dest-depth", String(depth));
  const icon = document.createElement("span");
  icon.className = "dest-option-icon";
  icon.innerHTML = iconHtml || (value ? DEST_FOLDER_ICON : DEST_ROOT_ICON);
  const title = document.createElement("span");
  title.className = "custom-select-option-title";
  title.textContent = label;
  btn.append(icon, title);
  if (meta) {
    const tag = document.createElement("span");
    tag.className = "dest-option-meta";
    tag.textContent = meta;
    btn.appendChild(tag);
  }
  btn.insertAdjacentHTML("beforeend", '<svg class="custom-select-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>');
  menu.appendChild(btn);
}

function renderDestPickers() {
  for (const id of ALL_FOLDER_PICKER_IDS) renderDestPicker(id);
}

/** App folder chosen in the Add Movie footer, or "" for none. */
function selectedAddFolderId() {
  const id = $(APP_FOLDER_INPUT)?.value || "";
  return Object.hasOwn(host.movieFolders, id) ? id : "";
}

function setDestFolder(inputId, value) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  parts.input.value = value;
  renderDestPicker(inputId);
}

function setNewFolderMode(inputId, active, restoreFocus = true) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  closeCustomSelect(false);
  parts.form.hidden = !active;
  parts.select.hidden = active;
  parts.newBtn.hidden = active;
  parts.root.classList.toggle("is-creating", active);
  if (active) {
    activeNewFolderPicker = inputId;
    const parent = inputId === APP_FOLDER_INPUT ? "" : parts.input.value;
    parts.nameInput.value = "";
    parts.nameInput.placeholder = parent ? `New folder in ${parent.split("/").join(" / ")}` : "New folder name";
    parts.nameInput.removeAttribute("aria-invalid");
    parts.nameInput.focus({ preventScroll: true });
  } else {
    if (activeNewFolderPicker === inputId) activeNewFolderPicker = null;
    if (restoreFocus) parts.trigger.focus({ preventScroll: true });
  }
}

async function confirmNewAppFolder(parts) {
  const name = parts.nameInput.value.trim();
  if (!name) {
    parts.nameInput.setAttribute("aria-invalid", "true");
    parts.nameInput.focus({ preventScroll: true });
    return;
  }
  const existing = appFolderEntries().find(([, folderName]) => folderName.toLowerCase() === name.toLowerCase());
  if (existing) {
    setNewFolderMode(APP_FOLDER_INPUT, false);
    setDestFolder(APP_FOLDER_INPUT, existing[0]);
    return;
  }
  parts.form.setAttribute("aria-busy", "true");
  try {
    const result = acceptFolderResult(await lumex.createFolder(name));
    setNewFolderMode(APP_FOLDER_INPUT, false);
    setDestFolder(APP_FOLDER_INPUT, result.id);
    refreshFolderLibrary();
  } catch (err) {
    parts.nameInput.setAttribute("aria-invalid", "true");
    showToast(err.message || "Could not create folder", "err");
    parts.nameInput.focus({ preventScroll: true });
  } finally {
    parts.form.removeAttribute("aria-busy");
  }
}

function confirmNewFolder(inputId) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  if (inputId === APP_FOLDER_INPUT) {
    void confirmNewAppFolder(parts);
    return;
  }
  const name = normalizeDestFolder(parts.nameInput.value);
  if (!name) {
    parts.nameInput.setAttribute("aria-invalid", "true");
    if (name === null) showToast("Folder names can't be empty, “.” or “..”", "err");
    parts.nameInput.focus({ preventScroll: true });
    return;
  }
  const full = normalizeDestFolder(parts.input.value ? `${parts.input.value}/${name}` : name);
  if (!full) return;
  const existing = cloudLibraryFolders().find((folder) => folder.toLowerCase() === full.toLowerCase());
  if (!existing) sessionDestFolders.add(full);
  setNewFolderMode(inputId, false);
  // New folders become available in every pane; rclone creates them on the first transfer.
  renderDestPickers();
  setDestFolder(inputId, existing || full);
}

function wireDestPicker(inputId) {
  const parts = destPickerParts(inputId);
  if (!parts) return;
  parts.trigger.addEventListener("click", () => renderDestPicker(inputId));
  wireCustomSelect({
    triggerId: parts.trigger.id,
    menuId: parts.menu.id,
    onSelect: (value) => setDestFolder(inputId, value),
  });
  parts.newBtn.addEventListener("click", () => setNewFolderMode(inputId, true));
  parts.root.querySelector("[data-new-folder-confirm]").addEventListener("click", () => confirmNewFolder(inputId));
  parts.root.querySelector("[data-new-folder-cancel]").addEventListener("click", () => setNewFolderMode(inputId, false));
  parts.nameInput.addEventListener("input", () => parts.nameInput.removeAttribute("aria-invalid"));
  parts.nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      confirmNewFolder(inputId);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setNewFolderMode(inputId, false);
    }
  });
  renderDestPicker(inputId);
}


return {
  /** Input id of the picker showing its inline "New folder" field, or null. */
  get activeNewFolderPicker() { return activeNewFolderPicker; },
  APP_FOLDER_INPUT,
  ALL_FOLDER_PICKER_IDS,
  renderDestPickers,
  selectedAddFolderId,
  setNewFolderMode,
  wireDestPicker,
};
}

window.LumexFolderPickers = { init: initFolderPickers };
})();
