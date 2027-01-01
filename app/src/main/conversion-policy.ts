/**
 * Who may convert video on this computer. Playing and sharing the original never needs conversion
 * hardware. Lower qualities, TV limits and converted downloads need NVIDIA or Apple silicon.
 * The CPU encodes only when the owner chose Processor only, or when a browser cannot play the
 * movie any other way and the source is small enough.
 */
import type { ConversionHardware, ConversionMode } from "../shared/performance-settings";

export const CPU_MAX_HEIGHT = 1080;
export const DVD_MAX_WIDTH = 1024;
export const DVD_MAX_HEIGHT = 576;

export type ConversionNeed = "quality" | "h264" | "tv-limit" | "burn-in" | "download";
export type ConversionPath = "hardware" | "cpu" | "copy" | "refuse";
export type SupportedHardware = "nvidia" | "apple" | "none";

export interface ConversionSource {
  width?: number;
  height?: number;
  hdr?: boolean;
}

export interface ConversionDecision {
  path: ConversionPath;
  /** CPU encodes never go above this height. */
  maxHeight?: number;
  reason: string;
}

export function supportedHardware(hardware: ConversionHardware): SupportedHardware {
  return hardware === "nvidia" || hardware === "apple" ? hardware : "none";
}

export function hasConversionHardware(hardware: ConversionHardware): boolean {
  return supportedHardware(hardware) !== "none";
}

function dvdSize(source: ConversionSource): boolean {
  return (source.width ?? 0) > 0 && (source.height ?? 0) > 0
    && source.width! <= DVD_MAX_WIDTH && source.height! <= DVD_MAX_HEIGHT;
}

function cpuH264Allowed(source: ConversionSource, hardware: SupportedHardware): boolean {
  // Apple silicon is supported hardware; H.264 still encodes on the CPU until the Mac FFmpeg
  // build grows a hardware H.264 encoder. Larger sources may be tried there.
  if (hardware === "apple") return true;
  return source.hdr !== true && (source.height ?? 0) > 0 && source.height! <= CPU_MAX_HEIGHT;
}

/** Decide how this conversion may run. Callers still copy when a hardware path cannot take the movie. */
export function decideConversion(input: {
  mode: ConversionMode;
  hardware: ConversionHardware;
  need: ConversionNeed;
  source?: ConversionSource;
}): ConversionDecision {
  const hardware = supportedHardware(input.hardware);
  const source = input.source ?? {};
  const liveHardware = input.mode !== "cpu" && hardware !== "none";

  if (input.need === "download") {
    return liveHardware
      ? { path: "hardware", reason: "Converted downloads need NVIDIA or Apple video hardware." }
      : { path: "refuse", reason: "Converted downloads need NVIDIA or Apple video hardware." };
  }

  if (input.mode === "cpu") {
    return { path: "cpu", maxHeight: CPU_MAX_HEIGHT, reason: "Processor only." };
  }

  if (liveHardware) {
    // Automatic may still encode H.264 on the CPU: the bundled Mac FFmpeg has no
    // h264_videotoolbox encoder. Graphics hardware never uses the CPU, so that
    // fallback is refused when the owner required hardware.
    if (input.need === "h264" && hardware === "apple") {
      return input.mode === "auto"
        ? { path: "cpu", reason: "This Mac converts H.264 on the processor." }
        : { path: "refuse", reason: "This computer can't convert the movie, and this browser can't play the original." };
    }
    return { path: "hardware", reason: "Supported video hardware." };
  }

  if (input.mode === "hardware") {
    return input.need === "h264"
      ? { path: "refuse", reason: "This computer can't convert the movie, and this browser can't play the original." }
      : { path: "copy", reason: "Graphics hardware only: share the original." };
  }

  if (input.need === "h264") {
    return cpuH264Allowed(source, hardware)
      ? { path: "cpu", maxHeight: CPU_MAX_HEIGHT, reason: "This browser can't play the original, and the source is small enough for the processor." }
      : { path: "refuse", reason: "This computer can't convert the movie, and this browser can't play the original." };
  }

  if (input.need === "burn-in" && dvdSize(source)) {
    return { path: "cpu", maxHeight: CPU_MAX_HEIGHT, reason: "DVD-size video can still burn in picture subtitles." };
  }

  return { path: "copy", reason: "This computer shares the original quality only." };
}

/** What a viewer may ask for on this computer. */
export function sharingConversionOffer(mode: ConversionMode, hardware: ConversionHardware): {
  qualities: boolean;
  originalOnly: boolean;
} {
  const qualities = mode === "cpu" || hasConversionHardware(hardware);
  return { qualities, originalOnly: !qualities };
}

export function hardwareFromEncoder(encoder: string): SupportedHardware {
  if (encoder === "hevc_nvenc") return "nvidia";
  if (encoder === "hevc_videotoolbox") return "apple";
  return "none";
}

export class ConversionRefusedError extends Error {
  constructor(message = "This computer can't convert the movie, and this browser can't play the original.") {
    super(message);
    this.name = "ConversionRefusedError";
  }
}
