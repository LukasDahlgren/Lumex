import { watchMacWorkerMemory, MAC_WORKER_MEMORY_MIB, MAC_WORKER_CPU_PERCENT } from "./mac-worker-limits";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, rm, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { assertVideoHeader, HEADER_BYTES, inspectVideoStream } from "./media-safety";
import { canonicalizePath } from "./sandbox";
import { detectDlnaVideoEncoder, type DlnaVideoEncoder } from "./dlna-transcode";
import { bufferRemuxPrefix, launchRemuxTool, openRemuxProbeFile, probeRemuxStreams, REMUX_ALLOCATION_ARGS, REMUX_FORMATS, type ValidatedRemuxStreams } from "./remux-input";
import { deepCleanOutputLimit, remuxDeadlineMs, remuxOutputLimit, REMUX_STALL_MS, reserveRemuxSpace, UNKNOWN_REMUX_INPUT_BYTES } from "./remux-resources";
import { pumpStreamWithRamBuffer } from "./url-pipe";

type LocalRemuxInput = { localPath: string; fileHandle?: FileHandle };
type StreamRemuxInput = {
  body: ReadableStream<Uint8Array>;
  contentLength?: number;
  reopen?: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>;
};
type RemuxInput = {
  filename: string;
} & (LocalRemuxInput | StreamRemuxInput);

interface RemuxOptions {
  ffmpegBin: string;
  ffprobeBin: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  deepClean?: boolean;
  sourceOptions?: Pick<NonNullable<Parameters<typeof pumpStreamWithRamBuffer>[3]>, "waitWhilePaused" | "onSample">;
}

/** Build sandboxed FFmpeg arguments for either lossless container remux or deep-clean re-encode. */
export function buildRemuxArgs(opts: {
  streams: ValidatedRemuxStreams;
  localInput: boolean;
  toolLimit: number;
  deepClean?: boolean;
  encoder?: DlnaVideoEncoder;
}): string[] {
  const { streams, localInput, toolLimit, deepClean = false, encoder } = opts;
  const mappings = [
    ...(deepClean ? streams.video.slice(0, 1) : streams.video).flatMap(({ ordinal }) => ["-map", `0:v:${ordinal}`]),
    ...streams.audio.flatMap(({ ordinal }) => ["-map", `0:a:${ordinal}`]),
    ...streams.subtitles.flatMap(({ ordinal }) => ["-map", `0:s:${ordinal}`]),
  ];
  const languages = streams.subtitles.flatMap(({ language }, index) =>
    language ? [`-metadata:s:s:${index}`, `language=${language}`] : []);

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

    if (encoder === "hevc_nvenc") {
      codecArgs.push(
        "-c:v", "hevc_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", "-cq", "22", "-b:v", "0",
        ...(is10Bit ? ["-profile:v", "main10", "-pix_fmt", "p010le"] : ["-profile:v", "main", "-pix_fmt", "yuv420p"]),
      );
    } else if (encoder === "hevc_qsv" || encoder === "hevc_amf") {
      codecArgs.push("-c:v", encoder, "-global_quality", "22");
    } else if (encoder === "hevc_videotoolbox") {
      codecArgs.push("-c:v", "hevc_videotoolbox", "-q:v", "65");
    } else if (is10Bit) {
      codecArgs.push("-c:v", "libx265", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p10le",
        "-x265-params", "pools=none");
    } else {
      codecArgs.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p");
    }
    // Hardware encoders also require even dimensions; VideoToolbox otherwise
    // rounds odd sizes down and loses the last row/column.
    codecArgs.push("-filter_threads", "1", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2");
    if (!isHardwareEncoder(encoder)) codecArgs.push("-threads:v", "4");

    if (streams.audio.length > 0) {
      const maxChannels = streams.audio.reduce((max, track) => Math.max(max, track.channels ?? 2), 2);
      codecArgs.push("-c:a", "aac", "-b:a", maxChannels >= 6 ? "512k" : "192k");
    }
    if (streams.subtitles.length > 0) {
      codecArgs.push("-c:s", "srt");
    }
  }

  return [
    "-hide_banner", "-nostdin", "-loglevel", "error", "-xerror",
    ...REMUX_ALLOCATION_ARGS, "-max_streams", "128", "-threads", deepClean ? "4" : "2",
    "-protocol_whitelist", localInput ? "fd" : "pipe,fd",
    "-format_whitelist", REMUX_FORMATS,
    "-i", localInput ? "fd:" : "pipe:0",
    ...mappings, ...codecArgs,
    "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", ...languages,
    "-abort_on", "empty_output+empty_output_stream",
    "-max_muxing_queue_size", "512", "-muxing_queue_data_threshold", String(16 * 1024 * 1024),
    "-fs", String(toolLimit),
    "-fd", "1", "-f", "matroska", "fd:",
  ];
}

function isHardwareEncoder(encoder?: DlnaVideoEncoder): boolean {
  return encoder !== undefined && encoder !== "libx265";
}

