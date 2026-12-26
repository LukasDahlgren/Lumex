import * as fs from "fs";
import type { BrowserWindow } from "electron";
import type { MediaMeta, MovieProgress, PlaybackAction, PlayMovieOptions, PlayResponse, StreamEnsureResponse } from "../../shared/types";
import { getProgress } from "../cloud-sync";
import { getResolvedBins } from "../config";
import { traceDrivePlayConfirmed } from "../drive-request-trace";
import { getDriveThroughputEstimate } from "../drive-throughput";
import { movieHdr, prepareHdrPlayback } from "../hdr";
import { showHdrPrompt } from "../hdr-prompt";
import { prewarmMacHdr } from "../mac-hdr";
import {
  buildLibraryFilePayload,
  getPlaybackAudioLanguage,
  resolveDisplay,
  scheduleLocalProbe,
  scheduleProbe,
} from "../media";
import { assertMediaSource, assertVideoFilename } from "../media-safety";
import { usesNativeMacPlayer } from "../native-mac-player";
import {
  cancelAllSpeculativePrefetches,
  cancelSpeculativeMoviePrefetch,
  noteMoviePlayed,
  requestMoviePrefetch,
  scheduleContinueWatchingPrefetch,
} from "../playback-prefetch";
import { markPlaybackRequested, tracePlayback } from "../playback-trace";
import {
  controlPlayback,
  discardPrestartedPlayer,
  getActivePlayback,
  launchPlayer,
  prestartWindowsPlayer,
  setHighQualityVideo,
} from "../player";
import {
  allowPlaybackPrefetch,
  createPlayerStreams,
  ensureStreamServer,
  isStreamServerRunning,
} from "../rclone";
import {
  cancelRemoteMoviePrefetch,
  createRemotePlayerStreams,
  fetchRemoteMovieInfo,
  getCachedRemoteMovie,
  getRemoteLibraryFiles,
  parseRemoteMovieId,
  prefetchRemoteMovie,
} from "../remote-host";
import { getResumePoint, getResumeStart } from "../resume-position";
import { findSidecarSubtitles } from "../sidecar-subtitles";
import { getStreamQuality, setStreamQuality } from "../stream-quality";
import { getLibrarySnapshot, getLocalLibraryEntry, upsertLocalLibraryItem } from "../store";
import { parseSubtitleAppearance, readSubtitleAppearance, saveSubtitleAppearance } from "../subtitle-appearance";
import { readHighQualityVideo } from "../video-picture";
import { hostTrackNames } from "../web-share-track-memory";
import { prewarmWindowsHdr } from "../windows-hdr";
import { usesWindowsPlayerSandbox } from "../windows-player";
import { errorMessage, playerBin, sanitizeRelPath, type IpcContext } from "./shared";

function trackVersion(size: number, modTime: string, id?: string): string | undefined {
  return size > 0 && modTime ? JSON.stringify([size, modTime, id]) : undefined;
}

