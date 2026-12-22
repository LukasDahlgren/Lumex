import { posix } from "node:path";
import { diagnosticLog } from "../diagnostic-log";
import { addMovieCopy, forgetMovieCopy, getMovieCopies, isMovieCopyPath, movieCopyPath, sameMovieKey, setMovieCopies } from "../movie-copies";
import { queueSync } from "../sync-events";
import {
  LibraryCacheFile,
  LibraryRawItem,
  SourceRemoteFile,
  SpaceInfo,
  StorageEntry,
} from "../../shared/types";
import {
  DRIVE_REMOTE,
  REMOTE,
  REMOTE_NAME,
  VIDEO_EXTS,
  getResolvedBins,
  utcNowIso,
} from "../config";
import {
  getLibrarySnapshot,
  isLumexTempPath,
  migrateMetaCachePath,
  normalizeLibraryItem,
  removeLibraryItem,
  removeMetaCachePath,
  removeOverridePath,
  renameLibraryItem,
  renameOverridePath,
  setCachedSpace,
  setLibrarySnapshot,
} from "../store";
import { ExecResult, isNotFoundError, requireRcloneBin, runProcess } from "./process";
import { markStreamDirty } from "./stream-server";

function getAboutRemote(): string {
  return process.env.LUMEX_DRIVE_REMOTE ? DRIVE_REMOTE : REMOTE;
}

function isAboutUnsupported(errText: string): boolean {
  return /doesn't support about|does not support about|not implemented/i.test(errText);
}

export async function fetchDriveSpace(): Promise<SpaceInfo> {
  const rcloneBin = requireRcloneBin();
  const res = await runProcess(rcloneBin, ["about", getAboutRemote(), "--json"], 15_000);
  if (res.timedOut) {
    throw new Error("Timed out fetching cloud storage usage");
  }
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    if (isAboutUnsupported(errText)) {
      setCachedSpace({});
      return {};
    }
    throw new Error(errText || `rclone about failed (exit code ${res.code})`);
  }
  const parsed = JSON.parse(res.stdout || "{}") as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const space = parsed as SpaceInfo;
    setCachedSpace(space);
    return space;
  }
  return {};
}

let librarySyncFlight: Promise<LibraryCacheFile> | null = null;

export function syncLibraryFromDrive(): Promise<LibraryCacheFile> {
  if (!librarySyncFlight) {
    librarySyncFlight = readLibraryFromDrive().finally(() => { librarySyncFlight = null; });
  }
  return librarySyncFlight;
}

/** Reads the optional storage usage; a failure only leaves the cached value in place. */
async function readDriveSpaceForSync(rcloneBin: string): Promise<SpaceInfo | null> {
  try {
    const spRes = await runProcess(rcloneBin, ["about", getAboutRemote(), "--json"], 15_000);
    if (!spRes.timedOut && spRes.code === 0 && spRes.stdout.trim()) {
      const parsedSp = JSON.parse(spRes.stdout) as unknown;
      if (parsedSp && typeof parsedSp === "object" && !Array.isArray(parsedSp)) {
        return parsedSp as SpaceInfo;
      }
    }
  } catch {
    // Non-fatal: space info is optional during library sync
  }
  return null;
}

