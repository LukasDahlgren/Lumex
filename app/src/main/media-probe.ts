// ffprobe runs for library metadata: sandboxed probing of local files and stream
// URLs, parsing of ffprobe JSON into MediaMeta, and the probe scheduling queue.
import {
  watchMacWorkerMemory,
  MAC_WORKER_MEMORY_MIB,
  MAC_WORKER_CPU_PERCENT,
  MAC_WORKER_KERNEL_MEMORY_MIB,
  PROBE_CPU_LIMIT_SEC,
} from "./mac-worker-limits";
import { validateRemuxStreams } from "./remux-input";
import { assertMediaSource, assertVideoHeader, HEADER_BYTES, assertVideoFilename, inspectVideoStream, probeSafetyArgs } from "./media-safety";
import {
  buildFfprobeSandboxProfile,
  canonicalizePath,
  createSanitizedEnv,
  isLoopbackHttpUrl,
  wrapMacSandbox,
} from "./sandbox";
import { spawn, type ChildProcess } from "child_process";
import { closeSync, openSync, fstatSync, readSync } from "node:fs";
import { diagnosticLog } from "./diagnostic-log";
import { prepareWindowsMediaSandbox } from "./windows-media-sandbox";
import type { MediaMeta } from "../shared/types";
import { encodeRemotePath, getResolvedBins, isDevPlayback } from "./config";
import { lookupCloudMeta } from "./cloud-sync";
import { ensureStreamServer, getStreamPort, setActiveProbesChecker } from "./rclone";
import { traceDrive } from "./drive-trace";
import { lookupMetaCached, setMetaEntry } from "./store";
import { AsyncSemaphore } from "./async-semaphore";
import { normalizeLanguageCode } from "./track-policy";

const probeSem = new AsyncSemaphore(5);
const probeInflight = new Set<string>();

// Let the stream server idle watchdog know when ffprobe is actively probing
setActiveProbesChecker(() => probeInflight.size > 0);

export function getPendingProbeCount(): number {
  return probeInflight.size;
}

export function getPendingProbeKeys(): string[] {
  return [...probeInflight];
}

export function isProbeInflight(cacheKey: string): boolean {
  return probeInflight.has(cacheKey);
}

interface FfprobeStream {
  codec_type?: string;
  tags?: Record<string, string>;
  codec_name?: string;
  profile?: string;
  width?: number;
  height?: number;
  channels?: number;
  channel_layout?: string;
  avg_frame_rate?: string;
  pix_fmt?: string;
  bits_per_raw_sample?: string | number;
  color_transfer?: string;
  disposition?: {
    attached_pic?: number;
    default?: number;
  };
  side_data_list?: Array<{ side_data_type?: string }>;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string | number;
    bit_rate?: string | number;
    tags?: Record<string, string>;
  };
}

