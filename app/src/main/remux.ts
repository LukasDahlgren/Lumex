import { DOWNLOAD_PROGRESS_ARGS, watchDownloadProgress, type ConversionListener } from "./download-progress";
import type { DownloadQuality } from "../shared/types";
import {
  canScaleWithVideoToolbox, downloadAudioArgs, downloadAudioOutput, downloadDimensions, downloadFilter, downloadOutputBudget,
  MP4_CODEC_ARGS, MP4_PIPE_ARGS,
} from "./download-quality";
import { fitMovieCopyQuality } from "./movie-copies";
import { flattenFragmentedMp4 } from "./mp4-flatten";
import { matroskaIndexLayout, patchMatroskaIndex } from "./matroska";
import { MatroskaStreamIndexer, appendMatroskaIndex, reserveMatroskaIndex, type ReservedIndexOutcome } from "./matroska-index";
import { watchMacWorkerMemory, MAC_WORKER_MEMORY_MIB, MAC_WORKER_CPU_PERCENT } from "./mac-worker-limits";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { assertVideoHeader, HEADER_BYTES, inspectVideoStream, ENCODED_HEADER_TIMEOUT_MS } from "./media-safety";
import { canonicalizePath } from "./sandbox";
import { detectLiveVideoEncoder, type LiveVideoEncoder } from "./live-transcode";
import { bufferRemuxPrefix, launchRemuxTool, openRemuxProbeFile, probeRemuxStreams, REMUX_ALLOCATION_ARGS, REMUX_FORMATS, type ValidatedRemuxStreams } from "./remux-input";
import { deepCleanOutputLimit, remuxDeadlineMs, remuxOutputLimit, REMUX_STALL_MS, reserveRemuxSpace, UNKNOWN_REMUX_INPUT_BYTES } from "./remux-resources";
import { buildTrackRemuxArgs, filterTracksForRemux, type FilteredTracks, type RemuxTrack, type TrackPolicyOptions } from "./track-policy";
import type { SubtitleCapture } from "./subtitle-capture";
import { pumpStreamWithRamBuffer } from "./url-pipe";
import { canEncodeRawNvenc, encodeWithGpu, gpuVideoGeometry, GpuEncodeError, type DownloadDecoder } from "./gpu-encode";

type LocalRemuxInput = { localPath: string; fileHandle?: FileHandle };
type StreamRemuxInput = {
  body: ReadableStream<Uint8Array>;
  contentLength?: number;
  reopen?: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
};
type RemuxInput = {
  filename: string;
} & (LocalRemuxInput | StreamRemuxInput);

interface RemuxOptions extends TrackPolicyOptions {
  ffmpegBin: string;
  ffprobeBin: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  deepClean?: boolean;
  quality?: DownloadQuality;
  onConversion?: ConversionListener;
  onDownloadDecoder?: (decoder: DownloadDecoder) => void;
  /**
   * Allow libx264/libx265 for Deep Clean when no hardware encoder works. Production
   * never sets it: a 2-hour 4K movie takes 6-10 hours in software, and 10-bit
   * libx265 needs more memory than the remux worker budget. Only small test
   * fixtures on CI runners without a GPU use it.
   */
  softwareEncoderFallback?: boolean;
  onEncoder?: (encoder: string) => void;
  sourceOptions?: Pick<NonNullable<Parameters<typeof pumpStreamWithRamBuffer>[3]>, "waitWhilePaused" | "onSample">;
  /** Which tracks the policy kept and dropped, once the input is probed. */
  onTracks?: (tracks: FilteredTracks<RemuxTrack, RemuxTrack>, durationSec?: number) => void;
  /**
   * Called with the wanted PGS and ASS subtitles, which the clean movie leaves out, before a streamed
   * lossless remux. The sink then receives them as a subtitle-only Matroska stream, in the given order.
   */
  captureSubtitles?: (tracks: RemuxTrack[]) => Pick<SubtitleCapture, "push" | "end"> | undefined;
  /** How a streamed upload's seek index was written; see reserveMatroskaIndex. */
  onIndex?: (outcome: ReservedIndexOutcome | "appended-only", fillerBytes: number) => void;
}

export type RemuxStreamConsumer = (body: ReadableStream<Uint8Array>, signal: AbortSignal) => Promise<void>;

/**
 * Most packets each audio codec can produce per second, at the highest sample rate it is used with.
 * TrueHD's 1/1200 s frames dominate Blu-ray remuxes; unknown codecs get the same worst case.
 */