/** Use a new disposable staging file so Matroska can write Duration and Cues. */
export async function remuxToStaging(
  input: RemuxInput,
  outputPath: string,
  options: RemuxOptions,
): Promise<void> {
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

async function remuxAttempt(
  input: { filename: string } & (Required<LocalRemuxInput> | StreamRemuxInput),
  outputPath: string,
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
  try {
    initialSignal.throwIfAborted();
    const ffmpeg = canonicalizePath(options.ffmpegBin);
    const ffprobe = canonicalizePath(options.ffprobeBin);
    let streams;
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
    const signal = options.timeoutMs === undefined ?
      AbortSignal.any([initialSignal, AbortSignal.timeout(remuxDeadlineMs(inputBytes))]) : initialSignal;
    signal.throwIfAborted();

    const outputLimit = Math.min(
      options.deepClean ? deepCleanOutputLimit(inputBytes) : remuxOutputLimit(inputBytes),
      options.maxOutputBytes ?? Infinity,
    );
    if (!Number.isSafeInteger(outputLimit) || outputLimit <= 0) throw new Error("Invalid remux output size limit.");
    const staged = await open(outputPath, "wx+", 0o600);
    outputHandle = staged;
    const directory = dirname(outputPath);
    const space = await reserveRemuxSpace(directory, (await staged.stat()).dev, outputLimit);
    reservation = space;
    signal.throwIfAborted();

    // Write Matroska to an inherited seekable file descriptor (fd 1) so FFmpeg writes
    // Segment size, Duration, and the Cues seek index without needing filesystem access.
    // FFmpeg can report a successful exit at its file-size cutoff. Keep that
    // cutoff above the stricter acceptance limit checked on the actual file.
    const toolLimit = outputLimit + 1024 * 1024;
    const encoder = options.deepClean && !forceSoftware ? await detectDlnaVideoEncoder(ffmpeg) : undefined;
    const canRetry = isHardwareEncoder(encoder) && ("localPath" in input || Boolean(input.reopen));
    signal.throwIfAborted();
    const args = buildRemuxArgs({
      streams,
      localInput: Boolean(local),
      toolLimit,
      deepClean: options.deepClean,
      encoder,
    });
    launch = launchRemuxTool(ffmpeg, args, toolLimit, options.deepClean ? 21_600 : 1800);
    const proc = spawn(launch.command, launch.args, {
      stdio: [local?.fd ?? "pipe", outputHandle.fd, "pipe"],
      env: launch.env,
      windowsHide: true,
      signal,
      killSignal: "SIGKILL",
    });

    watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.remux, MAC_WORKER_CPU_PERCENT.remux);
    const pipeAbort = new AbortController();
    const pipeSignal = AbortSignal.any([signal, pipeAbort.signal]);
    let spawnError: Error | undefined;
    proc.on("error", (error) => {
      spawnError = error;
      pipeAbort.abort();
    });
    // Drain diagnostics to avoid blocking the child. Parser messages can contain source metadata.
    proc.stderr?.resume();
    const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
    proc.once("exit", (code) => {
      if (code !== 0) pipeAbort.abort();
    });
    let lastSize = 0n;
    let lastProgress = performance.now();
    monitor = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = (async () => {
        const { size } = await staged.stat({ bigint: true });
        await space.check(size);
        const now = performance.now();
        if (size > lastSize || options.sourceOptions?.waitWhilePaused?.()) lastProgress = now;
        lastSize = size;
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
    const [exit, pipedInput] = await Promise.allSettled([
      exited,
      download
        ? stopOnFailure(pumpStreamWithRamBuffer(download.body, proc.stdin!, download.contentLength, {
          ...options.sourceOptions, signal: pipeSignal,
        }))
        : source && stopOnFailure(pipeline(source, proc.stdin!, { signal: pipeSignal })),
    ]);
    clearInterval(monitor);
    await checking;
    signal.throwIfAborted();
    const { size } = await staged.stat({ bigint: true });
    await space.check(size);
    signal.throwIfAborted();
    if (spawnError) throw new Error("Could not start the sandboxed remux worker.", { cause: spawnError });
    if (exit.status !== "fulfilled" || exit.value !== 0) {
      // The Windows launcher reserves 125 for its own failures. FFmpeg can
      // return an AVERROR code, which need not fit in the POSIX exit-code range.
      if (canRetry && exit.status === "fulfilled" && exit.value !== null &&
          exit.value !== 0 && (!windows || exit.value !== 125)) return signal;
      throw new Error("Sandboxed FFmpeg could not remux this video.");
    }
    if (pipedInput.status === "rejected") throw pipedInput.reason;
    if (!size) throw new Error("Sandboxed FFmpeg produced an empty remuxed movie.");
    complete = true;
    return undefined;
  } finally {
    clearInterval(monitor);
    await checking;
    source?.destroy();
    if (replay && !replay.locked) void replay.cancel().catch(() => {});
    try {
      try {
        await outputHandle?.close();
      } finally {
        if (outputHandle && !complete) await rm(outputPath, { force: true }).catch(() => {});
        reservation?.release();
      }
    } finally {
      launch?.cleanup();
    }
  }
}
