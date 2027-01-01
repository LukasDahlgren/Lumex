// Limits that depend on the computer: what can be set, and the values a UI may offer. Per computer, never synced.

export type AutoNumber = number | "auto";
/** "hardware" never encodes on the CPU. "cpu" is the owner's opt-in to slow live conversion. */
export type ConversionMode = "auto" | "hardware" | "cpu";
/** What converts video on this computer. "other" is an encoder only a custom FFmpeg build has. */
export type ConversionHardware = "nvidia" | "apple" | "other" | "none";

export interface PerformanceSettings {
  /** Browser playbacks at once. */
  browserStreams: AutoNumber;
  /** Video conversions at once, for browsers and TVs together. On auto browsers get 1 of them and DLNA 2; with a number, each up to all. */
  conversions: AutoNumber;
  /** Cap on what browser streaming sends, in Mbps. */
  sharingMbps: AutoNumber;
  conversionMode: ConversionMode;
}

export interface PerformanceLimits {
  browserStreams: number;
  conversions: number;
  /** How many of those browsers may use. Follows from the other settings. */
  browserConversions: number;
  /** How many of them DLNA TVs may use. */
  dlnaConversions: number;
  sharingMbps: number;
}

type RangedSetting = Exclude<keyof PerformanceSettings, "conversionMode">;

/** Whole numbers. Values outside a range are moved to its nearest end. */
export const PERFORMANCE_RANGES = {
  browserStreams: { min: 1, max: 8 },
  conversions: { min: 1, max: 8 },
  sharingMbps: { min: 5, max: 2500 },
} as const satisfies Record<RangedSetting, { min: number; max: number }>;

export const DEFAULT_PERFORMANCE_SETTINGS: Readonly<PerformanceSettings> = Object.freeze({
  browserStreams: "auto", conversions: "auto", sharingMbps: "auto", conversionMode: "auto",
});

/** "now": also for what is already playing. "new-streams": what is playing keeps what it has. Nothing needs sharing to restart. */
export type PerformanceApplies = "now" | "new-streams";
export const PERFORMANCE_APPLIES = {
  browserStreams: "new-streams", conversions: "new-streams", sharingMbps: "now", conversionMode: "new-streams",
} as const satisfies Record<keyof PerformanceSettings, PerformanceApplies>;

export interface PerformanceStatus {
  /** What is saved. */
  settings: PerformanceSettings;
  /** What Automatic stands for on this computer, with the chosen conversion mode. */
  automatic: PerformanceLimits;
  /** The limits in force. */
  limits: PerformanceLimits;
  ranges: typeof PERFORMANCE_RANGES;
  applies: typeof PERFORMANCE_APPLIES;
  computer: {
    /** The working encoder found on this computer, whatever the conversion mode is. */
    hardware: ConversionHardware;
    cpuCount: number;
    memoryBytes: number;
  };
  conversion: {
    /** What new conversions use: the hardware above, the CPU, or nothing (original quality only). */
    uses: Exclude<ConversionHardware, "none"> | "cpu" | "none";
    /** Why the CPU converts: it was chosen. Absent when hardware converts or sharing stays original. */
    cpuReason?: "chosen" | "no-hardware";
    /** Converted downloads need hardware; without it only the original file can be downloaded. */
    downloads: boolean;
    /** Real conversions running now, for browsers and TVs together. */
    active: number;
  };
}

const record = (raw: unknown): Record<string, unknown> =>
  (raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {});

function parseNumber(raw: unknown, { min, max }: { min: number; max: number }): AutoNumber | undefined {
  if (raw === "auto") return raw;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.round(raw))) : undefined;
}

/** The valid fields of `raw`, in range. Each field stands alone, so one bad value does not lose the others. */
export function parsePerformancePatch(raw: unknown): { patch: Partial<PerformanceSettings>; invalid: string[] } {
  const values = record(raw);
  const patch: Partial<PerformanceSettings> = {};
  const invalid: string[] = [];
  for (const key of Object.keys(PERFORMANCE_RANGES) as RangedSetting[]) {
    if (values[key] === undefined) continue;
    const value = parseNumber(values[key], PERFORMANCE_RANGES[key]);
    if (value === undefined) invalid.push(key);
    else patch[key] = value;
  }
  const mode = values.conversionMode;
  if (mode === "auto" || mode === "hardware" || mode === "cpu") patch.conversionMode = mode;
  else if (mode !== undefined) invalid.push("conversionMode");
  return { patch, invalid };
}
