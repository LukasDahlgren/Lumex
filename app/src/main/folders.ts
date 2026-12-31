import fs from "node:fs";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { getDataDir } from "./config";
import { hasSyncSink, isSharedPath, queueSync } from "./sync-events";
import { writeAtomic } from "./sync-engine";
import type { FolderKind, MovieFolder, MovieFolders } from "../shared/types";

/** Matches `remoteMoviePath(movieIdFor(relPath))` so Remote Host clients can match cloud folder paths. */
export function remotePathForCloudPath(relPath: string): string {
  const id = createHash("sha256").update(relPath).digest("base64url").slice(0, 22);
  return `remote/${id}`;
}

/** Maps every shared path in `folders` to its deterministic `remote/<id>` alias. */
export function buildFolderRemotePaths(source: MovieFolders = folders): Record<string, string> {
  const map: Record<string, string> = {};
  for (const folder of Object.values(source)) {
    for (const p of folder.paths) {
      if (!p || p.startsWith("remote/") || p.startsWith("@local/") || Object.hasOwn(map, p)) continue;
      map[p] = remotePathForCloudPath(p);
    }
  }
  return map;
}

let folders: MovieFolders = {};
const filename = () => path.join(getDataDir(), "movie-folders.json");
const save = () => writeAtomic(filename(), folders);

export function loadFolders(): void {
  folders = fs.existsSync(filename()) ? normalizeFolders(JSON.parse(fs.readFileSync(filename(), "utf8"))) : {};
}

function normalizeFolders(value: unknown): MovieFolders {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid movie folders");
  const result: MovieFolders = {};
  for (const [id, raw] of Object.entries(value)) {
    if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) || !raw || typeof raw !== "object") throw new Error("Invalid folder ID");
    const folder = raw as MovieFolder;
    if (typeof folder.name !== "string" || !folder.name.trim() || folder.name.length > 100 || !Array.isArray(folder.paths)
      || folder.paths.some((p) => typeof p !== "string" || !p || p.includes("\0"))) throw new Error("Invalid movie folder");
    const kind: FolderKind | undefined = folder.kind === "franchise" ? "franchise" : undefined;
    result[id] = { name: folder.name.trim(), paths: [...new Set(folder.paths)], ...(kind ? { kind } : {}) };
  }
  return result;
}

export function getFolders(): MovieFolders { return structuredClone(folders); }

export function applyFolders(value: unknown): void {
  const next = normalizeFolders(value);
  for (const [id, folder] of Object.entries(next)) {
    folder.paths = [...new Set([...folder.paths.filter(isSharedPath), ...(folders[id]?.paths.filter((p) => !isSharedPath(p)) || [])])];
    if (!folder.kind && folders[id]?.kind === "franchise") folder.kind = "franchise";
  }
  if (JSON.stringify(folders) === JSON.stringify(next)) return;
  writeAtomic(filename(), next);
  folders = next;
}

function queue(endpoint: string, payload: Record<string, unknown>): void {
  if (!hasSyncSink()) throw new Error("Set up cloud sync before editing folders.");
  queueSync(endpoint, payload);
}
function cleanName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 100 || /[\u0000-\u001f]/.test(value)) {
    throw new Error("Enter a folder name between 1 and 100 characters.");
  }
  return value.trim();
}
function requireFolder(id: string): MovieFolder {
  if (!Object.hasOwn(folders, id)) throw new Error("This folder no longer exists.");
  return folders[id];
}

export function createFolder(name: string, kind?: FolderKind): string {
  name = cleanName(name);
  const cleanKind: FolderKind | undefined = kind === "franchise" ? "franchise" : undefined;
  const id = randomUUID();
  queue("/api/folders/create", { id, name, ...(cleanKind ? { kind: cleanKind } : {}) });
  folders[id] = { name, paths: [], ...(cleanKind ? { kind: cleanKind } : {}) };
  save();
  return id;
}
/** Marks an existing folder's kind locally (used to migrate pre-kind franchise folders). */
export function setFolderKindLocal(id: string, kind: FolderKind): boolean {
  const folder = folders[id];
  if (!folder || folder.kind === kind) return false;
  folder.kind = kind;
  save();
  return true;
}
export function renameFolder(id: string, name: string): void {
  const folder = requireFolder(id);
  name = cleanName(name);
  if (folder.name === name) return;
  queue("/api/folders/rename", { id, name });
  folder.name = name;
  save();
}
export function deleteFolder(id: string): void {
  requireFolder(id);
  queue("/api/folders/delete", { id });
  delete folders[id];
  save();
}
/**
 * Undo for deleteFolder. The cloud tombstones deleted folder IDs, so the folder comes back under
 * a new ID with its name and the given members (callers pass only paths still in the library).
 */
export function restoreFolder(name: string, paths: unknown, kind?: FolderKind): string {
  name = cleanName(name);
  const cleanKind: FolderKind | undefined = kind === "franchise" ? "franchise" : undefined;
  if (!Array.isArray(paths)) throw new Error("Invalid folder members");
  const members = [...new Set(paths.filter((p): p is string => typeof p === "string" && Boolean(p) && !p.includes("\0")
    && !p.split("/").some((part) => part === ".." || part === ".")))];
  const id = randomUUID();
  queue("/api/folders/create", { id, name, ...(cleanKind ? { kind: cleanKind } : {}) });
  for (const moviePath of members) {
    if (isSharedPath(moviePath)) queue("/api/folders/member", { id, path: moviePath, included: true });
  }
  folders[id] = { name, paths: members, ...(cleanKind ? { kind: cleanKind } : {}) };
  save();
  return id;
}
export function setFolderMembership(id: string, moviePath: string, included: boolean): void {
  const folder = requireFolder(id);
  if (typeof moviePath !== "string" || !moviePath || moviePath.includes("\0") || moviePath.split("/").some((p) => p === ".." || p === ".")) {
    throw new Error("Invalid movie path");
  }
  if (folder.paths.includes(moviePath) === included) return;
  // Local movie identifiers and disk paths stay on this computer, like the local library.
  if (isSharedPath(moviePath)) queue("/api/folders/member", { id, path: moviePath, included });
  folder.paths = included ? [...folder.paths, moviePath] : folder.paths.filter((p) => p !== moviePath);
  save();
}

// Movie rename/delete already has its own durable cloud operation. Update the cache
// without queuing extra edits that could race a rename on another device.
export function renameFolderMovie(oldPath: string, newPath: string): void {
  let changed = false;
  for (const folder of Object.values(folders)) {
    if (!folder.paths.includes(oldPath)) continue;
    folder.paths = [...new Set(folder.paths.map((p) => p === oldPath ? newPath : p))];
    changed = true;
  }
  if (changed) save();
}
export function removeFolderMovie(moviePath: string): void {
  removeFolderMovies([moviePath]);
}
/** Removes many movies from every folder with at most one write. */
export function removeFolderMovies(moviePaths: Iterable<string>): void {
  const removed = new Set(moviePaths);
  if (!removed.size) return;
  let changed = false;
  for (const folder of Object.values(folders)) {
    if (!folder.paths.some((p) => removed.has(p))) continue;
    folder.paths = folder.paths.filter((p) => !removed.has(p));
    changed = true;
  }
  if (changed) save();
}
