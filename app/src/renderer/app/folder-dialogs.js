/**
 * Library folder dialogs: create, rename and delete a folder, and the picker that adds movies to
 * one. Extracted from app.js; app.js calls `window.LumexFolderDialogs.init(host)` where the folder
 * helpers used to be, which also registers the dialogs' listeners. Library state is read and
 * written through `host` getters and setters.
 */
(() => {
"use strict";

function initFolderDialogs(host) {
const {
  $, lumex, escapeHtml, isLocalMovie, showToast, showUndoToast,
  navigateHome, navigateToView, renderMovies, sortedFolders, validateLibrarySelection,
} = host;

let folderEditorMode = "create";
let folderEditorId = null;
let folderPickerTarget = null;
let folderDialogBusy = false;
let folderReturnFocus = null;

function acceptFolderResult(result) {
  if (!result || !result.ok) throw new Error(result?.error || "Could not save folder changes");
  host.movieFolders = result.folders || host.movieFolders;
  if (result.folderRemotePaths) host.folderRemotePaths = result.folderRemotePaths;
  return result;
}

function refreshFolderLibrary() {
  host.selectedIdx = -1;
  validateLibrarySelection();
  renderMovies();
}

function openFolderEditor(mode = "create") {
  if (mode !== "create" && !host.movieFolders[host.activeFolder]) return;
  folderReturnFocus = document.activeElement;
  folderEditorMode = mode;
  folderEditorId = mode === "create" ? null : host.activeFolder;
  const deleting = mode === "delete";
  const isFranchise = Boolean(folderEditorId && host.movieFolders[folderEditorId]?.kind === "franchise");
  const noun = isFranchise ? "franchise" : "folder";
  $("folderEditorHeading").textContent = deleting ? `Delete ${noun}?` : mode === "rename" ? `Rename ${noun}` : "New folder";
  $("folderNameInput").value = folderEditorId ? host.movieFolders[folderEditorId].name : "";
  $("folderNameInput").required = !deleting;
  $("folderNameField").hidden = deleting;
  $("folderEditorHint").textContent = deleting
    ? `Delete “${host.movieFolders[folderEditorId].name}”? Your movies will stay in your library and any other folders.`
    : "Organize your movies without moving any files.";
  $("folderEditorSaveBtn").textContent = deleting ? `Delete ${noun}` : mode === "rename" ? "Save name" : "Create folder";
  $("folderEditorError").textContent = "";
  $("folderEditor").showModal();
  (deleting ? $("folderEditorSaveBtn") : $("folderNameInput")).focus();
}

/*
 * Deleting a folder never touches movies. It still asks for confirmation (the folder editor
 * in "delete" mode) because Undo is not a perfect restore: the cloud tombstones deleted
 * folder IDs, so the restored folder gets a new ID, and any movie deleted in the meantime
 * is left out. Undo is offered afterwards as a safety net.
 */
let folderDeleteBusy = false;
async function deleteActiveFolder() {
  const id = host.activeFolder;
  const folder = host.movieFolders[id];
  if (!folder || folderDeleteBusy) return;
  const snapshot = { name: folder.name, paths: [...folder.paths], kind: folder.kind };
  const noun = snapshot.kind === "franchise" ? "franchise" : "folder";
  folderDeleteBusy = true;
  try {
    acceptFolderResult(await lumex.deleteFolder(id));
  } catch (err) {
    showToast(err.message || `Could not delete ${noun}`, "err");
    return;
  } finally { folderDeleteBusy = false; }
  // Leave the deleted folder for the library, unless the user already moved on.
  if (host.activeFolder === id) navigateHome();
  else refreshFolderLibrary();
  showUndoToast(`Deleted ${noun} “${snapshot.name}”. Movies kept in your library.`, async () => {
    const result = acceptFolderResult(await lumex.restoreFolder(snapshot.name, snapshot.paths, snapshot.kind));
    if (!host.movieFolders[result.id]) return;
    navigateToView(result.id, "all");
    showToast(`Restored ${noun} “${snapshot.name}”`, "ok");
  });
}

function pickerChoice(key, name, included, detail = "") {
  return `<label class="folder-choice" data-choice-name="${escapeHtml(`${name} ${detail}`.toLowerCase())}"><input type="checkbox" data-key="${escapeHtml(key)}" data-original="${included}" ${included ? "checked" : ""} /><span><strong>${escapeHtml(name)}</strong>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</span></label>`;
}

function openFolderPicker(target) {
  if (target.id && !host.movieFolders[target.id]) return;
  folderReturnFocus = document.activeElement;
  folderPickerTarget = target;
  const movieMode = Boolean(target.movie);
  $("folderPickerHeading").textContent = movieMode ? "Movie folders" : host.movieFolders[target.id].name;
  $("folderPickerHint").textContent = movieMode
    ? `Choose folders for “${target.movie._parsed.title}”.${isLocalMovie(target.movie) ? " Local movie membership stays on this computer." : " A movie can be in several folders."}`
    : "Choose movies from your library. Unchecking a movie only removes it from this folder.";
  $("folderChoices").innerHTML = movieMode
    ? sortedFolders().map(([id, folder]) => pickerChoice(id, folder.name, host.movieInFolder(target.movie, folder))).join("")
    : [...host.allMovies].filter((movie) => movie.isVideo).sort((a, b) => a._parsed.title.localeCompare(b._parsed.title)).map((movie) =>
      pickerChoice(movie.cloudPath || movie.path, movie._parsed.title, host.movieInFolder(movie, host.movieFolders[target.id]),
        [movie._parsed.year, movie.archived ? "Archived" : "", isLocalMovie(movie) ? "This computer" : "", movie.name].filter(Boolean).join(" · "))).join("");
  if (!$("folderChoices").children.length) $("folderChoices").innerHTML = `<p class="folder-hint">${movieMode ? "Create your first folder below." : "Add some movies to your library first."}</p>`;
  $("folderPickerCreateRow").hidden = !movieMode;
  $("folderPickerSearch").value = "";
  $("folderPickerNewName").value = "";
  $("folderPickerError").textContent = "";
  $("folderPickerSaveBtn").textContent = movieMode ? "Save folders" : "Save movies";
  $("folderPicker").showModal();
  $("folderPickerSearch").focus();
}

function setFolderBusy(dialog, busy) {
  folderDialogBusy = busy;
  dialog.querySelectorAll("button, input").forEach((el) => { el.disabled = busy; });
}

$("folderAddMoviesBtn").addEventListener("click", () => openFolderPicker({ id: host.activeFolder }));

$("folderRenameBtn").addEventListener("click", () => openFolderEditor("rename"));
$("folderDeleteBtn").addEventListener("click", () => openFolderEditor("delete"));

for (const id of ["folderEditor", "folderPicker"]) {
  const dialog = $(id);
  dialog.querySelectorAll("[data-close-folder-dialog]").forEach((button) => button.addEventListener("click", () => {
    if (!folderDialogBusy) dialog.close();
  }));
  dialog.addEventListener("cancel", (event) => { if (folderDialogBusy) event.preventDefault(); });
  dialog.addEventListener("close", () => {
    if (folderReturnFocus?.isConnected) folderReturnFocus.focus();
    else $("folderNav").querySelector("button")?.focus();
  });
}

$("folderEditorForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (folderDialogBusy) return;
  if (folderEditorMode === "delete") {
    $("folderEditor").close();
    await deleteActiveFolder();
    return;
  }
  setFolderBusy($("folderEditor"), true);
  try {
    const name = $("folderNameInput").value.trim();
    const result = acceptFolderResult(await (folderEditorMode === "create" ? lumex.createFolder(name)
      : lumex.renameFolder(folderEditorId, name)));
    if (folderEditorMode === "create") { host.activeFolder = result.id; host.activeFilter = "all"; }
    refreshFolderLibrary();
    $("folderEditor").close();
    showToast("Folder saved", "ok");
  } catch (err) { $("folderEditorError").textContent = err.message; }
  finally { setFolderBusy($("folderEditor"), false); }
});

function filterFolderChoices() {
  const query = $("folderPickerSearch").value.trim().toLowerCase();
  $("folderChoices").querySelectorAll(".folder-choice").forEach((row) => { row.hidden = !row.dataset.choiceName.includes(query); });
}
$("folderPickerSearch").addEventListener("input", filterFolderChoices);
$("folderPickerCreateBtn").addEventListener("click", async () => {
  if (folderDialogBusy) return;
  setFolderBusy($("folderPicker"), true);
  try {
    const result = acceptFolderResult(await lumex.createFolder($("folderPickerNewName").value.trim()));
    if (!$("folderChoices").querySelector(".folder-choice")) $("folderChoices").innerHTML = "";
    $("folderChoices").insertAdjacentHTML("beforeend", pickerChoice(result.id, host.movieFolders[result.id].name, false));
    const addedInput = Array.from($("folderChoices").querySelectorAll("input[data-key]"))
      .find((el) => el.dataset.key === String(result.id));
    if (addedInput) addedInput.checked = true;
    $("folderPickerNewName").value = "";
    $("folderPickerSearch").value = "";
    $("folderPickerError").textContent = "";
    filterFolderChoices();
    refreshFolderLibrary();
  } catch (err) { $("folderPickerError").textContent = err.message; }
  finally { setFolderBusy($("folderPicker"), false); }
});
$("folderPickerForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (folderDialogBusy || !folderPickerTarget) return;
  setFolderBusy($("folderPicker"), true);
  try {
    for (const input of $("folderChoices").querySelectorAll("input[data-key]")) {
      if (input.checked === (input.dataset.original === "true")) continue;
      const target = folderPickerTarget;
      acceptFolderResult(await lumex.setFolderMembership(target.movie ? input.dataset.key : target.id,
        target.movie ? (target.movie.cloudPath || target.movie.path) : input.dataset.key, input.checked));
      input.dataset.original = String(input.checked);
    }
    refreshFolderLibrary();
    $("folderPicker").close();
    showToast("Movie folders saved", "ok");
  } catch (err) { $("folderPickerError").textContent = err.message; refreshFolderLibrary(); }
  finally { setFolderBusy($("folderPicker"), false); }
});


return { acceptFolderResult, refreshFolderLibrary, openFolderEditor, openFolderPicker };
}

window.LumexFolderDialogs = { init: initFolderDialogs };
})();