async function readLibraryFromDrive(): Promise<LibraryCacheFile> {
  const rcloneBin = requireRcloneBin();
  // The listing and the usage query are independent remote calls; run them together.
  const [res, space] = await Promise.all([
    runProcess(rcloneBin, ["lsjson", "-R", "--files-only", "--fast-list", REMOTE], 120_000),
    readDriveSpaceForSync(rcloneBin),
  ]);
  if (res.timedOut) {
    throw new Error("Timed out syncing library from cloud storage");
  }
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone lsjson failed (exit code ${res.code})`);
  }

  const rawItems = JSON.parse(res.stdout || "[]") as unknown;
  const normalized: LibraryRawItem[] = [];
  const copies: { path: string; size: number; modTime: string }[] = [];
  if (Array.isArray(rawItems)) {
    for (const raw of rawItems) {
      if (isMovieCopyPath(String(raw?.Path ?? ""))) {
        copies.push({ path: raw.Path, size: Number(raw.Size), modTime: String(raw.ModTime ?? "") });
        continue;
      }
      const norm = normalizeLibraryItem(raw);
      if (norm) normalized.push(norm);
    }
  }

  setMovieCopies(copies);
  return setLibrarySnapshot(normalized, space, utcNowIso());
}

export interface VerifyRemoteFileResult {
  status: "ok" | "missing" | "error";
  info: LibraryRawItem | null;
  error: string | null;
}

export async function verifyRemoteFile(relPath: string): Promise<VerifyRemoteFileResult> {
  const cleanPath = relPath.replace(/^\/+/, "");
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) {
    return { status: "error", info: null, error: "rclone was not found" };
  }

  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, ["lsjson", "--stat", `${REMOTE}${cleanPath}`], 25_000);
  } catch (err) {
    return { status: "error", info: null, error: err instanceof Error ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { status: "error", info: null, error: "Timed out checking cloud storage" };
  }

  if (res.code === 0 && res.stdout.trim()) {
    try {
      const info = JSON.parse(res.stdout) as Record<string, unknown>;
      if (info && typeof info === "object" && !info.IsDir) {
        const parsedSize = Number.parseInt(String(info.Size ?? 0), 10);
        const normalized: LibraryRawItem = {
          ...(typeof info.ID === "string" && info.ID ? { ID: info.ID } : {}),
          Path: cleanPath,
          Name: cleanPath.includes("/") ? cleanPath.slice(cleanPath.lastIndexOf("/") + 1) : cleanPath,
          Size: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0,
          ModTime: String(info.ModTime ?? ""),
          MimeType: String(info.MimeType ?? ""),
        };
        return { status: "ok", info: normalized, error: null };
      }
      return {
        status: "missing",
        info: null,
        error: "File not found in cloud storage — it may have been moved or deleted.",
      };
    } catch (err) {
      return {
        status: "error",
        info: null,
        error: `Unexpected rclone output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const errText = (res.stderr || res.stdout || "").trim();
  const low = errText.toLowerCase();
  if (isNotFoundError(res.code, low)) {
    return {
      status: "missing",
      info: null,
      error: "File not found in cloud storage — it may have been moved or deleted.",
    };
  }

  return {
    status: "error",
    info: null,
    error: errText || `rclone check failed (exit code ${res.code})`,
  };
}

export interface RenameRemoteMovieResult {
  ok: boolean;
  targetPath?: string;
  targetName?: string;
  conflict?: boolean;
  error?: string;
}