const AUDIO_PACKETS_PER_SECOND: Record<string, number> = {
  truehd: 1200, mlp: 1200, ac3: 31.25, eac3: 187.5, dts: 93.75, aac: 93.75, opus: 100, vorbis: 200,
  mp3: 50, mp2: 50, flac: 100, alac: 50,
};
/** A SimpleBlock header is at most 1 (ID) + 8 (size) + 1 (track) + 2 (time) + 1 (flags) bytes. */
const MAX_BLOCK_OVERHEAD = 13;
/** Cluster ID, size, CRC-32 and Timestamp. */
const MAX_CLUSTER_OVERHEAD = 32;
/** FFmpeg closes a piped Matroska cluster after 32 KiB (or Lumex's 1 s cluster_time_limit). */
const PIPED_CLUSTER_BYTES = 32 * 1024;

/**
 * Where a streamed lossless remux puts its Cues: past the furthest its media can end. Copying keeps
 * every packet's bytes, so the media is at most the source plus the largest block and cluster
 * headers FFmpeg can write for it, as if the source had none of its own. The gap up to here is filled
 * with a Void. Measured remuxes grew by at most ~40 MB per 2 hours (laced TrueHD), well inside this.
 */
export function reservedCuesOffset(streams: ValidatedRemuxStreams, inputBytes: number): number | undefined {
  const duration = streams.duration;
  if (!duration || !Number.isFinite(duration) || duration <= 0 || !Number.isSafeInteger(inputBytes) || inputBytes <= 0) return undefined;
  const packetsPerSecond =
    streams.video.reduce((sum, track) => sum + Math.min(240, track.frameRate && track.frameRate > 0 ? track.frameRate : 60), 0) +
    streams.audio.reduce((sum, track) => sum + (AUDIO_PACKETS_PER_SECOND[track.codec ?? ""] ?? 1200), 0) +
    streams.subtitles.length * 2;
  const clusters = inputBytes / PIPED_CLUSTER_BYTES + duration + 1;
  const offset = Math.ceil(inputBytes + duration * packetsPerSecond * MAX_BLOCK_OVERHEAD +
    clusters * MAX_CLUSTER_OVERHEAD + 1024 * 1024);
  return Number.isSafeInteger(offset) ? offset : undefined;
}

/** Adds the seek index a pipe cannot get from FFmpeg: at a reserved, standard position when the size is predictable. */
function indexedConsumer(
  consume: RemuxStreamConsumer,
  streams: ValidatedRemuxStreams,
  inputBytes: number | undefined,
  options: RemuxOptions,
  indexer: MatroskaStreamIndexer,
  onDelivered?: (bytes: number) => void,
  reserveIndex = true,
): RemuxStreamConsumer {
  const deliver = (indexed: ReadableStream<Uint8Array>, signal: AbortSignal) => {
    if (!onDelivered) return consume(indexed, signal);
    const counted = indexed.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onDelivered(chunk.byteLength);
        controller.enqueue(chunk);
      },
    }), { signal });
    return consume(counted, signal);
  };
  if (options.quality?.mp4) return (body, signal) => deliver(flattenFragmentedMp4(body), signal);
  // Deep Clean re-encodes, and dropping audio or bitmap subtitle tracks shrinks the output by an
  // unknown amount; reserving the source size would pad those savings right back with Void zeroes.
  const cuesAt = reserveIndex && !options.deepClean && inputBytes !== undefined
    ? reservedCuesOffset(streams, inputBytes) : undefined;
  if (cuesAt === undefined) {
    return (body, signal) => {
      options.onIndex?.("appended-only", 0);
      return deliver(appendMatroskaIndex(body, indexer), signal);
    };
  }
  return (body, signal) => deliver(reserveMatroskaIndex(body, cuesAt, options.onIndex, indexer), signal);
}

