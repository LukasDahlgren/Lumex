/**
 * Transfers: polls copy, upload, download and import jobs plus the Deep Clean queue, renders them in
 * the sidebar job list and on a transfer's movie page, and runs their pause, stop and dismiss
 * actions. Extracted from app.js; app.js calls `window.LumexTransfers.init(host)` where this code
 * used to run. Library state is read through `host` getters.
 */
(() => {
"use strict";

function initTransfers(host) {
const {
  $, lumex, ICONS, SIDEBAR_JOB_ICONS,
  basenameFromPath, escapeHtml, formatSpeed, formatTimeShort, humanSize, parseTitle, safeImageUrl, summarizeUrl,
  showToast, loadLibrary, openMoviePage, playMovie, refreshCloudState, renderMoviePage,
} = host;

const seenDoneJobIds = new Set();
let lastExtPids = new Set();
/** The other computer reuses its list for 30 seconds, and finds a new movie's artwork after the transfer ends. */
const REMOTE_ARTWORK_RELOAD_MS = 35_000;
const REMOTE_ARTWORK_RELOADS = 3;
let remoteArtworkTimer = 0;
let pendingStopJob = null;

function remoteDeviceLabel(job) {
  if (!job?.remote) return "";
  return String(job.deviceName || "").trim() || "Another device";
}

function getJobPct(st) {
  if (!st) return null;
  if (st.percentage != null) return Number(st.percentage);
  if (st.percent != null) return Number(st.percent);
  return null;
}

function getJobExact(st) {
  if (!st) return false;
  if (st.exact !== undefined) return Boolean(st.exact);
  return getJobPct(st) != null || Boolean(st.totalBytes);
}

function getJobElapsed(j, st) {
  if (st && st.elapsed != null) return Number(st.elapsed);
  if (j && typeof j.startedAt === "number" && j.startedAt > 0) {
    const startMs = j.startedAt > 1e12 ? j.startedAt : j.startedAt * 1000;
    const diff = (Date.now() - startMs) / 1000;
    if (diff >= 0 && diff < 86400 * 30) return diff;
  }
  return null;
}

function transferFileName(job) {
  return job.filename || (job.localPath ? basenameFromPath(job.localPath) : "");
}
function transferMovie(job) {
  const name = transferFileName(job);
  return host.allMovies.find(movie => movie.name === name || (name && basenameFromPath(movie.path) === name));
}

/** The library movie a sidebar job belongs to, once one exists. */
function sidebarJobMovie(entry) {
  if (entry.source === "dc") return host.allMovies.find((movie) => movie.path === entry.item.path) || null;
  return transferMovie(entry.job) || null;
}

/** A job opens its movie page: the library movie when there is one, otherwise a page built from the file name. */
function canOpenSidebarJob(entry) {
  return Boolean(sidebarJobMovie(entry) || (entry.source === "job" && !entry.job.external && transferFileName(entry.job)));
}

/** A view-only movie for a transfer that has no library entry yet. Its path never reaches the main process. */
function transferPageMovie(entry, poster) {
  const { job } = entry;
  const name = transferFileName(job);
  const auto = parseTitle(name);
  return {
    path: `transfer:${entry.key}`,
    name,
    source: "transfer",
    isVideo: false,
    _parsed: { title: auto.title || name, year: auto.year, isCustom: false, auto },
    poster,
    size: Number.isSafeInteger(job.sourceBytes) && job.sourceBytes > 0 ? job.sourceBytes : 0,
    transfer: entry,
  };
}

function openSidebarJob(entry) {
  const movie = sidebarJobMovie(entry);
  if (movie) {
    if (host.moviePage?.path !== movie.path) openMoviePage(movie);
    return;
  }
  if (!canOpenSidebarJob(entry) || host.moviePage?.jobKey === entry.key) return;
  const parsed = parseTitle(transferFileName(entry.job));
  // Freeze the artwork so a late poster lookup doesn't restart the description request.
  const poster = safeImageUrl(transferPosterCache.get(`${parsed.title}|${parsed.year || ""}`) || "");
  openMoviePage(transferPageMovie(entry, poster), -1, { jobKey: entry.key, jobPoster: poster });
}

/** Resolves the page's movie; a transfer page turns into the library movie once the upload lands. */
function moviePageMovie(page = host.moviePage) {
  if (!page) return null;
  if (page.discover) return page.discoverMovie;
  if (!page.jobKey) return host.allMovies.find((entry) => entry.path === page.path) || null;
  const entry = sidebarJobs.find((job) => job.key === page.jobKey);
  const finished = entry ? entry.state === "done" && sidebarJobMovie(entry) : page.lastJobEntry && sidebarJobMovie(page.lastJobEntry);
  if (finished) {
    // Keep the loaded description when only the artwork URL differs.
    const [title, year] = JSON.parse(page.metadataKey || "[]");
    if (page.description && finished._parsed.title === title && (finished._parsed.year ?? null) === year) {
      page.metadataKey = JSON.stringify([finished._parsed.title, finished._parsed.year, safeImageUrl(finished.poster)]);
    }
    page.path = finished.path;
    page.jobKey = null;
    page.lastJobEntry = null;
    return finished;
  }
  if (!entry) return null;
  page.lastJobEntry = entry;
  return transferPageMovie(entry, page.jobPoster);
}

function moviePageTransferActions(entry) {
  const { job, state } = entry;
  const button = (action, label, icon, variant = "", extra = "") =>
    `<button class="btn ${variant}" type="button" data-sj-action="${action}" data-sj-key="${escapeHtml(entry.key)}" ${extra}>${icon}<span>${escapeHtml(label)}</span></button>`;
  if (state === "running" || state === "paused") {
    if (job.remote) return "";
    const paused = state === "paused";
    return [
      job.canPause ? button("pause", paused ? "Resume" : "Pause", paused ? SIDEBAR_JOB_ICONS.resume : SIDEBAR_JOB_ICONS.pause, "", pendingTransferPause.has(job.id) ? "disabled" : "") : "",
      button("stop", "Stop", SIDEBAR_JOB_ICONS.stop),
    ].join("");
  }
  if (state === "queued") return job.remote ? "" : button("stop", "Remove from queue", SIDEBAR_JOB_ICONS.remove);
  if (state === "failed" || state === "stopped") return button("remove", "Dismiss", SIDEBAR_JOB_ICONS.remove);
  return "";
}

/** Patches the live transfer section in place so polling keeps focus and the bar's width transition. */
function patchMoviePageTransfer() {
  const section = $("moviePageTransfer");
  const entry = host.moviePage?.jobKey && sidebarJobs.find((job) => job.key === host.moviePage.jobKey);
  if (!section || !entry) return;
  const parts = renderSidebarJobCard(entry);
  const label = entry.type.label;
  const verb = entry.state !== "running" ? label : { Upload: "Uploading", Download: "Downloading" }[label] || "Transferring";
  const device = remoteDeviceLabel(entry.job);
  const deviceBadge = device ? `<span class="sidebar-job-device">${escapeHtml(device)}</span>` : "";
  patchHtml(section.querySelector(".movie-page-transfer-head"),
    `<span class="movie-page-transfer-type">${entry.type.icon}${escapeHtml(verb)}${deviceBadge}</span>${parts.size ? `<span class="movie-page-transfer-size">${escapeHtml(parts.size)}</span>` : ""}`);
  patchProgress(section.querySelector(".movie-page-transfer-progress"), parts.progress);
  patchHtml(section.querySelector(".movie-page-transfer-rest"), parts.rest);
  patchHtml(section.querySelector(".movie-page-transfer-actions"), moviePageTransferActions(entry));
}
function transferTitle(job) {
  const movie = transferMovie(job);
  const raw = job.filename || (job.localPath ? basenameFromPath(job.localPath) : "") || (job.url ? summarizeUrl(job.url)?.label : "") || job.id;
  return movie?._parsed?.title || parseTitle(raw).title || raw;
}

const transferPosterCache = new Map();
function renderTransferThumbnail(job) {
  const raw = job.filename || (job.localPath || "").split(/[\\/]/).pop() || "";
  const parsed = parseTitle(raw);
  const movie = host.allMovies.find(m => m.name === raw);
  const key = `${parsed.title}|${parsed.year || ""}`;
  const poster = safeImageUrl(movie?.poster || transferPosterCache.get(key) || "");
  if (!poster && parsed.title && !transferPosterCache.has(key)) {
    transferPosterCache.set(key, "");
    (async () => {
      try {
        const data = await lumex.searchPosters(parsed.title, parsed.year);
        const result = (data?.results || [])[0];
        transferPosterCache.set(key, safeImageUrl(result?.posterUrl || result?.url || ""));
      } catch { /* Keep the placeholder when artwork is unavailable. */ }
    })();
  }
  return `<div class="transfer-thumbnail">${poster ? `<img src="${escapeHtml(poster)}" alt="" referrerpolicy="no-referrer">` : ICONS.film}</div>`;
}

function describeSourceTransfer(source) {
  if (!source) return "";
  const downloading = source.complete
    ? "Source download complete"
    : `Source download ${formatSpeed(source.speed) || "0 B/s"}`;
  const buffer = `RAM buffer ${humanSize(source.bufferedBytes)} / ${humanSize(source.bufferCapacity)}`;
  const waiting = source.waitingForRclone ? " · Source waiting for rclone" : "";
  return `${downloading} · ${buffer}${waiting}`;
}

function openStopConfirm(job) {
  if (!job) return;
  pendingStopJob = job;
  const info = !job.filename && job.url ? summarizeUrl(job.url) : null;
  const label = job.filename || (job.localPath ? basenameFromPath(job.localPath) : "") || (info ? info.label : job.url) || job.id;
  const isQueued = job.status === "queued";

  const metaParts = [];
  if (job.external) metaParts.push(`External CLI · PID ${job.pid}`);
  const st = job.stats;
  if (st) {
    const pct = getJobPct(st);
    if (pct != null && Number.isFinite(pct)) metaParts.push(`${pct.toFixed(1)}%`);
    if (st.bytes != null && st.totalBytes) metaParts.push(`${humanSize(st.bytes)} / ${humanSize(st.totalBytes)}`);
    if (st.speed > 0) metaParts.push(formatSpeed(st.speed));
    if (st.eta != null) metaParts.push(`ETA ${formatTimeShort(st.eta)}`);
  } else if (job.log) {
    metaParts.push(job.log);
  }

  $("stopModalHeading").textContent = isQueued ? "Cancel queued transfer?" : "Stop active transfer?";
  $("stopTargetName").textContent = label;
  $("stopTargetMeta").textContent = metaParts.join(" · ");
  $("stopTargetMeta").style.display = metaParts.length ? "" : "none";
  $("stopModalHint").textContent = isQueued
    ? "This will remove the transfer from the queue before it starts."
    : "This will terminate the rclone process immediately and discard upload progress so far.";
  $("confirmStopBtn").textContent = isQueued ? "Remove from queue" : "Stop transfer";
  $("cancelStopBtn").textContent = isQueued ? "Keep queued" : job.status === "paused" ? "Keep paused" : "Keep running";

  const backdrop = $("stopModalBackdrop");
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  setTimeout(() => $("cancelStopBtn").focus(), 40);
}

function closeStopConfirm() {
  pendingStopJob = null;
  const backdrop = $("stopModalBackdrop");
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
}

async function cancelTransferJob(jobId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    const data = await lumex.cancelJob(jobId);
    if (!data || !data.ok) throw new Error((data && data.error) || "Failed to stop transfer");
    showToast("Transfer stopped", "info");
    pollJobs();
  } catch (err) {
    showToast(err.message || "Failed to stop transfer", "err");
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

const pendingTransferPause = new Set();

function isPendingTransfer(job) {
  return job.status === "running" || job.status === "queued" || job.status === "paused";
}

async function toggleTransferPause(job, button) {
  if (!job?.canPause || pendingTransferPause.has(job.id)) return;
  pendingTransferPause.add(job.id);
  if (button) button.disabled = true;
  try {
    const result = await lumex.setJobPaused(job.id, job.status !== "paused");
    if (!result?.ok) showToast(result?.error || "Transfer action failed", "err");
  } catch {
    showToast("Transfer action failed", "err");
  } finally {
    pendingTransferPause.delete(job.id);
    if (button) button.disabled = false;
    await pollJobs();
  }
}

function remoteArtworkMissing() {
  return host.allMovies.some((movie) => movie.source === "remote" && !movie.poster);
}

/** Reload a few times after a transfer or an incomplete load, until every movie on the other computer has its poster. */
function followRemoteArtwork(reloadsLeft = REMOTE_ARTWORK_RELOADS) {
  clearTimeout(remoteArtworkTimer);
  if (!reloadsLeft || !host.remoteHostState?.enabled) return;
  remoteArtworkTimer = setTimeout(async () => {
    if (host.isQuitting || !host.remoteHostState?.enabled) return;
    await loadLibrary(false, { keepContextMenu: true, artworkReload: true });
    if (remoteArtworkMissing()) followRemoteArtwork(reloadsLeft - 1);
  }, REMOTE_ARTWORK_RELOAD_MS);
}

async function pollJobs() {
  clearTimeout(window._jobsPollTimer);
  if (host.isQuitting) return;
  try {
    const jobs = (await lumex.getJobs()) || {};
    const allEntries = Object.values(jobs).reverse();
    // Local background Deep Clean runs come from the Deep Clean queue; remote ones render here.
    const entries = allEntries.filter((j) => !j.queueId || j.remote);
    const activeCount = allEntries.filter(isPendingTransfer).length;
    const currentDoneIds = new Set(allEntries.filter((j) => j.status === "done").map((j) => j.id));
    let newlyDone = false;
    for (const id of currentDoneIds) {
      if (!seenDoneJobIds.has(id)) {
        seenDoneJobIds.add(id);
        newlyDone = true;
      }
    }
    for (const id of seenDoneJobIds) {
      if (!currentDoneIds.has(id)) seenDoneJobIds.delete(id);
    }
    await refreshDeepCleanQueue();

    const currentExtPids = new Set(entries.filter((j) => j.external).map((j) => j.pid));
    let extFinished = false;
    for (const pid of lastExtPids) {
      if (!currentExtPids.has(pid)) {
        extFinished = true;
        break;
      }
    }
    lastExtPids = currentExtPids;

    window._allJobsById = jobs;
    renderSidebarJobs(buildSidebarJobs(entries, deepCleanItems));
    if (host.moviePage?.jobKey) renderMoviePage();

    if (newlyDone) {
      // Finished transfers (local or remote) may have added a movie or joined an app folder.
      await loadLibrary(false);
      if (lumex.getCloudState) await refreshCloudState();
      followRemoteArtwork();
    } else if (extFinished) {
      showToast("CLI transfer finished — click Sync to update library", "info");
    }

    const delay = activeCount > 0 || deepCleanItems.some((item) => item.state === "running") ? 2500 : 6000;
    if (!host.isQuitting && document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, delay);
    }
  } catch {
    if (!host.isQuitting && document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, 6000);
    }
  }
}

let deepCleanItems = [];
let deepCleanIdleOnly = false;
let movieCopyTempDisk = false;

async function refreshDeepCleanQueue() {
  if (window.LumexLabs && !window.LumexLabs.isEnabled("deepCleanTools")) {
    deepCleanItems = [];
    deepCleanIdleOnly = false;
    return;
  }
  let state;
  try { state = await lumex.getDeepCleanQueue(); } catch { return; }
  deepCleanItems = Array.isArray(state?.items) ? state.items : [];
  deepCleanIdleOnly = state?.idleOnly === true;
  movieCopyTempDisk = state?.tempDisk === true;
}

const COPY_LABELS = { "1080p": "1080p", "4k": "4K" };

/* Sidebar jobs: one full card for the selected job, then compact rows (three visible, the rest scroll). */
const SIDEBAR_JOB_STATE_ORDER = { running: 0, paused: 1, queued: 2, failed: 3, stopped: 4, done: 5 };
let sidebarJobs = [];
let sidebarJobSelectedKey = null;
let sidebarJobsSummary = "";

function sidebarJobType(job) {
  if (job.external) return { label: "CLI transfer", icon: SIDEBAR_JOB_ICONS.cli };
  if (job.kind === "clean" && job.queueId) return { label: "Deep Clean", icon: SIDEBAR_JOB_ICONS.clean };
  if (job.kind === "clean") return { label: "Clean", icon: SIDEBAR_JOB_ICONS.clean };
  if (job.kind === "upload" || job.kind === "copy" || job.kind === "move" || job.localPath) return { label: "Upload", icon: SIDEBAR_JOB_ICONS.upload };
  if (job.kind === "download") return { label: "Download", icon: SIDEBAR_JOB_ICONS.download };
  if (job.kind === "copyurl") return { label: "Import", icon: SIDEBAR_JOB_ICONS.download };
  return { label: "Transfer", icon: SIDEBAR_JOB_ICONS.download };
}

function lastLogLine(log) {
  return String(log || "").trim().split("\n").pop() || "";
}

function buildSidebarJobs(transfers, deepCleans) {
  const list = [];
  const queuedTransfers = transfers.filter((j) => j.status === "queued").reverse();
  for (const job of transfers) {
    const state = { error: "failed", cancelled: "stopped" }[job.status] || job.status;
    if (!(state in SIDEBAR_JOB_STATE_ORDER)) continue;
    list.push({
      key: `job:${job.id}`,
      source: "job",
      job,
      state,
      type: sidebarJobType(job),
      title: transferTitle(job),
      position: queuedTransfers.indexOf(job) + 1,
    });
  }
  const waitingIds = deepCleans.filter((item) => item.state === "queued").map((item) => item.id);
  for (const item of deepCleans) {
    const name = basenameFromPath(item.path);
    const job = item.job;
    let state = item.state === "failed" ? "failed" : item.state === "running" ? "running" : "queued";
    if (state === "running" && job?.status === "paused") state = "paused";
    list.push({
      key: `dc:${item.id}`,
      source: "dc",
      item,
      job,
      state,
      type: item.copy ? { label: `${COPY_LABELS[item.copy]} copy`, icon: SIDEBAR_JOB_ICONS.phone } : { label: "Deep Clean", icon: SIDEBAR_JOB_ICONS.clean },
      title: parseTitle(name).title || name,
      fileName: name,
      position: waitingIds.indexOf(item.id) + 1,
      lastWaiting: waitingIds.length > 0 && waitingIds[waitingIds.length - 1] === item.id,
    });
  }
  // Stable sort keeps the newest transfer first within each state.
  return list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => (SIDEBAR_JOB_STATE_ORDER[a.entry.state] - SIDEBAR_JOB_STATE_ORDER[b.entry.state]) || (a.index - b.index))
    .map(({ entry }) => entry);
}

function sidebarJobButton(action, entry, icon, label, extra = "") {
  return `<button class="sidebar-job-btn${action === "stop" || action === "remove" ? " is-danger" : ""}" type="button" data-sj-action="${action}" data-sj-key="${escapeHtml(entry.key)}" aria-label="${escapeHtml(`${label}: ${entry.title}`)}" title="${escapeHtml(label)}" ${extra}>${icon}</button>`;
}

/** Progress of a job that converts while it reads the original: a custom download or a smaller copy. */
function conversionDetails(d, job, sourceSize) {
  const src = job.sourceStats;
  const progress = job.conversion;
  d.size = src ? `${humanSize(src.bytesRead)} of ${humanSize(sourceSize)} read` : `Source ${humanSize(sourceSize)}`;
  d.indeterminate = !progress;
  d.pct = progress ? Math.min(99, progress.fraction * 100) : null;
  d.left = progress?.fraction >= 1 ? "Finishing conversion…"
    : progress ? `Converting · ${d.pct.toFixed(0)}%` : "Preparing conversion…";
  if (job.downloadDecoder) {
    const decoder = job.downloadDecoder === "nvdec" ? "NVDEC" : job.downloadDecoder === "cpu-fallback" ? "CPU fallback" : "CPU";
    d.note = `${decoder} decoding · NVENC encoding`;
  }
  if (progress?.eta > 0 && Date.now() - progress.updatedAt < 15_000) {
    d.right = `~${formatTimeShort(progress.eta)} left`;
  } else if (src?.speed > 0) d.right = formatSpeed(src.speed);
  d.speedTitle = describeSourceTransfer(src);
  return d;
}

// Returns { size, pct, bar, left, right, note } for the selected card.
function sidebarJobDetails(entry) {
  const { job, state } = entry;
  const d = { size: "", pct: null, indeterminate: false, left: "", right: "", note: "", tone: "" };
  if (entry.source === "dc") {
    const total = Number.isSafeInteger(job?.sourceBytes) && job.sourceBytes > 0 ? job.sourceBytes : 0;
    d.size = total ? `Original ${humanSize(total)}` : "";
    if (state === "failed") {
      d.left = "Failed";
      d.tone = "error";
      d.note = `${entry.item.error || `${entry.type.label} failed.`} The original movie is unchanged.`;
      return d;
    }
    if (state === "queued") {
      d.left = entry.position ? `Queued · ${entry.position}` : "Queued";
      d.note = "Starts after earlier Deep Cleans and copies. Transfers finish at full speed first.";
      return d;
    }
    const src = job?.sourceStats;
    if (!job || job.status === "queued") {
      d.left = "Waiting for a free transfer slot";
      return d;
    }
    // Once the original has been read, a copy is only being verified and published.
    if (entry.item.copy && !src?.complete && total) return conversionDetails(d, job, total);
    if (src && Number.isFinite(src.bytesRead) && total > 0 && !src.complete) {
      d.pct = Math.min(99.9, Math.max(0, src.bytesRead / total * 100));
      d.size = `${humanSize(src.bytesRead)} of ${humanSize(total)} read`;
      const speed = state === "running" && src.speed > 0 ? formatSpeed(src.speed) : "";
      d.left = `${d.pct.toFixed(0)}%${speed ? ` · ${speed}` : ""}`;
      d.right = state === "paused" ? "Paused" : src.speed > 0 ? `~${formatTimeShort((total - src.bytesRead) / src.speed)} left` : "Measuring speed…";
      d.note = "Progress is the share of the original read. The re-encoded size is not known yet.";
      return d;
    }
    d.indeterminate = state === "running";
    d.left = state === "paused" ? "Paused" : lastLogLine(job.log) || "Starting…";
    return d;
  }

  const st = job.stats;
  const sourceSize = Number.isSafeInteger(job.sourceBytes) && job.sourceBytes > 0 ? job.sourceBytes : 0;
  if (state === "done") {
    const movie = transferMovie(job);
    const size = job.savedBytes || movie?.size || sourceSize;
    d.size = size ? humanSize(size) : "";
    d.left = entry.type.label === "Upload" ? "Uploaded" : entry.type.label === "Download" ? "Downloaded" : "Done";
    d.tone = "done";
    return d;
  }
  if (state === "failed" || state === "stopped") {
    d.size = sourceSize ? `Source ${humanSize(sourceSize)}` : "";
    d.left = state === "failed" ? "Failed" : "Stopped";
    d.tone = state === "failed" ? "error" : "";
    d.note = state === "failed" ? lastLogLine(job.log) : "";
    return d;
  }
  if (state === "queued") {
    d.size = sourceSize ? `Source ${humanSize(sourceSize)}` : "";
    d.left = entry.position ? `Queued · ${entry.position}` : "Queued";
    return d;
  }
  if (job.kind === "download" && (job.conversion || job.sourceStats) && sourceSize) return conversionDetails(d, job, sourceSize);
  if (!st) {
    d.indeterminate = state === "running";
    d.left = state === "paused" ? "Paused" : lastLogLine(job.log) || "Starting…";
    if (job.external) d.note = `PID ${job.pid ?? ""} · started without --rc, so exact % and ETA are unavailable`;
    if (sourceSize) d.size = `Source ${humanSize(sourceSize)}`;
    return d;
  }
  const exact = getJobExact(st);
  const tilde = exact ? "" : "~";
  const pct = getJobPct(st);
  // Without a known output total (streamed remux uploads), rclone reports 0%; show activity, not a fake percentage.
  if (pct != null && Number.isFinite(pct) && (st.totalBytes > 0 || pct > 0)) d.pct = Math.min(100, Math.max(0, pct));
  else d.indeterminate = state === "running";
  if (st.bytes != null && st.totalBytes) d.size = `${humanSize(st.bytes)} of ${humanSize(st.totalBytes)}`;
  else if (st.bytes > 0) d.size = `${tilde}${humanSize(st.bytes)} streamed${sourceSize ? ` · source ${humanSize(sourceSize)}` : ""}`;
  else if (sourceSize) d.size = `Source ${humanSize(sourceSize)}`;
  const leftParts = [];
  if (d.pct != null) leftParts.push(`${d.pct.toFixed(0)}%`);
  if (state === "running" && st.speed > 0) leftParts.push(`${tilde}${formatSpeed(st.speed)}`);
  d.left = leftParts.join(" · ");
  if (state === "paused") {
    d.right = "Paused";
  } else if (st.eta != null) {
    d.right = `${st.etaEstimated || !exact ? "~" : ""}${formatTimeShort(st.eta)} left`;
  } else {
    const elapsed = getJobElapsed(job, st);
    d.right = elapsed != null ? `${formatTimeShort(elapsed)} elapsed` : !exact ? "Measuring speed…" : "";
  }
  d.speedTitle = describeSourceTransfer(job.sourceStats);
  if (job.external) d.note = `PID ${job.pid ?? ""} · live rclone telemetry`;
  return d;
}

function sidebarJobActions(entry) {
  const { job, state } = entry;
  const buttons = [];
  if (entry.source === "dc") {
    if (state === "queued") {
      buttons.push(sidebarJobButton("up", entry, SIDEBAR_JOB_ICONS.up, "Move up", entry.position <= 1 ? "disabled" : ""));
      buttons.push(sidebarJobButton("down", entry, SIDEBAR_JOB_ICONS.down, "Move down", entry.lastWaiting ? "disabled" : ""));
      buttons.push(sidebarJobButton("remove", entry, SIDEBAR_JOB_ICONS.remove, `Cancel ${entry.type.label}`));
    } else if (state === "failed") {
      buttons.push(sidebarJobButton("retry", entry, SIDEBAR_JOB_ICONS.retry, "Retry"));
      buttons.push(sidebarJobButton("remove", entry, SIDEBAR_JOB_ICONS.remove, "Remove from queue"));
    } else {
      if (job?.canPause) {
        const paused = state === "paused";
        buttons.push(sidebarJobButton("pause", entry, paused ? SIDEBAR_JOB_ICONS.resume : SIDEBAR_JOB_ICONS.pause, paused ? "Resume" : "Pause", pendingTransferPause.has(job.id) ? "disabled" : ""));
      }
      buttons.push(sidebarJobButton("stop", entry, SIDEBAR_JOB_ICONS.stop, `Stop ${entry.type.label}`));
    }
    return buttons.join("");
  }
  if (state === "running" || state === "paused") {
    if (job.remote) return "";
    if (job.canPause) {
      const paused = state === "paused";
      buttons.push(sidebarJobButton("pause", entry, paused ? SIDEBAR_JOB_ICONS.resume : SIDEBAR_JOB_ICONS.pause, paused ? "Resume" : "Pause", pendingTransferPause.has(job.id) ? "disabled" : ""));
    }
    buttons.push(sidebarJobButton("stop", entry, SIDEBAR_JOB_ICONS.stop, "Stop transfer"));
  } else if (state === "queued") {
    if (job.remote) return "";
    buttons.push(sidebarJobButton("stop", entry, SIDEBAR_JOB_ICONS.remove, "Remove from queue"));
  } else {
    if (state === "done" && job.kind !== "download" && transferMovie(job)) buttons.push(sidebarJobButton("play", entry, SIDEBAR_JOB_ICONS.play, "Play"));
    buttons.push(sidebarJobButton("remove", entry, SIDEBAR_JOB_ICONS.remove, "Dismiss"));
  }
  return buttons.join("");
}

function renderSidebarJobCard(entry) {
  const d = sidebarJobDetails(entry);
  const thumbJob = entry.source === "dc" ? { filename: entry.fileName } : entry.job;
  const device = entry.source === "job" ? remoteDeviceLabel(entry.job) : "";
  const pathTitle = entry.source === "dc" ? entry.item.path : (entry.job.filename || entry.job.localPath || entry.job.url || "");
  // The poster and title open the movie page; the action buttons stay separate controls.
  const openable = canOpenSidebarJob(entry);
  const openTag = openable ? "button" : "div";
  const openAttrs = openable
    ? ` type="button" data-sj-open="${escapeHtml(entry.key)}" aria-label="${escapeHtml(`Open ${entry.title}`)}" title="${escapeHtml(pathTitle)}"`
    : "";
  const deviceBadge = device ? `<span class="sidebar-job-device" title="${escapeHtml(`Running on ${device}`)}">${escapeHtml(device)}</span>` : "";
  const head = `<${openTag} class="sidebar-job-open"${openAttrs}>${renderTransferThumbnail(thumbJob)}
    <span class="sidebar-job-info">
      <span class="sidebar-job-type">${entry.type.icon}<span>${escapeHtml(entry.type.label)}</span>${deviceBadge}</span>
      <span class="sidebar-job-name sidebar-job-marquee"${openable ? "" : ` title="${escapeHtml(pathTitle)}"`}><span class="sidebar-job-marquee-text">${escapeHtml(entry.title)}</span></span>
      <span class="sidebar-job-size sidebar-job-marquee"${d.size ? "" : " hidden"}><span class="sidebar-job-marquee-text" data-sj-size>${escapeHtml(d.size)}</span></span>
    </span></${openTag}>
    <div class="sidebar-job-actions">${sidebarJobActions(entry)}</div>`;
  const progress = d.pct != null
    ? `<div class="job-progress-track${entry.state === "paused" ? " is-paused" : ""}"><div class="job-progress-fill" style="width:${d.pct}%"></div></div>`
    : d.indeterminate ? `<div class="job-progress-track"><div class="job-progress-fill indeterminate"></div></div>` : "";
  const toneClass = d.tone ? ` is-${d.tone}` : "";
  const stats = (d.left || d.right)
    ? `<div class="sidebar-job-stats"><span class="sidebar-job-left${toneClass}"${d.speedTitle ? ` title="${escapeHtml(d.speedTitle)}"` : ""}>${escapeHtml(d.left)}</span>${d.right ? `<span class="sidebar-job-right${entry.state === "paused" ? " is-paused" : ""}">${escapeHtml(d.right)}</span>` : ""}</div>`
    : "";
  const note = d.note ? `<div class="sidebar-job-note${d.tone === "error" ? " is-error" : ""}">${escapeHtml(d.note)}</div>` : "";
  return { head, size: d.size, progress, rest: stats + note };
}

function renderSidebarJobRow(entry) {
  const d = entry.state === "running" || entry.state === "paused" ? sidebarJobDetails(entry) : null;
  const status = {
    // Percent when the total is known; otherwise time left (minutes are enough here), then speed.
    running: d?.pct != null ? `${d.pct.toFixed(0)}%`
      : /left$/.test(d?.right || "") ? d.right.replace(/(\d+[hm]) \d+[ms] left$/, "$1 left")
        : d?.left || "Running",
    paused: "Paused",
    queued: "Queued",
    failed: "Failed",
    stopped: "Stopped",
    done: "Done",
  }[entry.state];
  const device = entry.source === "job" ? remoteDeviceLabel(entry.job) : "";
  const metaLabel = device ? `${device} · ${status}` : `${entry.type.label} · ${status}`;
  const aria = device
    ? `Show ${entry.title}, ${entry.type.label} on ${device}, ${status}`
    : `Show ${entry.title}, ${entry.type.label}, ${status}`;
  return `<button class="sidebar-job-row" type="button" data-sj-select="${escapeHtml(entry.key)}" aria-label="${escapeHtml(aria)}">
    <span class="sidebar-job-dot is-${entry.state}" aria-hidden="true"></span>
    <span class="sidebar-job-row-title">${escapeHtml(entry.title)}</span>
    <span class="sidebar-job-row-status${entry.state === "failed" ? " is-error" : ""}">${escapeHtml(metaLabel)}</span>
  </button>`;
}

// Long names and size lines scroll back and forth instead of being cut off.
function updateSidebarJobMarquees(root) {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) return;
  for (const box of root.querySelectorAll(".sidebar-job-marquee")) {
    if (!box.clientWidth) continue;
    const overflow = box.scrollWidth - box.clientWidth;
    const scrolling = overflow > 1;
    box.classList.toggle("is-overflowing", scrolling);
    if (!scrolling) continue;
    const distance = overflow + 12;
    const prev = Number(box.dataset.distance || 0);
    // Ignore tiny width changes from ticking numbers so the animation stays smooth.
    if (Math.abs(prev - distance) < 6) continue;
    box.dataset.distance = String(distance);
    box.style.setProperty("--marquee-distance", `${distance}px`);
    box.style.setProperty("--marquee-duration", `${Math.max(4, distance / 30 / 0.7).toFixed(1)}s`);
  }
}