export async function renameRemoteMovie(
  oldPath: string,
  newName: string
): Promise<RenameRemoteMovieResult> {
  const cleanOld = oldPath.replace(/^\/+/, "");
  const trimmedNew = newName.trim();

  if (!cleanOld || cleanOld.split("/").includes("..")) {
    return { ok: false, error: "Invalid path" };
  }

  const slashIdx = cleanOld.lastIndexOf("/");
  const oldDir = slashIdx >= 0 ? cleanOld.slice(0, slashIdx) : "";
  const oldName = slashIdx >= 0 ? cleanOld.slice(slashIdx + 1) : cleanOld;

  if (!trimmedNew || trimmedNew === oldName) {
    return { ok: true, targetPath: cleanOld, targetName: oldName };
  }

  if (
    trimmedNew.includes("/") ||
    trimmedNew.includes("\\") ||
    trimmedNew.includes("\0") ||
    trimmedNew === "." ||
    trimmedNew === ".."
  ) {
    return { ok: false, error: "Invalid filename" };
  }

  const targetPath = oldDir ? `${oldDir}/${trimmedNew}` : trimmedNew;

  // Guard against overwriting an existing file using local cache (0 Drive reads)
  const snapshot = getLibrarySnapshot();
  if (snapshot.files.some((f) => f.Path === targetPath)) {
    return {
      ok: false,
      conflict: true,
      error: `'${trimmedNew}' already exists in this folder`,
    };
  }

  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) {
    return { ok: false, error: "rclone was not found" };
  }

  let res: ExecResult;
  try {
    res = await runProcess(
      rcloneBin,
      ["moveto", `${REMOTE}${cleanOld}`, `${REMOTE}${targetPath}`],
      60_000
    );
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  if (res.timedOut) {
    return { ok: false, error: "Timed out renaming file in cloud storage" };
  }
  if (res.code !== 0) {
    const errMsg = (res.stderr || res.stdout || "rclone moveto failed").trim();
    return { ok: false, error: errMsg };
  }

  renameLibraryItem(cleanOld, targetPath);
  markStreamDirty(cleanOld);
  migrateMetaCachePath(cleanOld, targetPath);
  renameOverridePath(cleanOld, targetPath);
  await renameMovieCopies(rcloneBin, cleanOld, targetPath);

  return { ok: true, targetPath, targetName: trimmedNew };
}

/** True while another file has the movie's name with a different extension, and so uses the same copies. */
function copiesStillUsed(moviePath: string): boolean {
  return getLibrarySnapshot().files.some((file) => file.Path !== moviePath &&
    VIDEO_EXTS.has(posix.extname(file.Path).toLowerCase()) && sameMovieKey(file.Path, moviePath));
}

/** Copies carry their movie's name. One that cannot follow is only logged: the movie is already renamed. */
async function renameMovieCopies(rcloneBin: string, oldPath: string, newPath: string): Promise<void> {
  if (sameMovieKey(oldPath, newPath) || copiesStillUsed(oldPath)) return;
  for (const copy of getMovieCopies(oldPath)) {
    const target = movieCopyPath(newPath, copy.kind);
    const res = await runProcess(rcloneBin, ["moveto", `${REMOTE}${copy.path}`, `${REMOTE}${target}`], 60_000).catch(() => null);
    if (!res || res.timedOut || res.code !== 0) {
      diagnosticLog("app", `Could not rename the ${copy.kind} copy of ${newPath}`);
      continue;
    }
    forgetMovieCopy(copy.path);
    addMovieCopy({ path: target, size: copy.size, modTime: copy.modTime });
    markStreamDirty(copy.path);
  }
}

export interface DeleteRemoteMovieResult {
  ok: boolean;
  alreadyMissing: boolean;
  error: string | null;
}

export async function deleteRemoteMovie(
  relPath: string,
  permanent = false
): Promise<DeleteRemoteMovieResult> {
  const cleanPath = relPath.replace(/^\/+/, "");
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) {
    return { ok: false, alreadyMissing: false, error: "rclone was not found" };
  }

  const args = ["deletefile", `${REMOTE}${cleanPath}`];
  if (permanent) {
    args.push("--drive-use-trash=false");
  }

  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, args, 60_000);
  } catch (err) {
    return {
      ok: false,
      alreadyMissing: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (res.timedOut) {
    return { ok: false, alreadyMissing: false, error: "Timed out deleting file from cloud storage" };
  }

  let alreadyMissing = false;
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    const low = errText.toLowerCase();
    if (!isNotFoundError(res.code, low)) {
      return {
        ok: false,
        alreadyMissing: false,
        error: errText || `rclone deletefile failed (exit code ${res.code})`,
      };
    }
    alreadyMissing = true;
  }

  forgetRemoteFile(cleanPath);

  // The copies are hidden, so nothing else would ever remove them.
  if (!copiesStillUsed(cleanPath)) {
    for (const copy of getMovieCopies(cleanPath)) {
      const removed = await deleteRemoteMovie(copy.path, permanent);
      if (!removed.ok) diagnosticLog("app", `Could not delete the ${copy.kind} copy of ${cleanPath}: ${removed.error}`);
    }
  }

  return { ok: true, alreadyMissing, error: null };
}

