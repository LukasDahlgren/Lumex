// The limits in force on this computer: the saved settings, with Automatic filled in from its hardware.
import os from "node:os";
import {
  PERFORMANCE_APPLIES,
  PERFORMANCE_RANGES,
  type ConversionHardware,
  type PerformanceLimits,
  type PerformanceStatus,
} from "../shared/performance-settings";
import { findFfmpeg } from "./config";
import { ConversionSlots } from "./conversion-slots";
import { diagnosticLog } from "./diagnostic-log";
import { prewarmLiveGpu } from "./gpu-live";
import { detectHardwareEncoder, warmLiveCudaScale, type LiveVideoEncoder } from "./live-transcode";
import { automaticLimits } from "./performance-defaults";
import { getPerformanceSettings, isCpuOnlyConversion, savePerformanceSettings } from "./performance-settings";

const HARDWARE: Record<LiveVideoEncoder, ConversionHardware> = {
  hevc_nvenc: "nvidia", hevc_videotoolbox: "apple", hevc_qsv: "other", hevc_amf: "other", libx265: "none",
};

/** Undefined until the encoder has been tried. Until then Automatic allows one conversion. */
let hardware: ConversionHardware | undefined;
let detecting: Promise<ConversionHardware> | undefined;
const listeners = new Set<(limits: PerformanceLimits) => void>();

function automatic(): PerformanceLimits {
  return automaticLimits({
    encoder: isCpuOnlyConversion() ? "none" : hardware ?? "none",
    cpuCount: os.cpus().length, memoryBytes: os.totalmem(), platform: process.platform, arch: process.arch,
  });
}

export function currentPerformanceLimits(): PerformanceLimits {
  const { browserStreams, conversions, sharingMbps } = getPerformanceSettings();
  const auto = automatic();
  const streams = browserStreams === "auto" ? auto.browserStreams : browserStreams;
  const chosen = conversions === "auto" ? auto.conversions : conversions;
  const total = isCpuOnlyConversion() ? 1 : chosen;
  return {
    browserStreams: streams,
    conversions: total,
    browserConversions: Math.min(streams, conversions === "auto" ? auto.browserConversions : total),
    dlnaConversions: conversions === "auto" ? auto.dlnaConversions : total,
    sharingMbps: sharingMbps === "auto" ? auto.sharingMbps : sharingMbps,
  };
}

/** Shared by browsers and DLNA: they use the same encoder. */
export const conversionSlots = new ConversionSlots(
  () => currentPerformanceLimits().conversions,
  (client) => currentPerformanceLimits()[client === "browser" ? "browserConversions" : "dlnaConversions"],
);

/** Called with the new limits after a change. Returns an unsubscribe function. */
export function onPerformanceLimitsChanged(listener: (limits: PerformanceLimits) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(): void {
  const limits = currentPerformanceLimits();
  for (const listener of [...listeners]) listener(limits);
  conversionSlots.changed();
}

/** Tries this computer's encoder once per run. Call it when something starts that may convert. */
export function detectConversionHardware(): Promise<ConversionHardware> {
  detecting ??= (async () => {
    const ffmpeg = findFfmpeg();
    hardware = ffmpeg ? HARDWARE[await detectHardwareEncoder(ffmpeg)] : "none";
    diagnosticLog("app", `[Performance] Conversion hardware: ${hardware}; conversions at once: ${currentPerformanceLimits().conversions}`);
    publish();
    return hardware;
  })().catch(() => (hardware = "none"));
  return detecting;
}

export async function getPerformanceStatus(): Promise<PerformanceStatus> {
  const found = await detectConversionHardware();
  const mode = getPerformanceSettings().conversionMode;
  const cpuOnly = mode === "cpu";
  const hardware = found === "nvidia" || found === "apple" ? found : "none";
  const uses = cpuOnly ? "cpu" : hardware !== "none" ? hardware : "none";
  return {
    settings: { ...getPerformanceSettings() },
    automatic: automatic(),
    limits: currentPerformanceLimits(),
    ranges: PERFORMANCE_RANGES,
    applies: PERFORMANCE_APPLIES,
    computer: { hardware: found, cpuCount: os.cpus().length, memoryBytes: os.totalmem() },
    conversion: {
      uses,
      ...(cpuOnly ? { cpuReason: "chosen" as const } : uses === "none" ? { cpuReason: "no-hardware" as const } : {}),
      downloads: !cpuOnly && hardware !== "none",
      active: conversionSlots.active,
    },
  };
}

export async function setPerformanceSettings(patch: unknown): Promise<PerformanceStatus> {
  const wasCpuOnly = isCpuOnlyConversion();
  savePerformanceSettings(patch);
  publish();
  if (wasCpuOnly && !isCpuOnlyConversion()) {
    // The checks CPU only skipped, so the first conversion does not wait for them.
    const ffmpeg = findFfmpeg();
    prewarmLiveGpu(ffmpeg);
    if (ffmpeg) warmLiveCudaScale(ffmpeg);
  }
  return getPerformanceStatus();
}
