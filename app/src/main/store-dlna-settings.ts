// TV Sharing (DLNA) settings: sanitizing, persistence and updates.
import * as fs from "fs";
import { normalizeMac } from "./lan-mac";
import { DlnaAllowedDevice, DlnaBlockedDevice, DlnaSettings } from "../shared/types";
import { getDlnaSettingsPath, utcNowIso } from "./config";
import { readJsonFile, writeJsonAtomic } from "./json-file";

const DEFAULT_DLNA_SETTINGS: DlnaSettings = {
  name: "Lumex",
  requireApproval: true,
  cleanedOnly: false,
  deepCleanedOnly: false,
  selectedOnly: false,
  selectedPaths: [],
  idleTimeoutMinutes: 30,
  maxBitrateMbps: 0,
  startAtSeconds: 0,
  resumeFromProgress: false,
  burnImageSubtitles: true,
  allowedIps: [],
  blockedIps: [],
};

let dlnaSettings: DlnaSettings = {
  ...DEFAULT_DLNA_SETTINGS,
  allowedIps: [],
  blockedIps: [],
};
let dlnaSettingsLoaded = false;

function isValidLanIpString(ip: unknown): ip is string {
  if (typeof ip !== "string") return false;
  const trimmed = ip.trim();
  const parts = trimmed.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  return false;
}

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

function sanitizeAllowedDevices(raw: unknown): DlnaAllowedDevice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DlnaAllowedDevice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!isValidLanIpString(rec.ip)) continue;
    const ip = rec.ip.trim();
    if (seen.has(ip)) continue;
    seen.add(ip);
    const entry: DlnaAllowedDevice = {
      ip,
      addedAt: typeof rec.addedAt === "string" && rec.addedAt ? rec.addedAt : utcNowIso(),
    };
    const mac = normalizeMac(rec.mac);
    if (mac) entry.mac = mac;
    if (typeof rec.label === "string" && rec.label.trim()) {
      entry.label = rec.label.trim().slice(0, 64);
    }
    if (typeof rec.userAgent === "string" && rec.userAgent.trim()) {
      entry.userAgent = rec.userAgent.trim().slice(0, 200);
    }
    out.push(entry);
  }
  return out;
}