function patchHtml(el, markup) {
  if (el.innerHTML !== markup) el.innerHTML = markup;
}

function patchProgress(progressEl, markup) {
  const fill = progressEl.querySelector(".job-progress-fill");
  const template = document.createElement("template");
  template.innerHTML = markup;
  const nextTrack = template.content.firstElementChild;
  const nextFill = nextTrack?.querySelector?.(".job-progress-fill");
  if (fill && nextFill && fill.className === nextFill.className) {
    // Keep the bar mounted so its width transition survives polling.
    fill.parentElement.className = nextTrack.className;
    fill.style.width = nextFill.style.width;
  } else {
    patchHtml(progressEl, markup);
  }
}

function renderSidebarJobs(list) {
  sidebarJobs = list;
  const box = $("sidebarJobs");
  box.hidden = list.length === 0;
  if (!list.length) {
    sidebarJobSelectedKey = null;
    $("sidebarJobCard").innerHTML = "";
    $("sidebarJobRows").innerHTML = "";
    announceSidebarJobs(list);
    return;
  }
  // The first job is the default; a picked job stays selected until it leaves the list.
  if (!list.some((entry) => entry.key === sidebarJobSelectedKey)) sidebarJobSelectedKey = list[0].key;
  const selected = list.find((entry) => entry.key === sidebarJobSelectedKey);
  const card = $("sidebarJobCard");
  const parts = renderSidebarJobCard(selected);
  if (card.dataset.key !== selected.key) {
    card.dataset.key = selected.key;
    card.innerHTML = `<div class="sidebar-job-top"></div><div class="sidebar-job-progress"></div><div class="sidebar-job-rest"></div>`;
    card.classList.remove("is-entering");
    void card.offsetWidth;
    card.classList.add("is-entering");
  }
  // The size line changes on every poll; update its text in place so the scrolling text doesn't restart.
  const top = card.querySelector(".sidebar-job-top");
  const headShape = parts.head.replace(/<span class="sidebar-job-size[\s\S]*?<\/span><\/span>/, "");
  if (top.dataset.shape !== headShape) {
    top.dataset.shape = headShape;
    top.innerHTML = parts.head;
  } else {
    const size = top.querySelector("[data-sj-size]");
    if (size.textContent !== parts.size) size.textContent = parts.size;
    size.parentElement.hidden = !parts.size;
  }
  updateSidebarJobMarquees(top);
  patchProgress(card.querySelector(".sidebar-job-progress"), parts.progress);
  patchHtml(card.querySelector(".sidebar-job-rest"), parts.rest);

  const rows = $("sidebarJobRows");
  const others = list.filter((entry) => entry !== selected);
  const existing = new Map(Array.from(rows.children, (row) => [row.dataset.sjSelect, row]));
  others.forEach((entry, index) => {
    const markup = renderSidebarJobRow(entry);
    let row = existing.get(entry.key);
    if (row) {
      existing.delete(entry.key);
      const t = document.createElement("template");
      t.innerHTML = markup;
      const next = t.content.firstElementChild;
      if (row.innerHTML !== next.innerHTML) row.innerHTML = next.innerHTML;
      if (row.getAttribute("aria-label") !== next.getAttribute("aria-label")) row.setAttribute("aria-label", next.getAttribute("aria-label"));
    } else {
      const t = document.createElement("template");
      t.innerHTML = markup;
      row = t.content.firstElementChild;
    }
    if (rows.children[index] !== row) rows.insertBefore(row, rows.children[index] || null);
  });
  for (const row of existing.values()) row.remove();
  rows.hidden = others.length === 0;
  announceSidebarJobs(list);
}

// Announce only summary changes, not every progress tick.
function announceSidebarJobs(list) {
  const count = (state) => list.filter((entry) => entry.state === state).length;
  const parts = [];
  if (count("running")) parts.push(`${count("running")} running`);
  if (count("paused")) parts.push(`${count("paused")} paused`);
  if (count("queued")) parts.push(`${count("queued")} queued`);
  if (count("failed")) parts.push(`${count("failed")} failed`);
  if (count("done")) parts.push(`${count("done")} done`);
  const summary = parts.length ? `Jobs: ${parts.join(", ")}` : "";
  if (summary === sidebarJobsSummary) return;
  sidebarJobsSummary = summary;
  $("sidebarJobsStatus").textContent = summary;
}

async function runSidebarJobAction(action, entry, btn) {
  const { job, item } = entry;
  if (action === "pause") { await toggleTransferPause(job, btn); return; }
  if (action === "play") {
    const movie = transferMovie(job);
    if (movie) playMovie(movie, btn);
    return;
  }
  if (action === "stop" && (entry.source === "job" || (item.state === "running" && job))) {
    openStopConfirm(job);
    return;
  }
  btn.disabled = true;
  try {
    let result;
    if (entry.source === "dc") {
      if (action === "retry") result = await lumex.retryDeepClean(item.id);
      else if (action === "up" || action === "down") result = await lumex.moveDeepClean(item.id, action);
      else result = await lumex.cancelDeepClean(item.id);
    } else {
      result = await lumex.dismissJob(job.id);
    }
    if (!result?.ok) throw new Error(result?.error || "Job action failed");
  } catch (err) {
    showToast(err.message || "Job action failed", "err");
    btn.disabled = false;
  }
  await pollJobs();
}

$("sidebarJobs").addEventListener("click", (event) => {
  const actionBtn = event.target.closest("button[data-sj-action]");
  if (actionBtn) {
    if (actionBtn.disabled) return;
    const entry = sidebarJobs.find((job) => job.key === actionBtn.dataset.sjKey);
    if (entry) void runSidebarJobAction(actionBtn.dataset.sjAction, entry, actionBtn);
    return;
  }
  const open = event.target.closest("button[data-sj-open]");
  if (open) {
    const entry = sidebarJobs.find((job) => job.key === open.dataset.sjOpen);
    if (entry) openSidebarJob(entry);
    return;
  }
  const row = event.target.closest("button[data-sj-select]");
  if (!row) return;
  sidebarJobSelectedKey = row.dataset.sjSelect;
  renderSidebarJobs(sidebarJobs);
});

$("closeStopModalBtn").addEventListener("click", closeStopConfirm);
$("cancelStopBtn").addEventListener("click", closeStopConfirm);
$("stopModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("stopModalBackdrop")) closeStopConfirm();
});

