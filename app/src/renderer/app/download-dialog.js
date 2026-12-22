/**
 * Download dialog (quality, smaller copies, size and time estimate) and Copy stream URL. Extracted from app.js;
 * app.js calls `window.LumexDownloadDialog.init(host)` where this code used to run. Stream and
 * throughput state is read and written through `host` getters and setters.
 */
(() => {
"use strict";

function initDownloadDialog(host) {
const {
  $, lumex, ICONS,
  escapeHtml, getMetaVideoCodec, humanSize, isLocalMovie, isRemoteMovie, movieAverageBitrate, movieLocation,
  pollJobs, refreshDriveThroughput, renderFooterStatus, showToast,
} = host;

// A single pass overlaps reading the original with conversion. The output bitrate
// determines local size, while input resolution, frame rate and resizing drive encoding time.
function downloadTimeEstimate(size, duration, meta, mode, cloudMBps, prioritizeSpeed) {
  if (!(size > 0) || !(cloudMBps > 0)) return "Unknown";
  const transfer = size / (cloudMBps * 1e6);
  const label = seconds => {
    if (seconds < 60) return "<1 min";
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    const remainder = minutes % 60;
    return `${Math.floor(minutes / 60)}h` + (remainder ? ` ${remainder}m` : "");
  };
  if (mode === "original") return label(transfer);
  if (!(duration > 0)) return `${label(transfer)} (download only)`;

  // Rough planning ranges from short 24 fps M3 fixture runs. The live ETA uses
  // actual output timestamps once the encoder starts.
  const hd = (meta.width > 0 && meta.height > 0)
    ? meta.width <= 1920 && meta.height <= 1080 : ["720p", "1080p"].includes(meta.resolution);
  const mac = host.appInfo?.platform === "darwin";
  const nativeScale = mac && ["HEVC", "H.264"].includes(getMetaVideoCodec(meta)) &&
    (meta.width > 1920 || meta.height > 1080) && meta.width <= 4096 && meta.height <= 2160;
  let range = [1.25, 2];
  if (hd) range = [3, 6];
  else if (mode === "1080p" && nativeScale) range = prioritizeSpeed ? [4, 9] : [3, 7];
  else if (mode === "1080p") range = [2, 3.5];
  else if (mac && prioritizeSpeed) range = [2, 3.25];
  const [slow, fast] = range;
  const workload = duration * Math.max(1, (meta.fps || 24) / 24);
  const lower = label(Math.max(transfer, workload / fast));
  const upper = label(Math.max(transfer, workload / slow));
  return lower === upper ? lower : `${lower}–${upper}`;
}

const COPIES = [
  { kind: "1080p", label: "1080p copy", kbps: 5160 },
  { kind: "4k", label: "4K copy, lower bitrate", kbps: 15_160 },
];
let copyTimer;

function downloadMovie(movie) {
  const dialog = $("downloadDialog");
  const mode = $("downloadMode");
  const slider = $("downloadSlider");
  const number = $("downloadMbps");
  const estimate = $("downloadEstimate");
  const cloudSpeed = $("downloadCloudSpeed");
  const prioritizeSpeed = $("downloadPrioritizeSpeed");
  prioritizeSpeed.checked = false;
  cloudSpeed.value = "";
  const meta = movie.meta?.error ? {} : (movie.meta || {});
  const duration = meta.duration || movie.progress?.durationSec || movie.facets?.runtimeMin * 60;
  const sourceMbps = movieAverageBitrate(movie) / 1e6 || (duration > 0 ? movie.size * 8 / duration / 1e6 : 0);
  const surround = meta.audioChannels >= 6 || (meta.audioChannels == null && /\b[567]\.1\b/.test(meta.audio || ""));
  const audioMbps = (meta.audioTracks ?? 1) * (surround ? 0.512 : 0.192);
  const formatSize = bytes => humanSize(bytes).replace(/([KMGT])B$/, "$1iB");
  const sourceSize = movie.size > 0 ? formatSize(movie.size) : "Unknown size";
  $("downloadTitle").textContent = movie._parsed?.title || movie.title || movie.name;
  $("downloadSource").textContent = [meta.resolution, sourceMbps > 0 && `${sourceMbps.toFixed(1)} Mbps`, sourceSize].filter(Boolean).join(" · ");
  mode.value = "original";
  let edited = false;

  // Copies finish and the queue moves while the dialog is open, so both are read again on every render.
  const readyCopies = () => (host.allMovies.find((entry) => entry.path === movie.path) || movie).copies || [];
  const chosenCopy = () => mode.value.startsWith("copy:") ? readyCopies().find((copy) => `copy:${copy.kind}` === mode.value) : undefined;
  let copyBusy = "";
  let confirmDelete = "";
  function renderCopies() {
    const section = $("downloadCopies");
    section.hidden = isRemoteMovie(movie);
    const ready = section.hidden ? [] : readyCopies();
    const options = COPIES.flatMap(({ kind, label }) => {
      const copy = ready.find((entry) => entry.kind === kind);
      return copy ? [{ value: `copy:${kind}`, text: `${label} · ${formatSize(copy.size)}` }] : [];
    });
    const present = Array.from(mode.querySelectorAll("option[data-copy]"));
    if (present.map((option) => option.textContent).join() !== options.map((option) => option.text).join()) {
      const chosen = mode.value;
      for (const option of present) option.remove();
      for (const { value, text } of options.reverse()) {
        const option = new Option(text, value);
        option.dataset.copy = "";
        mode.options[0].after(option);
      }
      mode.value = chosen;
      if (mode.selectedIndex < 0) {
        mode.value = "original";
        mode.onchange();
      }
    }
    const notUhd = meta.width > 0 && meta.height > 0 && meta.width <= 1920 && meta.height <= 1088;
    const rows = COPIES.map(({ kind, label, kbps }) => {
      const copy = ready.find((entry) => entry.kind === kind);
      const item = host.queueItems.find((entry) => entry.path === movie.path && entry.copy === kind);
      if (kind === "4k" && notUhd && !copy && !item) return "";
      let status;
      let action = "make";
      let text = "Make";
      if (copy) {
        status = `Ready · ${formatSize(copy.size)}`;
        action = "delete";
        text = confirmDelete === kind ? "Confirm delete" : "Delete";
      } else if (item?.state === "failed") {
        status = item.error || "Failed";
        action = "retry";
        text = "Try again";
      } else if (item) {
        const done = item.job?.conversion?.fraction;
        status = item.state === "queued" ? "In queue" : done > 0 ? `Converting · ${Math.min(99, Math.floor(done * 100))}%` : "Starting…";
        action = "cancel";
        text = "Cancel";
      } else {
        const rate = Math.min(kbps, sourceMbps > 0 ? sourceMbps * 750 + 160 : kbps);
        status = duration > 0 ? `About ${formatSize(rate * 125 * duration)}` : `About ${formatSize(rate * 125 * 3600)} per hour`;
      }
      return `<div class="download-copy-row"><span>${label}<small class="${item?.state === "failed" && !copy ? "is-error" : ""}">${escapeHtml(status)}</small></span>
        <button class="btn" type="button" data-copy-action="${action}" data-copy-kind="${kind}" aria-label="${text} ${label}"${copyBusy === kind ? " disabled" : ""}>${text}</button></div>`;
    }).join("");
    const box = $("downloadCopyRows");
    if (box.dataset.shown === rows) return;
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset.copyKind : "";
    box.dataset.shown = rows;
    box.innerHTML = rows;
    if (focused) box.querySelector(`[data-copy-kind="${focused}"]`)?.focus();
  }
  $("downloadCopyRows").onclick = async (event) => {
    const button = event.target.closest("button[data-copy-action]");
    if (!button || button.disabled) return;
    const { copyAction: action, copyKind: kind } = button.dataset;
    if (action === "delete" && confirmDelete !== kind) {
      confirmDelete = kind;
      renderCopies();
      return;
    }
    confirmDelete = "";
    copyBusy = kind;
    renderCopies();
    const item = host.queueItems.find((entry) => entry.path === movie.path && entry.copy === kind);
    try {
      const result = action === "make" ? await lumex.makeMovieCopy(movie.path, kind)
        : action === "delete" ? await lumex.deleteMovieCopy(movie.path, kind)
        : action === "retry" ? await lumex.retryDeepClean(item?.id)
        : await lumex.cancelDeepClean(item?.id);
      if (!result?.ok) throw new Error(result?.error || "Could not change this copy");
      if (action === "delete") await host.loadLibrary(false);
      await pollJobs();
    } catch (err) {
      showToast(err.message || "Could not change this copy", "err");
    } finally {
      copyBusy = "";
      renderCopies();
    }
  };

  function updateTime() {
    const measured = host.driveThroughput?.bitsPerSecond / 8e6;
    const fallback = measured > 0 ? Math.max(0.1, Math.round(measured * 10) / 10) : 40;
    cloudSpeed.placeholder = String(fallback);
    $("downloadSpeedBasis").textContent = cloudSpeed.value ? "(manual)" : measured > 0 ? "(measured)" : "(assumed)";
    const mbPerSecond = cloudSpeed.value ? cloudSpeed.valueAsNumber : measured > 0 ? measured : fallback;
    const copy = chosenCopy();
    $("downloadTime").textContent = downloadTimeEstimate(
      copy ? copy.size : movie.size, duration, meta, copy ? "original" : mode.value, mbPerSecond, prioritizeSpeed.checked);
  }
  cloudSpeed.oninput = updateTime;
  prioritizeSpeed.onchange = updateTime;
  function updateEstimate() {
    const copy = chosenCopy();
    const original = mode.value === "original" || Boolean(copy);
    $("downloadControls").hidden = original;
    prioritizeSpeed.disabled = original;
    number.disabled = original;
    slider.setAttribute("aria-valuetext", `${slider.value} Mbps`);
    estimate.classList.remove("is-larger");
    if (copy) {
      estimate.textContent = formatSize(copy.size);
      $("downloadHint").textContent = "Save the finished MP4 with HEVC video, stereo AAC audio and supported text subtitles.";
      return;
    }
    if (original) {
      estimate.textContent = sourceSize;
      $("downloadHint").textContent = "Save an unchanged copy with all embedded tracks.";
      return;
    }
    $("downloadHint").textContent = "Download and conversion run together. The MKV includes HEVC video, AAC audio and supported text subtitles. Dolby Vision and Atmos may be lost.";
    if (!number.validity.valid) {
      estimate.textContent = "Enter 0.5–200 Mbps";
      return;
    }
    const bytesPerSecond = (number.valueAsNumber + audioMbps) * 125000;
    const bytes = bytesPerSecond * (duration > 0 ? duration : 3600);
    const change = duration > 0 && movie.size > 0 ? Math.round((bytes / movie.size - 1) * 100) : 0;
    if (duration > 0) {
      // Match the minimum download budget plus the shared 256 MiB disk headroom.
      const minimum = Math.ceil(bytes * 1.05) + 288 * 1024 ** 2;
      $("downloadHint").textContent = `Allow about ${formatSize(minimum)} free, including a safety margin. ` + $("downloadHint").textContent;
    }
    estimate.textContent = `≈ ${formatSize(bytes)}` + (!(duration > 0) ? " per hour"
      : change ? ` · ${Math.abs(change)}% ${change > 0 ? "larger" : "smaller"}` : "");
    estimate.classList.toggle("is-larger", change > 0);
  }
  mode.onchange = () => {
    updateTime();
    if (!chosenCopy() && (!edited || !number.validity.valid)) {
      const target = mode.value === "1080p" ? 6 : 30;
      const mbps = sourceMbps > 0 ? Math.min(target, (sourceMbps - audioMbps) * 0.75) : target;
      slider.value = number.value = String(Math.max(0.5, Math.round(mbps * 10) / 10));
    }
    updateEstimate();
  };
  slider.oninput = () => {
    edited = true;
    number.value = slider.value;
    updateEstimate();
  };
  number.oninput = () => {
    edited = true;
    if (number.validity.valid) slider.value = number.value;
    updateEstimate();
  };
  $("downloadCancel").onclick = () => dialog.close();
  $("downloadForm").onsubmit = (event) => {
    event.preventDefault();
    const copy = chosenCopy();
    const choice = copy ? { copy: copy.kind } : mode.value === "original" ? undefined
      : { resolution: mode.value, videoKbps: Math.round(number.valueAsNumber * 1000),
          ...(prioritizeSpeed.checked ? { prioritizeSpeed: true } : {}) };
    dialog.close();
    void startMovieDownload(movie.path, choice);
  };
  renderCopies();
  mode.onchange();
  dialog.showModal();
  clearInterval(copyTimer);
  copyTimer = setInterval(() => dialog.open ? renderCopies() : clearInterval(copyTimer), 1000);
  refreshDriveThroughput();
}

async function startMovieDownload(path, choice) {
  try {
    const data = await lumex.downloadMovie(path, choice);
    if (data?.cancelled) return;
    if (!data?.ok) throw new Error(data?.error || "Could not start the download");
    showToast("Download started", "ok");
    pollJobs();
  } catch (err) {
    showToast(err.message || "Could not start the download", "err");
  }
}

async function copyUrl(movie, btnEl) {
  const moviePath = movie.path;
  const local = isLocalMovie(movie);
  let url = "";
  if (!local) {
    try {
      const ensureData = await lumex.ensureStream(movie.path);
      if (!ensureData || !ensureData.ok) {
        throw new Error((ensureData && ensureData.error) || "Failed to start local stream");
      }
      if (ensureData.streamBase) host.streamBase = ensureData.streamBase;
      if (ensureData.url) url = ensureData.url;
      host.streamRunning = true;
      renderFooterStatus();
    } catch (err) {
      showToast(err.message || "Failed to start local stream", "err");
      return;
    }
  } else {
    url = movieLocation(movie);
  }

  if (!url) url = movieLocation(movie);
  try {
    if (typeof lumex.copyText === "function") {
      await lumex.copyText(url);
    } else {
      await navigator.clipboard.writeText(url);
    }
    showToast(local ? "Local file path copied" : "Stream URL copied", "ok");
    if (btnEl) {
      btnEl.innerHTML = ICONS.check;
      btnEl.classList.add("copied");
      setTimeout(() => {
        btnEl.innerHTML = ICONS.copy;
        btnEl.classList.remove("copied");
      }, 1400);
    }
  } catch {
    showToast(local ? "Could not copy local file path to clipboard" : "Could not copy stream URL to clipboard", "err");
  }
}

return { downloadMovie, copyUrl };
}

window.LumexDownloadDialog = { init: initDownloadDialog };
})();
