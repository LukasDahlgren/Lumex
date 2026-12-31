import type { FolderKind, Preferences } from "../../shared/types";
import {
  getHistory,
  getPreferences,
  getProgress,
  getSyncStatus,
  resetMovieProgress,
  setMovieWatched,
  setPreferences,
  syncNow,
} from "../cloud-sync";
import { buildFolderRemotePaths, createFolder, deleteFolder, getFolders, renameFolder, restoreFolder, setFolderMembership } from "../folders";
import { getFranchiseDetector } from "../franchise-detector";
import { triggerJobQueue } from "../jobs";
import { isLabEnabled } from "../labs";
import { getLibrarySnapshot, getLocalLibraryEntry } from "../store";
import { getWatchlistCount } from "../watchlist-store";
import { errorMessage, sanitizeRelPath, type IpcContext } from "./shared";

export function registerCloudIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted } = ctx;

  handleTrusted("lumex:setPreferences", (_event, patch: Preferences, seed = false) => {
    const next = setPreferences(patch, Boolean(seed));
    triggerJobQueue();
    return next;
  });
  handleTrusted("lumex:getCloudState", () => {
    const detector = getFranchiseDetector();
    const folders = detector.enrichFolders(getFolders());
    void detector.classifyLegacyFolders(folders).then((changed) => {
      if (changed) ctx.getMainWindow()?.webContents.send("lumex:cloud-state", { reload: false });
    }).catch(() => {});
    return {
      preferences: getPreferences(),
      folders,
      folderRemotePaths: buildFolderRemotePaths(folders),
      progress: Object.fromEntries(getLibrarySnapshot().files.map((file) => [file.Path, getProgress(file.Path)]).filter(([, value]) => value)),
      history: getHistory(),
      sync: getSyncStatus(),
      watchlistCount: getWatchlistCount(),
    };
  });
  handleTrusted("lumex:setMovieWatched", (_event, moviePath: string, watched: boolean) => {
    try {
      const clean = sanitizeRelPath(moviePath);
      if (!clean || typeof watched !== "boolean" || (!getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
        throw new Error("Movie is no longer in your library.");
      }
      return { ok: true, progress: setMovieWatched(clean, watched) };
    } catch (err) { return { ok: false, error: errorMessage(err) }; }
  });
  handleTrusted("lumex:resetMovieProgress", (_event, moviePath: string) => {
    try {
      const clean = sanitizeRelPath(moviePath);
      if (!clean || (!getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
        throw new Error("Movie is no longer in your library.");
      }
      return { ok: true, progress: resetMovieProgress(clean) };
    } catch (err) { return { ok: false, error: errorMessage(err) }; }
  });
  handleTrusted("lumex:syncNow", () => (isLabEnabled("cloudSync") ? syncNow() : Promise.resolve()));

  const folderAction = (action: () => string | void) => {
    try {
      const id = action();
      const folders = getFranchiseDetector().enrichFolders(getFolders());
      return { ok: true, id, folders, folderRemotePaths: buildFolderRemotePaths(folders) };
    }
    catch (err) { return { ok: false, error: errorMessage(err) }; }
  };
  handleTrusted("lumex:createFolder", (_event, name: string) => folderAction(() => createFolder(name)));
  handleTrusted("lumex:renameFolder", (_event, id: string, name: string) => folderAction(() => renameFolder(id, name)));
  handleTrusted("lumex:deleteFolder", (_event, id: string) => folderAction(() => deleteFolder(id)));
  handleTrusted("lumex:restoreFolder", (_event, name: string, paths: unknown, kind?: unknown) => folderAction(() => {
    if (!Array.isArray(paths) || paths.length > 10_000) throw new Error("Invalid folder members");
    const library = new Set(getLibrarySnapshot().files.map((file) => file.Path));
    // Movies deleted while the folder was gone are left out; everything else returns.
    const members = paths.map((p) => (typeof p === "string" ? sanitizeRelPath(p) : null))
      .filter((p): p is string => Boolean(p) && (library.has(p as string) || Boolean(getLocalLibraryEntry(p as string))));
    const cleanKind: FolderKind | undefined = kind === "franchise" ? "franchise" : undefined;
    return restoreFolder(name, members, cleanKind);
  }));
  handleTrusted("lumex:setFolderMembership", (_event, id: string, moviePath: string, included: boolean) => folderAction(() => {
    const clean = sanitizeRelPath(moviePath);
    const alreadyInFolder = Boolean(clean && getFolders()[id]?.paths.includes(clean));
    if (!clean || (typeof included !== "boolean") || (included && !alreadyInFolder && !getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
      throw new Error("Movie is no longer in your library.");
    }
    setFolderMembership(id, clean, included);
  }));
}
