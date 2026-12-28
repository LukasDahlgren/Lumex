import type { DownloadQuality } from "../shared/types";
import type { ValidatedRemuxStreams } from "./remux-input";

/** Omitted quality means a byte-for-byte download. Never forward renderer arguments to FFmpeg. */
export function parseDownloadQuality(value: unknown): DownloadQuality | undefined {
  if (value === undefined) return undefined;
  const { videoKbps, resolution, prioritizeSpeed } = (value ?? {}) as Partial<DownloadQuality>;
  if (typeof videoKbps !== "number" || !Number.isInteger(videoKbps) || videoKbps < 500 ||
      videoKbps > 200_000 || videoKbps % 100 !== 0 || (resolution !== "source" && resolution !== "1080p")) {
    throw new Error("Choose a video bitrate between 0.5 and 200 Mbps and a supported resolution.");
  }
  if (prioritizeSpeed !== undefined && typeof prioritizeSpeed !== "boolean") {
    throw new Error("Invalid encoding speed option.");
  }
  return { videoKbps, resolution, ...(prioritizeSpeed ? { prioritizeSpeed } : {}) };
}

/** Both the strict decoder and the Windows frame gate must agree on the exact even dimensions. */
export function downloadDimensions(width: number, height: number, quality?: DownloadQuality) {
  const scale = quality?.resolution === "1080p" ? Math.min(1, 1920 / width, 1080 / height) : 1;
  if (scale === 1) return { width: Math.ceil(width / 2) * 2, height: Math.ceil(height / 2) * 2 };
  const even = (n: number) => Math.max(2, Math.round(n * scale / 2) * 2);
  return { width: even(width), height: even(height) };
}

/** Hardware decoder candidates must have a known 4:2:0 surface format. */
export function canDecodeDownloadInHardware(video: ValidatedRemuxStreams["video"][number]): boolean {
  const { width, height, codec, pixelFormat, sampleAspectRatio, is10Bit } = video;
  if (!width || !height || width > 4096 || height > 2160 || width % 2 || height % 2 ||
      (sampleAspectRatio ?? 1) !== 1) return false;
  return is10Bit ? codec === "hevc" && pixelFormat === "yuv420p10le"
    : (codec === "h264" || codec === "hevc") && pixelFormat === "yuv420p";
}

export function canScaleWithVideoToolbox(video: ValidatedRemuxStreams["video"][number], quality: DownloadQuality): boolean {
  return quality.resolution === "1080p" && (video.width! > 1920 || video.height! > 1080) &&
    canDecodeDownloadInHardware(video);
}

export function downloadFilter(width: number, height: number, quality: DownloadQuality): string {
  const size = downloadDimensions(width, height, quality);
  return size.width < width || size.height < height
    ? `scale=${size.width}:${size.height}:flags=lanczos`
    : `pad=${size.width}:${size.height}`;
}

export function downloadOutputBudget(streams: ValidatedRemuxStreams, quality: DownloadQuality) {
  if (!streams.duration) throw new Error("Could not read the movie duration. Try downloading the original file.");
  const audioKbps = streams.audio.some(a => (a.channels ?? 2) >= 6) ? 512 : 192;
  const bytes = (quality.videoKbps + streams.audio.length * audioKbps) * 125 * streams.duration;
  // Allow for rate-control variation, subtitles and container overhead. On a
  // tight volume we can enforce a smaller hard ceiling on this single output.
  const padded = (factor: number) => Math.min(320 * 1024 ** 3, Math.ceil(bytes * factor) + 32 * 1024 ** 2);
  return { minimum: padded(1.05), preferred: padded(1.15) };
}

/** Phone copies are stereo: every phone and pair of headphones plays it, at a third of the size. */
export function downloadAudioArgs(streams: ValidatedRemuxStreams, quality?: DownloadQuality): string[] {
  if (quality?.mp4) return ["-c:a", "aac", "-b:a", "160k", "-ac", "2"];
  return ["-c:a", "aac", "-b:a", streams.audio.some(a => (a.channels ?? 2) >= 6) ? "512k" : "192k"];
}

/** What downloadAudioArgs turns every track into, for naming the output. */
export function downloadAudioOutput(quality?: DownloadQuality): { codec: string; channels?: number } {
  return { codec: "aac", ...(quality?.mp4 ? { channels: 2 } : {}) };
}

/** Apple players only accept HEVC tagged hvc1, and MP4 has its own text subtitle format. */
export const MP4_CODEC_ARGS = ["-tag:v", "hvc1", "-c:s", "mov_text"];
/** One-second fragments; mp4-flatten.ts turns them into an ordinary MP4. */
export const MP4_PIPE_ARGS = ["-movflags", "+empty_moov+default_base_moof", "-frag_duration", "1000000", "-flush_packets", "1", "-f", "mp4"];
