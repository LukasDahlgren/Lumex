import * as fs from "fs";
import * as path from "path";
import { dialog, shell } from "electron";
import { sanitizeMediaClassification, type MediaClassification } from "../../shared/episodes";
import type {
  AddLocalMoviesRequest,
  AddLocalMoviesResponse,
  ArchiveResponse,
  CacheRemoveResponse,
  DeleteResponse,
  FavoriteResponse,
  LibraryFilePayload,
  LibraryResponse,
  MediaClassificationResponse,
  MetaResponse,
  MovieOverride,
  PosterSearchResult,
  PostersResponse,
  RenameRequest,
  RenameResponse,
  SkipMarkers,
  TmdbMovieResult,
  TmdbShowResult,
} from "../../shared/types";
import { getProgress, renamePlayback } from "../cloud-sync";
import { getResolvedBins, REMOTE } from "../config";
import { getFolders, remotePathForCloudPath } from "../folders";
import { getImdbRating } from "../imdb-ratings";
import { followMovieRename } from "../jobs";
import {
  buildLibraryFilePayload,
  getMovieDescription,
  getPendingPosterCount,
  getPendingProbeCount,
  getPendingProbeKeys,
  getShowDescription,
  getShowEpisodes,
  getTmdbImdbId,
  resolveMoviePoster,
  scheduleLocalProbe,
  scheduleProbe,
  searchPosters,
  searchTmdbMovies,
  searchTmdbShows,
} from "../media";
import { getAddedShows, setShowAdded } from "../added-shows";
import { assertVideoFilename } from "../media-safety";
import { scheduleContinueWatchingPrefetch } from "../playback-prefetch";
import { refreshPlaybackMarkers, renameActivePlayback } from "../player";
import {
  deleteRemoteMovie,
  getStreamPort,
  isStreamServerRunning,
  renameRemoteMovie,
  sharedFileProblem,
  syncLibraryFromDrive,
} from "../rclone";
import {
  getRemoteHostState,
  getRemoteLibraryFiles,
  getRemoteMovieDescription,
  getRemoteShowDescription,
  isRemoteHostEnabled,
  isRemoteMoviePath,
  setRemoteMovieFavorite,
} from "../remote-host";
import { sanitizeSkipMarkers } from "../skip-markers";
import {
  getLibrarySnapshot,
  getLocalLibraryEntry,
  getLocalLibraryItemsWithStatus,
  isVideoItem,
  getMetaCache,
  getOverride,
  getPosterCache,
  migrateMetaCachePath,
  removeLibraryItem,
  removeLocalLibraryItem,
  removeMetaCachePath,
  removeOverridePath,
  renameLocalLibraryItem,
  renameOverridePath,
  setMediaClassifications,
  setMovieArchived,
  setMovieFavorite,
  setMovieMarkers,
  updateOverride,
  upsertLocalLibraryItem,
  upsertLocalLibraryItems,
} from "../store";
import {
  collectLocalVideoPaths,
  errorMessage,
  forgetDeletedDriveMovie,
  isValidFilename,
  playerBin,
  sanitizeRelPath,
  type IpcContext,
} from "./shared";