/** Drops every trace of a file that no longer exists in cloud storage. */
export function forgetRemoteFile(relPath: string): void {
  const cleanPath = relPath.replace(/^\/+/, "");
  if (isMovieCopyPath(cleanPath)) {
    forgetMovieCopy(cleanPath);
    markStreamDirty(cleanPath);
    return;
  }
  removeLibraryItem(cleanPath);
  removeMetaCachePath(cleanPath);
  removeOverridePath(cleanPath);
  queueSync("/api/movies/delete", { path: cleanPath });
  markStreamDirty(cleanPath);
}

function parseStorageEntry(raw: unknown, prefix = ""): StorageEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const rel = String(rec.Path ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!rel) return null;
  const entryPath = prefix ? `${prefix}/${rel}` : rel;
  const isDir = rec.IsDir === true;
  const parsedSize = Number.parseInt(String(rec.Size ?? 0), 10);
  return {
    path: entryPath,
    name: String(rec.Name ?? entryPath.slice(entryPath.lastIndexOf("/") + 1)),
    size: !isDir && Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0,
    modTime: String(rec.ModTime ?? ""),
    isDir,
    lumexTemp: !isDir && isLumexTempPath(entryPath),
  };
}

async function lsjsonStorage(relDir: string, filesOnly: boolean): Promise<StorageEntry[]> {
  const rcloneBin = requireRcloneBin();
  const args = ["lsjson", "-R", "--fast-list"];
  if (filesOnly) args.push("--files-only");
  args.push(`${REMOTE}${relDir}`);
  const res = await runProcess(rcloneBin, args, 180_000);
  if (res.timedOut) throw new Error("Timed out listing cloud storage");
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone lsjson failed (exit code ${res.code})`);
  }
  const raw = JSON.parse(res.stdout || "[]") as unknown;
  if (!Array.isArray(raw)) return [];
  const entries: StorageEntry[] = [];
  for (const item of raw) {
    const entry = parseStorageEntry(item, relDir);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Every file and folder in the encrypted remote, including Lumex working files. */
export function listRemoteStorage(): Promise<StorageEntry[]> {
  return lsjsonStorage("", false);
}

/** Every file below a folder of the encrypted remote, with paths relative to the remote root. */
export function listRemoteFolderFiles(relDir: string): Promise<StorageEntry[]> {
  const cleanDir = relDir.replace(/^\/+|\/+$/g, "");
  if (!cleanDir) return Promise.reject(new Error("Refusing to list the storage root as a folder"));
  return lsjsonStorage(cleanDir, true);
}

export interface RemoteEntryStat {
  status: "ok" | "missing" | "error";
  isDir: boolean;
  error: string | null;
}

export async function statRemoteEntry(relPath: string): Promise<RemoteEntryStat> {
  const cleanPath = relPath.replace(/^\/+|\/+$/g, "");
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) return { status: "error", isDir: false, error: "rclone was not found" };
  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, ["lsjson", "--stat", `${REMOTE}${cleanPath}`], 25_000);
  } catch (err) {
    return { status: "error", isDir: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (res.timedOut) return { status: "error", isDir: false, error: "Timed out checking cloud storage" };
  if (res.code === 0 && res.stdout.trim()) {
    try {
      const info = JSON.parse(res.stdout) as Record<string, unknown>;
      return { status: "ok", isDir: info?.IsDir === true, error: null };
    } catch (err) {
      return { status: "error", isDir: false, error: `Unexpected rclone output: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const errText = (res.stderr || res.stdout || "").trim();
  if (isNotFoundError(res.code, errText.toLowerCase())) return { status: "missing", isDir: false, error: null };
  return { status: "error", isDir: false, error: errText || `rclone check failed (exit code ${res.code})` };
}