export function parseFfprobeData(probe: FfprobeOutput): MediaMeta {
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const fmt = probe?.format || {};

  let video: FfprobeStream | null = null;
  for (const s of streams) {
    if (s.codec_type === "video" && (s.disposition?.attached_pic ?? 0) === 0) {
      video = s;
      break;
    }
  }

  const audioStreams = streams.filter((s) => s.codec_type === "audio");
  let audio: FfprobeStream | null = null;
  if (audioStreams.length > 0) {
    const defaults = audioStreams.filter((s) => (s.disposition?.default ?? 0) === 1);
    const pool = defaults.length > 0 ? defaults : audioStreams;
    audio = pool.reduce((best, cur) =>
      Number(cur.channels || 0) > Number(best.channels || 0) ? cur : best
    );
  }

  let res: string | null = null;
  let hdr: string | null = null;
  let vcodec: string | null = null;

  if (video) {
    const w = Math.trunc(Number(video.width || 0));
    const h = Math.trunc(Number(video.height || 0));
    if (w >= 3800 || h >= 2000) {
      res = "4K";
    } else if (w >= 1900 || h >= 1000) {
      res = "1080p";
    } else if (w >= 1200 || h >= 700) {
      res = "720p";
    } else if (h > 0) {
      res = `${h}p`;
    }

    const rawVc = (video.codec_name || "").toLowerCase();
    const vcMap: Record<string, string> = {
      hevc: "HEVC",
      h264: "H.264",
      av1: "AV1",
      vp9: "VP9",
      mpeg2video: "MPEG-2",
      vc1: "VC-1",
    };
    vcodec = vcMap[rawVc] ?? (rawVc ? rawVc.toUpperCase() : null);

    const transfer = (video.color_transfer || "").toLowerCase();
    const sideTypes = (video.side_data_list || [])
      .map((sd) => String(sd.side_data_type ?? ""))
      .join(" ")
      .toLowerCase();

    const hasDv = sideTypes.includes("dovi") || sideTypes.includes("dolby vision");
    const hasHdr10Plus =
      sideTypes.includes("hdr10+") || sideTypes.includes("dynamic hdr") || sideTypes.includes("2094");
    const hasPq = transfer === "smpte2084";
    const hasHlg = transfer === "arib-std-b67";

    if (hasDv && hasHdr10Plus) {
      hdr = "DV + HDR10+";
    } else if (hasDv && hasPq) {
      hdr = "DV + HDR10";
    } else if (hasDv) {
      hdr = "Dolby Vision";
    } else if (hasHdr10Plus) {
      hdr = "HDR10+";
    } else if (hasPq) {
      hdr = "HDR10";
    } else if (hasHlg) {
      hdr = "HLG";
    } else {
      hdr = "SDR";
    }
  }

  let audioLabel: string | null = null;
  if (audio) {
    const ac = (audio.codec_name || "").toLowerCase();
    const prof = (audio.profile || "").toLowerCase();
    const ch = Math.trunc(Number(audio.channels || 0));
    const chMap: Record<number, string> = {
      8: "7.1",
      6: "5.1",
      2: "2.0",
      1: "1.0",
    };
    const chStr = chMap[ch] ?? (ch > 0 ? `${ch}ch` : "");

    let acStr: string;
    if (ac === "truehd") {
      acStr = prof.includes("atmos") ? "TrueHD Atmos" : "TrueHD";
    } else if (ac === "dts") {
      if (prof.includes("ma")) {
        acStr = "DTS-HD MA";
      } else if (prof.includes("hra")) {
        acStr = "DTS-HD";
      } else if (prof.includes("x")) {
        acStr = "DTS:X";
      } else {
        acStr = "DTS";
      }
    } else if (ac === "eac3") {
      acStr = prof.includes("atmos") ? "DD+ Atmos" : "DD+";
    } else if (ac === "ac3") {
      acStr = "DD";
    } else if (ac === "flac") {
      acStr = "FLAC";
    } else if (ac === "aac") {
      acStr = "AAC";
    } else {
      acStr = ac.toUpperCase();
    }

    const joined = `${acStr} ${chStr}`.trim();
    audioLabel = joined || null;
  }

  let durationSec: number | null = null;
  const rawDur = Number(fmt.duration ?? 0);
  if (Number.isFinite(rawDur) && rawDur > 0) {
    durationSec = Math.trunc(rawDur);
  }

  const imax = [fmt.tags, video?.tags].some((tags) =>
    Object.entries(tags ?? {}).some(([key, value]) =>
      /^(title|edition)$/i.test(key) && /(?:^|[^a-z0-9])imax(?=$|[^a-z0-9])/i.test(value)
    )
  );

  const [frames, seconds] = (video?.avg_frame_rate ?? "").split("/").map(Number);
  const fps = frames / seconds;
  const bitDepth = Number(video?.bits_per_raw_sample) ||
    Number(video?.pix_fmt?.match(/p(9|10|12|14|16)(?:le|be)$/)?.[1]);
  const bitrate = Number(fmt.bit_rate);
  const audioLanguages = [...new Set(
    audioStreams
      .map((s) => normalizeLanguageCode(s.tags?.language ?? s.tags?.LANGUAGE))
      .filter((code): code is string => Boolean(code))
  )].slice(0, 12);

  return {
    width: video?.width || null,
    height: video?.height || null,
    fps: Number.isFinite(fps) && fps > 0 ? fps : null,
    bitDepth: Number.isFinite(bitDepth) && bitDepth > 0 ? bitDepth : null,
    resolution: res,
    hdr,
    ...(imax ? { imax: true } : {}),
    vcodec,
    audio: audioLabel,
    audioCodec: audio?.codec_name || null,
    audioChannels: audio?.channels || null,
    audioLayout: audio?.channel_layout || null,
    audioTracks: audioStreams.length,
    ...(audioLanguages.length ? { audioLanguages } : {}),
    subtitleTracks: streams.filter((stream) => stream.codec_type === "subtitle").length,
    duration: durationSec,
    bitrate: Number.isFinite(bitrate) && bitrate > 0 ? bitrate : null,
  };
}