/** Build sandboxed FFmpeg arguments for either lossless container remux or deep-clean re-encode. */
export function buildRemuxArgs(opts: {
  streams: ValidatedRemuxStreams;
  localInput: boolean;
  toolLimit: number;
  deepClean?: boolean;
  quality?: DownloadQuality;
  encoder?: LiveVideoEncoder;
  videoToolboxScale?: "trial" | "enabled";
  streamOutput?: boolean;
  /** Subtitles copied to pipe:3 as they are; see RemuxOptions.captureSubtitles. */
  capture?: readonly RemuxTrack[];
} & TrackPolicyOptions): string[] {
  const { localInput, toolLimit, deepClean = false, encoder } = opts;
  // remuxAttempt already passes filtered tracks; filtering them again changes nothing.
  const streams = { ...opts.streams, ...filterTracksForRemux(opts.streams, opts) };
  const tracks = buildTrackRemuxArgs({
    ...streams, originalLanguage: opts.originalLanguage,
    ...(deepClean ? { audioOutput: downloadAudioOutput(opts.quality) } : {}),
  });
  const mappings = [
    ...(deepClean ? streams.video.slice(0, 1) : streams.video).flatMap(({ ordinal }) => ["-map", `0:v:${ordinal}`]),
    ...tracks.mapArgs,
  ];
  const inputArgs: string[] = [];
  const codecArgs: string[] = [];
  if (!deepClean) {
    codecArgs.push("-c", "copy", "-c:s", "srt");
  } else {
    const primaryVideo = streams.video[0];
    const is10Bit = Boolean(primaryVideo?.is10Bit);
    const colorOptions = [
      ["-color_primaries", primaryVideo?.colorPrimaries],
      ["-color_trc", primaryVideo?.colorTransfer],
      ["-colorspace", primaryVideo?.colorSpace],
      ["-color_range", primaryVideo?.colorRange],
    ] as const;
    for (const [option, value] of colorOptions) {
      if (value && value !== "unknown" && value !== "unspecified") codecArgs.push(option, value);
    }

    let filter = "pad=ceil(iw/2)*2:ceil(ih/2)*2";
    if (opts.quality) {
      // Windows downloads always go through the separate raw-frame broker.
      if (encoder !== "hevc_videotoolbox") throw new Error("Custom downloads require hardware encoding.");
      codecArgs.push("-c:v", encoder, "-b:v", `${opts.quality.videoKbps}k`);
      if (opts.quality.prioritizeSpeed) codecArgs.push("-prio_speed", "1");
      if (opts.videoToolboxScale) {
        const { ordinal } = primaryVideo;
        const size = downloadDimensions(primaryVideo.width!, primaryVideo.height!, opts.quality);
        inputArgs.push(`-hwaccel:v:${ordinal}`, "videotoolbox", `-hwaccel_output_format:v:${ordinal}`, "videotoolbox_vld");
        // Keep the decoded surfaces on the media engine all the way to the encoder.
        filter = `scale_vt=${size.width}:${size.height}`;
      } else {
        codecArgs.push("-pix_fmt", is10Bit ? "p010le" : "nv12");
        filter = downloadFilter(primaryVideo.width!, primaryVideo.height!, opts.quality);
      }
    } else if (encoder === "hevc_nvenc") {
      codecArgs.push(
        "-c:v", "hevc_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", "22", "-b:v", "0",
        // Bound the NVIDIA frame pool within the Windows worker's 2 GiB budget.
        ...(process.platform === "win32" ? ["-surfaces", "8", "-rc-lookahead", "0", "-bf", "0"] : []),
        ...(is10Bit ? ["-profile:v", "main10", "-pix_fmt", "p010le"] : ["-profile:v", "main", "-pix_fmt", "yuv420p"]),
      );
    } else if (encoder === "hevc_qsv" || encoder === "hevc_amf") {
      codecArgs.push("-c:v", encoder, "-global_quality", "22");
    } else if (encoder === "hevc_videotoolbox") {
      codecArgs.push("-c:v", "hevc_videotoolbox", "-q:v", "65");
    } else if (is10Bit) {
      codecArgs.push("-c:v", "libx265", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p10le",
        "-x265-params", process.platform === "win32"
          ? "pools=none:frame-threads=1:lookahead-threads=1:rc-lookahead=5:bframes=2:ref=2"
          : "pools=none");
    } else {
      codecArgs.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p");
    }
    // Hardware encoders also require even dimensions; VideoToolbox otherwise
    // rounds odd sizes down and loses the last row/column.
    codecArgs.push("-filter_threads", filter.startsWith("scale=") ? "3" : "1", "-vf", filter);
    if (!isHardwareEncoder(encoder)) codecArgs.push("-threads:v", process.platform === "win32" && is10Bit ? "1" : "4");

    if (streams.audio.length > 0) {
      codecArgs.push(...downloadAudioArgs(streams, opts.quality));
    }
    if (streams.subtitles.length > 0) {
      codecArgs.push("-c:s", "srt");
    }
    if (opts.quality?.mp4) codecArgs.push(...MP4_CODEC_ARGS);
  }

  return [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-xerror",
    ...REMUX_ALLOCATION_ARGS, "-max_streams", "128", "-threads", deepClean ? "4" : "2",
    "-protocol_whitelist", localInput && !opts.streamOutput ? "fd" : "pipe,fd",
    "-format_whitelist", REMUX_FORMATS,
    ...inputArgs, "-i", localInput ? "fd:" : "pipe:0",
    ...mappings, ...codecArgs,
    "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", ...tracks.metadataArgs,
    // The Matroska muxer consumes this numeric hint to write Duration even on a pipe.
    ...(opts.streamOutput && streams.duration ? ["-metadata", `DURATION=${streams.duration.toFixed(9)}`] : []),
    // This would also stop the movie when a captured track is empty, so remuxAttempt checks the output then.
    ...(opts.capture ? [] : ["-abort_on", "empty_output+empty_output_stream"]),
    "-max_muxing_queue_size", "512", "-muxing_queue_data_threshold", String(16 * 1024 * 1024),
    "-fs", String(toolLimit),
    ...(opts.videoToolboxScale === "trial" ? ["-frames:v", "1", "-f", "null", "pipe:1"]
      : opts.streamOutput && opts.quality?.mp4 ? [...MP4_PIPE_ARGS, "pipe:1"]
      : opts.streamOutput ? ["-cluster_time_limit", "1000", "-flush_packets", "1", "-f", "matroska", "pipe:1"]
      : ["-fd", "1", "-f", "matroska", "fd:"]),
    // No size cutoff: the reader discards what is over its limits, and the movie continues.
    ...(opts.capture ? [
      ...opts.capture.flatMap(({ ordinal }) => ["-map", `0:s:${ordinal}`]), "-c", "copy", "-fflags", "-autobsf",
      "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1",
      "-max_interleave_delta", "100000", "-cluster_time_limit", "1000", "-flush_packets", "1", "-f", "matroska", "pipe:3",
    ] : []),
  ];
}

