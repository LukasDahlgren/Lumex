import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import { hasLiveCudaScale, cappedLiveVideoSize, detectLiveVideoEncoder, liveAudioCodecArgs, liveRateArgs, type LiveMediaProbe } from "./live-transcode";
import {
  canEncodeRawNvenc,
  gpuColorArgs,
  gpuGeometryFor,
  rawDecodeArgs,
  startGpuPipeline,
  type GpuStallError,
  videoDemuxArgs,
  type GpuDecoder,
  type GpuGeometry,
  type GpuPipeline,
  type StrictSourceOptions,
} from "./gpu-encode";
import { CONTENT_LIGHT_RE, MASTERING_RE, type Hdr10Metadata } from "./hdr10-metadata";
import { canDecodeWithNvdec, isNvdecStartupError } from "./nvdec";
import { isCpuOnlyConversion } from "./performance-settings";
import { REMUX_ALLOCATION_ARGS, REMUX_FORMATS } from "./remux-input";

/**
 * Live DLNA (MPEG-TS) and Web Sharing (HLS fMP4) transcodes on Windows NVIDIA GPUs.
 *
 * They use the same split as GPU downloads (startGpuPipeline): the strict capability-free source
 * worker parses the movie container and audio, the `--nvdec` worker (NVDEC) only ever sees a
 * one-stream video Matroska written by that strict worker, the `--encode-raw` NVENC worker only sees
 * raw frames the parent validated, and a strict worker muxes the output. In zero-copy mode one
 * `--nvdec` worker both decodes and encodes, and `--encode-raw` is not used. Unlike downloads, live
 * transcodes do not queue behind other GPU jobs. A GPU worker that stops responding ends the transcode
 * with "stalled"; a paused TV or browser, which backpressures the whole chain, does not.
 *
 * Timeline: raw frames carry no timestamps. The decoder's fps filter starts the frame grid at
 * `startSec` on the source worker's timeline, the NVENC worker numbers frames from zero, and the
 * strict muxer (`-copyts`) places that video at `videoOffsetSec` next to the sidecar audio, which
 * keeps the source worker's timestamps.
 */

/** Video properties a live GPU transcode needs (from the DLNA probe or the Web Sharing plan). */
export interface LiveVideoSource {
  width?: number;
  height?: number;
  is10Bit: boolean;
  frameRate?: number;
  /** Exact FFmpeg frame rate ("24000/1001"); avoids drift against the audio over a long movie. */
  frameRateRational?: string;
  sampleAspectRatio?: number;
  colorPrimaries?: string;
  colorTransfer?: string;
  colorSpace?: string;
  colorRange?: string;
  hdr10?: Hdr10Metadata;
}

export interface LiveGpuVideoPlan {
  geometry: GpuGeometry;
  /** Scale filter run by the decoder before frames cross the pipe ("" keeps the source size). */
  filter: string;
}

function validRate(source: LiveVideoSource): { fps: number; rate: string } | undefined {
  const rational = source.frameRateRational;
  if (rational && /^\d{1,6}\/\d{1,6}$/.test(rational)) {
    const [a, b] = rational.split("/").map(Number);
    if (a > 0 && b > 0) return { fps: a / b, rate: rational };
  }
  const fps = source.frameRate;
  if (!fps || !Number.isFinite(fps) || fps <= 0) return undefined;
  // Round to a whole rate or the NTSC 1001 rates.
  if (Math.abs(fps - Math.round(fps)) < 0.002) return { fps: Math.round(fps), rate: String(Math.round(fps)) };
  for (const base of [24, 30, 48, 60]) {
    if (Math.abs(fps - (base * 1000) / 1001) < 0.002) return { fps: (base * 1000) / 1001, rate: `${base * 1000}/1001` };
  }
  return { fps, rate: String(Math.round(fps * 1000)) + "/1000" };
}

/**
 * Output size and decoder-side scale filter for a live GPU transcode, or null when the raw-frame
 * broker cannot take this video (non-square pixels, odd or oversized frames, unknown or >60 fps).
 * Callers then use the single-process software encoder instead.
 */