export interface TitleHeaderHint {
  containerTitle?: string;
  runtimeSec?: number;
  audioLanguages?: string[];
  resolution?: string;
  hdr?: string;
}

/** Extracts a sanitized container title tag for LLM disambiguation only; never persisted to shared caches. */
export function extractContainerTitle(probe: FfprobeOutput): string | undefined {
  const tags = probe?.format?.tags;
  if (!tags || typeof tags !== "object") return undefined;
  const raw = Object.entries(tags).find(([k]) => /^title$/i.test(k))?.[1];
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  return cleaned || undefined;
}

/**
 * Sandboxed header-only probe for messy/cryptic filenames (e.g. `into.mkv`).
 * Reads only the container header (never the whole movie) and returns sanitized hints for the local LLM.
 */
export async function probeTitleHeader(source: { relPath: string; localPath?: string }): Promise<TitleHeaderHint | null> {
  const ffprobeBin = getResolvedBins().ffprobe;
  if (!ffprobeBin) return null;
  let targetUrl: string;
  let filename: string;
  if (source.localPath) {
    targetUrl = source.localPath;
    filename = source.localPath;
  } else {
    const ensured = await ensureStreamServer(source.relPath, 30);
    if (!ensured.ok) return null;
    const port = ensured.port || getStreamPort();
    targetUrl = ensured.url || `http://127.0.0.1:${port}/${encodeRemotePath(source.relPath)}`;
    filename = source.relPath;
  }
  const stdout = await runFfprobe(ffprobeBin, targetUrl, 15_000, filename);
  if (!stdout) return null;
  try {
    const parsed = JSON.parse(stdout) as FfprobeOutput;
    const meta = parseFfprobeData(parsed);
    const containerTitle = extractContainerTitle(parsed);
    const runtimeSec = typeof meta.duration === "number" && meta.duration > 0 ? meta.duration : undefined;
    const audioLanguages = meta.audioLanguages?.length ? meta.audioLanguages : undefined;
    const resolution = typeof meta.resolution === "string" && meta.resolution ? meta.resolution : undefined;
    const hdr = typeof meta.hdr === "string" && meta.hdr ? meta.hdr : undefined;
    if (!containerTitle && !runtimeSec && !audioLanguages && !resolution && !hdr) return null;
    return {
      ...(containerTitle ? { containerTitle } : {}),
      ...(runtimeSec ? { runtimeSec } : {}),
      ...(audioLanguages ? { audioLanguages } : {}),
      ...(resolution ? { resolution } : {}),
      ...(hdr ? { hdr } : {}),
    };
  } catch {
    return null;
  }
}

const MAX_PROBE_STDOUT_BYTES = 2 * 1024 * 1024;
const MAX_REMOTE_PROBE_BYTES = 16 * 1024 * 1024;

