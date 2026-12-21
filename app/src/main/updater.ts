import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { app, Notification, shell, type BrowserWindow } from "electron";
import { autoUpdater, type ProgressInfo, type UpdateInfo } from "electron-updater";
import type { UpdateState } from "../shared/types";
import { getDataDir } from "./config";
import { resolveIconPath } from "./tray";

const execFileAsync = promisify(execFile);

const GITHUB_OWNER = "LukasDahlgren";
const GITHUB_REPO = "Lumex";
const RELEASES_LATEST_URL = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const STORE_UPDATES_URL = "ms-windows-store://downloadsandupdates";
const CHECK_DELAY_MS = 8_000;
const CHECK_INTERVAL_MS = 10 * 60 * 1000;

let cachedGhToken: string | null | undefined = undefined;

function isMissingUpdateMetadata(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";
}

function cleanErrorMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw || "Update check failed.");
  if (text.includes("404") && text.includes("releases.atom")) {
    return "Private repo requires GitHub auth (run 'gh auth login' or save a token in github-token).";
  }
  const firstLine = text.split(/\r?\n/)[0] || text;
  const trimmed = firstLine.replace(/\s+/g, " ").trim();
  return trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed;
}

async function resolveGithubToken(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && cachedGhToken !== undefined) {
    return cachedGhToken;
  }

  const envToken = (process.env.LUMEX_GH_TOKEN || process.env.GH_TOKEN || "").trim();
  if (envToken) {
    cachedGhToken = envToken;
    return envToken;
  }

  try {
    const tokenFile = path.join(getDataDir(), "github-token");
    if (fs.existsSync(tokenFile)) {
      const fileToken = fs.readFileSync(tokenFile, "utf-8").trim();
      if (fileToken) {
        cachedGhToken = fileToken;
        return fileToken;
      }
    }
  } catch {
    // Ignore unreadable token file
  }

  const ghCandidates =
    process.platform === "win32"
      ? [
          // Never bare "gh": Windows would run a copy from the working folder first.
          "C:\\Program Files\\GitHub CLI\\gh.exe",
          path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "gh.exe"),
        ]
      : ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"];

  for (const bin of ghCandidates) {
    if (!bin) continue;
    try {
      const { stdout } = await execFileAsync(bin, ["auth", "token"], {
        timeout: 3_000,
        windowsHide: true,
      });
      const tok = String(stdout || "").trim();
      if (tok) {
        cachedGhToken = tok;
        return tok;
      }
    } catch {
      // Try next candidate
    }
  }

  cachedGhToken = null;
  return null;
}

async function configurePrivateFeedIfNeeded(forceRefresh = false): Promise<void> {
  if (!canSelfInstall()) return;
  const token = await resolveGithubToken(forceRefresh);
  if (token) {
    autoUpdater.setFeedURL({
      provider: "github",
      owner: GITHUB_OWNER,
      repo: GITHUB_REPO,
      private: true,
      token,
      releaseType: "release",
    });
  }
}

export interface UpdaterOptions {
  getMainWindow: () => BrowserWindow | null;
  beforeInstall: () => void;
  canInstall?: () => Promise<boolean>;
}

let updaterOpts: UpdaterOptions | null = null;
let initialized = false;
let checkInFlight = false;
// A background re-check while an update is already offered stays silent, so the
// download button never flickers away or disappears on a transient failure.
let quietCheck = false;
let checkPromise: Promise<UpdateState> | null = null;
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
  if (!app.isPackaged || process.windowsStore) return false;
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
    win.webContents.send("lumex:update-state", currentState);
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

function upToDate(manual: boolean): UpdateState {
  return setState({
    status: "not-available",
    latestVersion: app.getVersion(),
    percent: null,
    releaseUrl: releaseUrlForVersion(app.getVersion()),
    message: `Lumex v${app.getVersion()} is up to date.`,
    manual,
  });
}