export function liveGpuVideoPlan(source: LiveVideoSource, maxResolution: number, scaleFlags: "lanczos" | "fast_bilinear"): LiveGpuVideoPlan | null {
  const { width, height } = source;
  if (!width || !height || (source.sampleAspectRatio ?? 1) !== 1) return null;
  const rate = validRate(source);
  if (!rate) return null;
  const maxWidth = Math.round((maxResolution * 16) / 9);
  const scale = maxResolution > 0 && (width > maxWidth || height > maxResolution);
  const size = scale ? cappedLiveVideoSize(width, height, maxResolution) : { width, height };
  const geometry = gpuGeometryFor(size.width, size.height, rate.fps, source.is10Bit, rate.rate);
  if (!geometry) return null;
  const range = source.colorRange === "pc" || source.colorRange === "tv" ? `:in_range=${source.colorRange}:out_range=${source.colorRange}` : "";
  return { geometry, filter: scale ? `scale=${size.width}:${size.height}:flags=${scaleFlags}${range}` : "" };
}

export function liveCudaScale(bin: string, video: LiveGpuVideoPlan): boolean {
  return Boolean(video.filter && hasLiveCudaScale(bin) && /^scale=\d+:\d+:flags=(fast_bilinear|lanczos)(:in_range=(tv|pc):out_range=\3)?$/.test(video.filter));
}

function liveNvencOutputArgs(rateArgs: string[], tenBit: boolean, colorArgs: string[], avc = false): string[] {
  const maxRateIdx = rateArgs.indexOf("-maxrate");
  const maxRateMbps = maxRateIdx >= 0 ? Number.parseInt(rateArgs[maxRateIdx + 1] ?? "", 10) : 0;
  const highTier = Number.isFinite(maxRateMbps) && maxRateMbps > 40 ? ["-tier", "high"] : [];
  return [
    "-c:v", avc ? "h264_nvenc" : "hevc_nvenc", "-preset", "p4", "-tune", "hq", "-rc", "vbr", ...rateArgs, "-g", "48",
    "-bf", "0", "-surfaces", "8", "-rc-lookahead", "0",
    "-profile:v", avc ? "high" : tenBit ? "main10" : "main", ...(avc ? [] : highTier), ...colorArgs,
    "-map_metadata", "-1", "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:1"];
}

/**
 * Force IDR frames at these output times (seconds on the encoder's output timeline), so HLS
 * segments cut exactly at their planned boundaries. Empty: only the regular `-g` GOP.
 */
export function forcedKeyframeArgs(times: readonly number[] | undefined): string[] {
  const list = (times ?? []).filter((t) => Number.isFinite(t) && t > 0).map((t) => t.toFixed(3));
  // Leave room for sandbox and FFmpeg options under CreateProcess's 32767-character limit.
  let chars = 0;
  const overflow = list.findIndex(t => (chars += t.length + 1) > 26000);
  if (overflow >= 0) list.length = overflow;
  return list.length ? ["-force_key_frames:v", list.join(","), "-forced-idr", "1"] : [];
}

/** NVENC worker arguments for a live transcode (raw frames on pipe:0, Matroska on pipe:1). */
export function liveNvencArgs(source: LiveVideoSource, geometry: GpuGeometry, rateArgs: string[], keyframeTimes?: readonly number[], avc = false): string[] {
  const { color, filter } = gpuColorArgs(source);
  const hdr = source.hdr10;
  const hdrArgs = [
    ...(hdr?.masteringDisplay && MASTERING_RE.test(hdr.masteringDisplay) ? ["-mastering_display", hdr.masteringDisplay] : []),
    ...(hdr?.contentLight && CONTENT_LIGHT_RE.test(hdr.contentLight) ? ["-content_light", hdr.contentLight] : []),
  ];
  const tenBit = geometry.pixelFormat === "p010le";
  return ["-nostdin", "-v", "error", ...REMUX_ALLOCATION_ARGS, "-threads", "2",
    "-protocol_whitelist", "pipe", "-format_whitelist", "rawvideo",
    "-f", "rawvideo", "-pixel_format", geometry.pixelFormat, "-video_size", `${geometry.width}x${geometry.height}`,
    "-framerate", geometry.rate,
    // HDR10 SEI (mastering display + content light level): raw frames carry no side data.
    ...(tenBit ? hdrArgs : []),
    "-i", "pipe:0", "-map", "0:v:0", ...filter, ...forcedKeyframeArgs(keyframeTimes),
    ...liveNvencOutputArgs(rateArgs, tenBit, ["-pix_fmt", geometry.pixelFormat, ...color], avc)];
}

/**
 * Combined zero-copy NVDEC + NVENC worker arguments for a live transcode: reads the
 * strict demuxer's video-only Matroska on pipe:0, keeps decoded frames in CUDA GPU memory, and
 * writes encoded HEVC Matroska to pipe:1 (avoiding 600 MB/s of raw 4K 10-bit frames through Node).
 */