/** Test one frame from the existing in-memory probe before committing the one-shot input.
 * A missing decoder, unsupported input or short prefix falls back to parallel Lanczos. */
async function tryVideoToolboxScale(bin: string, prefix: Buffer, streams: ValidatedRemuxStreams,
  quality: DownloadQuality, signal: AbortSignal): Promise<boolean> {
  const limit = 4 * 1024 * 1024;
  const args = buildRemuxArgs({
    streams: { video: streams.video.slice(0, 1), audio: [], subtitles: [] },
    quality, deepClean: true, encoder: "hevc_videotoolbox", videoToolboxScale: "trial",
    localInput: false, toolLimit: limit,
  });
  const launch = launchRemuxTool(bin, args, limit, 10);
  try {
    const proc = spawn(launch.command, launch.args, {
      stdio: ["pipe", "ignore", "ignore"], env: launch.env, windowsHide: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), killSignal: "SIGKILL",
    });
    watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.remux, MAC_WORKER_CPU_PERCENT.remux, { cpuLimitSec: 10 });
    const exited = new Promise<boolean>(resolve => {
      let failed = false;
      proc.on("error", () => { failed = true; });
      proc.once("close", code => resolve(!failed && code === 0));
    });
    proc.stdin.on("error", () => {}); // The first frame can finish before the entire prefix is read.
    proc.stdin.end(prefix);
    const ok = await exited;
    signal.throwIfAborted();
    return ok;
  } finally {
    launch.cleanup();
  }
}

function isHardwareEncoder(encoder?: LiveVideoEncoder): boolean {
  return encoder !== undefined && encoder !== "libx265";
}

export const DEEP_CLEAN_NEEDS_HARDWARE =
  "Deep Clean needs a hardware video encoder (VideoToolbox on Mac, NVIDIA NVENC on Windows). " +
  "Software encoding would take many hours per 4K movie, so this movie stays Cleaned.";
export const DEEP_CLEAN_HARDWARE_FAILED =
  "Hardware video encoding failed for this movie. Deep Clean does not fall back to hours-long " +
  "software encoding, so this movie stays Cleaned. Retry to try again.";

/** Use a new disposable staging file so Matroska can write Duration and Cues. */
export async function remuxToStaging(
  input: RemuxInput,
  outputPath: string,
  options: RemuxOptions,
): Promise<void> {
  return remuxToOutput(input, outputPath, options.quality ? { ...options, deepClean: true } : options);
}

/** Deliver cleaned Matroska through a bounded pipe, restarting the consumer on encoder fallback. */
export async function remuxToStream(
  input: RemuxInput,
  consume: RemuxStreamConsumer,
  options: RemuxOptions,
): Promise<void> {
  return remuxToOutput(input, consume, options);
}

