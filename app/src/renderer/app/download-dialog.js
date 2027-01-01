/**
 * Download dialog (quality, size and time estimate) and Copy stream URL. Extracted from app.js;
 * app.js calls `window.LumexDownloadDialog.init(host)` where this code used to run. Stream and
 * throughput state is read and written through `host` getters and setters.
 */
(() => {
"use strict";

function initDownloadDialog(host) {
const {
  $, lumex, ICONS,
  getMetaVideoCodec, humanSize, isLocalMovie, movieAverageBitrate, movieLocation,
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
  const converted = [...mode.options].filter((option) => option.value !== "original");
  for (const option of converted) option.disabled = false;
  void lumex.getPerformanceSettings?.().then((status) => {
    if (status?.conversion?.downloads) return;
    for (const option of converted) option.disabled = true;
    mode.value = "original";
    $("downloadHint").textContent = "Converted downloads need NVIDIA or Apple video hardware. The original file is available.";
  }).catch(() => {});
  let edited = false;

  function updateTime() {
    const measured = host.driveThroughput?.bitsPerSecond / 8e6;
    const fallback = measured > 0 ? Math.max(0.1, Math.round(measured * 10) / 10) : 40;
    cloudSpeed.placeholder = String(fallback);
    $("downloadSpeedBasis").textContent = cloudSpeed.value ? "(manual)" : measured > 0 ? "(measured)" : "(assumed)";
    const mbPerSecond = cloudSpeed.value ? cloudSpeed.valueAsNumber : measured > 0 ? measured : fallback;
    $("downloadTime").textContent = downloadTimeEstimate(
      movie.size, duration, meta, mode.value, mbPerSecond, prioritizeSpeed.checked);
  }
  cloudSpeed.oninput = updateTime;
  prioritizeSpeed.onchange = updateTime;
  function updateEstimate() {
    const original = mode.value === "original";
    $("downloadControls").hidden = original;
    prioritizeSpeed.disabled = original;
    number.disabled = original;
    slider.setAttribute("aria-valuetext", `${slider.value} Mbps`);
    estimate.classList.remove("is-larger");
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
    if (!edited || !number.validity.valid) {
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
    const choice = mode.value === "original" ? undefined
      : { resolution: mode.value, videoKbps: Math.round(number.valueAsNumber * 1000),
          ...(prioritizeSpeed.checked ? { prioritizeSpeed: true } : {}) };
    dialog.close();
    void startMovieDownload(movie.path, choice);
  };
  mode.onchange();
  dialog.showModal();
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