export function liveZeroCopyNvencArgs(source: LiveVideoSource, rateArgs: string[], startSec: number, hls?: {
  /** The strict demuxer kept source timestamps (`copyts`): `-ss startSec` then trims to the segment keyframe and rebases to 0. */
  copyts: boolean;
  /** Output times (after startSec) to force IDR frames at: the next HLS segment boundaries. */
  keyframeTimes?: readonly number[];
}, video?: LiveGpuVideoPlan): string[] {
  const { color, filter } = gpuColorArgs(source);
  const vf = hls ? [...filter] : [];
  if (video?.filter) {
    const { width, height, pixelFormat } = video.geometry;
    const interp = video.filter.includes("lanczos") ? "lanczos" : "bilinear";
    const scale = `scale_cuda=${width}:${height}:format=${pixelFormat}:interp_algo=${interp}`;
    const index = vf.indexOf("-vf");
    if (index >= 0) vf[index + 1] = scale + "," + vf[index + 1];
    else vf.push("-vf", scale);
  }
  return ["-nostdin", "-v", "error", ...REMUX_ALLOCATION_ARGS, "-max_streams", "1", "-threads", "1",
    ...(hls?.copyts ? ["-copyts"] : []),
    "-protocol_whitelist", "pipe", "-format_whitelist", "matroska",
    "-hwaccel:v:0", "cuda", "-hwaccel_output_format:v:0", "cuda",
    "-i", "pipe:0",
    ...(startSec > 0 ? ["-ss", startSec.toFixed(3)] : []),
    "-map", "0:v:0", "-an", "-sn",
    // HLS: setparams only rewrites frame colour properties, so it runs on CUDA frames (no download)
    // and tags HDR output even when the source bitstream's VUI is unspecified.
    ...vf, ...forcedKeyframeArgs(hls?.keyframeTimes),
    ...liveNvencOutputArgs(rateArgs, source.is10Bit, color)];
}

/** Strict muxer: our own HEVC or AVC (pipe:0) plus the optional one-track audio sidecar (pipe:3). */
export function liveMuxerArgs(sidecar: boolean, videoOffsetSec: number, outputArgs: string[]): string[] {
  const input = ["-fflags", "+igndts", "-probesize", "32768", "-analyzeduration", "1", "-fpsprobesize", "0",
    "-protocol_whitelist", "pipe", "-format_whitelist", "matroska"];
  return ["-nostdin", "-v", "error", ...REMUX_ALLOCATION_ARGS, "-max_streams", "8", "-threads", "2", "-copyts",
    ...input, ...(videoOffsetSec > 0 ? ["-itsoffset", videoOffsetSec.toFixed(6)] : []), "-i", "pipe:0",
    ...(sidecar ? [...input, "-i", "pipe:3"] : []),
    "-map", "0:v:0", ...(sidecar ? ["-map", "1:a:0"] : []), "-c", "copy",
    "-map_metadata", "-1", "-map_chapters", "-1", "-flush_packets", "1", ...outputArgs];
}

export interface LiveGpuTranscodeOptions {
  bin: string;
  decoder: GpuDecoder;
  source: StrictSourceOptions;
  videoOrdinal: number;
  video: LiveGpuVideoPlan;
  /** First raw frame on the source worker's timeline (DLNA: seek within the fed bytes; HLS: segment start). */
  startSec: number;
  /** Sidecar audio: strict-worker map and codec options. `trimSec` drops audio before that time. */
  audio?: { ordinal: number; codecArgs: string[]; trimSec?: number };
  encoderArgs: string[];
  muxerArgs: string[];
  /** Upper bound for the frame gate; defaults to 48 hours. */
  durationSec?: number;
  /** Image subtitle drawn into the frames by the strict decoder (requires the CPU decoder). */
  burnSubtitle?: { ordinal: number; width: number; height: number };
  /** Combine NVDEC + NVENC in one zero-copy GPU worker (requires decoder === "nvdec" and no CPU filters). */
  zeroCopyGpu?: boolean;
}

/**
 * A running live GPU transcode with the parts of the ChildProcess interface the sharing servers use:
 * write the movie to `stdin`, read the output from `stdout`, `kill()` to stop, and "close" with the
 * exit code (0 on success, 1 on failure, null after kill). "stalled" comes as soon as a GPU worker is
 * found stuck, before "close": a process stuck in the driver can take a while to go away.
 */