async function remuxToOutput(
  input: RemuxInput,
  output: string | RemuxStreamConsumer,
  options: RemuxOptions,
): Promise<void> {
  // A pipe gets no Cues from FFmpeg; remuxAttempt adds them once it knows the streams.
  const outputPath = output;
  if ("localPath" in input) {
    options.signal?.throwIfAborted();
    const original = input.fileHandle ?? await open(input.localPath, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const retrySignal = await remuxAttempt({ ...input, fileHandle: original }, outputPath, options);
      if (!retrySignal) return;
      retrySignal.throwIfAborted();
      const rewound = await openRemuxProbeFile(input.localPath, original);
      try {
        await remuxAttempt({ ...input, fileHandle: rewound }, outputPath,
          { ...options, signal: retrySignal, timeoutMs: undefined }, true);
      } finally {
        await rewound.close();
      }
    } finally {
      if (!input.fileHandle) await original.close();
    }
    return;
  }

  const retrySignal = await remuxAttempt(input, outputPath, options);
  if (!retrySignal || !input.reopen) return;
  retrySignal.throwIfAborted();
  const body = await input.reopen(retrySignal);
  try {
    await remuxAttempt({ ...input, body }, outputPath, { ...options, signal: retrySignal, timeoutMs: undefined }, true);
  } finally {
    if (!body.locked) void body.cancel().catch(() => {});
  }
}

/** The isolated Windows muxer outputs a pipe. Finish its index in the same local file. */
export async function writeIndexedDownload(file: FileHandle, body: ReadableStream<Uint8Array>, limit: number): Promise<void> {
  const index = new MatroskaStreamIndexer();
  let size = 0;
  async function write(chunk: Uint8Array, position: number) {
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, position + offset);
      if (!bytesWritten) throw new Error("Could not write the download.");
      offset += bytesWritten;
    }
  }
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    if (size + chunk.length >= limit) throw new Error("Download reached its size limit.");
    index.push(chunk);
    await write(chunk, size);
    size += chunk.length;
  }
  const head = Buffer.alloc(Math.min(size, 64 * 1024));
  const { bytesRead } = await file.read(head, 0, head.length, 0);
  const layout = matroskaIndexLayout(head.subarray(0, bytesRead), true);
  const cues = index.cuesElement();
  if (!layout || !cues || size + cues.length >= limit ||
      !patchMatroskaIndex(head, layout, size - layout.segmentData, size + cues.length)) {
    throw new Error("Could not finish the downloaded movie’s seek index.");
  }
  await write(cues, size);
  await write(head.subarray(0, layout.spanEnd), 0);
}

