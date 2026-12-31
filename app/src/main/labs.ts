import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_LABS_SETTINGS,
  LABS_FEATURE_KEYS,
  LABS_FEATURE_LABELS,
  isLabsFeatureKey,
  normalizeLabsSettings,
  type LabsFeatureKey,
  type LabsSettings,
  type LabsState,
} from "../shared/labs";
import {
  DEV_DATA_DIR,
  REPO_ROOT,
  getDataDir,
} from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";

export {
  DEFAULT_LABS_SETTINGS,
  LABS_FEATURE_KEYS,
  LABS_FEATURE_LABELS,
  isLabsFeatureKey,
  normalizeLabsSettings,
  type LabsFeatureKey,
  type LabsSettings,
  type LabsState,
};

interface LabsSettingsFile {
  version: number;
  features: LabsSettings;
  migrated?: LabsFeatureKey[];
}

export type LabsChangeListener = (
  next: LabsSettings,
  prev: LabsSettings,
  changed: LabsFeatureKey[],
) => void;

const listeners = new Set<LabsChangeListener>();
let cachedState: LabsState | null = null;
let cachedPath: string | null = null;

function envTruthy(name: string): boolean {
  const raw = (process.env[name] || "").trim().toLowerCase();
  return raw !== "" && raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function hasNonEmptyObject(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0);
}

/**
 * Inspects an existing installation's data directory and environment (read-only)
 * to preserve already-configured Labs features on first upgrade.
 * On a fresh install, returns an empty list so all 8 toggles start off.
 */
export function detectExistingLabsFeatures(dataDir = getDataDir()): LabsFeatureKey[] {
  const detected: LabsFeatureKey[] = [];

  // 1. Local AI
  const mediaAi = readJsonFile<{ url?: string }>(path.join(dataDir, "media-ai-settings.json"));
  const titleReview = readJsonFile<{ items?: unknown; review?: unknown }>(path.join(dataDir, "title-review.json"));
  const franchiseReview = readJsonFile<{ items?: unknown; review?: unknown }>(path.join(dataDir, "franchise-review.json"));
  if (
    Boolean(process.env.LUMEX_MEDIA_AI_URL?.trim()) ||
    Boolean(mediaAi?.url?.trim()) ||
    hasNonEmptyArray(titleReview?.items) ||
    hasNonEmptyObject(titleReview?.items) ||
    hasNonEmptyArray(titleReview?.review) ||
    hasNonEmptyArray(franchiseReview?.items) ||
    hasNonEmptyObject(franchiseReview?.items) ||
    hasNonEmptyArray(franchiseReview?.review)
  ) {
    detected.push("localAi");
  }

  // 2. Remote Host & Wake-on-LAN
  const remoteHost = readJsonFile<{ url?: string; enabled?: boolean; savedHosts?: unknown[]; auto?: { enabled?: boolean; order?: unknown[] } }>(
    path.join(dataDir, "remote-host.json"),
  );
  const remoteControl = readJsonFile<{ allowed?: boolean }>(path.join(dataDir, "remote-control.json"));
  if (
    Boolean(remoteHost?.url?.trim()) ||
    Boolean(remoteHost?.enabled) ||
    hasNonEmptyArray(remoteHost?.savedHosts) ||
    Boolean(remoteHost?.auto?.enabled) ||
    Boolean(remoteControl?.allowed)
  ) {
    detected.push("remoteHost");
  }

  // 3. Cloud Sync
  const syncDirs = [dataDir];
  if (dataDir === DEV_DATA_DIR && !syncDirs.includes(REPO_ROOT)) syncDirs.push(REPO_ROOT);
  let hasSyncConfig = Boolean(process.env.LUMEX_SYNC_URL?.trim() && process.env.LUMEX_SYNC_TOKEN?.trim());
  if (!hasSyncConfig) {
    for (const dir of syncDirs) {
      for (const name of [".lumex-sync.json", ".gwatch-sync.json"]) {
        const cfg = readJsonFile<{ url?: string; token?: string }>(path.join(dir, name));
        if (cfg?.url?.trim() && cfg?.token?.trim()) {
          hasSyncConfig = true;
          break;
        }
      }
      if (hasSyncConfig) break;
    }
  }
  if (hasSyncConfig) {
    detected.push("cloudSync");
  }

  // 4. Deep Clean & Track Tools
  const deepCleanQueue = readJsonFile<{ items?: unknown; idleOnly?: boolean }>(path.join(dataDir, "deep-clean-queue.json"));
  const trackReview = readJsonFile<{ items?: unknown; review?: unknown }>(path.join(dataDir, "track-review.json"));
  const dlnaSettings = readJsonFile<{ deepCleanedOnly?: boolean }>(path.join(dataDir, "dlna-settings.json"));
  if (
    hasNonEmptyArray(deepCleanQueue?.items) ||
    hasNonEmptyArray(trackReview?.items) ||
    hasNonEmptyObject(trackReview?.items) ||
    hasNonEmptyArray(trackReview?.review) ||
    Boolean(dlnaSettings?.deepCleanedOnly)
  ) {
    detected.push("deepCleanTools");
  }

  // 5. Public Web Share Gateway
  const webShareSettings = readJsonFile<{
    accessMode?: string;
    customDomain?: string;
    publicUrl?: string;
  }>(path.join(dataDir, "web-share-settings.json"));
  if (
    Boolean(process.env.LUMEX_WEB_SHARE_DOMAIN?.trim()) ||
    Boolean(process.env.LUMEX_GATEWAY_SERVICE_KEY_FILE?.trim()) ||
    webShareSettings?.accessMode === "public" ||
    Boolean(webShareSettings?.customDomain?.trim()) ||
    Boolean(webShareSettings?.publicUrl?.trim())
  ) {
    detected.push("publicGateway");
  }

  // 6. External Local Control
  const localControlFile = path.join(dataDir, "local-control.json");
  if (envTruthy("LUMEX_LOCAL_CONTROL") || fs.existsSync(localControlFile)) {
    detected.push("localControl");
  }

  // 7. Samsung / Tizen TV
  const webShareTrust = readJsonFile<{ devices?: unknown }>(path.join(dataDir, "web-share-trust.json"));
  if (hasNonEmptyArray(webShareTrust?.devices) || hasNonEmptyObject(webShareTrust?.devices)) {
    detected.push("tizenTv");
  }

  // 8. Diagnostics & Tracing
  const videoDebugFile = path.join(dataDir, "mpv-debug-options.txt");
  if (
    envTruthy("LUMEX_TRACE_DRIVE") ||
    envTruthy("LUMEX_TRACE_PLAYBACK") ||
    envTruthy("LUMEX_PROFILE_MAC") ||
    envTruthy("LUMEX_PROFILE_WINDOWS") ||
    fs.existsSync(videoDebugFile)
  ) {
    detected.push("diagnostics");
  }

  return detected;
}