export class LiveGpuTranscode extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr = null;
  readonly decoder: GpuDecoder;
  private readonly zeroCopyGpu: boolean;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  private readonly stop = new AbortController();
  private readonly pipe: GpuPipeline;
  private done = false;
  /** Set when a GPU worker stopped responding. */
  stall: GpuStallError | undefined;

  constructor(o: LiveGpuTranscodeOptions) {
    super();
    const { geometry, filter } = o.video;
    const nvdec = o.decoder === "nvdec";
    const zeroCopy = nvdec && Boolean(o.zeroCopyGpu) && !o.burnSubtitle && (!filter || liveCudaScale(o.bin, o.video));
    const live = { ...o.source, live: true };
    const decode = { geometry, filter, videoOrdinal: o.videoOrdinal, startSec: o.startSec, live: true, burnSubtitle: nvdec ? undefined : o.burnSubtitle };
    const trim = o.audio?.trimSec && o.audio.trimSec > 0 && !o.source.copyts ? ["-ss", o.audio.trimSec.toFixed(3)] : [];
    this.decoder = o.decoder;
    this.zeroCopyGpu = zeroCopy;
    this.pipe = startGpuPipeline({
      bin: o.bin,
      signal: this.stop.signal,
      decoder: o.decoder,
      zeroCopyGpu: zeroCopy,
      sourceArgs: nvdec
        ? [...videoDemuxArgs({ ...live, videoOrdinal: o.videoOrdinal }), "pipe:1"]
        : [...rawDecodeArgs({ ...live, ...decode, nvdec: false }), "pipe:1"],
      // The NVDEC worker keeps the strict demuxer's timestamps so its frame grid matches the sidecar.
      nvdecArgs: nvdec && !zeroCopy ? [...rawDecodeArgs({ formats: "matroska", copyts: true, ...decode, nvdec: true }), "pipe:1"] : undefined,
      sidecarArgs: o.audio ? ["-map", `0:a:${o.audio.ordinal}`, ...trim, ...o.audio.codecArgs, "-vn", "-sn", "-dn",
        "-map_metadata", "-1", "-map_chapters", "-1", "-cluster_time_limit", "100", "-flush_packets", "1", "-f", "matroska", "pipe:3"] : undefined,
      encoderArgs: o.encoderArgs,
      muxerArgs: o.muxerArgs,
      frameBytes: geometry.frameBytes,
      maxFrames: Math.ceil(((o.durationSec && o.durationSec > 0 ? o.durationSec : 48 * 3600) + 60) * geometry.fps),
      // Keep latency low: the muxer reads encoded video as soon as it is produced.
      encodedBufferBytes: 4 * 1024 * 1024,
      onStall: (error) => {
        this.stall = error;
        this.emit("stalled", error);
      },
    });
    this.stdin = this.pipe.input!;
    this.stdout = this.pipe.output;
    void Promise.allSettled(this.pipe.operations).then(() => {
      this.done = true;
      const failed = this.pipe.failure() !== undefined;
      this.pipe.dispose();
      if (this.killed) this.signalCode = "SIGKILL";
      else this.exitCode = failed ? 1 : 0;
      this.emit("exit", this.exitCode, this.signalCode);
      this.emit("close", this.exitCode, this.signalCode);
    });
  }

  kill(): boolean {
    if (this.done || this.killed) return false;
    this.killed = true;
    this.stop.abort();
    return true;
  }

  /** The NVDEC worker (or zero-copy GPU worker) failed with a CUDA/hwaccel error (demote this codec to CPU decoding). */
  nvdecStartupFailed(): boolean {
    const role = this.zeroCopyGpu ? "GPU encoder" : "NVDEC decoder";
    const code = this.pipe.exitCode(role);
    return this.decoder === "nvdec" && code !== undefined && code !== 0 && isNvdecStartupError(this.pipe.stderr(role));
  }

  /** Diagnostics of the workers that failed (no movie paths: workers only see pipes). */
  diagnostics(): string {
    if (this.nvdecStartupFailed()) return this.pipe.stderr(this.zeroCopyGpu ? "GPU encoder" : "NVDEC decoder");
    const roles = ["Strict decoder", "Strict demuxer", "NVDEC decoder", "GPU encoder", "Strict muxer"] as const;
    const text = roles.flatMap((role) => {
      const code = this.pipe.exitCode(role);
      const text = this.pipe.stderr(role);
      return code !== undefined && code !== 0 && text ? [`${role}: ${text.slice(-400)}`] : [];
    }).join(" | ") || String(this.pipe.failure() instanceof Error ? (this.pipe.failure() as Error).message : "");
    // Callers demote NVDEC when diagnostics look like a CUDA failure (isNvdecStartupError). An NVENC
    // or other worker error must not do that, so only the NVDEC worker's own failure keeps those words.
    return text.replace(/cuda|nvdec|cuvid|hwaccel|hardware device|device creation/gi, "gpu");
  }
}

