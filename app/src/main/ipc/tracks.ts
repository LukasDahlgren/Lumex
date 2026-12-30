import type { FranchiseReviewState, MediaAiStatus, MovieFolders, TitleReviewState, TrackDecision, TrackReviewState } from "../../shared/types";
import { createMediaAiClient, getMediaAiAddress, setMediaAiUrl } from "../media-ai-client";
import { diagnosticLog } from "../diagnostic-log";
import { buildFolderRemotePaths, getFolders } from "../folders";
import { getFranchiseDetector } from "../franchise-detector";
import { getTitleFixer } from "../title-fixer";
import { getTrackLibrary } from "../track-library";
import { getTrackReviews } from "../track-service";
import { errorMessage, sanitizeRelPath, type IpcContext } from "./shared";

type Result = { ok: boolean; error?: string };

const isId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
const isType = (value: unknown): value is "audio" | "sub" => value === "audio" || value === "sub";
const isIndex = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < 1000;
const isDecision = (value: unknown): value is TrackDecision | null =>
  value === null || ["original", "en", "sv", "da", "delete"].includes(value as string);

const attempt = (run: () => void): Result => {
  try {
    run();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
};

/** Undefined means the whole library. Anything else must be a cloud path. */
function optionalPath(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const relPath = sanitizeRelPath(raw);
  if (!relPath || relPath.startsWith("@")) throw new Error("Choose a cloud movie.");
  return relPath;
}

/** Undefined means the whole library. Allows a single path or an array of cloud/local paths. */
function optionalLibraryPaths(raw: unknown): string | string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    const paths: string[] = [];
    const seen = new Set<string>();
    for (const entry of raw.slice(0, 500)) {
      const relPath = sanitizeRelPath(entry);
      if (!relPath) throw new Error("Choose valid videos in your library.");
      if (!seen.has(relPath)) {
        seen.add(relPath);
        paths.push(relPath);
      }
    }
    if (!paths.length) throw new Error("Select at least one video to scan.");
    return paths;
  }
  const relPath = sanitizeRelPath(raw);
  if (!relPath) throw new Error("Choose a video in your library.");
  return relPath;
}

