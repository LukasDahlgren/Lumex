/**
 * Delete movie dialog: removes a cloud movie (to Trash or permanently) or a local library entry,
 * then drops it from the library. Extracted from app.js; app.js calls
 * `window.LumexDeleteModal.init(host)` where this code used to run.
 */
(() => {
"use strict";

function initDeleteModal(host) {
const {
  $, lumex,
  formatDuration, humanSize, isLocalMovie, resolveDisplay, showToast,
  renderFooterStatus, renderMovies, validateLibrarySelection,
} = host;

let pendingDeleteMovie = null;
let deleteInFlight = false;

function updateDeleteModalUI() {
  const permanent = $("deletePermanentCheck").checked;
  if (pendingDeleteMovie && isLocalMovie(pendingDeleteMovie)) {
    $("deleteModalHeading").textContent = "Remove local movie?";
    $("deletePermanentLabel").textContent = "Also move the original local file to this computer’s Trash / Recycle Bin";
    $("deleteModalHint").textContent = permanent
      ? "Removes the movie from Lumex and moves the original file to Trash / Recycle Bin."
      : "Removes the movie from Lumex. The original file stays on this computer.";
    if (!deleteInFlight) $("confirmDeleteBtn").textContent = permanent ? "Move to Trash" : "Remove from library";
    return;
  }
  $("deleteModalHeading").textContent = "Delete movie from cloud storage?";
  $("deletePermanentLabel").textContent = "Permanently delete (skip Trash where supported & free space immediately)";
  $("deleteModalHint").textContent = permanent
    ? "Warning: Permanently deletes the encrypted file from your cloud storage immediately. This cannot be undone."
    : "Deletes the encrypted file from your cloud storage (moving it to Trash when supported by your provider) and removes it from Lumex.";
  if (!deleteInFlight) {
    $("confirmDeleteBtn").textContent = permanent ? "Delete permanently" : "Delete movie";
  }
}

function openDeleteModal(movie) {
  if (!movie) return;
  pendingDeleteMovie = movie;
  const display = movie._parsed || resolveDisplay(movie);
  const titleLabel = display.year ? `${display.title} (${display.year})` : display.title;
  const metaParts = [humanSize(movie.size)];
  if (movie.meta && !movie.meta.error) {
    if (movie.meta.resolution) metaParts.push(movie.meta.resolution);
    if (movie.meta.hdr && movie.meta.hdr !== "SDR") metaParts.push(movie.meta.hdr);
    if (movie.meta.duration) metaParts.push(formatDuration(movie.meta.duration));
  }
  if (movie.archived) metaParts.push("Archived");

  $("deleteTargetName").textContent = titleLabel;
  $("deleteTargetPath").textContent = movie.localPath || movie.path;
  $("deleteTargetPath").style.display = movie.path !== titleLabel ? "" : "none";
  $("deleteTargetMeta").textContent = metaParts.filter(Boolean).join(" · ");
  $("deletePermanentCheck").checked = false;
  $("deletePermanentCheck").disabled = false;
  updateDeleteModalUI();

  const backdrop = $("deleteModalBackdrop");
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  setTimeout(() => $("cancelDeleteBtn").focus(), 40);
}

function closeDeleteModal(force = false) {
  if (deleteInFlight && !force) return;
  pendingDeleteMovie = null;
  const backdrop = $("deleteModalBackdrop");
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
}

async function confirmDeleteMovie() {
  if (!pendingDeleteMovie || deleteInFlight) return;
  const target = pendingDeleteMovie;
  const permanent = $("deletePermanentCheck").checked;
  const label = target._parsed ? target._parsed.title : target.name;
  const confirmBtn = $("confirmDeleteBtn");
  const cancelBtn = $("cancelDeleteBtn");
  const closeBtn = $("closeDeleteModalBtn");
  const permCheck = $("deletePermanentCheck");

  deleteInFlight = true;
  confirmBtn.disabled = true;
  cancelBtn.disabled = true;
  closeBtn.disabled = true;
  permCheck.disabled = true;
  confirmBtn.textContent = isLocalMovie(target) ? "Removing…" : (permanent ? "Deleting permanently…" : "Deleting…");

  try {
    const data = await lumex.deleteMovie(target.path, permanent);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to delete movie");

    host.allMovies = host.allMovies.filter((m) => m.path !== target.path);
    host.totalBytes = host.allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
    if (host.expandedPath === target.path) host.expandedPath = null;
    closeDeleteModal(true);
    validateLibrarySelection();
    renderMovies();
    renderFooterStatus();
    if (isLocalMovie(target)) {
      showToast(data.trashedLocal ? `Moved "${label}" to Trash / Recycle Bin` : `Removed "${label}" from library`, "ok");
    } else if (data.alreadyMissing) {
      showToast(`Removed "${label}" (was already missing in cloud storage)`, "ok");
    } else if (permanent) {
      showToast(`Permanently deleted "${label}"`, "ok");
    } else {
      showToast(`Deleted "${label}" from cloud storage`, "ok");
    }
  } catch (err) {
    showToast(err.message || "Failed to delete movie", "err");
  } finally {
    deleteInFlight = false;
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    closeBtn.disabled = false;
    permCheck.disabled = false;
    updateDeleteModalUI();
  }
}

$("closeDeleteModalBtn").addEventListener("click", () => closeDeleteModal());
$("cancelDeleteBtn").addEventListener("click", () => closeDeleteModal());
$("deleteModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("deleteModalBackdrop")) closeDeleteModal();
});
$("deletePermanentCheck").addEventListener("change", updateDeleteModalUI);
$("confirmDeleteBtn").addEventListener("click", confirmDeleteMovie);


return { openDeleteModal, closeDeleteModal };
}

window.LumexDeleteModal = { init: initDeleteModal };
})();