async function remuxAttempt(
  input: { filename: string } & (Required<LocalRemuxInput> | StreamRemuxInput),
  outputPath: string | RemuxStreamConsumer,
  options: RemuxOptions,
  forceSoftware = false,
): Promise<AbortSignal | undefined> {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") throw new Error("Media remux requires an OS sandbox.");

  const guard = new AbortController();
  const callerSignals = options.signal ? [options.signal, guard.signal] : [guard.signal];
  const initialSignal = options.timeoutMs === undefined ? AbortSignal.any(callerSignals) :
    AbortSignal.any([...callerSignals, AbortSignal.timeout(options.timeoutMs)]);
  const probeSignal = AbortSignal.any([initialSignal, AbortSignal.timeout(30_000)]);
  let local: FileHandle | undefined;
  let outputHandle: FileHandle | undefined;
  let source: Readable | undefined;
  let replay: ReadableStream<Uint8Array> | undefined;
  let download: { body: ReadableStream<Uint8Array>; contentLength: number } | undefined;
  let launch: ReturnType<typeof launchRemuxTool> | undefined;
  let reservation: Awaited<ReturnType<typeof reserveRemuxSpace>> | undefined;
  let monitor: ReturnType<typeof setInterval> | undefined;
  let checking: Promise<void> | undefined;
  let complete = false;
  let streamedBytes = 0;
  let deliveredBytes = 0;
  let capture: ReturnType<NonNullable<RemuxOptions["captureSubtitles"]>>;
  try {
    initialSignal.throwIfAborted();
    const ffmpeg = canonicalizePath(options.ffmpegBin);
    const ffprobe = canonicalizePath(options.ffprobeBin);
    let streams: ValidatedRemuxStreams;
    let prefix: Buffer | undefined;
    let inputBytes: number | undefined;
    if ("localPath" in input) {
      local = input.fileHandle;
      const localStat = await local.stat();
      if (!localStat.isFile()) throw new Error("Invalid local video.");
      inputBytes = localStat.size;
      remuxOutputLimit(inputBytes);
      const header = Buffer.alloc(HEADER_BYTES);
      const { bytesRead } = await local.read(header, 0, HEADER_BYTES, 0);
      assertVideoHeader(header.subarray(0, bytesRead), input.filename);
      const probeFile = await openRemuxProbeFile(input.localPath, local);
      try {
        streams = await probeRemuxStreams(ffprobe, probeFile, probeSignal);
      } finally {
        await probeFile.close();
      }
    } else {
      inputBytes = input.contentLength;
      remuxOutputLimit(inputBytes);
      const inspected = await inspectVideoStream(input.body, input.filename, probeSignal);
      const buffered = await bufferRemuxPrefix(inspected, probeSignal);
      replay = buffered.replay;
      if (options.quality) prefix = buffered.bytes;
      streams = await probeRemuxStreams(ffprobe, buffered.bytes, probeSignal);
      if (inputBytes !== undefined) download = { body: replay, contentLength: inputBytes };
      else {
        let received = 0;
        const bounded = replay.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            received += chunk.byteLength;
            if (received > UNKNOWN_REMUX_INPUT_BYTES) throw new Error("Unmeasured remux input exceeded 1 GiB.");
            controller.enqueue(chunk);
          },
        }));
        source = Readable.fromWeb(bounded as NodeReadableStream<Uint8Array>);
      }
    }
    if ((options.deepClean || options.quality) && streams.video.some((track) => track.dolbyVisionOnly)) {
      throw new Error("This movie's Dolby Vision format (profile 5) cannot be converted without ruining its colors. The original movie is unchanged.");
    }
    const sourceHadPgs = Boolean(streams.pgsSubtitles?.length);
    // Filter before anything is sized or mapped, so every encoder path below sees the same tracks.
    const filtered = filterTracksForRemux(streams, options);
    const droppedHeavyTracks = sourceHadPgs || filtered.dropped.some((track) => track.type === "audio");
    streams = { ...streams, ...filtered };
    options.onTracks?.(filtered, streams.duration);
    if (options.quality?.mp4) options = { ...options, quality: fitMovieCopyQuality(options.quality, streams, inputBytes) };
    // A compact 4K source can still take hours to decode. Allow for runtime as well as network speed.
    const deadline = Math.max(remuxDeadlineMs(inputBytes),
      options.quality && streams.duration ? Math.min(12 * 3600_000, Math.ceil(streams.duration * 2000)) : 0);
    const signal = options.timeoutMs === undefined ?
      AbortSignal.any([initialSignal, AbortSignal.timeout(deadline)]) : initialSignal;
    signal.throwIfAborted();
    if (typeof outputPath === "function" && !streams.duration) {
      throw new Error("Could not determine video duration for streaming remux. Try uploading a local copy.");
    }
    const indexer = new MatroskaStreamIndexer();
    const consumeIndexed = typeof outputPath === "function"
      ? indexedConsumer(outputPath, streams, inputBytes, options, indexer, (bytes) => { deliveredBytes += bytes; }, !droppedHeavyTracks)
      : undefined;

    const budget = options.quality && downloadOutputBudget(streams, options.quality);
    const preferredLimit = Math.min(
      budget?.preferred ?? (options.deepClean ? deepCleanOutputLimit(inputBytes) : remuxOutputLimit(inputBytes)),
      options.maxOutputBytes ?? Infinity,
    );
    if (!Number.isSafeInteger(preferredLimit) || preferredLimit <= 0) throw new Error("Invalid remux output size limit.");
    const staged = typeof outputPath === "string" ? await open(outputPath, "wx+", 0o600) : undefined;
    outputHandle = staged;
    const space = staged && typeof outputPath === "string"
      ? await reserveRemuxSpace(dirname(outputPath), (await staged.stat()).dev, preferredLimit,
        budget && Math.min(budget.minimum, preferredLimit)) : undefined;
    reservation = space;
    const outputLimit = space?.limit ?? preferredLimit;
    signal.throwIfAborted();

    const encodeError = options.quality
      ? "Could not convert this movie. Try downloading the original file." : DEEP_CLEAN_HARDWARE_FAILED;
    if (windows && options.deepClean && !forceSoftware && gpuVideoGeometry(streams, options.quality) && await canEncodeRawNvenc(ffmpeg)) {
      try {
        options.onEncoder?.("hevc_nvenc");
        streamedBytes = await encodeWithGpu({
          bin: ffmpeg, streams, originalLanguage: options.originalLanguage, local, quality: options.quality, onConversion: options.onConversion,
          probePrefix: prefix, onDownloadDecoder: options.onDownloadDecoder,
          body: download?.body ?? (source ? Readable.toWeb(source) as ReadableStream<Uint8Array> : undefined),
          inputBytes, outputLimit, signal, sourceOptions: options.sourceOptions,
          consume: consumeIndexed ?? (async (body) => {
            if (options.quality) return writeIndexedDownload(staged!, body, outputLimit);
            for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
              let offset = 0;
              while (offset < chunk.byteLength) {
                const written = await staged!.write(chunk, offset, chunk.byteLength - offset, null);
                offset += written.bytesWritten;
              }
            }
          }),
        });
        if (staged) await space!.check((await staged.stat({ bigint: true })).size);
        signal.throwIfAborted();
        complete = true;
        return;
      } catch (error) {
        if (error instanceof GpuEncodeError) {
          if (options.softwareEncoderFallback && ("localPath" in input || input.reopen)) return signal;
          throw new Error(encodeError, { cause: error });
        }
        throw error;
      }
    }

    if (windows && options.quality) {
      throw new Error(`Converting needs a compatible NVIDIA encoder and video.${options.quality.mp4 ? "" : " Try Original file."}`);
    }

    // File consumers retain a seekable descriptor for final Duration/Cues updates.
    // Upload consumers use stdout and a validated duration hint instead.
    // FFmpeg can report a successful exit at its file-size cutoff. Keep that
    // cutoff above the stricter acceptance limit checked on the actual file.
    const toolLimit = outputLimit + 1024 * 1024;
    const encoder = options.deepClean && !forceSoftware ? await detectLiveVideoEncoder(ffmpeg) : undefined;
    if (options.quality && encoder !== "hevc_videotoolbox") {
      throw new Error(`Converting needs an available VideoToolbox encoder.${options.quality.mp4 ? "" : " Try Original file."}`);
    }
    if (options.deepClean && !isHardwareEncoder(encoder) && !options.softwareEncoderFallback) {
      throw new Error(DEEP_CLEAN_NEEDS_HARDWARE);
    }
    if (options.deepClean) options.onEncoder?.(encoder && encoder !== "libx265" ? encoder : streams.video[0].is10Bit ? "libx265" : "libx264");
    const canRetry = isHardwareEncoder(encoder) && options.softwareEncoderFallback === true &&
      ("localPath" in input || Boolean(input.reopen));
    signal.throwIfAborted();
    const accelerated = prefix && options.quality &&
      canScaleWithVideoToolbox(streams.video[0], options.quality) &&
      await tryVideoToolboxScale(ffmpeg, prefix, streams, options.quality, signal);
    prefix = undefined;
    const wanted = typeof outputPath === "function" && !options.deepClean && !options.quality
      ? [...filtered.pgsSubtitles ?? [], ...filtered.assSubtitles ?? []] : [];
    if (wanted.length) capture = options.captureSubtitles?.(wanted);
    const args = buildRemuxArgs({
      streams,
      capture: capture && wanted,
      originalLanguage: options.originalLanguage,
      trackFilter: options.trackFilter,
      keepLanguages: options.keepLanguages,
      trackOverrides: options.trackOverrides,
      videoToolboxScale: accelerated ? "enabled" : undefined,
      localInput: Boolean(local),
      toolLimit,
      deepClean: options.deepClean,
      quality: options.quality,
      encoder,
      streamOutput: typeof outputPath === "function",
    });
    if (options.onConversion) args.unshift(...DOWNLOAD_PROGRESS_ARGS);
    const cpuLimitSec = options.deepClean ? 21_600 : 1800;
    launch = launchRemuxTool(ffmpeg, args, toolLimit, cpuLimitSec, undefined, Boolean(capture));
    const proc = spawn(launch.command, launch.args, {
      stdio: [local?.fd ?? "pipe", outputHandle?.fd ?? "pipe", "pipe", ...(capture ? ["pipe" as const] : [])],
      env: launch.env,
      windowsHide: true,
      signal,
      killSignal: "SIGKILL",
    });

    watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.remux, MAC_WORKER_CPU_PERCENT.remux, { cpuLimitSec });
    if (capture) {
      // Always read to the end: a full pipe would hold up the movie.
      const subtitles = proc.stdio[3] as Readable;
      subtitles.on("data", (chunk: Buffer) => capture!.push(chunk));
      subtitles.on("error", () => {});
    }
    const pipeAbort = new AbortController();
    const pipeSignal = AbortSignal.any([signal, pipeAbort.signal]);
    let spawnError: Error | undefined;
    proc.on("error", (error) => {
      spawnError = error;
      pipeAbort.abort();
    });
    // Drain diagnostics to avoid blocking the child. Parser messages can contain source metadata.
    if (options.onConversion && streams.duration && proc.stderr) {
      watchDownloadProgress(proc.stderr, streams.duration, options.onConversion);
    } else proc.stderr?.resume();
    const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
    proc.once("exit", (code) => {
      if (code !== 0) pipeAbort.abort();
    });
    let lastProgressBytes = 0n;
    let lastProgress = performance.now();
    monitor = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = (async () => {
        const size = staged ? (await staged.stat({ bigint: true })).size : BigInt(streamedBytes);
        await space?.check(size);
        const progress = staged ? size : BigInt(streamedBytes) + BigInt(deliveredBytes);
        const now = performance.now();
        if (progress > lastProgressBytes || options.sourceOptions?.waitWhilePaused?.()) lastProgress = now;
        lastProgressBytes = progress;
        if (now - lastProgress >= REMUX_STALL_MS) throw new Error("Remux output stalled for three minutes.");
      })().catch((error) => guard.abort(error)).finally(() => { checking = undefined; });
    }, 250);
    monitor.unref();
    const stopOnFailure = async (operation: Promise<unknown>) => {
      try {
        await operation;
      } catch (error) {
        if (proc.exitCode === null && proc.signalCode === null) {
          // A failing encoder can close stdin before the launcher reports its exit code.
          if (canRetry) {
            const kill = setTimeout(() => proc.kill("SIGKILL"), 250);
            await exited;
            clearTimeout(kill);
          } else {
            proc.kill("SIGKILL");
          }
        }
        throw error;
      }
    };
    let outputFailure: unknown;
    const streamedOutput = typeof outputPath === "function" ? stopOnFailure((async () => {
      const body = await inspectVideoStream(Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>, options.quality?.mp4 ? "copy.mp4" : "clean.mkv", pipeSignal,
        { timeoutMs: ENCODED_HEADER_TIMEOUT_MS, stage: options.deepClean ? "Deep Clean output" : "Remux output" });
      let drained = false;
      const bounded = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          streamedBytes += chunk.byteLength;
          if (streamedBytes >= outputLimit) throw new Error("Remux output reached its size limit.");
          controller.enqueue(chunk);
        },
        flush() { drained = true; },
      }), { signal: pipeSignal });
      try {
        await consumeIndexed!(bounded, pipeSignal);
        if (!drained) throw new Error("Streaming upload did not consume the complete remux output.");
        if (!bounded.locked) await bounded.cancel();
      } catch (error) {
        if (!pipeSignal.aborted) outputFailure = error;
        if (!bounded.locked) await bounded.cancel(error).catch(() => {});
        throw error;
      }
    })()) : undefined;
    const [exit, pipedInput, pipedOutput] = await Promise.allSettled([
      exited,
      download
        ? stopOnFailure(pumpStreamWithRamBuffer(download.body, proc.stdin!, download.contentLength, {
          ...options.sourceOptions, signal: pipeSignal,
        }))
        : source && stopOnFailure(pipeline(source, proc.stdin!, { signal: pipeSignal })),
      streamedOutput,
    ]);
    clearInterval(monitor);
    await checking;
    signal.throwIfAborted();
    const size = staged ? (await staged.stat({ bigint: true })).size : BigInt(streamedBytes);
    await space?.check(size);
    signal.throwIfAborted();
    if (spawnError) throw new Error("Could not start the sandboxed remux worker.", { cause: spawnError });
    if (outputFailure) throw outputFailure;
    if (exit.status !== "fulfilled" || exit.value !== 0) {
      // The Windows launcher reserves 125 for its own failures. FFmpeg can
      // return an AVERROR code, which need not fit in the POSIX exit-code range.
      if (canRetry && exit.status === "fulfilled" && exit.value !== null &&
          exit.value !== 0 && (!windows || exit.value !== 125)) return signal;
      if (options.deepClean && isHardwareEncoder(encoder)) throw new Error(encodeError);
      throw new Error("Sandboxed FFmpeg could not remux this video.");
    }
    if (pipedOutput.status === "rejected") throw pipedOutput.reason;
    if (pipedInput.status === "rejected") throw pipedInput.reason;
    if (!size || (capture && indexer.hasEmptyMediaTrack())) throw new Error("Sandboxed FFmpeg produced an empty remuxed movie.");
    capture?.end(true);
    complete = true;
    return undefined;
  } finally {
    clearInterval(monitor);
    await checking;
    if (!complete) capture?.end(false);
    source?.destroy();
    if (replay && !replay.locked) void replay.cancel().catch(() => {});
    try {
      try {
        await outputHandle?.close();
      } finally {
        if (outputHandle && !complete && typeof outputPath === "string") await rm(outputPath, { force: true }).catch(() => {});
        reservation?.release();
      }
    } finally {
      launch?.cleanup();
    }
  }
}
