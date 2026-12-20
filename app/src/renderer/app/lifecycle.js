/**
 * App updates and quitting: the version button's update status and actions, and the dialog that
 * asks before quitting while transfers run. Extracted from app.js; app.js calls
 * `window.LumexAppLifecycle.init(host)` where this code used to run.
 */
(() => {
"use strict";

function initAppLifecycle(host) {
const { $, lumex, showToast } = host;

/* Auto-Updater UI */
let latestUpdateState = null;
let updateActionPending = false;
const versionBtn = $("versionBtn");

function renderUpdateAction() {
  const state = latestUpdateState;
  if (!state || !versionBtn) return;

  const available = state.status === "available";
  const downloading = state.status === "downloading";
  const downloaded = state.status === "downloaded";
  const hasUpdate = available || downloading || downloaded;

  versionBtn.classList.toggle("has-update", hasUpdate);
  versionBtn.disabled = downloading || updateActionPending;
  if (hasUpdate) versionBtn.hidden = false;

  $("versionLabel").toggleAttribute("hidden", hasUpdate);
  $("updateDownloadIcon").toggleAttribute("hidden", !available);
  $("updateRestartIcon").toggleAttribute("hidden", !downloaded);

  const progress = $("updateProgress");
  progress.hidden = !downloading;
  progress.textContent = downloading ? `${state.percent ?? 0}%` : "";

  if (!hasUpdate) {
    versionBtn.title = "Check for updates";
    versionBtn.removeAttribute("aria-label");
    return;
  }

  const version = state.latestVersion ? ` v${state.latestVersion}` : "";
  let label = state.canAutoInstall ? `Download Lumex${version}` : `Open Lumex${version} release downloads`;
  if (downloading) label = `Downloading Lumex${version} (${progress.textContent})`;
  if (downloaded) label = updateActionPending ? "Restarting Lumex…" : `Restart to install Lumex${version}`;
  versionBtn.title = label;
  versionBtn.setAttribute("aria-label", label);
}

function renderUpdateState(state) {
  if (!state || typeof state !== "object") return;
  latestUpdateState = state;
  renderUpdateAction();

  if (state.manual && state.status === "not-available") {
    showToast(state.message || `Lumex v${state.currentVersion} is up to date.`, "ok");
  } else if (state.manual && state.status === "error") {
    showToast(`Update check failed: ${state.message || "unknown error"}`, "err");
  }
}

if (versionBtn) {
  versionBtn.addEventListener("click", async () => {
    if (!lumex || updateActionPending) return;
    const state = latestUpdateState;
    const restarting = state?.status === "downloaded";
    const downloading = state?.status === "downloading";
    if (downloading) return;

    if (restarting || state?.status === "available") {
      updateActionPending = true;
      renderUpdateAction();
      let restartingSuccessfully = false;
      try {
        let result;
        if (restarting) {
          result = await lumex.installUpdate();
        } else if (state.canAutoInstall) {
          result = await lumex.downloadUpdate();
        } else {
          result = await lumex.openReleasePage();
        }
        if (!result?.ok) throw new Error(result?.error || "Update action failed.");
        restartingSuccessfully = restarting;
      } catch (err) {
        showToast(err.message || "Update action failed.", "err");
      } finally {
        updateActionPending = restartingSuccessfully;
        renderUpdateAction();
      }
      return;
    }

    if (typeof lumex.checkForUpdates !== "function") return;
    showToast("Checking for updates...");
    lumex.checkForUpdates().then(renderUpdateState).catch(() => {});
  });
}

if (lumex && typeof lumex.onUpdateState === "function") {
  lumex.onUpdateState((state) => {
    renderUpdateState(state);
  });
}

/* Quit confirmation while transfers run */
let quitConfirmAnswered = true;

function answerQuitConfirm(choice) {
  if (quitConfirmAnswered) return;
  quitConfirmAnswered = true;
  const dialog = $("quitConfirmDialog");
  if (dialog.open) dialog.close();
  lumex?.answerQuitPrompt?.(choice).catch(() => {});
}

function showQuitConfirm({ canBackground, hasTransfers, hasBrowserShare }) {
  const dialog = $("quitConfirmDialog");
  quitConfirmAnswered = false;
  const both = Boolean(hasTransfers && hasBrowserShare);
  const browserOnly = Boolean(hasBrowserShare && !hasTransfers);
  const headingEl = $("quitConfirmHeading");
  const hintEl = $("quitConfirmHint");
  const bgHintEl = $("quitConfirmBackgroundHint");
  const quitBtn = $("quitConfirmQuitBtn");
  const bgBtn = $("quitConfirmBackgroundBtn");
  const keepBtn = $("quitConfirmKeepBtn");

  if (headingEl) headingEl.textContent = "Quit Lumex?";
  if (hintEl) {
    hintEl.textContent = both
      ? "Lumex has active transfers and browser access running. Quitting will cancel active transfers, stop browser access, and sign out active browser sessions."
      : browserOnly
        ? "Browser access is currently running. Quitting will stop browser access and sign out active browser sessions."
        : "Lumex has active downloads or uploads. Quitting will cancel active and queued transfers.";
  }
  if (bgHintEl) {
    bgHintEl.textContent = both
      ? "Run in background to hide the window and keep transfers and browser access running from the tray."
      : browserOnly
        ? "Run in background to hide the window and keep browser access running from the tray."
        : "Run in background to hide the window and keep transferring from the tray.";
    bgHintEl.hidden = !canBackground;
  }
  if (quitBtn) {
    quitBtn.textContent = both
      ? "Quit and stop all"
      : browserOnly
        ? "Quit and stop browser access"
        : "Quit and cancel transfers";
  }
  if (bgBtn) bgBtn.hidden = !canBackground;
  if (keepBtn) keepBtn.textContent = canBackground ? "Keep open" : "Keep running";
  if (!dialog.open) dialog.showModal();
  keepBtn?.focus();
}

$("quitConfirmKeepBtn").addEventListener("click", () => answerQuitConfirm("keep"));
$("quitConfirmQuitBtn").addEventListener("click", () => answerQuitConfirm("quit"));
$("quitConfirmBackgroundBtn").addEventListener("click", () => answerQuitConfirm("background"));
$("quitConfirmDialog").addEventListener("close", () => answerQuitConfirm("keep"));

if (lumex && typeof lumex.onConfirmQuit === "function") {
  lumex.onConfirmQuit(showQuitConfirm);
}


return { renderUpdateState };
}

window.LumexAppLifecycle = { init: initAppLifecycle };
})();
