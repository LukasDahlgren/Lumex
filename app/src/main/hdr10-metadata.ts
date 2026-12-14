/**
 * HDR10 static metadata (SMPTE ST 2086 mastering display, CTA-861.3 content light level) read from
 * the first decoded video frame. A GPU transcode moves raw frames between sandboxes, which drops
 * frame side data, so the NVENC worker gets these values as `-mastering_display` / `-content_light`.
 */

/** HDR10 static metadata in FFmpeg's `-mastering_display` / `-content_light` input-option syntax. */
export interface Hdr10Metadata {
  masteringDisplay?: string;
  contentLight?: string;
}

export const MASTERING_RE = /^G\(\d{1,5},\d{1,5}\)B\(\d{1,5},\d{1,5}\)R\(\d{1,5},\d{1,5}\)WP\(\d{1,5},\d{1,5}\)L\(\d{1,9},\d{1,9}\)$/;
export const CONTENT_LIGHT_RE = /^\d{1,5},\d{1,5}$/;

interface ProbeHdrSideData {
  side_data_type?: string;
  red_x?: string; red_y?: string; green_x?: string; green_y?: string; blue_x?: string; blue_y?: string;
  white_point_x?: string; white_point_y?: string; min_luminance?: string; max_luminance?: string;
  max_content?: number; max_average?: number;
}

/** ffprobe frame side data (`-show_entries frame=frame_side_data_list`) → validated HDR10 metadata. */
export function hdr10MetadataFromSideData(list: unknown): Hdr10Metadata | undefined {
  if (!Array.isArray(list)) return undefined;
  const ratio = (raw: unknown, scale: number, max: number): number | undefined => {
    const [a, b = "1"] = String(raw ?? "").split("/");
    const value = Number(a) / Number(b);
    if (!Number.isFinite(value) || value < 0) return undefined;
    const scaled = Math.round(value * scale);
    return scaled <= max ? scaled : undefined;
  };
  let result: Hdr10Metadata | undefined;
  for (const raw of list.slice(0, 32) as ProbeHdrSideData[]) {
    const type = String(raw?.side_data_type ?? "");
    if (/mastering display/i.test(type)) {
      const xy = (x: unknown, y: unknown) => {
        const a = ratio(x, 50_000, 50_000);
        const b = ratio(y, 50_000, 50_000);
        return a === undefined || b === undefined ? undefined : `${a},${b}`;
      };
      const g = xy(raw.green_x, raw.green_y);
      const b = xy(raw.blue_x, raw.blue_y);
      const r = xy(raw.red_x, raw.red_y);
      const wp = xy(raw.white_point_x, raw.white_point_y);
      const max = ratio(raw.max_luminance, 10_000, 100_000_000);
      const min = ratio(raw.min_luminance, 10_000, 100_000_000);
      if (g && b && r && wp && max !== undefined && min !== undefined && max > 0) {
        const value = `G(${g})B(${b})R(${r})WP(${wp})L(${max},${min})`;
        if (MASTERING_RE.test(value)) result = { ...result, masteringDisplay: value };
      }
    } else if (/content light/i.test(type)) {
      const cll = Number(raw.max_content);
      const fall = Number(raw.max_average);
      if (Number.isInteger(cll) && Number.isInteger(fall) && cll >= 0 && fall >= 0 && cll <= 65535 && fall <= 65535) {
        result = { ...result, contentLight: `${cll},${fall}` };
      }
    }
  }
  return result;
}

/** Frame side data of the first video frame from an ffprobe JSON `frames` array. */
export function hdr10MetadataFromProbeFrames(frames: unknown): Hdr10Metadata | undefined {
  if (!Array.isArray(frames)) return undefined;
  const video = frames.slice(0, 16).find((f) => (f as { media_type?: string } | null)?.media_type === "video") as
    { side_data_list?: unknown } | undefined;
  return hdr10MetadataFromSideData(video?.side_data_list);
}

/**
 * ffprobe options that add the HDR side data of the first video frames to a `-show_streams` probe.
 * The interval is time-based so dense audio packets (TrueHD) cannot crowd out the first video frame,
 * and it bounds decoding to a few frames. ffprobe drains the decoder at the end of the interval.
 */
export const FIRST_FRAME_HDR_PROBE_ARGS = ["-show_entries", "frame=media_type:frame_side_data_list", "-read_intervals", "%+0.25"];

/** Only Windows GPU transcodes need the frame probe; other platforms keep their probes unchanged. */
export function hdrProbeArgs(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32" ? FIRST_FRAME_HDR_PROBE_ARGS : [];
}

/** Container-level HDR10 metadata (Matroska Colour, MP4 mdcv/clli) first, then the first frame's SEI. */
export function hdr10MetadataFromProbe(streamSideData: unknown, frames: unknown): Hdr10Metadata | undefined {
  const stream = hdr10MetadataFromSideData(streamSideData);
  const frame = hdr10MetadataFromProbeFrames(frames);
  return stream || frame ? { ...frame, ...stream } : undefined;
}

