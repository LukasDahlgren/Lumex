import type {
  CopyUrlRequest,
  DeepCleanQueueState,
  DownloadQuality,
  ImportCloudRequest,
  LibraryRawItem,
  MediaMeta,
  TransferJob,
  UploadFilesRequest,
} from "../shared/types";
import type { UncertainTrack } from "./track-detect";
import type { FilteredTracks, RemuxTrack, TrackPolicyOptions } from "./track-policy";
import type { CloudFile, SavedSubtitle } from "./track-review";

/**
 * Durable side-effects emitted by the standalone job worker so Lumex's main process
 * remains the single writer for library/meta/folder/track-review stores and UI notifications.
 */
export type JobWorkerEffect =
  | { type: "notify"; title: string; body: string }
  | { type: "streamDirty"; relPath: string }
  | {
      type: "upsertLibraryItem";
      relPath: string;
      item: { size: number; modTime: string; mimeType?: string };
      meta?: MediaMeta;
      scheduleProbe?: boolean;
      folderId?: string;
    }
  | { type: "addMovieCopy"; copy: { path: string; size: number; modTime: string } }
  | {
      type: "cleanSwapCommit";
      original: string;
      target: string;
      file: LibraryRawItem;
      meta: MediaMeta;
    }
  | {
      type: "replaceTracks";
      oldFile: CloudFile;
      newFile: CloudFile;
      kept: FilteredTracks<RemuxTrack, RemuxTrack>;
      fromReview: boolean;
    }
  | {
      type: "recordTracks";
      file: CloudFile;
      info: { title: string; originalLanguage?: string; durationSec?: number };
      kept: FilteredTracks<RemuxTrack, RemuxTrack>;
      uncertain?: UncertainTrack[];
      answered?: TrackPolicyOptions["trackOverrides"];
    }
  | {
      type: "addSubtitles";
      entries: Array<Omit<SavedSubtitle, "id" | "state" | "guesses" | "sampleLines" | "decision" | "error">>;
    }
  | { type: "removeSubtitleFiles"; filenames: string[] }
  | { type: "convertSavedSubtitles" };

export type SequencedWorkerEffect = JobWorkerEffect & {
  seq: number;
  createdAt: number;
};

export interface JobWorkerStateFile {
  pid: number;
  port: number;
  token: string;
  version: string;
  startedAt: number;
}

export interface JobWorkerSnapshot {
  jobs: Record<string, TransferJob>;
  activeCount: number;
  hasActiveJobs: boolean;
  hasRunningTransfers: boolean;
  cleaningPaths: string[];
  ownRclonePids: number[];
  deepCleanQueue: DeepCleanQueueState;
  version: string;
  pid: number;
  draining: boolean;
}

export interface CleanRequestWire {
  file: CloudFile;
  tracks: TrackPolicyOptions;
  needsOcr?: true;
}

export type WorkerRpcMethod =
  | "ping"
  | "getSnapshot"
  | "getLocalJobs"
  | "getDeepCleanQueueState"
  | "enqueueCopyUrl"
  | "enqueueDownload"
  | "enqueueImportCloud"
  | "enqueueUploadFiles"
  | "enqueueCleanMovie"
  | "enqueueDeepClean"
  | "enqueueMovieCopy"
  | "setJobPaused"
  | "cancelJob"
  | "dismissJob"
  | "cancelDeepClean"
  | "retryDeepClean"
  | "moveDeepClean"
  | "setDeepCleanIdleOnly"
  | "setMovieCopyTempDisk"
  | "followDeepCleanRename"
  | "dropDeepCleanMovie"
  | "triggerJobQueue"
  | "startDeepCleanQueue"
  | "startCleanRecovery"
  | "setPlaybackState"
  | "ackEffects"
  | "drainAndExit"
  | "shutdown";

export interface WorkerAuthMessage {
  type: "auth";
  token: string;
}

export interface WorkerRpcRequest {
  type: "req";
  id: number;
  method: WorkerRpcMethod;
  params?: Record<string, unknown>;
}

export interface WorkerRpcResponse {
  type: "res";
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export type WorkerPushMessage =
  | { type: "auth-ok"; version: string; pid: number; snapshot: JobWorkerSnapshot; pendingEffects: SequencedWorkerEffect[] }
  | { type: "auth-error"; error: string }
  | { type: "snapshot"; snapshot: JobWorkerSnapshot }
  | { type: "effect"; effect: SequencedWorkerEffect }
  | { type: "driveCounter"; direction: "read" | "upload"; procKey: string; bytes?: number };

export interface EnqueueDownloadParams {
  jobId: string;
  relPath: string;
  localPath: string;
  size?: number;
  quality?: DownloadQuality;
  sourceRelPath?: string;
  previousFile?: { dev: number; ino: number; size: number; mtimeMs: number };
}

export interface EnqueueCopyUrlParams {
  jobId: string;
  req: CopyUrlRequest;
}

export interface EnqueueImportCloudParams {
  jobIds: string[];
  req: ImportCloudRequest;
}

export interface EnqueueUploadFilesParams {
  jobIds: string[];
  req: UploadFilesRequest;
}

export interface EnqueueCleanMovieParams {
  jobId: string;
  relPath: string;
  deepClean?: boolean;
  request?: CleanRequestWire;
}
