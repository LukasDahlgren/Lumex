// The saved performance settings of this computer. They live in their own file, which nothing syncs.
import * as path from "node:path";
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  parsePerformancePatch,
  type ConversionMode,
  type PerformanceSettings,
} from "../shared/performance-settings";
import { getDataDir } from "./config";
import { readJsonFile, writeJsonAtomicOrThrow } from "./json-file";

const settingsFile = () => path.join(getDataDir(), "performance-settings.json");
let cached: { file: string; settings: PerformanceSettings } | null = null;

function readFromDisk(): PerformanceSettings {
  return { ...DEFAULT_PERFORMANCE_SETTINGS, ...parsePerformancePatch(readJsonFile<unknown>(settingsFile())).patch };
}

export function getPerformanceSettings(): Readonly<PerformanceSettings> {
  const file = settingsFile();
  if (cached?.file !== file) cached = { file, settings: readFromDisk() };
  return cached.settings;
}

/** Throws on a value that is no setting, and when the file cannot be written. Numbers are moved into range. */
export function savePerformanceSettings(raw: unknown): PerformanceSettings {
  const { patch, invalid } = parsePerformancePatch(raw);
  if (invalid.length || !Object.keys(patch).length) throw new Error(`Invalid performance setting${invalid.length ? `: ${invalid.join(", ")}` : ""}`);
  const file = settingsFile();
  const settings = { ...getPerformanceSettings(), ...patch };
  // Keep fields a newer version may have added.
  const stored = readJsonFile<unknown>(file);
  writeJsonAtomicOrThrow(file, { ...(stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}), ...settings });
  cached = { file, settings };
  return settings;
}

/** Sharing converts on the CPU only. */
export function isCpuOnlyConversion(): boolean {
  return getPerformanceSettings().conversionMode === "cpu";
}

/** Always from disk: downloads run in the job worker, which does not hear about changes. */
export function readConversionMode(): ConversionMode {
  return readFromDisk().conversionMode;
}
