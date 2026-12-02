import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { assertVideoHeader, HEADER_BYTES, inspectVideoStream } from "./media-safety";
import { canonicalizePath } from "./sandbox";
import { bufferRemuxPrefix, launchRemuxTool, openRemuxProbeFile, probeRemuxSubtitles, REMUX_FORMATS } from "./remux-input";
import { pumpStreamWithRamBuffer } from "./url-pipe";

type RemuxInput = {
  filename: string;
} & ({ localPath: string; fileHandle?: FileHandle } | {
  body: ReadableStream<Uint8Array>;
  contentLength?: number;
});

interface RemuxOptions {
  ffmpegBin: string;
  ffprobeBin: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  sourceOptions?: Pick<NonNullable<Parameters<typeof pumpStreamWithRamBuffer>[3]>, "waitWhilePaused" | "onSample">;
}

const DEFAULT_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** Output can be partial before this resolves. Use a disposable local staging file so Matroska can write Duration and Cues. */
export async function remuxToStaging(
  input: RemuxInput,
  outputPath: string,
  options: RemuxOptions,
): Promise<void> {
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") throw new Error("Media remux requires an OS sandbox.");

  const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const probeSignal = () => AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  let local: FileHandle | undefined;
  let outputHandle: FileHandle | undefined;
  let source: Readable | undefined;
  let replay: ReadableStream<Uint8Array> | undefined;
  let download: { body: ReadableStream<Uint8Array>; contentLength: number } | undefined;
  let launch: ReturnType<typeof launchRemuxTool> | undefined;
  try {
    signal.throwIfAborted();
    const ffmpeg = canonicalizePath(options.ffmpegBin);
    const ffprobe = canonicalizePath(options.ffprobeBin);
    let subtitles;
    if ("localPath" in input) {
      local = input.fileHandle ?? await open(input.localPath, constants.O_RDONLY | constants.O_NONBLOCK);
      if (!(await local.stat()).isFile()) throw new Error("Invalid local video.");
      const header = Buffer.alloc(HEADER_BYTES);
      const { bytesRead } = await local.read(header, 0, HEADER_BYTES, 0);
      assertVideoHeader(header.subarray(0, bytesRead), input.filename);
      const probeFile = await openRemuxProbeFile(input.localPath, local);
      try {
        subtitles = await probeRemuxSubtitles(ffprobe, probeFile, probeSignal());
      } finally {
        await probeFile.close();
      }
    } else {
      const inspected = await inspectVideoStream(input.body, input.filename, signal);
      const buffered = await bufferRemuxPrefix(inspected, signal);
      replay = buffered.replay;
      subtitles = await probeRemuxSubtitles(ffprobe, buffered.bytes, probeSignal());
      if (input.contentLength !== undefined) download = { body: replay, contentLength: input.contentLength };
      else source = Readable.fromWeb(replay as NodeReadableStream<Uint8Array>);
    }
    signal.throwIfAborted();

    outputHandle = await open(outputPath, constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC, 0o600);

    // Restrict the mapping to subtitle streams and encode them as SubRip even if stream discovery differs.
    const mappings = subtitles.flatMap(({ ordinal }) => ["-map", `0:s:${ordinal}`]);
    const languages = subtitles.flatMap(({ language }, index) =>
      language ? [`-metadata:s:s:${index}`, `language=${language}`] : []);
    // Write Matroska to an inherited seekable file descriptor (fd 1) so FFmpeg writes
    // Segment size, Duration, and the Cues seek index without needing filesystem access.
    const args = [
      "-hide_banner", "-nostdin", "-loglevel", "error", "-xerror",
      "-protocol_whitelist", local ? "fd" : "pipe,fd",
      "-format_whitelist", REMUX_FORMATS,
      "-i", local ? "fd:" : "pipe:0",
      "-map", "0:V", "-map", "0:a?", ...mappings, "-c", "copy", "-c:s", "srt",
      "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1", ...languages,
      "-abort_on", "empty_output+empty_output_stream",
      "-fd", "1", "-f", "matroska", "fd:",
    ];
    launch = launchRemuxTool(ffmpeg, args);
    const proc = spawn(launch.command, launch.args, {
      stdio: [local?.fd ?? "pipe", outputHandle.fd, "pipe"],
      env: launch.env,
      windowsHide: true,
      signal,
      killSignal: "SIGKILL",
    });

    let spawnError: Error | undefined;
    proc.on("error", (error) => { spawnError = error; });
    // Drain diagnostics to avoid blocking the child. Parser messages can contain source metadata.
    proc.stderr?.resume();
    const exited = new Promise<number | null>((resolve) => proc.once("close", resolve));
    const stopOnFailure = async (operation: Promise<unknown>) => {
      try {
        await operation;
      } catch (error) {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        throw error;
      }
    };
    const [exit, pipedInput] = await Promise.allSettled([
      exited,
      download
        ? stopOnFailure(pumpStreamWithRamBuffer(download.body, proc.stdin!, download.contentLength, {
          ...options.sourceOptions, signal,
        }))
        : source && stopOnFailure(pipeline(source, proc.stdin!, { signal })),
    ]);
    signal.throwIfAborted();
    if (spawnError) throw new Error("Could not start the sandboxed remux worker.", { cause: spawnError });
    if (exit.status !== "fulfilled" || exit.value !== 0) throw new Error("Sandboxed FFmpeg could not remux this video.");
    if (pipedInput.status === "rejected") throw pipedInput.reason;
  } finally {
    source?.destroy();
    if (replay && !replay.locked) void replay.cancel().catch(() => {});
    try {
      await outputHandle?.close();
    } finally {
      try {
        if ("localPath" in input && !input.fileHandle) await local?.close();
      } finally {
        launch?.cleanup();
      }
    }
  }
}
