/**
 * HDR (PQ / HLG, BT.2020) to SDR (BT.709) tone mapping with FFmpeg's built-in filters only.
 *
 * The bundled FFmpeg has no zimg (`zscale`) or libplacebo, so the conversion runs on 16-bit planar
 * RGB with per-channel lookup tables:
 *   1. `scale` decodes BT.2020 YUV to full-range gbrp16le (and applies any resolution cap).
 *   2. `lutrgb` applies the PQ or HLG EOTF, normalises HDR reference white (203 nits, BT.2408) to
 *      SDR white, and rolls off highlights above a knee to linear light.
 *   3. `colorchannelmixer` converts BT.2020 primaries to BT.709 in linear light.
 *   4. `lutrgb` applies the BT.1886 inverse EOTF (gamma 2.4).
 *   5. `scale` converts to limited-range BT.709 yuv420p for an 8-bit encoder.
 * Each lutrgb table is computed once per channel (65536 entries), so the per-frame cost is table
 * lookups plus one 3x3 matrix. Both filters need only plain C and work the same on Windows and macOS.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { diagnosticLog } from "./diagnostic-log";
import { launchRemuxTool } from "./remux-input";

const execFileAsync = promisify(execFile);

export type HdrTransfer = "PQ" | "HLG";

/** FFmpeg filters the tone-mapping chain needs (all enabled in both build-*-ffmpeg.sh scripts). */
export const TONEMAP_FILTERS = ["scale", "format", "lutrgb", "colorchannelmixer", "setparams"] as const;

/** Nits of HDR reference (diffuse) white, mapped to SDR 100% (ITU-R BT.2408). */
const REFERENCE_WHITE_NITS = 203;
/** Linear SDR level where the highlight roll-off starts; below it the mapping is the identity. */
const KNEE = 0.75;
/** HLG nominal peak display luminance (BT.2100) used for its OOTF. */
const HLG_PEAK_NITS = 1000;

// BT.2020 -> BT.709 primaries in linear light (BT.2087), rows R, G, B.
const BT2020_TO_BT709 = [
  [1.6605, -0.5876, -0.0728],
  [-0.1246, 1.1329, -0.0083],
  [-0.0182, -0.1006, 1.1187],
];

function num(n: number): string {
  return Number(n.toPrecision(12)).toString();
}

/** Expression (FFmpeg eval syntax) for the linear SDR level, before roll-off, of channel value `val`. */
function linearExpr(transfer: HdrTransfer): string {
  if (transfer === "PQ") {
    // SMPTE ST 2084 EOTF, absolute nits / reference white.
    const m1 = 0.1593017578125;
    const m2 = 78.84375;
    const c1 = 0.8359375;
    const c2 = 18.8515625;
    const c3 = 18.6875;
    const p = `st(0,pow(val/maxval,${num(1 / m2)}))`;
    return `${num(10000 / REFERENCE_WHITE_NITS)}*pow(max(${p}-${c1},0)/(${c2}-${c3}*ld(0)),${num(1 / m1)})`;
  }
  // ARIB STD-B67 inverse OETF to scene light, then the BT.2100 OOTF (gamma 1.2 at 1000 nits),
  // applied per channel.
  const a = 0.17883277;
  const b = 0.28466892;
  const c = 0.55991073;
  const e = `if(lte(st(0,val/maxval),0.5),ld(0)*ld(0)/3,(exp((ld(0)-${c})/${a})+${b})/12)`;
  return `${num(HLG_PEAK_NITS / REFERENCE_WHITE_NITS)}*pow(${e},1.2)`;
}

/** Highlight roll-off: identity up to KNEE, then an exponential shoulder towards 1 (C1-continuous). */
function toneExpr(linear: string): string {
  const k = num(KNEE);
  const r = num(1 - KNEE);
  return `if(lte(st(1,${linear}),${k}),ld(1),${k}+${r}*(1-exp(-(ld(1)-${k})/${r})))`;
}