/**
 * Windows DLNA transcode: live MPEG-TS with the same rate control, scaling, audio handling
 * and HDR10 signalling as buildLiveTranscodeArgs, but split across the GPU worker set.
 */
export function startDlnaGpuTranscode(o: {
  bin: string;
  probe: LiveMediaProbe;
  audioOrdinal?: number;
  video: LiveGpuVideoPlan;
  decoder: GpuDecoder;
  maxBitrateMbps: number;
  /** Seek within the bytes fed to stdin (the source worker rebases them to zero). */
  startSec: number;
  /** Output MPEG-TS timestamp offset (the TV's clock after a seek). */
  outputTsOffsetSec: number;
  /** Image subtitle to burn in; the caller passes decoder "cpu" with it. */
  burnSubtitle?: { ordinal: number; width: number; height: number };
}): LiveGpuTranscode {
  const { probe } = o;
  const startSec = Number.isFinite(o.startSec) && o.startSec > 0 ? o.startSec : 0;
  const offset = Number.isFinite(o.outputTsOffsetSec) && o.outputTsOffsetSec > 0 ? o.outputTsOffsetSec : 0;
  const zeroCopy = o.decoder === "nvdec" && (!o.video.filter || liveCudaScale(o.bin, o.video)) && !o.burnSubtitle;
  const videoSource = liveVideoFromDlnaProbe(probe);
  const rateArgs = liveRateArgs(o.maxBitrateMbps, "hevc_nvenc");
  const encoderArgs = zeroCopy
    ? liveZeroCopyNvencArgs(videoSource, rateArgs, startSec, undefined, o.video)
    : liveNvencArgs(videoSource, o.video.geometry, rateArgs);
  return new LiveGpuTranscode({
    bin: o.bin,
    decoder: o.decoder,
    zeroCopyGpu: zeroCopy,
    source: { formats: REMUX_FORMATS },
    videoOrdinal: 0,
    video: o.video,
    startSec,
    audio: probe.audioCodec ? { ordinal: o.audioOrdinal ?? 0, codecArgs: liveAudioCodecArgs(probe), trimSec: startSec } : undefined,
    encoderArgs,
    muxerArgs: liveMuxerArgs(Boolean(probe.audioCodec), 0, [
      ...(offset > 0 ? ["-output_ts_offset", offset.toFixed(3)] : []), "-f", "mpegts", "pipe:1"]),
    durationSec: probe.durationSec,
    ...(o.burnSubtitle ? { burnSubtitle: o.burnSubtitle } : {}),
  });
}

export function liveVideoFromDlnaProbe(probe: LiveMediaProbe): LiveVideoSource {
  return {
    width: probe.width,
    height: probe.height,
    is10Bit: probe.is10Bit,
    frameRate: probe.frameRate,
    frameRateRational: probe.frameRateRational,
    sampleAspectRatio: probe.sampleAspectRatio,
    colorPrimaries: probe.colorPrimaries,
    colorTransfer: probe.colorTransfer,
    colorSpace: probe.colorSpace,
    colorRange: probe.colorRange,
    hdr10: probe.hdr10,
  };
}

const prewarmed = new Set<string>();

/**
 * Fill the NVENC (8-bit and Main10) and NVDEC capability caches when sharing starts, so the first
 * TV or browser request does not wait for them (about 1.5 s on the RTX 3070). Windows only; each
 * check runs in its own sandbox worker with generated pixels, never a movie.
 */
export function prewarmLiveGpu(bin: string | null | undefined, platform: NodeJS.Platform = process.platform): void {
  // Not marked as done in CPU-only mode, so switching back to hardware still warms it.
  if (!bin || platform !== "win32" || prewarmed.has(bin) || isCpuOnlyConversion()) return;
  prewarmed.add(bin);
  void (async () => {
    if (await detectLiveVideoEncoder(bin) !== "hevc_nvenc") return;
    await canEncodeRawNvenc(bin, true);
    for (const source of [
      { codec: "hevc", is10Bit: true, pixelFormat: "yuv420p10le" },
      { codec: "hevc", is10Bit: false, pixelFormat: "yuv420p" },
      { codec: "h264", is10Bit: false, pixelFormat: "yuv420p" },
    ]) await canDecodeWithNvdec(bin, { ...source, width: 3840, height: 2160 });
  })().catch(() => {});
}
