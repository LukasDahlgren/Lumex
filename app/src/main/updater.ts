import { app, Notification, shell, type BrowserWindow } from "electron";
import { autoUpdater, type ProgressInfo, type UpdateInfo } from "electron-updater";
import type { UpdateState } from "../shared/types";

const GITHUB_OWNER = "LukasDahlgren";
const GITHUB_REPO = "streaming";
const RELEASES_LATEST_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const CHECK_DELAY_MS = 8_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface UpdaterOptions {
  getMainWindow: () => BrowserWindow | null;
  beforeInstall: () => void;
}

let updaterOpts: UpdaterOptions | null = null;
let initialized = false;
let checkInFlight = false;
let startupTimer: NodeJS.Timeout | null = null;
let periodicTimer: NodeJS.Timeout | null = null;
let notifiedVersion: string | null = null;

let currentState: UpdateState = {
  status: "idle",
  currentVersion: app.getVersion(),
  latestVersion: null,
  percent: null,
  canAutoInstall: false,
  releaseUrl: RELEASES_LATEST_URL,
  message: null,
  manual: false,
};

function isPortableWindows(): boolean {
  return process.platform === "win32" && Boolean(process.env.PORTABLE_EXECUTABLE_DIR);
}

function canSelfInstall(): boolean {
  if (!app.isPackaged) return false;
  if (isPortableWindows()) return false;
  // Windows NSIS supports seamless in-place silent auto-update without code signing.
  // Unsigned macOS builds cannot use Squirrel/ShipIt in-place replacement cleanly,
  // so macOS checks GitHub Releases and opens the release download page.
  return process.platform === "win32";
}

function releaseUrlForVersion(version?: string | null): string {
  if (!version) return RELEASES_LATEST_URL;
  const clean = version.replace(/^v/i, "").trim();
  return clean
    ? `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${encodeURIComponent(clean)}`
    : RELEASES_LATEST_URL;
}

function setState(patch: Partial<UpdateState>): UpdateState {
  currentState = {
    ...currentState,
    currentVersion: app.getVersion(),
    canAutoInstall: canSelfInstall(),
    ...patch,
  };
  const win = updaterOpts?.getMainWindow() ?? null;
  if (win && !win.isDestroyed()) {
    win.webContents.send("gwatch:update-state", currentState);
  }
  return currentState;
}

