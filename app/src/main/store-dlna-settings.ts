// TV Sharing (DLNA) settings: sanitizing, persistence and updates.
import * as fs from "fs";
import { normalizeMac } from "./lan-mac";
import { isRfc1918Ipv4, parseIpv4Octets } from "./lan-network";
import { DlnaAllowedDevice, DlnaBlockedDevice, DlnaSettings } from "../shared/types";
import { getDlnaSettingsPath, utcNowIso } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";

const DEFAULT_DLNA_SETTINGS: DlnaSettings = {
  name: "Lumex",
  requireApproval: true,
  cleanedOnly: false,
  selectedOnly: false,
  selectedPaths: [],
  idleTimeoutMinutes: 30,
  maxBitrateMbps: 0,
  maxResolution: 0,
  startAtSeconds: 0,
  resumeFromProgress: false,
  burnImageSubtitles: true,
  allowedIps: [],
  blockedIps: [],
};

let dlnaSettings: DlnaSettings = { ...DEFAULT_DLNA_SETTINGS };
let dlnaSettingsLoaded = false;

function sanitizeDlnaName(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_DLNA_SETTINGS.name;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(trimmed)) {
    return DEFAULT_DLNA_SETTINGS.name;
  }
  return trimmed;
}

function sanitizeIdleTimeoutMinutes(raw: unknown): number {
  const n = typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return DEFAULT_DLNA_SETTINGS.idleTimeoutMinutes;
  if (n <= 0) return 0;
  return Math.max(5, Math.min(240, n));
}

function sanitizeDlnaMaxResolution(raw: unknown): 0 | 720 | 1080 {
  return raw === 720 || raw === 1080 ? raw : 0;
}

function sanitizeMaxBitrateMbps(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_DLNA_SETTINGS.maxBitrateMbps ?? 0;
  const n = typeof raw === "number" ? Math.trunc(raw) : Number.parseInt(String(raw ?? ""), 10);
  if (!Number.isFinite(n)) return DEFAULT_DLNA_SETTINGS.maxBitrateMbps ?? 0;
  if (n <= 0) return 0;
  return Math.max(8, Math.min(200, n));
}

function sanitizeStartAtSeconds(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(86_400, Math.round(n * 1000) / 1000);
}

function sanitizeSelectedPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!clean || clean.includes("\0")) continue;
    const segs = clean.split("/");
    if (segs.some((s) => !s || s === "." || s === ".." || s.startsWith("."))) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** The shared part of allowed and blocked devices: one entry per LAN address. `build` adds its own date. */
function sanitizeDevices<T>(raw: unknown, build: (device: Omit<DlnaAllowedDevice, "addedAt">, rec: Record<string, unknown>) => T): T[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const ip = typeof rec.ip === "string" ? parseIpv4Octets(rec.ip)?.join(".") : undefined;
    if (!ip || !isRfc1918Ipv4(ip) || seen.has(ip)) continue;
    seen.add(ip);
    const mac = normalizeMac(rec.mac);
    const label = typeof rec.label === "string" ? rec.label.trim().slice(0, 64) : "";
    const userAgent = typeof rec.userAgent === "string" ? rec.userAgent.trim().slice(0, 200) : "";
    out.push(build({ ip, ...(mac ? { mac } : {}), ...(label ? { label } : {}), ...(userAgent ? { userAgent } : {}) }, rec));
  }
  return out;
}

const savedTime = (value: unknown): string => typeof value === "string" && value ? value : utcNowIso();

function sanitizeAllowedDevices(raw: unknown): DlnaAllowedDevice[] {
  return sanitizeDevices(raw, (device, rec) => ({ ...device, addedAt: savedTime(rec.addedAt) }));
}

function sanitizeBlockedDevices(raw: unknown): DlnaBlockedDevice[] {
  return sanitizeDevices(raw, (device, rec) => ({ ...device, blockedAt: savedTime(rec.blockedAt) }));
}

const BOOLEAN_KEYS = [
  "requireApproval", "cleanedOnly", "selectedOnly", "resumeFromProgress", "burnImageSubtitles",
] as const;

/** `base` with every setting present in `raw` cleaned and applied; the rest stays as it was. */
function withDlnaSettings(base: DlnaSettings, raw: unknown): DlnaSettings {
  const next = { ...base };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return next;
  const values = raw as Record<string, unknown>;
  for (const key of BOOLEAN_KEYS) {
    const value = values[key];
    if (typeof value === "boolean") next[key] = value;
  }
  // The removed "Only Deep Cleaned" filter: dropping it would quietly share every movie.
  if (values.deepCleanedOnly === true) next.cleanedOnly = true;
  if (values.name !== undefined) next.name = sanitizeDlnaName(values.name);
  if (values.selectedPaths !== undefined) next.selectedPaths = sanitizeSelectedPaths(values.selectedPaths);
  if (values.idleTimeoutMinutes !== undefined) next.idleTimeoutMinutes = sanitizeIdleTimeoutMinutes(values.idleTimeoutMinutes);
  if (values.maxResolution !== undefined) next.maxResolution = sanitizeDlnaMaxResolution(values.maxResolution);
  if (values.maxBitrateMbps !== undefined) next.maxBitrateMbps = sanitizeMaxBitrateMbps(values.maxBitrateMbps);
  if (values.startAtSeconds !== undefined) next.startAtSeconds = sanitizeStartAtSeconds(values.startAtSeconds);
  if (values.allowedIps !== undefined) next.allowedIps = sanitizeAllowedDevices(values.allowedIps);
  if (values.blockedIps !== undefined) next.blockedIps = sanitizeBlockedDevices(values.blockedIps);
  return next;
}

function saveDlnaSettings(): void {
  const filePath = getDlnaSettingsPath();
  writeJsonAtomic(filePath, dlnaSettings);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort permission hardening
    }
  }
}

export function loadDlnaSettings(): void {
  dlnaSettings = withDlnaSettings(DEFAULT_DLNA_SETTINGS, readJsonFile<unknown>(getDlnaSettingsPath()));
  dlnaSettingsLoaded = true;
}

export function getDlnaSettings(): DlnaSettings {
  if (!dlnaSettingsLoaded) loadDlnaSettings();
  return {
    ...dlnaSettings,
    selectedPaths: [...(dlnaSettings.selectedPaths ?? [])],
    allowedIps: dlnaSettings.allowedIps.map((d) => ({ ...d })),
    blockedIps: dlnaSettings.blockedIps.map((d) => ({ ...d })),
  };
}

export function updateDlnaSettings(patch: Partial<DlnaSettings>): DlnaSettings {
  if (!dlnaSettingsLoaded) loadDlnaSettings();
  dlnaSettings = withDlnaSettings(dlnaSettings, patch);
  saveDlnaSettings();
  return getDlnaSettings();
}