/** Track languages: the local AI service, library scans, and the review of tracks it could not name. */
export function registerTracksIpcHandlers({ handleTrusted }: IpcContext): void {
  handleTrusted("lumex:getMediaAiStatus", async (): Promise<MediaAiStatus> => {
    const { url, source, error } = getMediaAiAddress();
    if (error) return { url, source, online: false, error };
    try {
      const health = await createMediaAiClient().health();
      // Subtitles that were saved while it was away can be read now.
      if (health.ocrReady) getTrackLibrary().convertSubtitles();
      return {
        url, source, online: true,
        device: health.whisperDevice, model: health.whisperModel,
        llmReady: health.llmReady,
        ...(health.llmModel ? { llmModel: health.llmModel } : {}),
      };
    } catch (err) {
      return { url, source, online: false, error: errorMessage(err) };
    }
  });

  handleTrusted("lumex:setMediaAiUrl", (_event, url: unknown): Result => attempt(() => setMediaAiUrl(url)));
  handleTrusted("lumex:getTrackReview", (): TrackReviewState => getTrackLibrary().state());

  handleTrusted("lumex:scanTracks", (_event, rawPath?: unknown): Promise<Result> => new Promise((resolve) => {
    // Answers once the scan has started; its progress is part of the review state.
    try {
      const library = getTrackLibrary();
      const scan = library.scan(optionalPath(rawPath));
      scan.catch((error: unknown) => {
        diagnosticLog("app", `Track scan stopped: ${errorMessage(error)}`);
        resolve({ ok: false, error: errorMessage(error) });
      });
      setImmediate(() => resolve({ ok: true }));
    } catch (error) {
      resolve({ ok: false, error: errorMessage(error) });
    }
  }));
  handleTrusted("lumex:cancelTrackScan", (): Result => attempt(() => getTrackLibrary().cancel()));

  // The renderer names a track and a clip number, never a file.
  handleTrusted("lumex:getTrackSnippet", (_event, id: unknown, type: unknown, ordinal: unknown, index: unknown): Uint8Array | null =>
    isId(id) && isType(type) && isIndex(ordinal) && isIndex(index) ? getTrackReviews().snippet(id, type, ordinal, index) ?? null : null);

  handleTrusted("lumex:decideTrack", (_event, id: unknown, type: unknown, ordinal: unknown, decision: unknown): Result =>
    isId(id) && isType(type) && isIndex(ordinal) && isDecision(decision) && getTrackReviews().decide(id, type, ordinal, decision)
      ? { ok: true } : { ok: false, error: "This track is no longer in review." });
  handleTrusted("lumex:decideSubtitle", (_event, id: unknown, decision: unknown): Result => attempt(() => {
    if (!isId(id) || !isDecision(decision) || !decision) throw new Error("These subtitles are no longer in review.");
    getTrackLibrary().decideSubtitle(id, decision);
  }));
  handleTrusted("lumex:dismissTrackReview", (_event, id: unknown): Result =>
    isId(id) && getTrackReviews().dismiss(id) ? { ok: true } : { ok: false, error: "This review no longer exists." });
  handleTrusted("lumex:applyTrackReview", (_event, id: unknown): Result => attempt(() => {
    if (!isId(id)) throw new Error("This review no longer exists.");
    getTrackLibrary().apply(id);
  }));
  handleTrusted("lumex:cleanReadyTracks", (_event, rawPath?: unknown): Result & { queued: number } => {
    let queued = 0;
    return { ...attempt(() => { queued = getTrackLibrary().cleanReady(optionalPath(rawPath)); }), queued };
  });

  // Raw filename / messy title fixing via local LLM + TMDB verification.
  handleTrusted("lumex:getTitleReview", (): TitleReviewState => getTitleFixer().state());
  handleTrusted("lumex:scanMessyTitles", (_event, rawPath?: unknown): Promise<Result> => new Promise((resolve) => {
    try {
      const fixer = getTitleFixer();
      const scan = fixer.scan(optionalLibraryPaths(rawPath));
      scan.catch((error: unknown) => {
        diagnosticLog("app", `Title scan stopped: ${errorMessage(error)}`);
        resolve({ ok: false, error: errorMessage(error) });
      });
      setImmediate(() => resolve({ ok: true }));
    } catch (error) {
      resolve({ ok: false, error: errorMessage(error) });
    }
  }));
  handleTrusted("lumex:cancelTitleScan", (): Result => attempt(() => getTitleFixer().cancel()));
  handleTrusted("lumex:applyTitleReview", async (_event, id: unknown, tmdbId?: unknown): Promise<Result> => {
    try {
      if (!isId(id)) throw new Error("This title suggestion no longer exists.");
      const parsedTmdbId = tmdbId === undefined || tmdbId === null ? undefined
        : (typeof tmdbId === "number" && Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : -1);
      if (parsedTmdbId === -1) throw new Error("Invalid TMDB match.");
      await getTitleFixer().apply(id, parsedTmdbId);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  handleTrusted("lumex:applyAllVerifiedTitles", async (): Promise<Result & { applied: number; failed?: number }> => {
    try {
      const { applied, failed, errors } = await getTitleFixer().applyAllVerified();
      return {
        ok: failed === 0 || applied > 0,
        applied,
        ...(failed ? { failed } : {}),
        ...(errors.length ? { error: errors.slice(0, 3).join("; ") } : {}),
      };
    } catch (error) {
      return { ok: false, applied: 0, error: errorMessage(error) };
    }
  });
  handleTrusted("lumex:dismissTitleReview", (_event, id: unknown): Result =>
    isId(id) && getTitleFixer().dismiss(id) ? { ok: true } : { ok: false, error: "This title suggestion no longer exists." });

  // Automatic franchise & universe detection (TMDB collections + optional local LLM).
  handleTrusted("lumex:getFranchiseReview", (): FranchiseReviewState => getFranchiseDetector().state());
  handleTrusted("lumex:scanFranchises", (): Promise<Result> => new Promise((resolve) => {
    try {
      const scan = getFranchiseDetector().scan();
      scan.catch((error: unknown) => {
        diagnosticLog("app", `Franchise scan stopped: ${errorMessage(error)}`);
        resolve({ ok: false, error: errorMessage(error) });
      });
      setImmediate(() => resolve({ ok: true }));
    } catch (error) {
      resolve({ ok: false, error: errorMessage(error) });
    }
  }));
  handleTrusted("lumex:cancelFranchiseScan", (): Result => attempt(() => getFranchiseDetector().cancel()));
  handleTrusted("lumex:applyFranchise", (_event, id: unknown): Result & { folderId?: string; folders?: MovieFolders; folderRemotePaths?: Record<string, string> } => {
    try {
      if (!isId(id)) throw new Error("This franchise suggestion no longer exists.");
      const folderId = getFranchiseDetector().apply(id);
      const folders = getFolders();
      return { ok: true, folderId, folders, folderRemotePaths: buildFolderRemotePaths(folders) };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  });
  handleTrusted("lumex:applyAllFranchises", (): Result & { created: number; failed?: number; folders?: MovieFolders; folderRemotePaths?: Record<string, string> } => {
    try {
      const { created, failed, errors } = getFranchiseDetector().applyAll();
      const folders = getFolders();
      return {
        ok: failed === 0 || created > 0,
        created,
        ...(failed ? { failed } : {}),
        folders,
        folderRemotePaths: buildFolderRemotePaths(folders),
        ...(errors.length ? { error: errors.slice(0, 3).join("; ") } : {}),
      };
    } catch (error) {
      return { ok: false, created: 0, error: errorMessage(error) };
    }
  });
  handleTrusted("lumex:dismissFranchise", (_event, id: unknown): Result =>
    isId(id) && getFranchiseDetector().dismiss(id) ? { ok: true } : { ok: false, error: "This franchise suggestion no longer exists." });
  handleTrusted("lumex:getFolderCollection", async (_event, folderId: unknown) => {
    if (!isId(folderId)) return null;
    const folder = getFolders()[folderId];
    if (!folder) return null;
    return getFranchiseDetector().getFolderCollection(folderId, folder.paths);
  });
}