export async function runFfprobe(
  ffprobeBin: string,
  url: string,
  timeoutMs = 30_000,
  filename = url,
  /** Extra ffprobe options placed before `-i` (e.g. first-frame side data entries). */
  extraArgs: string[] = [],
): Promise<string | null> {
  const isRemote = /^https?:\/\//i.test(url);
  let inspectedRemoteStream: ReadableStream<Uint8Array> | null = null;
  let fetchAbort: AbortController | null = null;
  let resolvedLocalPath: string | undefined;

  if (isRemote) {
    if (!isLoopbackHttpUrl(url)) return null;
    try {
      assertVideoFilename(filename);
      fetchAbort = new AbortController();
      const response = await fetch(url, {
        headers: {
          Range: `bytes=0-${MAX_REMOTE_PROBE_BYTES - 1}`,
          "Accept-Encoding": "identity",
        },
        redirect: "error",
        signal: fetchAbort.signal,
      });
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      inspectedRemoteStream = await inspectVideoStream(response.body, filename);
    } catch {
      fetchAbort?.abort();
      return null;
    }
  } else {
    try {
      if (process.platform !== "win32") await assertMediaSource(url, filename);
      resolvedLocalPath = canonicalizePath(url);
    } catch {
      return null;
    }
  }

  const windows = process.platform === "win32";
  const ffprobeArgs = [
    ...probeSafetyArgs(url, windows),
    "-v",
    "quiet",
    "-analyzeduration",
    "500000",
    "-probesize",
    "1000000",
    "-print_format",
    "json",
    "-show_streams",
    "-show_format",
    ...extraArgs,
    "-i",
    isRemote ? "-" : windows ? "fd:" : resolvedLocalPath!,
  ];

  const profile = buildFfprobeSandboxProfile({
    ffprobeBin,
    localFilePath: resolvedLocalPath,
  });
  const wrapped = wrapMacSandbox(ffprobeBin, ffprobeArgs, profile, {
    memoryMiB: MAC_WORKER_KERNEL_MEMORY_MIB.probe,
    cpuSeconds: PROBE_CPU_LIMIT_SEC,
  });
  const env = createSanitizedEnv();

  return new Promise((resolve) => {
    let proc: ChildProcess;
    let sandbox: ReturnType<typeof prepareWindowsMediaSandbox> | undefined;
    let localInput: number | undefined;
    try {
      if (windows) {
        sandbox = prepareWindowsMediaSandbox(ffprobeBin, ffprobeArgs);
        if (resolvedLocalPath) {
          localInput = openSync(resolvedLocalPath, "r");
          if (!fstatSync(localInput).isFile()) throw new Error("Invalid local video");
          const header = Buffer.alloc(HEADER_BYTES);
          const bytesRead = readSync(localInput, header, 0, HEADER_BYTES, 0);
          assertVideoHeader(header.subarray(0, bytesRead), filename);
          assertVideoFilename(filename);
        }
      }
      const launch = sandbox ?? wrapped;
      proc = spawn(launch.command, launch.args, {
        stdio: [localInput ?? (isRemote ? "pipe" : "ignore"), "pipe", windows ? "pipe" : "ignore"],
        windowsHide: true,
        env: sandbox?.env ?? env,
      });
    } catch (error) {
      if (windows) diagnosticLog("app", `Windows probe sandbox setup failed: ${error instanceof Error ? error.message : String(error)}`);
      sandbox?.cleanup();
      fetchAbort?.abort();
      void inspectedRemoteStream?.cancel().catch(() => {});
      resolve(null);
      return;
    } finally {
      if (localInput !== undefined) closeSync(localInput);
    }

    watchMacWorkerMemory(proc, MAC_WORKER_MEMORY_MIB.probe, MAC_WORKER_CPU_PERCENT.probe, { cpuLimitSec: PROBE_CPU_LIMIT_SEC });
    let stderr = Buffer.alloc(0);
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr = Buffer.concat([stderr, chunk.subarray(0, 4096 - stderr.length)]);
    });
    const logFailure = (code: number | string | null) => {
      if (windows) diagnosticLog("app", `Windows probe sandbox failed (${code ?? "terminated"}): ${stderr.toString("utf8").trim()}`);
    };
    const chunks: Buffer[] = [];
    let settled = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    const finish = (out: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fetchAbort?.abort();
      if (reader) {
        void reader.cancel().catch(() => {});
        reader = null;
      } else if (inspectedRemoteStream && !inspectedRemoteStream.locked) {
        void inspectedRemoteStream.cancel().catch(() => {});
      }
      resolve(out);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore
      }
      finish(null);
    }, timeoutMs);
    timer.unref();

    let outputBytes = 0;
    proc.stdout?.on("data", (c: Buffer) => {
      if (settled) return;
      outputBytes += c.length;
      if (outputBytes > MAX_PROBE_STDOUT_BYTES) {
        try { proc.kill("SIGKILL"); } catch { /* Already exited. */ }
        finish(null);
      } else {
        chunks.push(c);
      }
    });
    proc.once("error", (error: NodeJS.ErrnoException) => { logFailure(error.code ?? "error"); finish(null); });
    proc.once("close", (code) => {
      sandbox?.cleanup();
      if (code === 0) {
        const text = Buffer.concat(chunks).toString("utf-8").trim();
        finish(text || null);
      } else {
        logFailure(code);
        finish(null);
      }
    });

    if (isRemote && inspectedRemoteStream && proc.stdin) {
      const stdin = proc.stdin;
      stdin.on("error", () => {
        // ffprobe closes stdin early (EPIPE) once headers have been parsed.
        fetchAbort?.abort();
      });
      reader = inspectedRemoteStream.getReader();
      const activeReader = reader;
      void (async () => {
        try {
          let pipedBytes = 0;
          while (!settled && !stdin.destroyed) {
            const { done, value } = await activeReader.read();
            if (done || settled || stdin.destroyed) break;
            if (!value || value.length === 0) continue;
            pipedBytes += value.length;
            const buf = pipedBytes > MAX_REMOTE_PROBE_BYTES
              ? Buffer.from(value.subarray(0, value.length - (pipedBytes - MAX_REMOTE_PROBE_BYTES)))
              : Buffer.from(value);
            if (!stdin.write(buf)) {
              await new Promise<void>((res) => {
                const onDone = () => {
                  stdin.off("drain", onDone);
                  stdin.off("close", onDone);
                  stdin.off("error", onDone);
                  res();
                };
                stdin.once("drain", onDone);
                stdin.once("close", onDone);
                stdin.once("error", onDone);
              });
            }
            if (pipedBytes >= MAX_REMOTE_PROBE_BYTES) break;
          }
        } catch {
          // Stream cancelled or aborted on early ffprobe completion.
        } finally {
          try { stdin.end(); } catch { /* Ignore. */ }
          void activeReader.cancel().catch(() => {});
        }
      })();
    }
  });
}