export function registerLibraryIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow } = ctx;

  const librarySource = () => (isRemoteHostEnabled() ? getRemoteHostState().url : "");

  const readLibrary = async (forceRefresh = false): Promise<LibraryResponse> => {
    const source = librarySource();
    const library = await readLibraryOnce(forceRefresh);
    // Lumex moved to another computer meanwhile, so these movies belong to the previous one.
    return librarySource() === source ? library : readLibraryOnce();
  };

  const readLibraryOnce = async (forceRefresh = false): Promise<LibraryResponse> => {
    const remoteEnabled = isRemoteHostEnabled();
    const snapshot = remoteEnabled
      ? getLibrarySnapshot()
      : (forceRefresh ? await syncLibraryFromDrive() : getLibrarySnapshot());
    const localItems = getLocalLibraryItemsWithStatus();
    const bins = getResolvedBins();

    const files: LibraryFilePayload[] = [];
    let totalBytes = 0;
    let pendingPosters = 0;

    if (remoteEnabled) {
      const remoteFiles = await getRemoteLibraryFiles(forceRefresh);
      // Map known Drive & cloud-folder paths to their deterministic `remote/<id>` aliases so
      // folders, pickers, and franchise pages recognize remote movies as owned.
      const cloudByRemotePath = new Map<string, string>();
      for (const item of snapshot.files) {
        if (item.Path) cloudByRemotePath.set(remotePathForCloudPath(item.Path), item.Path);
      }
      for (const folder of Object.values(getFolders())) {
        for (const p of folder.paths) {
          if (p && !p.startsWith("remote/") && !p.startsWith("@local/")) {
            const remoteKey = remotePathForCloudPath(p);
            if (!cloudByRemotePath.has(remoteKey)) cloudByRemotePath.set(remoteKey, p);
          }
        }
      }
      for (const remoteFile of remoteFiles) {
        if (remoteFile.isVideo === false) continue;
        const cloudPath = cloudByRemotePath.get(remoteFile.path);
        files.push(cloudPath ? { ...remoteFile, cloudPath } : remoteFile);
      }
    } else {
      for (const item of snapshot.files) {
        // Sidecar subtitles and leftover preview sprites stay in the snapshot for playback and Storage.
        if (!isVideoItem(item.Path)) continue;
        const { file, posterPending } = buildLibraryFilePayload(item, { source: "drive" });
        totalBytes += file.size;
        if (posterPending) {
          pendingPosters += 1;
        }
        files.push(file);
      }
    }

    for (const local of localItems) {
      if (!isVideoItem(local.path) && !isVideoItem(local.name)) continue;
      const { file, posterPending } = buildLibraryFilePayload(
        {
          Path: local.path,
          Name: local.name,
          Size: local.size,
          ModTime: local.modTime,
          MimeType: local.mimeType,
        },
        {
          source: "local",
          localPath: local.localPath,
          missingOnDisk: local.missingOnDisk,
        },
      );
      if (!local.missingOnDisk && file.isVideo && file.meta === null && bins.ffprobe) {
        scheduleLocalProbe(file.cacheKey, local.localPath);
        file.probing = true;
      }
      totalBytes += file.size;
      if (posterPending) {
        pendingPosters += 1;
      }
      files.push(file);
    }

    files.sort((a, b) => {
      if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
      return a.path.toLowerCase().localeCompare(b.path.toLowerCase());
    });

    const port = getStreamPort();
    for (const file of files) {
      if (file.source !== "remote") file.progress = getProgress(file.path);
    }

    const remoteHost = getRemoteHostState();
    return {
      remote: remoteEnabled && remoteHost?.hostLabel ? remoteHost.hostLabel : REMOTE,
      streamBase: port ? `http://127.0.0.1:${port}` : "",
      streamRunning: isStreamServerRunning(),
      hasMpv: Boolean(playerBin()),
      hasFfprobe: bins.ffprobe !== null,
      hasRclone: bins.rclone !== null,
      pendingProbes: getPendingProbeCount(),
      pendingPosters: Math.max(pendingPosters, getPendingPosterCount()),
      totalBytes,
      fromCache: !forceRefresh,
      syncedAt: remoteEnabled ? (remoteHost?.lastSyncedAt ?? null) : snapshot.syncedAt,
      seededFromMeta: remoteEnabled ? false : Boolean(snapshot.seededFromMeta),
      space: remoteEnabled ? null : snapshot.space,
      files,
      ...(remoteHost ? { remoteHost } : {}),
    };
  };
  // Cache reads cannot become a Drive scan through a stale or accidental refresh argument.
  handleTrusted("lumex:getLibrary", () => readLibrary());
  handleTrusted("lumex:syncDrive", () => readLibrary(true));

  handleTrusted("lumex:getMeta", async (): Promise<MetaResponse> => {
    return {
      meta: { ...getMetaCache() },
      pending: getPendingProbeCount(),
      pendingKeys: getPendingProbeKeys(),
    };
  });

  handleTrusted("lumex:reprobeMovie", async (_event, rawPath: unknown): Promise<{ ok: boolean; probing?: boolean; cacheKey?: string; error?: string }> => {
    const cleanPath = String(rawPath || "").replace(/^\/+/, "");
    if (!cleanPath) return { ok: false, error: "Movie path is required" };
    const bins = getResolvedBins();
    if (!bins.ffprobe) {
      return { ok: false, error: "ffprobe was not found. Install or configure ffprobe first." };
    }
    const localEntry = getLocalLibraryEntry(cleanPath);
    if (localEntry) {
      const refreshed = upsertLocalLibraryItem(localEntry.localPath);
      const current = refreshed ? refreshed.item : localEntry;
      if (!fs.existsSync(current.localPath)) {
        return { ok: false, error: `Local file not found on disk: ${current.localPath}` };
      }
      const { file } = buildLibraryFilePayload(
        { Path: current.path, Name: current.name, Size: current.size, ModTime: current.modTime, MimeType: current.mimeType },
        { source: "local", localPath: current.localPath },
      );
      if (!file.isVideo) return { ok: false, error: "Only video files can be probed" };
      scheduleLocalProbe(file.cacheKey, current.localPath, true);
      return { ok: true, probing: true, cacheKey: file.cacheKey };
    }
    const item = getLibrarySnapshot().files.find((entry) => entry.Path === cleanPath);
    if (!item) return { ok: false, error: "Movie not found in library" };
    const { file } = buildLibraryFilePayload(item);
    if (!file.isVideo) return { ok: false, error: "Only video files can be probed" };
    scheduleProbe(file.cacheKey, cleanPath, { force: true });
    return { ok: true, probing: true, cacheKey: file.cacheKey };
  });

  handleTrusted("lumex:getPosters", async (): Promise<PostersResponse> => {
    return {
      posters: { ...getPosterCache() },
      pending: getPendingPosterCount(),
    };
  });

  handleTrusted("lumex:getMovieDescription", async (_event, title: unknown, year: unknown, poster: unknown, browseOnly: unknown, moviePath: unknown) => {
    if (typeof title !== "string" || !title.trim() || title.length > 240) return null;
    const releaseYear = typeof year === "string" && /^\d{4}$/.test(year) ? year : "";
    const posterUrl = typeof poster === "string" && poster.length <= 2048 ? poster : undefined;
    const cleanMoviePath = typeof moviePath === "string" && moviePath.length <= 512 ? moviePath : undefined;
    if (isRemoteHostEnabled() && (browseOnly !== true || isRemoteMoviePath(cleanMoviePath))) {
      const remoteDesc = getRemoteMovieDescription(title.trim(), releaseYear, posterUrl, cleanMoviePath);
      if (remoteDesc) return remoteDesc;
    }
    return getMovieDescription(title.trim(), releaseYear, posterUrl, browseOnly !== true);
  });
  handleTrusted("lumex:getShowDescription", async (_event, show: unknown, year: unknown, browseOnly: unknown) => {
    if (typeof show !== "string" || !show.trim() || show.length > 240) return null;
    if (isRemoteHostEnabled()) {
      const remoteDesc = getRemoteShowDescription(show.trim());
      if (remoteDesc) return remoteDesc;
    }
    return getShowDescription(show.trim(), typeof year === "string" && /^\d{4}$/.test(year) ? year : "", browseOnly !== true);
  });
  handleTrusted("lumex:getShowEpisodes", async (_event, show: unknown, year: unknown, browseOnly: unknown) => {
    if (typeof show !== "string" || !show.trim() || show.length > 240) return null;
    return getShowEpisodes(show.trim(), typeof year === "string" && /^\d{4}$/.test(year) ? year : "", browseOnly !== true);
  });
  handleTrusted("lumex:getAddedShows", () => getAddedShows());
  handleTrusted("lumex:setShowAdded", (_event, show: unknown, added: unknown) => {
    try {
      return { ok: true, shows: setShowAdded(show, added === true) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });
  handleTrusted("lumex:setMediaClassification", async (_event, entries: unknown): Promise<MediaClassificationResponse> => {
    try {
      if (!Array.isArray(entries) || entries.length === 0 || entries.length > 2000) return { ok: false, error: "Invalid selection" };
      const valid: { path: string; media: MediaClassification | null }[] = [];
      for (const entry of entries) {
        const cleanPath = sanitizeRelPath(entry?.path);
        if (!cleanPath) return { ok: false, error: "Invalid path" };
        if (entry.media === null) { valid.push({ path: cleanPath, media: null }); continue; }
        const media = sanitizeMediaClassification(entry.media);
        if (!media) return { ok: false, error: "Enter a show name, season and episode number." };
        valid.push({ path: cleanPath, media });
      }
      setMediaClassifications(valid);
      const wanted = new Set(valid.map((entry) => entry.path));
      const files: LibraryFilePayload[] = [];
      for (const item of getLibrarySnapshot().files) {
        if (wanted.has(item.Path)) files.push(buildLibraryFilePayload(item, { source: "drive" }).file);
      }
      for (const item of getLocalLibraryItemsWithStatus()) {
        if (!wanted.has(item.path)) continue;
        files.push(buildLibraryFilePayload(
          { Path: item.path, Name: item.name, Size: item.size, ModTime: item.modTime, MimeType: item.mimeType },
          { source: "local", localPath: item.localPath, missingOnDisk: item.missingOnDisk },
        ).file);
      }
      return { ok: true, files };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });
  handleTrusted("lumex:getImdbRating", (_event, titleId: unknown, browseOnly: unknown) => getImdbRating(titleId, browseOnly !== true));

  handleTrusted(
    "lumex:searchPosters",
    async (
      _event,
      query: string,
      year?: string,
    ): Promise<{ results: PosterSearchResult[]; error?: string }> => {
      try {
        const cleanQuery = typeof query === "string" ? query.trim() : "";
        const cleanYear = typeof year === "string" ? year.trim() : "";
        if (!cleanQuery) {
          return { results: [] };
        }
        const results = await searchPosters(cleanQuery, cleanYear || undefined, 12);
        return { results };
      } catch (err) {
        return { results: [], error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:searchTmdbMovies",
    async (_event, query: unknown): Promise<{ results: TmdbMovieResult[]; error?: string }> => {
      const cleanQuery = typeof query === "string" ? query.trim() : "";
      if (!cleanQuery || cleanQuery.length > 200) return { results: [] };
      try {
        return { results: await searchTmdbMovies(cleanQuery) };
      } catch (err) {
        return { results: [], error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:searchTmdbShows", async (_event, query: unknown): Promise<{ results: TmdbShowResult[]; error?: string }> => {
    const cleanQuery = typeof query === "string" ? query.trim() : "";
    if (!cleanQuery || cleanQuery.length > 200) return { results: [] };
    try {
      return { results: await searchTmdbShows(cleanQuery) };
    } catch (err) {
      return { results: [], error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:getTmdbImdbId", async (_event, tmdbId: unknown): Promise<string> => {
    if (typeof tmdbId !== "number") return "";
    try { return await getTmdbImdbId(tmdbId); } catch { return ""; }
  });

  handleTrusted(
    "lumex:removeFromCache",
    async (_event, relPath: string): Promise<CacheRemoveResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }
        if (getLocalLibraryEntry(cleanPath)) {
          const removed = removeLocalLibraryItem(cleanPath);
          if (removed) {
            removeOverridePath(cleanPath);
            removeMetaCachePath(cleanPath);
          }
          return { ok: true, removed, path: cleanPath };
        }
        const problem = await sharedFileProblem(cleanPath);
        if (problem) return { ok: false, error: problem };
        const removed = removeLibraryItem(cleanPath);
        return { ok: true, removed, path: cleanPath };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:archiveMovie",
    async (_event, relPath: string, archived: boolean): Promise<ArchiveResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }
        const flag = Boolean(archived);
        const override = setMovieArchived(cleanPath, flag);
        return {
          ok: true,
          path: cleanPath,
          archived: flag,
          override,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:getMovieMarkers", (_event, relPath: string): SkipMarkers | null => {
    const cleanPath = sanitizeRelPath(relPath);
    return cleanPath ? sanitizeSkipMarkers(getOverride(cleanPath)?.markers) : null;
  });

  handleTrusted(
    "lumex:setMovieMarkers",
    async (_event, relPath: string, markers: unknown): Promise<{ ok: boolean; path?: string; override?: MovieOverride | null; error?: string }> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) return { ok: false, error: "Invalid path" };
        const clean = markers === null ? null : sanitizeSkipMarkers(markers);
        if (markers !== null && !clean) return { ok: false, error: "Invalid markers" };
        const override = setMovieMarkers(cleanPath, clean);
        refreshPlaybackMarkers(cleanPath);
        return { ok: true, path: cleanPath, override };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:setMovieFavorite",
    async (_event, relPath: string, favorite: boolean): Promise<FavoriteResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }
        const flag = Boolean(favorite);
        if (isRemoteMoviePath(cleanPath)) {
          const remoteRes = await setRemoteMovieFavorite(cleanPath, flag);
          if (!remoteRes.ok) return { ok: false, error: remoteRes.error || "Could not update favorite on remote host" };
          return {
            ok: true,
            path: cleanPath,
            favorite: Boolean(remoteRes.favorite),
            override: null,
          };
        }
        const override = setMovieFavorite(cleanPath, flag);
        scheduleContinueWatchingPrefetch();
        return {
          ok: true,
          path: cleanPath,
          favorite: flag,
          override,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:deleteMovie",
    async (_event, relPath: string, permanent = false): Promise<DeleteResponse> => {
      try {
        const cleanPath = sanitizeRelPath(relPath);
        if (!cleanPath) {
          return { ok: false, error: "Invalid path" };
        }

        const localEntry = getLocalLibraryEntry(cleanPath);
        if (localEntry) {
          const trashLocal = Boolean(permanent);
          let alreadyMissing = false;
          if (trashLocal) {
            if (fs.existsSync(localEntry.localPath)) {
              await shell.trashItem(localEntry.localPath);
            } else {
              alreadyMissing = true;
            }
          }
          removeLocalLibraryItem(cleanPath);
          removeOverridePath(cleanPath);
          removeMetaCachePath(cleanPath);
          return {
            ok: true,
            path: cleanPath,
            source: "local",
            permanent: trashLocal,
            trashedLocal: trashLocal && !alreadyMissing,
            alreadyMissing,
          };
        }

        const isPermanent = Boolean(permanent);
        const res = await deleteRemoteMovie(cleanPath, isPermanent);
        if (!res.ok) {
          return { ok: false, error: res.error || "Failed to delete movie" };
        }
        forgetDeletedDriveMovie(cleanPath);
        return {
          ok: true,
          path: cleanPath,
          source: "drive",
          permanent: isPermanent,
          alreadyMissing: res.alreadyMissing,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:pickLocalFiles", async (): Promise<string[]> => {
    try {
      const win = getMainWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Add Local Movie Files (No Cloud Upload)",
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "Video Files",
            extensions: ["mkv", "mp4", "avi", "mov", "m4v", "webm", "ts", "m2ts", "wmv"],
          },
          { name: "All Files", extensions: ["*"] },
        ],
      };
      const result =
        win && !win.isDestroyed()
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options);
      if (result.canceled) return [];
      return result.filePaths;
    } catch {
      return [];
    }
  });

  handleTrusted("lumex:pickLocalFolder", async (): Promise<string[]> => {
    try {
      const win = getMainWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Add Local Movie Folder (No Cloud Upload)",
        properties: ["openDirectory", "multiSelections"],
      };
      const result =
        win && !win.isDestroyed()
          ? await dialog.showOpenDialog(win, options)
          : await dialog.showOpenDialog(options);
      if (result.canceled) return [];
      return result.filePaths;
    } catch {
      return [];
    }
  });

  handleTrusted(
    "lumex:addLocalMovies",
    async (_event, req: AddLocalMoviesRequest): Promise<AddLocalMoviesResponse> => {
      try {
        const rawPaths = Array.isArray(req?.paths) ? req.paths : [];
        if (rawPaths.length === 0) {
          return { ok: false, error: "No local files or folders selected" };
        }
        if (rawPaths.some((p) => typeof p !== "string" || p.includes("\0"))) {
          return { ok: false, error: "Invalid local path" };
        }

        const { files: videoFiles, skipped } = collectLocalVideoPaths(rawPaths);
        if (videoFiles.length === 0) {
          return {
            ok: false,
            error: "No supported video files found (.mkv, .mp4, .mov, .avi, .webm, .ts, .m2ts, .wmv)",
          };
        }

        const bins = getResolvedBins();
        const addedPayloads: LibraryFilePayload[] = [];
        let added = 0;
        let updated = 0;

        for (const res of upsertLocalLibraryItems(videoFiles)) {
          if (res.created) added += 1;
          else updated += 1;

          const { file } = buildLibraryFilePayload(
            {
              Path: res.item.path,
              Name: res.item.name,
              Size: res.item.size,
              ModTime: res.item.modTime,
              MimeType: res.item.mimeType,
            },
            {
              source: "local",
              localPath: res.item.localPath,
              missingOnDisk: false,
            },
          );
          if (file.isVideo && file.meta === null && bins.ffprobe) {
            scheduleLocalProbe(file.cacheKey, res.item.localPath);
            file.probing = true;
          }
          addedPayloads.push(file);
        }

        return {
          ok: true,
          added,
          updated,
          skipped,
          files: addedPayloads,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted(
    "lumex:renameMovie",
    async (_event, req: RenameRequest): Promise<RenameResponse> => {
      try {
        const oldPath = sanitizeRelPath(req?.path);
        if (!oldPath) {
          return { ok: false, error: "Invalid path" };
        }

        if (req?.newName !== undefined && req?.newName !== null && typeof req.newName !== "string") {
          return { ok: false, error: "Invalid filename" };
        }
        const newName = typeof req?.newName === "string" ? req.newName.trim() : "";
        const clearDisplay = Boolean(req?.clearDisplay);
        const displayTitle = typeof req?.displayTitle === "string" ? req.displayTitle.trim() : "";
        const displayYear = typeof req?.displayYear === "string" ? req.displayYear.trim() : "";
        const hasPosterField =
          req !== null &&
          typeof req === "object" &&
          ("posterUrl" in req || "clearPoster" in req);
        const clearPoster = Boolean(req?.clearPoster);
        if (req?.posterUrl !== undefined && req?.posterUrl !== null && typeof req.posterUrl !== "string") {
          return { ok: false, error: "Poster URL must start with http:// or https://" };
        }
        const posterUrl = typeof req?.posterUrl === "string" ? req.posterUrl.trim() : "";

        if (posterUrl) {
          let validPosterUrl = false;
          try {
            const parsed = new URL(posterUrl);
            validPosterUrl = parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            validPosterUrl = false;
          }
          if (!validPosterUrl || posterUrl.includes("\0")) {
            return { ok: false, error: "Poster URL must start with http:// or https://" };
          }
        }

        const localEntry = getLocalLibraryEntry(oldPath);
        const slashIdx = oldPath.lastIndexOf("/");
        const oldName = localEntry ? localEntry.name : (slashIdx >= 0 ? oldPath.slice(slashIdx + 1) : oldPath);
        let targetPath = oldPath;
        let targetName = oldName;
        let targetLocalPath = localEntry?.localPath;

        if (newName && newName !== oldName) {
          if (!isValidFilename(newName)) {
            return { ok: false, error: "Invalid filename" };
          }
          assertVideoFilename(newName);
          if (localEntry) {
            if (!fs.existsSync(localEntry.localPath)) {
              return { ok: false, error: "Local file no longer exists on disk" };
            }
            const nextLocalPath = path.join(path.dirname(localEntry.localPath), newName);
            const sameFileCaseChange =
              process.platform === "win32" &&
              nextLocalPath.toLowerCase() === localEntry.localPath.toLowerCase();
            if (!sameFileCaseChange && fs.existsSync(nextLocalPath)) {
              return { ok: false, error: `A local file named "${newName}" already exists in that folder` };
            }
            fs.renameSync(localEntry.localPath, nextLocalPath);
            const renamed = renameLocalLibraryItem(oldPath, nextLocalPath);
            if (!renamed) {
              return { ok: false, error: "Failed to update local library entry" };
            }
            targetPath = renamed.path;
            targetName = renamed.name;
            targetLocalPath = renamed.localPath;
            renameOverridePath(oldPath, targetPath);
            migrateMetaCachePath(oldPath, targetPath);
          } else {
            const mv = await renameRemoteMovie(oldPath, newName);
            if (!mv.ok) {
              return { ok: false, error: mv.error || "Failed to rename movie" };
            }
            targetPath = mv.targetPath || targetPath;
            targetName = mv.targetName || newName;
          }
        }

        if (oldPath !== targetPath) {
          renamePlayback(oldPath, targetPath);
          renameActivePlayback(oldPath, targetPath);
          if (!localEntry) followMovieRename(oldPath, targetPath);
        }
        const finalOverride = updateOverride(targetPath, (current) => {
          const next: MovieOverride = { ...current };
          if (clearDisplay) {
            delete next.title;
            delete next.year;
          } else if (displayTitle || displayYear) {
            next.title = displayTitle;
            next.year = displayYear;
          }

          if (hasPosterField) {
            if (clearPoster || !posterUrl) {
              delete next.poster;
            } else {
              next.poster = posterUrl;
            }
          }

          return Object.keys(next).length > 0 ? next : null;
        });

        const moviePoster = resolveMoviePoster(
          targetPath,
          targetName,
          true,
        );

        return {
          ok: true,
          path: targetPath,
          name: targetName,
          ...(targetLocalPath ? { localPath: targetLocalPath } : {}),
          override: finalOverride,
          ...moviePoster,
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );
}
