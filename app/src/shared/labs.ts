export type LabsFeatureKey =
  | "localAi"
  | "remoteHost"
  | "cloudSync"
  | "trackTools"
  | "publicGateway"
  | "localControl"
  | "tizenTv"
  | "diagnostics";

export interface LabsSettings {
  localAi: boolean;
  remoteHost: boolean;
  cloudSync: boolean;
  trackTools: boolean;
  publicGateway: boolean;
  localControl: boolean;
  tizenTv: boolean;
  diagnostics: boolean;
}

export interface LabsState {
  features: LabsSettings;
  /** Features that were auto-enabled once from an existing installation's config/data. */
  migrated: LabsFeatureKey[];
}

export const LABS_FEATURE_KEYS: readonly LabsFeatureKey[] = [
  "localAi",
  "remoteHost",
  "cloudSync",
  "trackTools",
  "publicGateway",
  "localControl",
  "tizenTv",
  "diagnostics",
] as const;

export const DEFAULT_LABS_SETTINGS: Readonly<LabsSettings> = Object.freeze({
  localAi: false,
  remoteHost: false,
  cloudSync: false,
  trackTools: false,
  publicGateway: false,
  localControl: false,
  tizenTv: false,
  diagnostics: false,
});

export const LABS_FEATURE_LABELS: Readonly<Record<LabsFeatureKey, string>> = Object.freeze({
  localAi: "Local AI",
  remoteHost: "Remote Host & Wake-on-LAN",
  cloudSync: "Cloud Sync",
  trackTools: "Track Tools",
  publicGateway: "Public Web Share Gateway",
  localControl: "External Local Control",
  tizenTv: "Samsung / Tizen TV",
  diagnostics: "Diagnostics & Tracing",
});

export function isLabsFeatureKey(value: unknown): value is LabsFeatureKey {
  return typeof value === "string" && (LABS_FEATURE_KEYS as readonly string[]).includes(value);
}

export function normalizeLabsSettings(raw: unknown): LabsSettings {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    localAi: Boolean(src.localAi),
    remoteHost: Boolean(src.remoteHost),
    cloudSync: Boolean(src.cloudSync),
    // Named deepCleanTools until Deep Clean was removed.
    trackTools: Boolean(src.trackTools ?? src.deepCleanTools),
    publicGateway: Boolean(src.publicGateway),
    localControl: Boolean(src.localControl),
    tizenTv: Boolean(src.tizenTv),
    diagnostics: Boolean(src.diagnostics),
  };
}