function sanitizeBlockedDevices(raw: unknown): DlnaBlockedDevice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DlnaBlockedDevice[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (!isValidLanIpString(rec.ip)) continue;
    const ip = rec.ip.trim();
    if (seen.has(ip)) continue;
    seen.add(ip);
    const entry: DlnaBlockedDevice = {
      ip,
      blockedAt: typeof rec.blockedAt === "string" && rec.blockedAt ? rec.blockedAt : utcNowIso(),
    };
    const mac = normalizeMac(rec.mac);
    if (mac) entry.mac = mac;
    if (typeof rec.label === "string" && rec.label.trim()) {
      entry.label = rec.label.trim().slice(0, 64);
    }
    if (typeof rec.userAgent === "string" && rec.userAgent.trim()) {
      entry.userAgent = rec.userAgent.trim().slice(0, 200);
    }
    out.push(entry);
  }
  return out;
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
  const raw = readJsonFile<Record<string, unknown>>(getDlnaSettingsPath());
  dlnaSettingsLoaded = true;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    dlnaSettings = {
      ...DEFAULT_DLNA_SETTINGS,
      allowedIps: [],
      blockedIps: [],
    };
    return;
  }
  dlnaSettings = {
    name: sanitizeDlnaName(raw.name),
    requireApproval: typeof raw.requireApproval === "boolean" ? raw.requireApproval : DEFAULT_DLNA_SETTINGS.requireApproval,
    cleanedOnly: typeof raw.cleanedOnly === "boolean" ? raw.cleanedOnly : DEFAULT_DLNA_SETTINGS.cleanedOnly,
    deepCleanedOnly: typeof raw.deepCleanedOnly === "boolean" ? raw.deepCleanedOnly : DEFAULT_DLNA_SETTINGS.deepCleanedOnly,
    selectedOnly: typeof raw.selectedOnly === "boolean" ? raw.selectedOnly : DEFAULT_DLNA_SETTINGS.selectedOnly,
    selectedPaths: sanitizeSelectedPaths(raw.selectedPaths),
    idleTimeoutMinutes: sanitizeIdleTimeoutMinutes(raw.idleTimeoutMinutes),
    maxBitrateMbps: sanitizeMaxBitrateMbps(raw.maxBitrateMbps),
    maxResolution: sanitizeDlnaMaxResolution(raw.maxResolution),
    startAtSeconds: sanitizeStartAtSeconds(raw.startAtSeconds),
    resumeFromProgress: typeof raw.resumeFromProgress === "boolean" ? raw.resumeFromProgress : DEFAULT_DLNA_SETTINGS.resumeFromProgress,
    burnImageSubtitles: typeof raw.burnImageSubtitles === "boolean" ? raw.burnImageSubtitles : DEFAULT_DLNA_SETTINGS.burnImageSubtitles,
    allowedIps: sanitizeAllowedDevices(raw.allowedIps),
    blockedIps: sanitizeBlockedDevices(raw.blockedIps),
  };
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
  if (patch && typeof patch === "object") {
    if ("name" in patch && patch.name !== undefined) {
      dlnaSettings.name = sanitizeDlnaName(patch.name);
    }
    if ("requireApproval" in patch && typeof patch.requireApproval === "boolean") {
      dlnaSettings.requireApproval = patch.requireApproval;
    }
    if ("deepCleanedOnly" in patch && typeof patch.deepCleanedOnly === "boolean") {
      dlnaSettings.deepCleanedOnly = patch.deepCleanedOnly;
    }
    if ("cleanedOnly" in patch && typeof patch.cleanedOnly === "boolean") {
      dlnaSettings.cleanedOnly = patch.cleanedOnly;
    }
    if ("selectedOnly" in patch && typeof patch.selectedOnly === "boolean") {
      dlnaSettings.selectedOnly = patch.selectedOnly;
    }
    if ("selectedPaths" in patch && patch.selectedPaths !== undefined) {
      dlnaSettings.selectedPaths = sanitizeSelectedPaths(patch.selectedPaths);
    }
    if ("idleTimeoutMinutes" in patch && patch.idleTimeoutMinutes !== undefined) {
      dlnaSettings.idleTimeoutMinutes = sanitizeIdleTimeoutMinutes(patch.idleTimeoutMinutes);
    }
    if ("maxResolution" in patch && patch.maxResolution !== undefined) {
      dlnaSettings.maxResolution = sanitizeDlnaMaxResolution(patch.maxResolution);
    }
    if ("maxBitrateMbps" in patch && patch.maxBitrateMbps !== undefined) {
      dlnaSettings.maxBitrateMbps = sanitizeMaxBitrateMbps(patch.maxBitrateMbps);
    }
    if ("startAtSeconds" in patch && patch.startAtSeconds !== undefined) {
      dlnaSettings.startAtSeconds = sanitizeStartAtSeconds(patch.startAtSeconds);
    }
    if ("resumeFromProgress" in patch && typeof patch.resumeFromProgress === "boolean") {
      dlnaSettings.resumeFromProgress = patch.resumeFromProgress;
    }
    if ("burnImageSubtitles" in patch && typeof patch.burnImageSubtitles === "boolean") {
      dlnaSettings.burnImageSubtitles = patch.burnImageSubtitles;
    }
    if ("allowedIps" in patch && patch.allowedIps !== undefined) {
      dlnaSettings.allowedIps = sanitizeAllowedDevices(patch.allowedIps);
    }
    if ("blockedIps" in patch && patch.blockedIps !== undefined) {
      dlnaSettings.blockedIps = sanitizeBlockedDevices(patch.blockedIps);
    }
  }
  saveDlnaSettings();
  return getDlnaSettings();
}