function lutrgb(expr: string): string {
  return `lutrgb=r='${expr}':g='${expr}':b='${expr}'`;
}

/** Filters (to join with ",") that turn an HDR source into 8-bit BT.709 SDR `yuv420p`. */
export function hdrToSdrFilters(o: {
  transfer: HdrTransfer;
  /** Source range; full-range ("pc") sources are rare but must not be clipped. */
  colorRange?: string;
  /** Optional cap applied in the first scale (same geometry rules as the SDR transcode). */
  maxResolution?: number;
}): string[] {
  const inRange = o.colorRange === "pc" ? "pc" : "tv";
  const size = o.maxResolution && o.maxResolution > 0
    ? `w='min(iw,${Math.round((o.maxResolution * 16) / 9)})':h='min(ih,${o.maxResolution})':force_original_aspect_ratio=decrease:force_divisible_by=2:`
    : "";
  const m = BT2020_TO_BT709;
  const mixer = `colorchannelmixer=rr=${m[0][0]}:rg=${m[0][1]}:rb=${m[0][2]}:gr=${m[1][0]}:gg=${m[1][1]}:gb=${m[1][2]}:br=${m[2][0]}:bg=${m[2][1]}:bb=${m[2][2]}`;
  return [
    `scale=${size}flags=bicubic:in_color_matrix=bt2020:in_range=${inRange}:out_range=pc`,
    "format=gbrp16le",
    lutrgb(`clip(${toneExpr(linearExpr(o.transfer))},0,1)*maxval`),
    mixer,
    lutrgb(`pow(val/maxval,${num(1 / 2.4)})*maxval`),
    "scale=out_color_matrix=bt709:out_range=tv",
    "format=yuv420p",
    // FFmpeg can retain the source PQ/HLG tags on frames despite the encoder color options.
    "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv",
  ];
}

/** Color tags for the tone-mapped output. */
export const SDR_BT709_COLOR_ARGS = ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv"];

/** HDR transfer of a probed stream that {@link hdrToSdrFilters} can convert, if any. */
export function hdrTransferOf(video: { videoRange?: string; colorTransfer?: string } | undefined): HdrTransfer | undefined {
  if (!video) return undefined;
  if (video.videoRange === "PQ" || video.colorTransfer === "smpte2084") return "PQ";
  if (video.videoRange === "HLG" || video.colorTransfer === "arib-std-b67") return "HLG";
  return undefined;
}

/** True when `-filters` output lists every filter the chain needs. */
export function hasToneMapFilters(filtersOutput: string): boolean {
  const names = new Set<string>();
  for (const line of filtersOutput.split(/\r?\n/)) {
    const m = /^\s*[.A-Z|]{2,4}\s+(\S+)\s+\S+->\S+/.exec(line);
    if (m) names.add(m[1]);
  }
  return TONEMAP_FILTERS.every((f) => names.has(f));
}

const toneMapSupport = new Map<string, Promise<boolean>>();

/**
 * Whether `ffmpegBin` has the tone-mapping filters. FFmpeg builds older than this change lack
 * lutrgb/colorchannelmixer: they still get H.264, just without tone mapping. Cached per binary.
 */
export function detectToneMapSupport(ffmpegBin: string): Promise<boolean> {
  let job = toneMapSupport.get(ffmpegBin);
  if (!job) {
    job = (async () => {
      const launch = launchRemuxTool(ffmpegBin, ["-hide_banner", "-filters"]);
      try {
        const { stdout } = await execFileAsync(launch.command, launch.args, {
          timeout: 5_000,
          killSignal: "SIGKILL",
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          env: launch.env,
        });
        const ok = hasToneMapFilters(stdout);
        if (!ok) diagnosticLog("app", "[WebShare] FFmpeg lacks a required tone-mapping filter; HDR sources are converted to H.264 without tone mapping");
        return ok;
      } catch {
        return false;
      } finally {
        launch.cleanup();
      }
    })();
    toneMapSupport.set(ffmpegBin, job);
  }
  return job;
}
