import { execFileSync } from "node:child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";

export const REPO_ROOT: string = path.resolve(__dirname, "..", "..", "..");
export const DEV_DATA_DIR: string = path.join(REPO_ROOT, ".lumex-dev");
export const REMOTE_NAME: string = (process.env.GMOVIE_REMOTE || "movies-crypt").replace(/:+$/, "");
export const DRIVE_NAME: string = (process.env.GMOVIE_DRIVE_REMOTE || "gdrive").replace(/:+$/, "");
export const REMOTE: string = `${REMOTE_NAME}:`;
export const DRIVE_REMOTE: string = `${DRIVE_NAME}:`;
export const TMDB_API_KEY: string = readTmdbApiKey();

function readTmdbApiKey(): string {
  const inherited = process.env.TMDB_API_KEY?.trim() || "";
  if (inherited || process.platform !== "win32") return inherited;
  // Launchers can keep an older environment after the user updates Windows settings.
  try {
    const regExe = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
    const output = execFileSync(regExe, ["query", "HKCU\\Environment", "/v", "TMDB_API_KEY"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.match(/^\s*TMDB_API_KEY[ \t]+REG_(?:EXPAND_)?SZ[ \t]+([^\r\n]+)/im)?.[1].trim() || "";
  } catch {
    return "";
  }
}

export const VIDEO_EXTS: Set<string> = new Set([
  ".mkv",
  ".mp4",
  ".avi",
  ".mov",
  ".m4v",
  ".webm",
  ".ts",
  ".m2ts",
  ".wmv",
]);

export const STREAM_IDLE_GRACE_MS = 60_000;
export const DEFAULT_PLAYBACK_CACHE_GIB = 10;

export function isDevPlayback(): boolean {
  if (getElectronApp()?.isPackaged === true) {
    return false;
  }
  return process.argv.includes("--dev-playback");
}

export function isDirectPlayback(): boolean {
  if (getElectronApp()?.isPackaged === true) {
    return false;
  }
  return process.argv.includes("--direct-playback");
}

export function usesPlaybackDiskCache(): boolean {
  return process.platform !== "darwin";
}

export function buildVfsPlaybackArgs(cacheDir?: string, maxSizeGiB = DEFAULT_PLAYBACK_CACHE_GIB): string[] {
  const args = [
    "--buffer-size", "16M",
    "--vfs-read-ahead", "0",
    "--vfs-read-chunk-size", "128M",
    "--vfs-read-chunk-size-limit", "2G",
    "--vfs-read-chunk-streams", "0",
    "--vfs-cache-mode", cacheDir ? "full" : "off",
  ];
  if (cacheDir) {
    args.push("--cache-dir", cacheDir, "--vfs-cache-max-age", "24h", "--vfs-cache-max-size", `${maxSizeGiB}G`);
  }
  return args;
}

const STRIPPED_RCLONE_ENV_KEYS = new Set([
  "LUMEX_SYNC_TOKEN",
  "LUMEX_GH_TOKEN",
  "GWATCH_SYNC_TOKEN",
  "GWATCH_GH_TOKEN",
  "GH_TOKEN",
  "TMDB_API_KEY",
]);

export function createRcloneEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (STRIPPED_RCLONE_ENV_KEYS.has(upper) || upper.startsWith("LUMEX_") || upper.startsWith("GWATCH_")) {
      continue;
    }
    env[key] = value;
  }
  if (extra) {
    Object.assign(env, extra);
  }
  return env;
}

