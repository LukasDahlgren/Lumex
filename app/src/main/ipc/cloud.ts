import type { Preferences } from "../../shared/types";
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
import { createFolder, deleteFolder, getFolders, renameFolder, restoreFolder, setFolderMembership } from "../folders";
import { triggerJobQueue } from "../jobs";
import { getLibrarySnapshot, getLocalLibraryEntry } from "../store";
import { getWatchlistCount } from "../watchlist-store";
import { errorMessage, sanitizeRelPath, type IpcContext } from "./shared";

export function registerCloudIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted } = ctx;

  handleTrusted("lumex:getPreferences", () => getPreferences());
  handleTrusted("lumex:setPreferences", (_event, patch: Preferences, seed = false) => {
    const next = setPreferences(patch, Boolean(seed));
    triggerJobQueue();
    return next;
  });
  handleTrusted("lumex:getCloudState", () => ({
    preferences: getPreferences(),
    folders: getFolders(),
    progress: Object.fromEntries(getLibrarySnapshot().files.map((file) => [file.Path, getProgress(file.Path)]).filter(([, value]) => value)),
    history: getHistory(),
    sync: getSyncStatus(),
    watchlistCount: typeof getWatchlistCount === "function" ? getWatchlistCount() : 0,
  }));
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
  handleTrusted("lumex:syncNow", () => syncNow());

  const folderAction = (action: () => string | void) => {
    try { const id = action(); return { ok: true, id, folders: getFolders() }; }
    catch (err) { return { ok: false, error: errorMessage(err) }; }
  };
  handleTrusted("lumex:createFolder", (_event, name: string) => folderAction(() => createFolder(name)));
  handleTrusted("lumex:renameFolder", (_event, id: string, name: string) => folderAction(() => renameFolder(id, name)));
  handleTrusted("lumex:deleteFolder", (_event, id: string) => folderAction(() => deleteFolder(id)));
  handleTrusted("lumex:restoreFolder", (_event, name: string, paths: unknown) => folderAction(() => {
    if (!Array.isArray(paths) || paths.length > 10_000) throw new Error("Invalid folder members");
    const library = new Set(getLibrarySnapshot().files.map((file) => file.Path));
    // Movies deleted while the folder was gone are left out; everything else returns.
    const members = paths.map((p) => (typeof p === "string" ? sanitizeRelPath(p) : null))
      .filter((p): p is string => Boolean(p) && (library.has(p as string) || Boolean(getLocalLibraryEntry(p as string))));
    return restoreFolder(name, members);
  }));
  handleTrusted("lumex:setFolderMembership", (_event, id: string, moviePath: string, included: boolean) => folderAction(() => {
    const clean = sanitizeRelPath(moviePath);
    if (!clean || (typeof included !== "boolean") || (!getLocalLibraryEntry(clean) && !getLibrarySnapshot().files.some((file) => file.Path === clean))) {
      throw new Error("Movie is no longer in your library.");
    }
    setFolderMembership(id, clean, included);
  }));
}