function parseSemver(ver: string): [number, number, number] {
  const clean = ver.replace(/^v/i, "").split("-")[0] || "0.0.0";
  const parts = clean.split(".").map((n) => parseInt(n, 10) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function isNewerVersion(candidate: string, current: string): boolean {
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return true;
    if (a[i] < b[i]) return false;
  }
  return false;
}

async function checkGithubReleaseFallback(manual: boolean): Promise<UpdateState> {
  try {
    const res = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": `GWatch/${app.getVersion()}`,
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (res.status === 404) {
      return setState({
        status: "not-available",
        latestVersion: app.getVersion(),
        percent: null,
        releaseUrl: RELEASES_LATEST_URL,
        message: "No published GitHub releases found yet.",
        manual,
      });
    }
    if (!res.ok) {
      throw new Error(`GitHub API returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as { tag_name?: string; html_url?: string };
    const tag = String(data.tag_name || "").trim();
    const latest = tag.replace(/^v/i, "");
    const releaseUrl = data.html_url || releaseUrlForVersion(latest);

    if (latest && isNewerVersion(latest, app.getVersion())) {
      return setState({
        status: "available",
        latestVersion: latest,
        percent: null,
        canAutoInstall: false,
        releaseUrl,
        message: `Version ${latest} is available on GitHub Releases.`,
        manual,
      });
    }

    return setState({
      status: "not-available",
      latestVersion: latest || app.getVersion(),
      percent: null,
      releaseUrl,
      message: `GWatch v${app.getVersion()} is up to date.`,
      manual,
    });
  } catch (err) {
    return setState({
      status: "error",
      percent: null,
      message: err instanceof Error ? err.message : String(err),
      manual,
    });
  }
}

export function getUpdateState(): UpdateState {
  return { ...currentState };
}

export function initAutoUpdater(options: UpdaterOptions): void {
  updaterOpts = options;
  if (initialized) return;
  initialized = true;

  currentState = {
    ...currentState,
    currentVersion: app.getVersion(),
    canAutoInstall: canSelfInstall(),
  };

  if (canSelfInstall()) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;

    autoUpdater.on("checking-for-update", () => {
      setState({
        status: "checking",
        message: "Checking for updates...",
      });
    });

    autoUpdater.on("update-available", (info: UpdateInfo) => {
      const latest = info.version || null;
      setState({
        status: "available",
        latestVersion: latest,
        percent: 0,
        releaseUrl: releaseUrlForVersion(latest),
        message: latest ? `Downloading GWatch v${latest}...` : "Downloading update...",
      });
    });

    autoUpdater.on("update-not-available", (info: UpdateInfo) => {
      setState({
        status: "not-available",
        latestVersion: info?.version || app.getVersion(),
        percent: null,
        message: `GWatch v${app.getVersion()} is up to date.`,
      });
    });

    autoUpdater.on("download-progress", (progress: ProgressInfo) => {
      const pct = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
      setState({
        status: "downloading",
        percent: pct,
        message: currentState.latestVersion
          ? `Downloading GWatch v${currentState.latestVersion} (${pct}%)...`
          : `Downloading update (${pct}%)...`,
      });
    });

    autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
      const latest = info.version || currentState.latestVersion || null;
      setState({
        status: "downloaded",
        latestVersion: latest,
        percent: 100,
        releaseUrl: releaseUrlForVersion(latest),
        message: latest
          ? `GWatch v${latest} is ready to install.`
          : "Update is ready to install.",
      });

      if (latest && notifiedVersion !== latest && Notification.isSupported()) {
        notifiedVersion = latest;
        try {
          new Notification({
            title: "GWatch Update Ready",
            body: `Version ${latest} has been downloaded. Restart GWatch to update.`,
          }).show();
        } catch {
          // Ignore notification failure
        }
      }
    });

    autoUpdater.on("error", (err: Error) => {
      setState({
        status: "error",
        percent: null,
        message: err?.message || "Update check failed.",
      });
    });
  }

  if (app.isPackaged) {
    startupTimer = setTimeout(() => {
      void checkForUpdates(false);
    }, CHECK_DELAY_MS);
    startupTimer.unref?.();

    periodicTimer = setInterval(() => {
      void checkForUpdates(false);
    }, CHECK_INTERVAL_MS);
    periodicTimer.unref?.();
  }
}

export function stopAutoUpdater(): void {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (periodicTimer) {
    clearInterval(periodicTimer);
    periodicTimer = null;
  }
}

export async function checkForUpdates(manual = false): Promise<UpdateState> {
  if (checkInFlight) {
    return getUpdateState();
  }
  checkInFlight = true;
  try {
    setState({
      status: "checking",
      manual,
      message: "Checking for updates...",
    });

    if (!canSelfInstall()) {
      return await checkGithubReleaseFallback(manual);
    }

    await autoUpdater.checkForUpdates();
    return getUpdateState();
  } catch (err) {
    return setState({
      status: "error",
      percent: null,
      manual,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    checkInFlight = false;
  }
}

export async function downloadUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (!canSelfInstall()) {
    await openReleasePage();
    return { ok: true };
  }
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function installUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (!canSelfInstall() || currentState.status !== "downloaded") {
    await openReleasePage();
    return { ok: true };
  }
  try {
    updaterOpts?.beforeInstall();
    setTimeout(() => {
      // isSilent = true (NSIS silently replaces the old build in-place), isForceRunAfter = true
      autoUpdater.quitAndInstall(true, true);
    }, 100);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function openReleasePage(): Promise<{ ok: boolean }> {
  try {
    await shell.openExternal(currentState.releaseUrl || RELEASES_LATEST_URL);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
