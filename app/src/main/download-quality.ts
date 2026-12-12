import type { DownloadQuality } from "../shared/types";
import type { ValidatedRemuxStreams } from "./remux-input";

/** Omitted quality means a byte-for-byte download. Never forward renderer arguments to FFmpeg. */
export function parseDownloadQuality(value: unknown): DownloadQuality | undefined {
  if (value === undefined) return undefined;
  const { videoKbps, resolution } = (value ?? {}) as Partial<DownloadQuality>;
  if (typeof videoKbps !== "number" || !Number.isInteger(videoKbps) || videoKbps < 500 ||
      videoKbps > 200_000 || videoKbps % 100 !== 0 || (resolution !== "source" && resolution !== "1080p")) {
    throw new Error("Choose a video bitrate between 0.5 and 200 Mbps and a supported resolution.");
  }
  return { videoKbps, resolution };
}

/** Both the strict decoder and the Windows frame gate must agree on the exact even dimensions. */
export function downloadDimensions(width: number, height: number, quality?: DownloadQuality) {
  const scale = quality?.resolution === "1080p" ? Math.min(1, 1920 / width, 1080 / height) : 1;
  if (scale === 1) return { width: Math.ceil(width / 2) * 2, height: Math.ceil(height / 2) * 2 };
  const even = (n: number) => Math.max(2, Math.round(n * scale / 2) * 2);
  return { width: even(width), height: even(height) };
}

export function downloadFilter(width: number, height: number, quality: DownloadQuality): string {
  const size = downloadDimensions(width, height, quality);
  return size.width < width || size.height < height
    ? `scale=${size.width}:${size.height}:flags=lanczos`
    : `pad=${size.width}:${size.height}`;
}

export function downloadOutputLimit(streams: ValidatedRemuxStreams, quality: DownloadQuality): number {
  if (!streams.duration) throw new Error("Could not read the movie duration. Try downloading the original file.");
  const audioKbps = streams.audio.some(a => (a.channels ?? 2) >= 6) ? 512 : 192;
  const bytes = (quality.videoKbps + streams.audio.length * audioKbps) * 125 * streams.duration;
  // Leave room for rate-control variation, subtitles and container overhead.
  return Math.min(320 * 1024 ** 3, Math.ceil(bytes * 1.15) + 32 * 1024 ** 2);
}

export function downloadAudioLanguages(streams: ValidatedRemuxStreams): string[] {
  return streams.audio.flatMap((track, i) => track.language ? [`-metadata:s:a:${i}`, `language=${track.language}`] : []);
}