/** Asks whether to resume a started movie. `resumeDirectly` skips the prompt (Continue Watching). */
export async function choosePlaybackStart(
  window: BrowserWindow | null,
  relPath: string,
  title: string,
  resumeDirectly = false,
  progressOverride?: MovieProgress | null,
): Promise<number | null> {
  const progress = progressOverride !== undefined ? progressOverride : getProgress(relPath);
  const point = getResumePoint(progress);
  if (!point) return 0;
  const resume = getResumeStart(progress);
  if (resumeDirectly) return resume;
  // Show where the viewer stopped, matching the library's "Resume" label; playback
  // itself starts a few seconds earlier.
  const seconds = Math.floor(point);
  const timestamp = `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  const choice = await showHdrPrompt(window, {
    type: "info", title: "Resume movie", message: "Continue watching?",
    detail: `${title}\nResume from ${timestamp}, or start from the beginning.`,
    format: "CONTINUE WATCHING", buttons: ["Resume", "Start from beginning", "Cancel"], defaultId: 0, cancelId: 2,
  });
  return choice === 0 ? resume : choice === 1 ? 0 : null;
}

async function playMovieCore(
  relPath: string,
  getMainWindow: () => BrowserWindow | null,
  options: { resumeDirectly?: boolean; skipPrompts?: boolean; notifyOpening?: (cleanPath: string) => void } = {},
): Promise<PlayResponse> {
  const { resumeDirectly = false, skipPrompts = false, notifyOpening } = options;
  const started = performance.now();
  let pendingStreams: ReturnType<typeof createPlayerStreams> | undefined;
  let lastStage = started;
  const timing = (stage: string) => {
    const now = performance.now();
    tracePlayback(`${stage}: ${Math.round(now - lastStage)}ms (${Math.round(now - started)}ms since Play)`);
    lastStage = now;
  };
  try {
    const cleanPath = sanitizeRelPath(relPath);
    if (!cleanPath) {
      return { ok: false, error: "Invalid path" };
    }

    if (!playerBin()) {
      return { ok: false, error: "Lumex plays movies on Windows and macOS only." };
    }
    const bins = getResolvedBins();

    const remoteMovieId = parseRemoteMovieId?.(cleanPath);
    if (remoteMovieId) {
      let cached = getCachedRemoteMovie?.(remoteMovieId) ?? null;
      if (!cached) {
        await getRemoteLibraryFiles?.(true);
        cached = getCachedRemoteMovie?.(remoteMovieId) ?? null;
      }
      if (!cached) {
        return { ok: false, error: "Movie is no longer available on the remote host.", path: cleanPath };
      }
      // Start /api/movie/:id in the background (deduplicated if page prefetch already started it)
      // so resume prompts, HDR prep, and /api/stream/:id don't serialize behind host inspection.
      const infoPromise = fetchRemoteMovieInfo?.(remoteMovieId).catch(() => null) ?? Promise.resolve(null);
      const title = cached.title;
      const year = cached.year !== undefined ? String(cached.year) : "";
      const remoteProgress: MovieProgress | null = (cached.resumeSec && cached.resumeSec > 0) || cached.watched
        ? {
          positionSec: cached.resumeSec || 0,
          durationSec: cached.durationSec ?? null,
          watched: Boolean(cached.watched),
          playCount: 1,
        }
        : null;
      const start = await choosePlaybackStart(getMainWindow(), cleanPath, title, resumeDirectly || skipPrompts, remoteProgress);
      if (start === null) return { ok: false, cancelled: true };
      timing("resume choice (including any prompt)");

      const hdrFromBadges = cached.badges?.find((b) => /^(Dolby Vision|HDR10\+|HDR10|HLG)$/i.test(b)) ?? null;
      const remoteMeta: MediaMeta | null = hdrFromBadges ? { hdr: hdrFromBadges } : null;
      const probeName = `${title}${year ? ` (${year})` : ""}.mkv`;
      if (!skipPrompts) {
        const ready = await prepareHdrPlayback(probeName, remoteMeta, getMainWindow(), "hdr-capable");
        timing("HDR preparation (including any user prompt)");
        if (!ready) return { ok: false, cancelled: true };
      }

      cancelAllSpeculativePrefetches?.(true);
      notifyOpening?.(cleanPath);
      const [audioLanguage, remoteStreamsRes] = await Promise.all([
        getPlaybackAudioLanguage(cleanPath, title, year, undefined),
        // Only the macOS player can switch quality, so only it starts in the one last picked there.
        createRemotePlayerStreams(remoteMovieId, infoPromise, usesNativeMacPlayer() ? getStreamQuality() : "original"),
      ]);
      if (!remoteStreamsRes.ok) {
        return { ok: false, error: remoteStreamsRes.error || "Could not open stream on remote host." };
      }
      const remoteStreams = remoteStreamsRes.streams;
      let releasePendingRemote: (() => void) | undefined = remoteStreams.release;
      try {
        let sourceCheck: Promise<void> | undefined;
        if (usesWindowsPlayerSandbox()) {
          assertVideoFilename(remoteStreams.filename);
        } else {
          sourceCheck = assertMediaSource(remoteStreams.url, remoteStreams.filename);
          sourceCheck.catch(() => {});
        }
        const launched = await launchPlayer(
          remoteStreams.url,
          cleanPath,
          title,
          undefined,
          start,
          audioLanguage,
          remoteStreams.subtitles,
          sourceCheck,
          remoteStreams.release,
          undefined,
          remoteStreams.onProgress,
          {
            urlForQuality: remoteStreams.canSelectQuality ? remoteStreams.urlForQuality : undefined,
            startQuality: remoteStreams.startQuality,
            checkQuality: remoteStreams.checkQuality,
            onQualityPicked: setStreamQuality,
            connection: remoteStreams.connection,
            trackNames: hostTrackNames(await infoPromise),
          },
        );
        if (launched.ok) releasePendingRemote = undefined;
        timing("remote player launch");
        if (launched.cancelled) return { ok: false, cancelled: true };
        if (!launched.ok) {
          return { ok: false, error: launched.error || "Failed to launch media player" };
        }
        return { ok: true, probing: false };
      } finally {
        releasePendingRemote?.();
      }
    }

    const localEntry = getLocalLibraryEntry(cleanPath);
    if (localEntry) {
      let st: fs.Stats | null = null;
      try {
        st = fs.statSync(localEntry.localPath);
      } catch {
        st = null;
      }
      if (!st || !st.isFile()) {
        return {
          ok: false,
          error: `Local file not found on disk: ${localEntry.localPath}`,
          missing: true,
          path: cleanPath,
        };
      }

      const refreshed = upsertLocalLibraryItem(localEntry.localPath);
      const current = refreshed ? refreshed.item : localEntry;

      const { file } = buildLibraryFilePayload(
        {
          Path: current.path,
          Name: current.name,
          Size: current.size,
          ModTime: current.modTime,
          MimeType: current.mimeType,
        },
        {
          source: "local",
          localPath: current.localPath,
          missingOnDisk: false,
        },
      );

      await assertMediaSource(current.localPath, current.name);
      timing("local file check");
      const { title, year } = resolveDisplay(cleanPath, file.name);
      const start = await choosePlaybackStart(getMainWindow(), cleanPath, title, resumeDirectly || skipPrompts);
      if (start === null) return { ok: false, cancelled: true };
      timing("resume choice (including any prompt)");
      if (!skipPrompts) {
        const ready = await prepareHdrPlayback(current.name, file.meta, getMainWindow(), "hdr-capable");
        timing("HDR preparation (including any user prompt)");
        if (!ready) return { ok: false, cancelled: true };
      }
      cancelAllSpeculativePrefetches?.(true);
      notifyOpening?.(cleanPath);
      const audioLanguage = await getPlaybackAudioLanguage(cleanPath, title, year, file.poster || undefined);
      const launched = await launchPlayer(current.localPath, cleanPath, title, undefined, start, audioLanguage, [], undefined, undefined,
        trackVersion(current.size, current.modTime));
      timing("player launch");
      if (!launched.ok) {
        return { ok: false, error: launched.error || "Failed to launch media player" };
      }

      let probing = false;
      if (file.isVideo && file.meta === null && bins.ffprobe) {
        scheduleLocalProbe(file.cacheKey, current.localPath);
        file.probing = true;
        probing = true;
      }

      return {
        ok: true,
        file,
        probing,
      };
    }

    // Trust the library snapshot; stream errors handle missing remote files.
    const libraryFiles = getLibrarySnapshot().files;
    const updatedItem = libraryFiles.find((item) => item.Path === cleanPath);
    if (!updatedItem) return { ok: false, error: "Movie not found in library", path: cleanPath };
    timing("cached library lookup");

    const { file } = buildLibraryFilePayload(updatedItem);
    const { title, year } = resolveDisplay(cleanPath, file.name);
    // Start the local stream server and begin prefetching startup bytes into RAM while any resume
    // or HDR prompt runs. No movie URL is registered or given to a player until playback is confirmed.
    void ensureStreamServer("", 60);
    const predictedStart = getResumeStart(getProgress(cleanPath));
    requestMoviePrefetch?.(cleanPath, "play", predictedStart);
    const start = await choosePlaybackStart(getMainWindow(), cleanPath, title, resumeDirectly || skipPrompts);
    if (start === null) return { ok: false, cancelled: true };
    if (start !== predictedStart) requestMoviePrefetch?.(cleanPath, "play", start);
    timing("resume choice (including any prompt)");
    if (!skipPrompts) {
      const ready = await prepareHdrPlayback(updatedItem.Name, file.meta, getMainWindow(), "hdr-capable");
      timing("HDR preparation (including any user prompt)");
      if (!ready) return { ok: false, cancelled: true };
    }

    const confirmedAt = performance.now();
    tracePlayback("final playback confirmation accepted");
    traceDrivePlayConfirmed();
    cancelAllSpeculativePrefetches?.();
    notifyOpening?.(cleanPath);
    const audioLanguage = getPlaybackAudioLanguage(cleanPath, title, year, file.poster || undefined);
    const serve = await ensureStreamServer("", 60);
    timing("stream server preparation");
    if (!serve.ok) {
      return {
        ok: false,
        error: serve.error || "Failed to start local stream server",
      };
    }

    const streams = createPlayerStreams();
    pendingStreams = streams;
    const url = streams.register(cleanPath, "movie");
    if (!url) return { ok: false, error: "Could not register the movie stream" };
    allowPlaybackPrefetch(cleanPath);
    let sourceCheck: Promise<void> | undefined;
    if (usesWindowsPlayerSandbox()) {
      // The Windows media broker checks the header on the first bytes mpv reads, before mpv
      // receives any of them, which saves a separate cloud round trip.
      assertVideoFilename(updatedItem.Name);
    } else {
      // The check fills the proxy's head cache. The player starts meanwhile and gets the URL once it passes.
      sourceCheck = assertMediaSource(url, updatedItem.Name);
      sourceCheck.catch(() => {});
    }
    // Sidecar subtitles come from the last library scan, so Play makes no extra cloud listing.
    const subtitles = findSidecarSubtitles(cleanPath, libraryFiles).flatMap((sub) => {
      const subUrl = streams.register(sub.relPath, "subtitle");
      return subUrl ? [{ url: subUrl, name: sub.name, title: sub.title, ...(sub.lang ? { lang: sub.lang } : {}) }] : [];
    });
    if (subtitles.length) tracePlayback(`sidecar subtitles: ${subtitles.length}`);
    const launched = await launchPlayer(url, cleanPath, title, undefined, start, await audioLanguage, subtitles, sourceCheck, streams.release,
      trackVersion(updatedItem.Size, updatedItem.ModTime, updatedItem.ID));
    if (launched.ok) pendingStreams = undefined; // The player now owns this movie and its sidecars.
    timing("player launch");
    tracePlayback(`final confirmation to mpv handoff: ${Math.round(performance.now() - confirmedAt)}ms`);
    if (!launched.ok) {
      return {
        ok: false,
        error: launched.error || "Failed to launch media player",
      };
    }

    noteMoviePlayed?.(cleanPath);
    let probing = false;
    if (file.isVideo && file.meta === null && bins.ffprobe) {
      scheduleProbe(file.cacheKey, cleanPath);
      file.probing = true;
      probing = true;
    }

    return {
      ok: true,
      streamBase: serve.streamBase,
      file,
      probing,
    };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  } finally {
    pendingStreams?.release();
  }
}

/** Switches the active native player to an item picked from the in-player Up Next row. */
export async function playMovieFromUpNext(
  relPath: string,
  getMainWindow: () => BrowserWindow | null,
): Promise<PlayResponse> {
  markPlaybackRequested();
  tracePlayback("Up Next play requested");
  const result = await playMovieCore(relPath, getMainWindow, {
    resumeDirectly: true,
    skipPrompts: true,
    notifyOpening: (cleanPath) => {
      const win = getMainWindow();
      if (win && !win.isDestroyed()) win.webContents.send("lumex:playback-opening", cleanPath);
    },
  });
  if (!result.ok) {
    cancelAllSpeculativePrefetches?.(true);
    scheduleContinueWatchingPrefetch?.();
  }
  return result;
}

export function registerPlaybackIpcHandlers(ctx: IpcContext): void {
  const { handleTrusted, getMainWindow } = ctx;

  handleTrusted("lumex:getActivePlayback", () => getActivePlayback());
  handleTrusted("lumex:controlPlayback", (_event, id: string, action: PlaybackAction, positionSec?: number) =>
    controlPlayback(id, action, positionSec),
  );

  handleTrusted("lumex:playMovie", async (event, relPath: string, opts?: PlayMovieOptions): Promise<PlayResponse> => {
    markPlaybackRequested();
    tracePlayback("Play requested");
    // On Windows, start a hidden player now so its start-up overlaps the prompts and stream preparation.
    prestartWindowsPlayer();
    const result = await playMovieCore(relPath, getMainWindow, {
      resumeDirectly: opts?.resume === true,
      notifyOpening: (cleanPath) => event.sender.send("lumex:playback-opening", cleanPath),
    });
    if (!result.ok) {
      discardPrestartedPlayer();
      cancelAllSpeculativePrefetches?.(true);
      scheduleContinueWatchingPrefetch?.();
    }
    return result;
  });

  // Starts rclone and, as soon as the playback proxy has its port, the macOS player helper, when a Drive
  // play looks likely, so Play does not wait about a second for it. No movie is registered or read;
  // the idle watchdog stops the server again if nothing plays.
  handleTrusted("lumex:prewarmStream", async (): Promise<void> => {
    if (isStreamServerRunning()) return;
    tracePlayback("stream server prewarm requested");
    await ensureStreamServer("", 60);
  });

  // Proactively fetches a Drive movie's header, Cues, bounded start/resume window, and sidecars into
  // RAM (and warms the Windows HDR display check if the movie is HDR) ahead of a likely Play click.
  handleTrusted("lumex:prefetchMovie", async (_event, relPath: string, reason?: "page" | "hover" | "peek"): Promise<void> => {
    const cleanPath = sanitizeRelPath(relPath);
    if (!cleanPath || getLocalLibraryEntry(cleanPath)) return;
    const priority = reason === "page" || reason === "peek" ? reason : "hover";
    const remoteMovieId = parseRemoteMovieId?.(cleanPath);
    if (remoteMovieId) {
      void prefetchRemoteMovie?.(remoteMovieId, priority === "page" ? "page" : "hover");
      const win = getMainWindow();
      const cached = getCachedRemoteMovie?.(remoteMovieId);
      if (win && !win.isDestroyed() && cached) {
        const hasHdr = Boolean(cached.badges?.some((b) => /^(Dolby Vision|HDR10\+|HDR10|HLG)$/i.test(b)));
        if (hasHdr) {
          prewarmWindowsHdr?.(win.getNativeWindowHandle());
          prewarmMacHdr?.(win);
        } else {
          prewarmWindowsHdr?.(win.getNativeWindowHandle());
        }
      }
      return;
    }
    const item = getLibrarySnapshot().files.find((entry) => entry.Path === cleanPath);
    if (!item) return;
    requestMoviePrefetch?.(cleanPath, priority);
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      const { file } = buildLibraryFilePayload(item);
      if (movieHdr?.(item.Name, file.meta)) {
        prewarmWindowsHdr?.(win.getNativeWindowHandle());
        prewarmMacHdr?.(win);
      } else if (file.meta?.hdr === "SDR") {
        prewarmWindowsHdr?.(win.getNativeWindowHandle());
      }
    }
  });

  handleTrusted("lumex:cancelMoviePrefetch", async (_event, relPath?: string): Promise<void> => {
    if (relPath === undefined || relPath === null) {
      cancelSpeculativeMoviePrefetch?.();
      void cancelRemoteMoviePrefetch?.();
      return;
    }
    const cleanPath = sanitizeRelPath(relPath);
    if (!cleanPath) return;
    const remoteMovieId = parseRemoteMovieId?.(cleanPath);
    if (remoteMovieId) {
      void cancelRemoteMoviePrefetch?.(remoteMovieId);
      return;
    }
    cancelSpeculativeMoviePrefetch?.(cleanPath);
  });

  // Passive single-stream Drive speed from recent prefetch fills; null until one has been measured.
  handleTrusted("lumex:getDriveThroughput", async () => getDriveThroughputEstimate());

  handleTrusted("lumex:prefetchContinueWatching", async (): Promise<void> => {
    scheduleContinueWatchingPrefetch?.();
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      prewarmWindowsHdr?.(win.getNativeWindowHandle());
      const files = getLibrarySnapshot().files;
      const hasContinueHdr = files.some((item) => {
        if (getLocalLibraryEntry(item.Path) || getResumeStart(getProgress(item.Path)) <= 0) return false;
        const { file } = buildLibraryFilePayload(item);
        return Boolean(movieHdr?.(item.Name, file.meta));
      });
      if (hasContinueHdr) {
        prewarmMacHdr?.(win);
      }
    }
  });

  handleTrusted(
    "lumex:ensureStream",
    async (_event, relPath?: string): Promise<StreamEnsureResponse> => {
      try {
        let cleanPath: string | undefined;
        if (relPath !== undefined && relPath !== null) {
          if (typeof relPath !== "string") {
            return { ok: false, error: "Invalid path" };
          }
          if (relPath.trim() !== "") {
            const validated = sanitizeRelPath(relPath);
            if (!validated) {
              return { ok: false, error: "Invalid path" };
            }
            cleanPath = validated;
          }
        }
        if (cleanPath && getLocalLibraryEntry(cleanPath)) {
          return { ok: false, error: "Local movies play directly from disk. Use the local file path instead of a Drive stream URL." };
        }
        const serve = await ensureStreamServer(cleanPath, 300);
        if (!serve.ok) {
          return {
            ok: false,
            error: serve.error || "Failed to start local stream server",
          };
        }
        if (cleanPath && serve.url) await assertMediaSource(serve.url, cleanPath);
        return {
          ok: true,
          streamBase: serve.streamBase,
          ...(serve.url ? { url: serve.url } : {}),
        };
      } catch (err) {
        return { ok: false, error: errorMessage(err) };
      }
    },
  );

  handleTrusted("lumex:getSubtitleAppearance", () => readSubtitleAppearance());
  handleTrusted("lumex:setSubtitleAppearance", (_event, value: unknown) => {
    const appearance = parseSubtitleAppearance(value);
    if (!appearance) return { ok: false, error: "Invalid subtitle appearance" };
    try {
      saveSubtitleAppearance(appearance);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:getVideoQuality", () => ({ high: readHighQualityVideo() }));
  handleTrusted("lumex:setVideoQuality", (_event, high: unknown) => {
    if (typeof high !== "boolean") return { ok: false, error: "Invalid setting" };
    setHighQualityVideo(high);
    return { ok: true };
  });
}