export interface DeleteRemoteFolderResult {
  ok: boolean;
  /** Files that are gone afterwards. On a partial failure this is re-checked against Drive. */
  removed: string[];
  error: string | null;
}

/**
 * Deletes a folder and everything in it. `files` is the folder's listing taken just before,
 * so each removed file can be dropped from the library like a single movie delete.
 */
export async function deleteRemoteFolder(
  relDir: string,
  files: StorageEntry[],
  permanent = false
): Promise<DeleteRemoteFolderResult> {
  const cleanDir = relDir.replace(/^\/+|\/+$/g, "");
  if (!cleanDir) return { ok: false, removed: [], error: "Refusing to delete the storage root" };
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) return { ok: false, removed: [], error: "rclone was not found" };

  const args = ["purge", `${REMOTE}${cleanDir}`];
  if (permanent) args.push("--drive-use-trash=false");
  let res: ExecResult | null = null;
  let error: string | null = null;
  try {
    res = await runProcess(rcloneBin, args, 300_000);
    if (res.timedOut) error = "Timed out deleting folder from cloud storage";
    else if (res.code !== 0 && !isNotFoundError(res.code, (res.stderr || res.stdout || "").toLowerCase())) {
      error = (res.stderr || res.stdout || "").trim() || `rclone purge failed (exit code ${res.code})`;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  let removed = files.map((file) => file.path);
  if (error) {
    // Part of the folder may be gone. Forget only the files that no longer exist.
    try {
      const left = new Set((await listRemoteFolderFiles(cleanDir)).map((file) => file.path));
      removed = removed.filter((filePath) => !left.has(filePath));
    } catch {
      removed = [];
    }
  }
  for (const filePath of removed) forgetRemoteFile(filePath);
  return { ok: !error, removed, error };
}

export function normalizeSourceRemote(raw: string): string | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const withColon = trimmed.endsWith(":") ? trimmed : `${trimmed}:`;
  if (!/^[A-Za-z0-9_.-]+:$/.test(withColon)) return null;
  if (withColon.toLowerCase() === REMOTE.toLowerCase()) return null;
  return withColon;
}

async function getCryptWrappedTarget(rcloneBin: string): Promise<{ remote: string; prefix: string } | null> {
  try {
    const res = await runProcess(rcloneBin, ["config", "show", REMOTE_NAME], 10_000);
    if (res.timedOut || res.code !== 0) return null;
    const match = /^\s*remote\s*=\s*(.+)$/m.exec(res.stdout);
    if (!match) return null;
    const raw = match[1].trim();
    const colon = raw.indexOf(":");
    if (colon <= 0) return null;
    const remote = `${raw.slice(0, colon + 1)}`;
    const prefix = raw.slice(colon + 1).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    return { remote: remote.toLowerCase(), prefix: prefix.toLowerCase() };
  } catch {
    return null;
  }
}