function hasValidCachedMeta(cacheKey: string): boolean {
  const cached = lookupMetaCached(cacheKey);
  return Boolean(cached && !cached.error);
}

export function scheduleProbe(cacheKey: string, relPath: string, opts?: { force?: boolean }): void {
  const ffprobeBin = getResolvedBins().ffprobe;
  if (!ffprobeBin) return;

  const force = Boolean(opts?.force);
  if (!force && lookupMetaCached(cacheKey)) {
    traceDrive("probe:cache-hit", relPath);
    return;
  }
  if (probeInflight.has(cacheKey)) {
    return;
  }

  probeInflight.add(cacheKey);
  void (async () => {
    try {
      await probeSem.run(async () => {
        if (!force) {
          // Another request or a shared-state pull may fill the cache while queued.
          if (lookupMetaCached(cacheKey)) {
            traceDrive("probe:cache-hit", relPath);
            return;
          }
          const shared = await lookupCloudMeta(cacheKey);
          if (lookupMetaCached(cacheKey)) {
            traceDrive("probe:cache-hit", relPath);
            return;
          }
          if (shared.status === "found") {
            traceDrive("probe:cloud-hit", relPath);
            setMetaEntry(cacheKey, shared.meta, true, false);
            if (lookupMetaCached(cacheKey)) return;
          }
          if (isDevPlayback()) {
            traceDrive("probe:dev-skip", relPath);
            return;
          }
          if (shared.status === "unavailable") {
            traceDrive("probe:cloud-unavailable", relPath);
            setMetaEntry(cacheKey, { error: "cloud-unavailable", probedAt: Date.now() });
            return;
          }
        }
        // Only an explicit miss (or a forced reprobe) permits a probe.
        const ensured = await ensureStreamServer(relPath, 60);
        if (!force && lookupMetaCached(cacheKey)) return;
        if (!ensured.ok) {
          if (!force || !hasValidCachedMeta(cacheKey)) {
            setMetaEntry(cacheKey, { error: true, probedAt: Date.now() });
          }
          return;
        }
        const port = ensured.port || getStreamPort();
        const url = ensured.url || `http://127.0.0.1:${port}/${encodeRemotePath(relPath)}`;
        traceDrive("probe:ffprobe", relPath);
        const stdout = await runFfprobe(ffprobeBin, url, 30_000, relPath);
        if (!force && lookupMetaCached(cacheKey)) return;
        if (stdout) {
          const parsed = JSON.parse(stdout) as FfprobeOutput;
          const meta = parseFfprobeData(parsed);
          setMetaEntry(cacheKey, { ...meta, probedAt: Date.now() }, true);
        } else if (!force || !hasValidCachedMeta(cacheKey)) {
          setMetaEntry(cacheKey, { error: true, probedAt: Date.now() }, true);
        }
      });
    } catch {
      if (!lookupMetaCached(cacheKey) || (force && !hasValidCachedMeta(cacheKey))) {
        setMetaEntry(cacheKey, { error: true, probedAt: Date.now() });
      }
    } finally {
      probeInflight.delete(cacheKey);
    }
  })();
}