$("confirmStopBtn").addEventListener("click", async () => {
  if (!pendingStopJob) return;
  const targetId = pendingStopJob.id;
  const btn = $("confirmStopBtn");
  btn.disabled = true;
  btn.textContent = "Stopping…";
  try {
    await cancelTransferJob(targetId, btn);
    closeStopConfirm();
  } finally {
    btn.disabled = false;
  }
});


return { followRemoteArtwork, remoteArtworkMissing,
  /** Sidebar entries from the last poll: transfers first, then Deep Clean items. */
  get sidebarJobs() { return sidebarJobs; },
  /** The background queue: Deep Cleans, and smaller copies (items with `copy`). */
  get deepCleanItems() { return deepCleanItems; },
  get deepCleanIdleOnly() { return deepCleanIdleOnly; },
  set deepCleanIdleOnly(value) { deepCleanIdleOnly = value; },
  get movieCopyTempDisk() { return movieCopyTempDisk; },
  set movieCopyTempDisk(value) { movieCopyTempDisk = value; },
  pollJobs,
  refreshDeepCleanQueue,
  runSidebarJobAction,
  closeStopConfirm,
  moviePageMovie,
  patchMoviePageTransfer,
  buildSidebarJobs,
  renderSidebarJobCard,
  renderSidebarJobRow,
  renderTransferThumbnail,
};
}

window.LumexTransfers = { init: initTransfers };
})();
