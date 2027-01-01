/**
 * Edit movie dialog: display title and year, poster URL with TMDB poster search, the raw file name,
 * and the Reprobe and Clean shortcuts. Extracted from app.js; app.js calls
 * `window.LumexEditModal.init(host)` where this code used to run and reads the movie being edited
 * through `editModal.editingMovie`.
 */
(() => {
"use strict";

function initEditModal(host) {
const {
  $, lumex, ICONS,
  canCleanCloudMovie, escapeHtml, humanSize, isLocalMovie, isMovieMissing, parseTitle, renderBadges, resolveDisplay, safeImageUrl,
  showToast, openCleanConfirmModal, pollPosters, renderMovies, reprobeMovie,
} = host;

/** Unlike cleaning, this is for movies that are already clean too: those keep their picture subtitles. */
function canConvertSubtitles(movie) {
  return movie.isVideo !== false && !isLocalMovie(movie) && !isMovieMissing(movie) && Boolean(window.LumexLabs?.isEnabled("trackTools"));
}

let editingMovie = null;
let editDisplayTouched = false;
let editPosterTouched = false;

const editFields = ["editTitleInput", "editYearInput", "editPosterInput", "editRawInput"];
const editToggles = $("editModalBackdrop").querySelectorAll("button[aria-controls]");

function setEditFieldsOpen(button, open) {
  const panel = $(button.getAttribute("aria-controls"));
  panel.hidden = !open;
  editToggles.forEach((trigger) => {
    if (trigger.getAttribute("aria-controls") === panel.id) {
      trigger.setAttribute("aria-expanded", String(open));
    }
  });
  if (open) {
    const input = button.dataset.editFocus ? $(button.dataset.editFocus) : panel.querySelector("input");
    input.focus();
  }
}

function updateEditSaveState() {
  $("editMovieFooter").hidden = !editFields.some((id) => {
    const input = $(id);
    return input.value.trim() !== input.defaultValue;
  });
}

function updateEditModalHints() {
  if (!editingMovie) return;
  const rawVal = $("editRawInput").value.trim();
  const auto = parseTitle(rawVal || editingMovie.name);
  const rawChanged = Boolean(rawVal && rawVal !== editingMovie.name);
  $("editRenameNotice").classList.toggle("visible", rawChanged);

  if (!editDisplayTouched) {
    $("editTitleInput").value = auto.title;
    $("editYearInput").value = auto.year || "";
  }

  const titleVal = $("editTitleInput").value.trim();
  const yearVal = $("editYearInput").value.trim();
  const isCustom = editDisplayTouched && (titleVal !== auto.title || yearVal !== (auto.year || ""));
  $("resetDisplayBtn").style.display = isCustom ? "" : "none";
  $("editDisplayHint").textContent = isCustom
    ? `From filename: ${auto.title}${auto.year ? " " + auto.year : ""}`
    : "Title and year are taken from the filename.";
  $("editMovieTitle").textContent = titleVal || auto.title;
  $("editMovieYear").textContent = yearVal || "Set year";
  $("editMovieSize").textContent = humanSize(editingMovie.size);
  $("editMovieFilename").textContent = rawVal || editingMovie.name;
  updateEditSaveState();
}

function renderEditPosterPreview(url) {
  const box = $("editPosterPreview");
  const safeUrl = safeImageUrl(url);
  if (safeUrl) {
    box.innerHTML = `<img src="${escapeHtml(safeUrl)}" alt="Poster preview" referrerpolicy="no-referrer" />`;
  } else {
    box.innerHTML = ICONS.film;
  }
}

function updateEditPosterHints() {
  if (!editingMovie) return;
  const customVal = $("editPosterInput").value.trim();
  const hasCustom = editPosterTouched && Boolean(customVal);
  $("resetPosterBtn").style.display = hasCustom ? "" : "none";
  $("editPosterHint").textContent = hasCustom
    ? "Using a custom poster."
    : "Search by title and year or paste an image URL.";
  renderEditPosterPreview(hasCustom ? customVal : (editingMovie.poster || ""));

  $("posterPickerGrid").querySelectorAll(".poster-choice").forEach((el) => {
    el.classList.toggle("active", Boolean(customVal) && el.dataset.url === customVal);
  });
  updateEditSaveState();
}

async function searchPostersForModal() {
  const title = $("editTitleInput").value.trim() || (editingMovie ? editingMovie._parsed.title : "");
  const year = $("editYearInput").value.trim();
  if (!title) {
    showToast("Enter a movie title first", "err");
    return;
  }
  const picker = $("posterPicker");
  const grid = $("posterPickerGrid");
  const btn = $("findPostersBtn");
  picker.classList.add("open");
  grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">Searching TMDB, IMDb &amp; iTunes…</div>`;
  btn.disabled = true;
  try {
    const data = await lumex.searchPosters(title, year);
    if (data && data.error) throw new Error(data.error);
    const items = ((data && data.results) || []).filter((item) => Boolean(safeImageUrl(item?.posterUrl || item?.url || "")));
    if (!items.length) {
      grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">No posters found for "${escapeHtml(title)}". Try tweaking the title or pasting an image URL.</div>`;
      return;
    }
    const currentUrl = $("editPosterInput").value.trim();
    grid.innerHTML = items.map((item) => {
      const fullUrl = safeImageUrl(item.posterUrl || item.url || "");
      const thumbUrl = safeImageUrl(item.thumb || "") || fullUrl;
      const label = [item.title, item.year].filter(Boolean).join(" · ");
      const isAct = currentUrl && currentUrl === fullUrl;
      return `
        <button class="poster-choice ${isAct ? "active" : ""}" type="button" data-url="${escapeHtml(fullUrl)}" title="${escapeHtml(label)} (${escapeHtml(item.source || "")})">
          <img src="${escapeHtml(thumbUrl)}" alt="${escapeHtml(item.title || "")}" loading="lazy" referrerpolicy="no-referrer" />
          <div class="poster-choice-meta">${escapeHtml(item.year || item.source || "")} ${escapeHtml(item.title || "")}</div>
        </button>`;
    }).join("");
  } catch (err) {
    grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">${escapeHtml(err.message || "Poster search failed")}</div>`;
  } finally {
    btn.disabled = false;
  }
}

let editFromFileDetails = false;

function openEditModal(movie, fromFileDetails = false) {
  editFromFileDetails = fromFileDetails;
  editingMovie = movie;
  const display = resolveDisplay(movie);
  editDisplayTouched = display.isCustom;
  const ovPoster = (movie.override && typeof movie.override.poster === "string") ? movie.override.poster.trim() : "";
  editPosterTouched = Boolean(ovPoster);
  $("editReprobeBtn").hidden = !movie.isVideo || isMovieMissing(movie);
  $("editCleanBtn").hidden = !canCleanCloudMovie(movie);
  $("editSubtitleTextBtn").hidden = !canConvertSubtitles(movie);

  const filePath = (movie.localPath || movie.path).replace(/\\/g, "/");
  const folder = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/") + 1) : "";
  $("editFolderPrefix").textContent = folder;
  $("editFolderPrefix").title = folder;
  const local = isLocalMovie(movie);
  $("editMovieFileLabel").textContent = local ? "Local file" : "Cloud file";
  $("editMovieBadges").innerHTML = renderBadges(movie);
  $("editRenameNotice").textContent = local ? "Renames local file" : "Renames in cloud";
  $("editFilenameHint").textContent = local
    ? "Renames the original file on this computer."
    : "Renames the cloud file without transferring it.";
  const initialValues = [display.title, display.year || "", ovPoster, movie.name];
  editFields.forEach((id, index) => {
    $(id).value = $(id).defaultValue = initialValues[index];
  });
  editToggles.forEach((button) => setEditFieldsOpen(button, false));
  $("posterPicker").classList.remove("open");
  $("posterPickerGrid").innerHTML = "";
  updateEditModalHints();
  updateEditPosterHints();

  const backdrop = $("editModalBackdrop");
  backdrop.inert = false;
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  backdrop.querySelector(".modal-body").scrollTop = 0;
  $("closeEditModalBtn").focus();
}

function closeEditModal() {
  if ($("saveEditBtn").disabled) return;
  const fromMoviePage = host.moviePage && host.moviePage.path === editingMovie?.path;
  editingMovie = null;
  const backdrop = $("editModalBackdrop");
  backdrop.inert = true;
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
  if (fromMoviePage) {
    const edit = $("moviePageContent").querySelector('.movie-page-file-details [data-page-action="edit"]');
    (editFromFileDetails && edit ? edit : $("moviePageOptionsButton")).focus({ preventScroll: true });
  }
}

async function saveEditModal() {
  const saveBtn = $("saveEditBtn");
  if (!editingMovie || saveBtn.disabled || $("editMovieFooter").hidden) return;
  const newName = $("editRawInput").value.trim();
  if (!newName) {
    showToast("Raw filename cannot be empty", "err");
    setEditFieldsOpen($("editFilenameToggle"), true);
    return;
  }
  if (newName.includes("/") || newName.includes("\\") || newName === "." || newName === "..") {
    showToast("Filename cannot contain slashes", "err");
    setEditFieldsOpen($("editFilenameToggle"), true);
    return;
  }

  const posterVal = $("editPosterInput").value.trim();
  if (editPosterTouched && posterVal && !/^https:\/\//i.test(posterVal)) {
    showToast("Poster URL must start with https://", "err");
    setEditFieldsOpen($("editPosterToggle"), true);
    return;
  }

  const auto = parseTitle(newName);
  const titleVal = $("editTitleInput").value.trim();
  const yearVal = $("editYearInput").value.trim();
  const rawChanged = newName !== editingMovie.name;
  const shouldClearDisplay = !editDisplayTouched || (titleVal === auto.title && yearVal === (auto.year || ""));
  const shouldClearPoster = !editPosterTouched || !posterVal;

  const payload = {
    path: editingMovie.path,
    newName: rawChanged ? newName : "",
    clearDisplay: shouldClearDisplay,
    displayTitle: shouldClearDisplay ? "" : (titleVal || auto.title),
    displayYear: shouldClearDisplay ? "" : yearVal,
    clearPoster: shouldClearPoster,
    posterUrl: shouldClearPoster ? "" : posterVal,
  };

  const prevText = saveBtn.textContent;
  const modalBody = $("editModalBackdrop").querySelector(".modal-body");
  modalBody.inert = true;
  saveBtn.disabled = true;
  const local = isLocalMovie(editingMovie);
  saveBtn.textContent = rawChanged ? (local ? "Renaming local file…" : "Renaming in cloud…") : "Saving…";

  try {
    const data = await lumex.renameMovie(payload);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to save changes");

    const oldPath = editingMovie.path;
    if (data.path) editingMovie.path = data.path;
    if (host.moviePage?.path === oldPath) host.moviePage.path = editingMovie.path;
    for (const entry of host.moviePageTrail) if (entry.path === oldPath && !entry.discover) entry.path = editingMovie.path;
    if (host.searchOrigin?.movie?.path === oldPath) host.searchOrigin.movie.path = editingMovie.path;
    for (const entry of host.searchOrigin?.movieTrail || []) if (entry.path === oldPath) entry.path = editingMovie.path;
    if (data.name) editingMovie.name = data.name;
    if (data.localPath) editingMovie.localPath = data.localPath;
    editingMovie.override = data.override || null;
    editingMovie.archived = Boolean(editingMovie.override && editingMovie.override.archived);
    editingMovie.favorite = Boolean(editingMovie.override && editingMovie.override.favorite);
    editingMovie.posterKey = data.posterKey || editingMovie.posterKey;
    editingMovie.poster = data.poster || null;
    editingMovie.posterPending = Boolean(data.posterPending);
    editingMovie.originalTitle = data.originalTitle;
    editingMovie._parsed = resolveDisplay(editingMovie);

    saveBtn.disabled = false;
    closeEditModal();
    renderMovies();
    if (data.posterPending) {
      setTimeout(pollPosters, 1000);
    }
    showToast(rawChanged ? (local ? "Renamed local file" : "Renamed in cloud storage") : "Movie updated", "ok");
  } catch (err) {
    showToast(err.message || "Failed to save changes", "err");
  } finally {
    modalBody.inert = false;
    saveBtn.disabled = false;
    saveBtn.textContent = prevText;
  }
}

editToggles.forEach((button) => button.addEventListener("click", () => {
  setEditFieldsOpen(button, Boolean(button.dataset.editFocus) || button.getAttribute("aria-expanded") === "false");
}));
$("editTitleInput").addEventListener("input", () => { editDisplayTouched = true; updateEditModalHints(); });
$("editYearInput").addEventListener("input", () => { editDisplayTouched = true; updateEditModalHints(); });
$("editRawInput").addEventListener("input", updateEditModalHints);
$("editPosterInput").addEventListener("input", () => { editPosterTouched = true; updateEditPosterHints(); });
$("resetDisplayBtn").addEventListener("click", () => {
  editDisplayTouched = false;
  updateEditModalHints();
});
$("resetPosterBtn").addEventListener("click", () => {
  editPosterTouched = false;
  $("editPosterInput").value = "";
  updateEditPosterHints();
});
$("editReprobeBtn").addEventListener("click", () => { if (editingMovie) void reprobeMovie(editingMovie, $("editReprobeBtn")); });
$("editCleanBtn").addEventListener("click", () => { if (editingMovie) { const movie = editingMovie; closeEditModal(); openCleanConfirmModal(movie); } });
$("editSubtitleTextBtn").addEventListener("click", async () => {
  if (!editingMovie) return;
  const button = $("editSubtitleTextBtn");
  button.disabled = true;
  try {
    const result = await lumex.convertPictureSubtitles(editingMovie.path);
    if (!result?.ok) throw new Error(result?.error || "Could not start converting subtitles");
    showToast("Converting subtitles in Transfers", "ok");
  } catch (err) {
    showToast(err.message || "Could not start converting subtitles", "err");
  } finally {
    button.disabled = false;
  }
});
$("findPostersBtn").addEventListener("click", searchPostersForModal);
$("posterPickerGrid").addEventListener("click", (e) => {
  const choice = e.target.closest(".poster-choice[data-url]");
  if (!choice) return;
  $("editPosterInput").value = choice.dataset.url;
  editPosterTouched = true;
  updateEditPosterHints();
});
$("closeEditModalBtn").addEventListener("click", closeEditModal);
$("cancelEditBtn").addEventListener("click", closeEditModal);
$("saveEditBtn").addEventListener("click", saveEditModal);
$("editModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("editModalBackdrop")) closeEditModal();
});
editFields.forEach((id) => {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveEditModal();
    }
  });
});


return {
  /** The movie open in the dialog, or null. */
  get editingMovie() { return editingMovie; },
  /** Whether the user typed or picked a poster since the dialog opened. */
  get editPosterTouched() { return editPosterTouched; },
  openEditModal,
  closeEditModal,
  updateEditPosterHints,
  renderEditPosterPreview,
  searchPostersForModal,
};
}

window.LumexEditModal = { init: initEditModal };
})();