async function readLocalMediaMetadata(ffprobeBin: string, localPath: string): Promise<MediaMeta | null> {
  try {
    const stdout = await runFfprobe(ffprobeBin, localPath, 20_000);
    if (!stdout) return null;
    return { ...parseFfprobeData(JSON.parse(stdout) as FfprobeOutput), probedAt: Date.now() };
  } catch {
    return null;
  }
}

export function scheduleLocalProbe(cacheKey: string, localPath: string, force = false): void {
  const ffprobeBin = getResolvedBins().ffprobe;
  if (!ffprobeBin || !localPath) return;

  if ((!force && lookupMetaCached(cacheKey)) || probeInflight.has(cacheKey)) {
    return;
  }

  probeInflight.add(cacheKey);
  void (async () => {
    try {
      await probeSem.run(async () => {
        if (!force && lookupMetaCached(cacheKey)) return;
        const meta = await readLocalMediaMetadata(ffprobeBin, localPath);
        if (!force && lookupMetaCached(cacheKey)) return;
        if (meta) {
          setMetaEntry(cacheKey, meta);
        } else if (!force || !hasValidCachedMeta(cacheKey)) {
          setMetaEntry(cacheKey, { error: true, probedAt: Date.now() });
        }
      });
    } catch {
      if (!lookupMetaCached(cacheKey) || (force && !hasValidCachedMeta(cacheKey))) {
        setMetaEntry(cacheKey, { error: true, probedAt: Date.now() });
      }
    } finally {
      probeInflight.delete(cacheKey);
    }
  })();
}

/** Opt-in local playback policy; always probe afresh so replaced files are checked. */
export async function validateLocalPlaybackStreams(localPath: string): Promise<void> {
  const ffprobe = getResolvedBins().ffprobe;
  if (!ffprobe) throw new Error("Strict local playback requires ffprobe. Configure ffprobe before playing this movie.");
  const stdout = await runFfprobe(ffprobe, localPath, 20_000);
  if (!stdout) throw new Error("Strict local playback could not inspect this movie's streams.");
  try {
    validateRemuxStreams(JSON.parse(stdout).streams);
  } catch (error) {
    throw new Error(`Strict local playback blocked this movie: ${error instanceof Error ? error.message : String(error)}`);
  }
}