function cloneState(state: LabsState): LabsState {
  return {
    features: { ...state.features },
    migrated: [...state.migrated],
  };
}

function persistState(filePath: string, state: LabsState): void {
  const payload: LabsSettingsFile = {
    version: 1,
    features: { ...state.features },
    ...(state.migrated.length > 0 ? { migrated: [...state.migrated] } : {}),
  };
  writeJsonAtomic(filePath, payload);
}

function loadState(): LabsState {
  const filePath = path.join(getDataDir(), "labs-settings.json");
  if (cachedState && cachedPath === filePath) {
    return cachedState;
  }

  const parsed = readJsonFile<Partial<LabsSettingsFile>>(filePath);
  if (parsed && typeof parsed === "object" && parsed.features && typeof parsed.features === "object") {
    const migrated = Array.isArray(parsed.migrated)
      ? parsed.migrated.filter(isLabsFeatureKey)
      : [];
    cachedState = {
      features: normalizeLabsSettings(parsed.features),
      migrated,
    };
    cachedPath = filePath;
    return cachedState;
  }

  const migrated = detectExistingLabsFeatures(path.dirname(filePath));
  const features: LabsSettings = { ...DEFAULT_LABS_SETTINGS };
  for (const key of migrated) {
    features[key] = true;
  }
  const state: LabsState = { features, migrated };
  cachedState = state;
  cachedPath = filePath;

  // Persist once on migration so turning a migrated feature off later stays off.
  if (migrated.length > 0) {
    try {
      persistState(filePath, state);
    } catch {
      // Best-effort; state still lives in memory for this session.
    }
  }

  return state;
}

export function getLabsState(): LabsState {
  return cloneState(loadState());
}

export function getLabsSettings(): LabsSettings {
  return { ...loadState().features };
}

export function isLabEnabled(key: LabsFeatureKey): boolean {
  return Boolean(loadState().features[key]);
}

export function labDisabledError(key: LabsFeatureKey): string {
  const label = LABS_FEATURE_LABELS[key] || key;
  return `${label} is disabled. Enable it in Settings → Labs.`;
}

function notifyListeners(next: LabsSettings, prev: LabsSettings, changed: LabsFeatureKey[]): void {
  if (changed.length === 0) return;
  for (const listener of [...listeners]) {
    try {
      listener({ ...next }, { ...prev }, [...changed]);
    } catch {
      // Never let one subscriber break state updates.
    }
  }
}

export function updateLabsSettings(patch: Partial<LabsSettings>): LabsState {
  const current = loadState();
  const prev: LabsSettings = { ...current.features };
  const next: LabsSettings = { ...current.features };
  const changed: LabsFeatureKey[] = [];

  if (patch && typeof patch === "object") {
    for (const key of LABS_FEATURE_KEYS) {
      if (typeof patch[key] === "boolean" && patch[key] !== prev[key]) {
        next[key] = patch[key] as boolean;
        changed.push(key);
      }
    }
  }

  const nextState: LabsState = {
    features: next,
    migrated: [...current.migrated],
  };
  const filePath = path.join(getDataDir(), "labs-settings.json");
  cachedState = nextState;
  cachedPath = filePath;
  persistState(filePath, nextState);
  notifyListeners(next, prev, changed);
  return cloneState(nextState);
}

export function setAllLabsEnabled(enabled: boolean): LabsState {
  const patch: Partial<LabsSettings> = {};
  for (const key of LABS_FEATURE_KEYS) {
    patch[key] = Boolean(enabled);
  }
  return updateLabsSettings(patch);
}

export function onLabsChanged(listener: LabsChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test-only helper to clear the in-memory cache when swapping data directories or files. */
export function resetLabsCacheForTests(): void {
  cachedState = null;
  cachedPath = null;
}