export async function listSourceRemotes(): Promise<string[]> {
  const rcloneBin = requireRcloneBin();
  const res = await runProcess(rcloneBin, ["listremotes"], 15_000);
  if (res.timedOut) throw new Error("Timed out listing rclone remotes");
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone listremotes failed (exit code ${res.code})`);
  }
  const remotes: string[] = [];
  for (const line of (res.stdout || "").split(/\r?\n/)) {
    const normalized = normalizeSourceRemote(line);
    if (normalized) remotes.push(normalized);
  }
  return remotes;
}

export async function listSourceRemoteVideos(
  sourceRemote: string,
  subpath = ""
): Promise<SourceRemoteFile[]> {
  const remote = normalizeSourceRemote(sourceRemote);
  if (!remote) throw new Error("Invalid source cloud remote");
  const cleanSub = String(subpath || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (cleanSub.includes("\0") || cleanSub.split("/").includes("..")) {
    throw new Error("Invalid source folder path");
  }
  const rcloneBin = requireRcloneBin();
  const target = cleanSub ? `${remote}${cleanSub}` : remote;
  const [res, cryptTarget] = await Promise.all([
    runProcess(rcloneBin, ["lsjson", "-R", "--files-only", "--fast-list", target], 120_000),
    getCryptWrappedTarget(rcloneBin),
  ]);
  if (res.timedOut) throw new Error(`Timed out scanning ${target}`);
  if (res.code !== 0) {
    const errText = (res.stderr || res.stdout || "").trim();
    throw new Error(errText || `rclone lsjson failed (exit code ${res.code})`);
  }
  const rawItems = JSON.parse(res.stdout || "[]") as unknown;
  if (!Array.isArray(rawItems)) return [];

  const skipPrefix =
    cryptTarget && cryptTarget.remote === remote.toLowerCase() && cryptTarget.prefix
      ? `${cryptTarget.prefix}/`
      : null;

  const files: SourceRemoteFile[] = [];
  for (const raw of rawItems) {
    const norm = normalizeLibraryItem(raw);
    if (!norm || norm.Size <= 0) continue;
    const fullPath = cleanSub ? `${cleanSub}/${norm.Path}` : norm.Path;
    if (skipPrefix && (fullPath.toLowerCase() === cryptTarget!.prefix || fullPath.toLowerCase().startsWith(skipPrefix))) {
      continue;
    }
    const base = fullPath.includes("/") ? fullPath.slice(fullPath.lastIndexOf("/") + 1) : fullPath;
    if (base.startsWith(".")) continue;
    const dot = base.lastIndexOf(".");
    const ext = dot >= 0 ? base.slice(dot).toLowerCase() : "";
    if (!VIDEO_EXTS.has(ext)) continue;
    files.push({
      path: fullPath,
      name: base,
      size: norm.Size,
      modTime: norm.ModTime,
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

export async function statSourceRemoteFile(
  sourceRemote: string,
  relPath: string
): Promise<VerifyRemoteFileResult> {
  const remote = normalizeSourceRemote(sourceRemote);
  if (!remote) return { status: "error", info: null, error: "Invalid source cloud remote" };
  const cleanPath = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanPath || cleanPath.includes("\0") || cleanPath.split("/").includes("..")) {
    return { status: "error", info: null, error: "Invalid source file path" };
  }
  const rcloneBin = getResolvedBins().rclone;
  if (!rcloneBin) return { status: "error", info: null, error: "rclone was not found" };

  let res: ExecResult;
  try {
    res = await runProcess(rcloneBin, ["lsjson", "--stat", `${remote}${cleanPath}`], 25_000);
  } catch (err) {
    return { status: "error", info: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (res.timedOut) return { status: "error", info: null, error: `Timed out checking ${remote}` };
  if (res.code === 0 && res.stdout.trim()) {
    try {
      const info = JSON.parse(res.stdout) as Record<string, unknown>;
      if (info && typeof info === "object" && !info.IsDir) {
        const parsedSize = Number.parseInt(String(info.Size ?? 0), 10);
        return {
          status: "ok",
          info: {
            ...(typeof info.ID === "string" && info.ID ? { ID: info.ID } : {}),
            Path: cleanPath,
            Name: cleanPath.includes("/") ? cleanPath.slice(cleanPath.lastIndexOf("/") + 1) : cleanPath,
            Size: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : 0,
            ModTime: String(info.ModTime ?? ""),
            MimeType: String(info.MimeType ?? ""),
          },
          error: null,
        };
      }
      return { status: "missing", info: null, error: "Source file was not found." };
    } catch (err) {
      return {
        status: "error",
        info: null,
        error: `Unexpected rclone output: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const errText = (res.stderr || res.stdout || "").trim();
  if (isNotFoundError(res.code, errText.toLowerCase())) {
    return { status: "missing", info: null, error: "Source file was not found." };
  }
  return { status: "error", info: null, error: errText || `rclone check failed (exit code ${res.code})` };
}