function getCacheRoot(): string {
  const home = os.homedir();
  return process.platform === "win32"
    ? (process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"))
    : path.join(home, "Library", "Caches");
}

export function getDevPlaybackCacheDir(): string {
  const override = process.env.LUMEX_DEV_CACHE_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(getCacheRoot(), "Lumex", "dev-playback");
}

export function getPlaybackCacheDir(): string {
  if (isDevPlayback()) {
    return getDevPlaybackCacheDir();
  }
  return path.join(getCacheRoot(), "Lumex", "playback-cache");
}

export function getDlnaCacheDir(): string {
  return path.join(getCacheRoot(), "Lumex", "dlna-cache");
}

interface ElectronAppLike {
  isPackaged?: boolean;
  getPath?: (name: string) => string;
}

function getElectronApp(): ElectronAppLike | null {
  try {
    // Guarded require so module also loads cleanly outside Electron (e.g. unit scripts / tsc checks)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require("electron") as unknown;
    if (electron && typeof electron === "object" && "app" in electron) {
      const appObj = (electron as { app?: ElectronAppLike }).app;
      if (appObj && typeof appObj === "object") {
        return appObj;
      }
    }
  } catch {
    // Not running inside Electron
  }
  return null;
}

function isDirWritable(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) return false;
    if (!fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

let cachedDataDir: string | null = null;

function migrateDevelopmentData(): void {
  const files = new Set([
    ".gwatch-sync.json", ".lumex-sync.json", "github-token",
    "dlna-settings.json", "drive-activity.json", "library-cache.json",
    "local-library.json", "media-cache.json", "media-overrides.json",
    "movie-folders.json", "movie-playback-settings.json", "playback-cache-settings.json",
    "playback-volume.json", "poster-cache.json", "preferences.json",
    "watch-history.json", "window-state.json",
  ]);
  const directories = new Set([".lumex-clean-recovery", "diagnostics"]);
  const outbox = /^(?:sync|drive-activity|playback)-outbox-[a-f0-9]{16}\.json$/;

  fs.mkdirSync(DEV_DATA_DIR, { recursive: true, mode: 0o700 });
  const existing = new Set(fs.readdirSync(DEV_DATA_DIR));
  for (const entry of fs.readdirSync(REPO_ROOT, { withFileTypes: true })) {
    const shouldMove = entry.isFile()
      ? files.has(entry.name) || outbox.test(entry.name)
      : entry.isDirectory() && directories.has(entry.name);
    if (!shouldMove || existing.has(entry.name)) continue;
    fs.renameSync(path.join(REPO_ROOT, entry.name), path.join(DEV_DATA_DIR, entry.name));
  }
}

export function getDataDir(): string {
  if (cachedDataDir) {
    return cachedDataDir;
  }

  const electronApp = getElectronApp();
  let dir: string;

  if (electronApp?.isPackaged && electronApp.getPath) {
    dir = electronApp.getPath("userData");
  } else if (isDirWritable(REPO_ROOT)) {
    if (electronApp) migrateDevelopmentData();
    dir = electronApp ? DEV_DATA_DIR : REPO_ROOT;
  } else if (electronApp?.getPath) {
    dir = electronApp.getPath("userData");
  } else {
    dir = path.join(os.homedir(), ".lumex");
  }

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Best-effort; individual write helpers handle errors gracefully
  }

  cachedDataDir = dir;
  return dir;
}

export function getLibraryCachePath(): string {
  return path.join(getDataDir(), "library-cache.json");
}

export function getLocalLibraryPath(): string {
  return path.join(getDataDir(), "local-library.json");
}

export function getMetaCachePath(): string {
  return path.join(getDataDir(), "media-cache.json");
}

export function getPosterCachePath(): string {
  return path.join(getDataDir(), "poster-cache.json");
}

export function getDescriptionCachePath(): string {
  return path.join(getDataDir(), "movie-description-cache.json");
}

export function getOverridesPath(): string {
  return path.join(getDataDir(), "media-overrides.json");
}

export function getDlnaSettingsPath(): string {
  return path.join(getDataDir(), "dlna-settings.json");
}

export function getDeepCleanQueuePath(): string {
  return path.join(getDataDir(), "deep-clean-queue.json");
}

export function getWindowStatePath(): string {
  return path.join(getDataDir(), "window-state.json");
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findInPath(fileNames: string[]): string | null {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of fileNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function getResourcesBinDir(): string | null {
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resPath) return null;
  return path.join(resPath, "bin");
}

function findFirstExisting(candidates: string[]): string | null {
  for (const cand of candidates) {
    if (cand && isExecutableFile(cand)) {
      return cand;
    }
  }
  return null;
}

function findInWingetPackages(pkgPrefix: string, exeName: string): string | null {
  if (process.platform !== "win32") return null;
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  const pkgsDir = path.join(localAppData, "Microsoft", "WinGet", "Packages");
  try {
    if (!fs.existsSync(pkgsDir)) return null;
    const entries = fs.readdirSync(pkgsDir);
    const lowPrefix = pkgPrefix.toLowerCase();
    for (const entry of entries) {
      if (!entry.toLowerCase().startsWith(lowPrefix)) continue;
      const pkgDir = path.join(pkgsDir, entry);
      const direct = path.join(pkgDir, exeName);
      if (isExecutableFile(direct)) return direct;
      try {
        const subEntries = fs.readdirSync(pkgDir);
        for (const sub of subEntries) {
          const nested = path.join(pkgDir, sub, exeName);
          if (isExecutableFile(nested)) return nested;
          const nestedBin = path.join(pkgDir, sub, "bin", exeName);
          if (isExecutableFile(nestedBin)) return nestedBin;
        }
      } catch {
        // Ignore unreadable subdir
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

export function findRclone(): string | null {
  const envBin = (process.env.LUMEX_RCLONE_BIN || "").trim();
  if (envBin && isExecutableFile(envBin)) {
    return envBin;
  }

  const isWin = process.platform === "win32";
  const exeName = isWin ? "rclone.exe" : "rclone";
  const resBinDir = getResourcesBinDir();
  const execDir = path.dirname(process.execPath);

  const priorityCandidates: string[] = [];
  if (process.platform === "darwin" && resBinDir) {
    priorityCandidates.push(path.join(resBinDir, "..", "..", "Helpers", "Lumex Drive.app", "Contents", "MacOS", "Lumex Drive"));
  }
  if (resBinDir) priorityCandidates.push(path.join(resBinDir, exeName));
  priorityCandidates.push(path.join(REPO_ROOT, exeName));
  priorityCandidates.push(path.join(getDataDir(), exeName));
  priorityCandidates.push(path.join(execDir, exeName));

  const priorityHit = findFirstExisting(priorityCandidates);
  if (priorityHit) return priorityHit;

  const pathHit = findInPath([exeName]);
  if (pathHit) return pathHit;

  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const home = os.homedir();
    const fallbacks = [
      path.join(localAppData, "Microsoft", "WinGet", "Links", "rclone.exe"),
      path.join(home, "scoop", "shims", "rclone.exe"),
      path.join(home, "scoop", "apps", "rclone", "current", "rclone.exe"),
      "C:\\ProgramData\\chocolatey\\bin\\rclone.exe",
      "C:\\Program Files\\rclone\\rclone.exe",
      "C:\\Program Files (x86)\\rclone\\rclone.exe",
    ];
    return findFirstExisting(fallbacks) || findInWingetPackages("Rclone.Rclone", "rclone.exe");
  }

  return findFirstExisting(["/opt/homebrew/bin/rclone", "/usr/local/bin/rclone", "/usr/bin/rclone"]);
}

export function findMpv(): string | null {
  const envBin = (process.env.LUMEX_MPV_BIN || "").trim();
  if (envBin && isExecutableFile(envBin)) {
    return envBin;
  }

  if (process.platform === "darwin" && (process.env.GMOVIE_PLAYER || "").toLowerCase() === "iina") {
    const iina = "/Applications/IINA.app/Contents/MacOS/iina-cli";
    if (isExecutableFile(iina)) {
      return iina;
    }
  }

  const isWin = process.platform === "win32";
  const exeName = isWin ? "mpv.exe" : "mpv";
  const resBinDir = getResourcesBinDir();
  const execDir = path.dirname(process.execPath);

  const priorityCandidates: string[] = [];
  if (resBinDir) priorityCandidates.push(path.join(resBinDir, exeName));
  if (isWin) {
    // Prefer portable mpv.exe in repo root, data dir, or app dir (avoids broken WinGet mpv.COM shims)
    priorityCandidates.push(path.join(REPO_ROOT, "app", "resources-bin", "mpv.exe"));
    priorityCandidates.push(path.join(REPO_ROOT, "mpv.exe"));
    priorityCandidates.push(path.join(getDataDir(), "mpv.exe"));
    priorityCandidates.push(path.join(execDir, "mpv.exe"));
  }

  const priorityHit = findFirstExisting(priorityCandidates);
  if (priorityHit) return priorityHit;

  // Explicit mpv.exe on Windows so we never pick up mpv.COM
  const pathHit = findInPath([exeName]);
  if (pathHit) return pathHit;

  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const home = os.homedir();
    const fallbacks = [
      path.join(home, "Lumex", "mpv.exe"),
      path.join(home, "scoop", "shims", "mpv.exe"),
      path.join(home, "scoop", "apps", "mpv", "current", "mpv.exe"),
      path.join(localAppData, "Microsoft", "WinGet", "Links", "mpv.exe"),
      "C:\\ProgramData\\chocolatey\\bin\\mpv.exe",
      "C:\\Program Files\\mpv\\mpv.exe",
      "C:\\Program Files (x86)\\mpv\\mpv.exe",
      "C:\\mpv\\mpv.exe",
    ];
    return (
      findFirstExisting(fallbacks) ||
      findInWingetPackages("shinchiro.mpv", "mpv.exe") ||
      findInWingetPackages("mpv-player.mpv", "mpv.exe")
    );
  }

  return findFirstExisting([
    "/opt/homebrew/bin/mpv",
    "/usr/local/bin/mpv",
    "/usr/bin/mpv",
    "/Applications/mpv.app/Contents/MacOS/mpv",
  ]);
}

export function findFfprobe(): string | null {
  return findFfmpegTool("ffprobe");
}

export function findFfmpeg(): string | null {
  return findFfmpegTool("ffmpeg");
}

function findFfmpegTool(tool: "ffprobe" | "ffmpeg"): string | null {
  const isWin = process.platform === "win32";
  const exeName = isWin ? `${tool}.exe` : tool;
  const resBinDir = getResourcesBinDir();

  // Packaged Windows and macOS builds use only the pinned, minimal bundled FFmpeg
  // binaries (build-windows-ffmpeg.sh, build-mac-ffmpeg.sh) and ignore PATH,
  // Homebrew, data-folder, and LUMEX_FFMPEG_BIN/LUMEX_FFPROBE_BIN overrides.
  if ((isWin || process.platform === "darwin") && getElectronApp()?.isPackaged === true) {
    if (!resBinDir) return null;
    const bundled = path.join(resBinDir, exeName);
    return isExecutableFile(bundled) ? bundled : null;
  }

  const envBin = (process.env[`LUMEX_${tool.toUpperCase()}_BIN`] || "").trim();
  if (envBin && isExecutableFile(envBin)) {
    return envBin;
  }

  const execDir = path.dirname(process.execPath);
  const devResBinDir = path.resolve(__dirname, "..", "..", "resources-bin");

  const priorityCandidates: string[] = [];
  if (isWin || process.platform === "darwin") priorityCandidates.push(path.join(devResBinDir, exeName));
  if (resBinDir) priorityCandidates.push(path.join(resBinDir, exeName));
  priorityCandidates.push(path.join(REPO_ROOT, exeName));
  priorityCandidates.push(path.join(getDataDir(), exeName));
  priorityCandidates.push(path.join(execDir, exeName));

  const priorityHit = findFirstExisting(priorityCandidates);
  if (priorityHit) return priorityHit;

  const pathHit = findInPath([exeName]);
  if (pathHit) return pathHit;

  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const home = os.homedir();
    const fallbacks = [
      path.join(localAppData, "Microsoft", "WinGet", "Links", exeName),
      path.join(home, "scoop", "shims", exeName),
      path.join(home, "scoop", "apps", "ffmpeg", "current", "bin", exeName),
      path.join("C:\\ProgramData\\chocolatey\\bin", exeName),
      path.join("C:\\Program Files\\ffmpeg\\bin", exeName),
      path.join("C:\\ffmpeg\\bin", exeName),
    ];
    return findFirstExisting(fallbacks) || findInWingetPackages("Gyan.FFmpeg", exeName);
  }

  return findFirstExisting([`/opt/homebrew/bin/${tool}`, `/usr/local/bin/${tool}`, `/usr/bin/${tool}`]);
}

export interface ResolvedBins {
  rclone: string | null;
  mpv: string | null;
  ffprobe: string | null;
}

let cachedBins: ResolvedBins | null = null;

export function getResolvedBins(refresh = false): ResolvedBins {
  if (!cachedBins || refresh) {
    cachedBins = {
      rclone: findRclone(),
      mpv: findMpv(),
      ffprobe: findFfprobe(),
    };
  }
  return cachedBins;
}

function tryBindPort(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => {
      resolve(null);
    });
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const boundPort = addr && typeof addr === "object" ? addr.port : null;
      server.close(() => resolve(boundPort));
    });
  });
}

export async function findFreePort(preferred = 0): Promise<number> {
  if (preferred && preferred > 0) {
    const got = await tryBindPort(preferred);
    if (got !== null) {
      return got;
    }
  }
  const ephemeral = await tryBindPort(0);
  if (ephemeral === null) {
    throw new Error("Unable to find a free local TCP port");
  }
  return ephemeral;
}

export function encodeRemotePath(relPath: string): string {
  return relPath
    .split("/")
    .map((part) =>
      encodeURIComponent(part).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    )
    .join("/");
}

export function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}