// null means a newer Windows update is published and ready for electron-updater.
async function checkPublishedRelease(manual: boolean): Promise<UpdateState | null> {
  const token = await resolveGithubToken(manual);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": `Lumex/${app.getVersion()}`,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(
    `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`,
    {
      headers,
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (res.status === 404) {
    throw new Error(token
      ? "No published GitHub release could be found or accessed."
      : "Private repo requires 'gh auth login' or a github-token file.");
  }
  if (!res.ok) {
    throw new Error(`GitHub API returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    tag_name?: string;
    html_url?: string;
    assets?: { name: string }[];
  };
  const tag = String(data.tag_name || "").trim();
  const latest = tag.replace(/^v/i, "");
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(latest)) {
    throw new Error("GitHub release has no valid version tag.");
  }
  const releaseUrl = data.html_url || releaseUrlForVersion(latest);

  if (!isNewerVersion(latest, app.getVersion())) return upToDate(manual);

  const assets = data.assets || [];
  const hasDownload = assets.some(({ name }) => {
    if (process.platform === "win32") return /-win-.*-setup\.exe$/i.test(name);
    return process.platform === "darwin" && /\.(dmg|zip)$/i.test(name);
  });
  const hasWindowsMetadata = assets.some(({ name }) => name === "latest.yml");
  // A release is created before Actions finishes uploading its platform builds.
  if (!hasDownload || (canSelfInstall() && !hasWindowsMetadata)) return upToDate(manual);
  if (canSelfInstall()) return null;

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

export function getUpdateState(): UpdateState {
  return { ...currentState };
}

export function initAutoUpdater(options: UpdaterOptions): void {
  updaterOpts = options;
  if (initialized) return;
  initialized = true;

  if (process.windowsStore) {
    setState({ releaseUrl: STORE_UPDATES_URL, message: "Updates are managed by Microsoft Store." });
    return;
  }

  currentState = {
    ...currentState,
    currentVersion: app.getVersion(),
    canAutoInstall: canSelfInstall(),
  };

  if (canSelfInstall()) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowPrerelease = false;
    // Private GitHub release assets resolve to numeric API URLs, so blockmap-based
    // differential downloads stall retrying before falling back to a full download.
    autoUpdater.disableDifferentialDownload = true;
    autoUpdater.disableWebInstaller = true;

    autoUpdater.on("checking-for-update", () => {
      if (quietCheck) return;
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
        percent: null,
        releaseUrl: releaseUrlForVersion(latest),
        message: latest ? `Lumex v${latest} is available.` : "Update available.",
      });
    });

    autoUpdater.on("update-not-available", (info: UpdateInfo) => {
      setState({
        status: "not-available",
        latestVersion: info?.version || app.getVersion(),
        percent: null,
        message: `Lumex v${app.getVersion()} is up to date.`,
      });
    });

    autoUpdater.on("download-progress", (progress: ProgressInfo) => {
      const pct = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
      setState({
        status: "downloading",
        percent: pct,
        message: currentState.latestVersion
          ? `Downloading Lumex v${currentState.latestVersion} (${pct}%)...`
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
          ? `Lumex v${latest} is ready to install.`
          : "Update is ready to install.",
      });

      if (latest && notifiedVersion !== latest && Notification.isSupported()) {
        notifiedVersion = latest;
        try {
          new Notification({
            title: "Lumex Update Ready",
            body: `Version ${latest} has been downloaded. Restart Lumex to update.`,
            icon: resolveIconPath(false) ?? undefined,
          }).show();
        } catch {
          // Ignore notification failure
        }
      }
    });

    autoUpdater.on("error", (err: Error) => {
      // downloadUpdate handles failures and restores the download action.
      if (currentState.status === "downloading") return;
      // A build still being published is not an update-check failure.
      if (checkInFlight && isMissingUpdateMetadata(err)) return;
      if (quietCheck) return;
      setState({
        status: "error",
        percent: null,
        message: cleanErrorMessage(err),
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
  if (process.windowsStore) {
    if (manual) await openReleasePage();
    return getUpdateState();
  }
  if (checkInFlight || currentState.status === "downloading" || currentState.status === "downloaded") {
    return getUpdateState();
  }
  checkPromise = runCheck(manual);
  try {
    return await checkPromise;
  } finally {
    checkPromise = null;
  }
}

async function runCheck(manual: boolean): Promise<UpdateState> {
  checkInFlight = true;
  const offered = currentState.status === "available" ? currentState : null;
  quietCheck = !manual && offered !== null;
  try {
    if (!quietCheck) {
      setState({
        status: "checking",
        manual,
        message: "Checking for updates...",
      });
    }

    const releaseState = await checkPublishedRelease(manual);
    if (releaseState) return releaseState;

    await configurePrivateFeedIfNeeded(manual);
    await autoUpdater.checkForUpdates();
    return getUpdateState();
  } catch (err) {
    if (isMissingUpdateMetadata(err)) {
      return upToDate(manual);
    }
    if (quietCheck && offered) {
      return setState(offered);
    }
    return setState({
      status: "error",
      percent: null,
      manual,
      message: cleanErrorMessage(err),
    });
  } finally {
    checkInFlight = false;
    quietCheck = false;
  }
}

export async function downloadUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (!canSelfInstall()) {
    return openReleasePage();
  }
  // The button stays visible during a background re-check; let it finish first.
  if (checkPromise) await checkPromise;
  if (checkInFlight || currentState.status !== "available") {
    return { ok: false, error: "No update is ready to download." };
  }
  const availableState = currentState;
  setState({ status: "downloading", percent: 0, manual: false, message: "Downloading update..." });
  try {
    await autoUpdater.downloadUpdate();
    return { ok: true };
  } catch (err) {
    setState(availableState);
    return { ok: false, error: cleanErrorMessage(err) };
  }
}

export async function installUpdate(): Promise<{ ok: boolean; error?: string }> {
  if (updaterOpts?.canInstall && !(await updaterOpts.canInstall())) {
    return { ok: false, error: "Transfers are still running or queued. Install the update after they finish." };
  }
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
    await shell.openExternal(process.windowsStore ? STORE_UPDATES_URL : currentState.releaseUrl || RELEASES_LATEST_URL);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}
