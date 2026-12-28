import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JobStats, TransferJob } from "../shared/types";
import { getDataDir } from "./config";
import { writeAtomic } from "./sync-engine";

const ACTIVE_HEARTBEAT_MS = 2_000;
const REMOTE_ACTIVE_POLL_MS = 2_500;
const IDLE_POLL_MS = 10_000;
const ERROR_BACKOFF_MS = 15_000;
const UNSUPPORTED_BACKOFF_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 5_000;
const CLIENT_ACTIVE_TTL_MS = 45_000;
const CLIENT_TERMINAL_TTL_MS = 120_000;
const TERMINAL_HEARTBEAT_WINDOW_MS = 90_000;
const CHANGE_DEBOUNCE_MS = 150;

const VALID_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VALID_KINDS = new Set(["copyurl", "copy", "move", "import-cloud", "download", "clean", "subtitles"]);
const VALID_STATUSES = new Set<TransferJob["status"]>(["queued", "running", "paused", "done", "error", "cancelled"]);
const ACTIVE_STATUSES = new Set<TransferJob["status"]>(["queued", "running", "paused"]);

export interface SyncedTransferJobPayload {
  id: string;
  kind: "copyurl" | "copy" | "move" | "import-cloud" | "download" | "clean" | "subtitles";
  filename: string;
  dest?: string;
  status: TransferJob["status"];
  log?: string;
  startedAt?: number;
  sourceBytes?: number;
  savedBytes?: number;
  queueId?: string;
  stats?: JobStats;
  conversion?: { fraction: number; eta: number | null; updatedAt: number };
}

export interface RemoteTransferEntry {
  deviceId: string;
  deviceName: string;
  updatedAt: number;
  receivedAt: number;
  job: SyncedTransferJobPayload;
}

export interface TransferSyncSource {
  getLocalJobs: () => Promise<Record<string, TransferJob>>;
  onRemoteChanged?: () => void;
}

export interface TransferSyncConfig {
  url: string;
  token: string;
  deviceId?: string;
  deviceName?: string;
  deviceIdFile?: string;
  getLocalJobs?: () => Promise<Record<string, TransferJob>>;
  onRemoteChanged?: () => void;
  request?: typeof fetch;
  now?: () => number;
  activeHeartbeatMs?: number;
  remoteActivePollMs?: number;
  idlePollMs?: number;
}

let config: TransferSyncConfig | null = null;
let defaultSource: TransferSyncSource | null = null;
let deviceId = "";
let deviceName = "";
let timer: NodeJS.Timeout | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
let inFlight: Promise<void> | null = null;
let pendingImmediate = false;
let hadPublishedJobs = false;
let serverUnsupportedUntil = 0;
let lastRemoteSignature = "";
const terminalSeenAt = new Map<string, number>();
const remoteEntries = new Map<string, RemoteTransferEntry>();
const dismissedRemote = new Map<string, TransferJob["status"]>();

function nowMs(): number {
  return config?.now ? config.now() : Date.now();
}

function resolveDeviceId(customId?: string, filePath?: string): string {
  if (customId && VALID_ID_RE.test(customId)) return customId;
  const target = filePath || path.join(getDataDir(), "transfer-device-id.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as { id?: unknown };
    if (typeof parsed?.id === "string" && VALID_ID_RE.test(parsed.id)) {
      return parsed.id;
    }
  } catch {
    // Generate a new stable device ID on first launch.
  }
  const generated = crypto.randomBytes(12).toString("hex");
  try {
    writeAtomic(target, { id: generated });
  } catch {
    // Best effort; keep the generated ID in memory for this session.
  }
  return generated;
}

function resolveDeviceName(customName?: string): string {
  const raw = typeof customName === "string" && customName.trim()
    ? customName.trim()
    : os.hostname().replace(/\.local$/i, "").trim();
  return (raw || "Desktop").slice(0, 80);
}

function sanitizeFilename(raw: string | undefined): string {
  const value = String(raw || "").replace(/[\r\n\0]/g, "").trim();
  if (!value) return "";
  const base = value.split(/[\\/]/).pop() || "";
  return base.slice(0, 300);
}

function sanitizeDest(kind: string, rawDest: string | undefined): string | undefined {
  // Download destinations are local filesystem paths and must never leave the device.
  if (kind === "download" || typeof rawDest !== "string") return undefined;
  const clean = rawDest.replace(/[\r\n\0]/g, "").trim();
  if (!clean) return undefined;
  // Never leak local Unix/Windows paths.
  if (clean.startsWith("/") || /^[A-Za-z]:[\\/]/.test(clean) || clean.startsWith("\\\\")) return undefined;
  return clean.slice(0, 300);
}

function sanitizeLog(rawLog: string | undefined): string {
  if (typeof rawLog !== "string") return "";
  const lastLine = rawLog.trim().split(/\r?\n/).pop()?.trim() || "";
  // Redact any embedded URLs (which may contain signed query tokens).
  return lastLine.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 400);
}

function finiteNonNeg(value: unknown, max = 1e15): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined;
}

function sanitizeStats(raw: JobStats | undefined): JobStats | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const bytes = finiteNonNeg(raw.bytes);
  const speed = finiteNonNeg(raw.speed, 1e13);
  const totalBytes = raw.totalBytes === null ? null : finiteNonNeg(raw.totalBytes) ?? null;
  const percentage = raw.percentage === null ? null
    : typeof raw.percentage === "number" && Number.isFinite(raw.percentage)
      ? Math.min(100, Math.max(0, raw.percentage))
      : null;
  const eta = raw.eta === null ? null : finiteNonNeg(raw.eta, 1e9) ?? null;
  const elapsed = raw.elapsed === null || raw.elapsed === undefined ? undefined : finiteNonNeg(raw.elapsed, 1e9);
  const name = raw.name ? sanitizeFilename(raw.name) : null;
  return {
    bytes: Math.floor(bytes ?? 0),
    totalBytes: totalBytes === null ? null : Math.floor(totalBytes),
    percentage,
    speed: speed ?? 0,
    eta,
    ...(typeof raw.etaEstimated === "boolean" ? { etaEstimated: raw.etaEstimated } : {}),
    ...(elapsed !== undefined ? { elapsed } : {}),
    ...(typeof raw.exact === "boolean" ? { exact: raw.exact } : {}),
    name,
  };
}

function sanitizeConversion(raw: TransferJob["conversion"]): SyncedTransferJobPayload["conversion"] | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (typeof raw.fraction !== "number" || !Number.isFinite(raw.fraction)) return undefined;
  const updatedAt = finiteNonNeg(raw.updatedAt);
  if (updatedAt === undefined) return undefined;
  const eta = raw.eta === null ? null : finiteNonNeg(raw.eta, 1e9) ?? null;
  return {
    fraction: Math.min(1, Math.max(0, raw.fraction)),
    eta,
    updatedAt,
  };
}

export function sanitizeJobForSync(job: TransferJob): SyncedTransferJobPayload | null {
  if (!job || job.remote || job.external) return null;
  if (typeof job.id !== "string" || !VALID_ID_RE.test(job.id)) return null;
  if (!VALID_STATUSES.has(job.status)) return null;

  const rawKind = job.kind === "upload" ? "copy" : (job.kind || "copyurl");
  const kind = (VALID_KINDS.has(rawKind) ? rawKind : "copyurl") as SyncedTransferJobPayload["kind"];
  const filename = sanitizeFilename(job.filename || (job.localPath ? path.basename(job.localPath) : ""));
  const dest = sanitizeDest(kind, job.dest);
  const log = sanitizeLog(job.log);
  const startedAt = finiteNonNeg(job.startedAt);
  const sourceBytes = finiteNonNeg(job.sourceBytes);
  const savedBytes = finiteNonNeg(job.savedBytes);
  const stats = sanitizeStats(job.stats);
  const conversion = sanitizeConversion(job.conversion);
  const queueId = typeof job.queueId === "string" && VALID_ID_RE.test(job.queueId) ? job.queueId : undefined;

  return {
    id: job.id,
    kind,
    filename,
    ...(dest ? { dest } : {}),
    status: job.status,
    ...(log ? { log } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(sourceBytes !== undefined ? { sourceBytes: Math.floor(sourceBytes) } : {}),
    ...(savedBytes !== undefined ? { savedBytes: Math.floor(savedBytes) } : {}),
    ...(queueId ? { queueId } : {}),
    ...(stats ? { stats } : {}),
    ...(conversion ? { conversion } : {}),
  };
}

function remoteKey(remoteDeviceId: string, jobId: string): string {
  return `remote:${remoteDeviceId}:${jobId}`;
}

function isRemoteEntryExpired(entry: RemoteTransferEntry, now: number): boolean {
  const ttl = ACTIVE_STATUSES.has(entry.job.status) ? CLIENT_ACTIVE_TTL_MS : CLIENT_TERMINAL_TTL_MS;
  return now - entry.receivedAt > ttl;
}

function applyServerTransfers(rawList: unknown, now: number): boolean {
  const next = new Map<string, RemoteTransferEntry>();
  if (Array.isArray(rawList)) {
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const remoteDeviceId = typeof rec.deviceId === "string" ? rec.deviceId.trim() : "";
      if (!remoteDeviceId || !VALID_ID_RE.test(remoteDeviceId) || remoteDeviceId === deviceId) continue;
      const rawJob = rec.job as Record<string, unknown> | undefined;
      if (!rawJob || typeof rawJob !== "object") continue;
      const job = sanitizeJobForSync(rawJob as unknown as TransferJob);
      if (!job) continue;
      const key = remoteKey(remoteDeviceId, job.id);
      const updatedAt = finiteNonNeg(rec.updatedAt) ?? now;
      const name = typeof rec.deviceName === "string" && rec.deviceName.trim()
        ? rec.deviceName.trim().slice(0, 80)
        : "Another device";
      next.set(key, {
        deviceId: remoteDeviceId,
        deviceName: name,
        updatedAt,
        receivedAt: now,
        job,
      });
    }
  }

  // Clear stale dismissals once a job disappears or changes status.
  for (const [key, dismissedStatus] of dismissedRemote) {
    const current = next.get(key);
    if (!current || current.job.status !== dismissedStatus) {
      dismissedRemote.delete(key);
    }
  }

  remoteEntries.clear();
  for (const [key, entry] of next) {
    remoteEntries.set(key, entry);
  }

  const signature = JSON.stringify(
    Array.from(remoteEntries.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, v.deviceName, v.job]),
  );
  if (signature === lastRemoteSignature) return false;
  lastRemoteSignature = signature;
  return true;
}

function pruneExpiredRemoteEntries(now: number): void {
  for (const [key, entry] of remoteEntries) {
    if (isRemoteEntryExpired(entry, now)) {
      remoteEntries.delete(key);
      dismissedRemote.delete(key);
    }
  }
}

export function getRemoteSyncedJobs(now = nowMs()): Record<string, TransferJob> {
  pruneExpiredRemoteEntries(now);
  const out: Record<string, TransferJob> = {};
  for (const [key, entry] of remoteEntries) {
    if (dismissedRemote.get(key) === entry.job.status) continue;
    out[key] = {
      id: key,
      url: "",
      filename: entry.job.filename,
      ...(entry.job.dest ? { dest: entry.job.dest } : {}),
      kind: entry.job.kind,
      status: entry.job.status,
      canPause: false,
      log: entry.job.log || "",
      ...(entry.job.startedAt !== undefined ? { startedAt: entry.job.startedAt } : {}),
      ...(entry.job.sourceBytes !== undefined ? { sourceBytes: entry.job.sourceBytes } : {}),
      ...(entry.job.savedBytes !== undefined ? { savedBytes: entry.job.savedBytes } : {}),
      ...(entry.job.stats ? { stats: { ...entry.job.stats } } : {}),
      ...(entry.job.conversion ? { conversion: { ...entry.job.conversion } } : {}),
      ...(entry.job.queueId ? { queueId: entry.job.queueId } : {}),
      remote: true,
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      updatedAt: entry.updatedAt,
    };
  }
  return out;
}

export function registerTransferSyncSource(source: TransferSyncSource | null): void {
  defaultSource = source;
  if (config && source) {
    notifyLocalTransfersChanged();
  }
}

function getActiveSource(current: TransferSyncConfig): TransferSyncSource {
  return {
    getLocalJobs: current.getLocalJobs || defaultSource?.getLocalJobs || (async () => ({})),
    onRemoteChanged: current.onRemoteChanged || defaultSource?.onRemoteChanged,
  };
}

export function dismissRemoteSyncedJob(remoteJobId: string): boolean {
  const entry = remoteEntries.get(remoteJobId);
  if (!entry) return false;
  if (ACTIVE_STATUSES.has(entry.job.status)) return false;
  dismissedRemote.set(remoteJobId, entry.job.status);
  lastRemoteSignature = "";
  if (config) getActiveSource(config).onRemoteChanged?.();
  return true;
}

function hasActiveRemoteJobs(now: number): boolean {
  pruneExpiredRemoteEntries(now);
  for (const entry of remoteEntries.values()) {
    if (ACTIVE_STATUSES.has(entry.job.status)) return true;
  }
  return false;
}

function selectLocalJobsToPublish(localJobs: Record<string, TransferJob>, now: number): {
  jobs: SyncedTransferJobPayload[];
  hasActiveLocal: boolean;
} {
  const sanitized: SyncedTransferJobPayload[] = [];
  const presentIds = new Set<string>();
  let hasActiveLocal = false;

  for (const raw of Object.values(localJobs)) {
    const job = sanitizeJobForSync(raw);
    if (!job) continue;
    presentIds.add(job.id);
    if (ACTIVE_STATUSES.has(job.status)) {
      hasActiveLocal = true;
      terminalSeenAt.delete(job.id);
      sanitized.push(job);
      continue;
    }
    let finishedAt = terminalSeenAt.get(job.id);
    if (finishedAt === undefined) {
      finishedAt = now;
      terminalSeenAt.set(job.id, finishedAt);
    }
    if (now - finishedAt <= TERMINAL_HEARTBEAT_WINDOW_MS) {
      sanitized.push(job);
    }
  }

  for (const id of terminalSeenAt.keys()) {
    if (!presentIds.has(id)) terminalSeenAt.delete(id);
  }

  return { jobs: sanitized.slice(0, 50), hasActiveLocal };
}

function clearTimers(): void {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function scheduleNext(delayMs: number): void {
  if (!config) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void syncTransferStateNow();
  }, Math.max(0, delayMs));
  timer.unref();
}

export async function syncTransferStateNow(): Promise<void> {
  const current = config;
  if (!current) return;
  if (inFlight) {
    pendingImmediate = true;
    return inFlight;
  }

  const now = nowMs();
  if (now < serverUnsupportedUntil) {
    scheduleNext(serverUnsupportedUntil - now);
    return;
  }

  const run = (async () => {
    const fetchImpl = current.request || fetch;
    let nextDelay = current.idlePollMs ?? IDLE_POLL_MS;
    try {
      const source = getActiveSource(current);
      const localJobs = await source.getLocalJobs();
      const { jobs, hasActiveLocal } = selectLocalJobsToPublish(localJobs, nowMs());
      const shouldHeartbeat = jobs.length > 0 || hadPublishedJobs;

      const response = shouldHeartbeat
        ? await fetchImpl(`${current.url}/api/transfers/heartbeat`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${current.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ deviceId, deviceName, jobs }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          })
        : await fetchImpl(`${current.url}/api/transfers?excludeDevice=${encodeURIComponent(deviceId)}`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${current.token}`,
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });

      if (response.status === 404 || response.status === 405) {
        serverUnsupportedUntil = nowMs() + UNSUPPORTED_BACKOFF_MS;
        nextDelay = UNSUPPORTED_BACKOFF_MS;
        return;
      }
      if (!response.ok) {
        nextDelay = ERROR_BACKOFF_MS;
        return;
      }

      if (shouldHeartbeat) {
        hadPublishedJobs = jobs.length > 0;
      }

      const data = await response.json() as { transfers?: unknown };
      const changed = applyServerTransfers(data?.transfers, nowMs());
      if (changed) {
        source.onRemoteChanged?.();
      }

      if (hasActiveLocal) {
        nextDelay = current.activeHeartbeatMs ?? ACTIVE_HEARTBEAT_MS;
      } else if (hasActiveRemoteJobs(nowMs())) {
        nextDelay = current.remoteActivePollMs ?? REMOTE_ACTIVE_POLL_MS;
      } else {
        nextDelay = current.idlePollMs ?? IDLE_POLL_MS;
      }
    } catch {
      nextDelay = ERROR_BACKOFF_MS;
    } finally {
      inFlight = null;
      if (config === current) {
        if (pendingImmediate) {
          pendingImmediate = false;
          scheduleNext(0);
        } else {
          scheduleNext(nextDelay);
        }
      }
    }
  })();

  inFlight = run;
  return run;
}

export function notifyLocalTransfersChanged(): void {
  if (!config) return;
  if (debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void syncTransferStateNow();
  }, CHANGE_DEBOUNCE_MS);
  debounceTimer.unref();
}

export function refreshTransferSyncOnFocus(): void {
  if (!config || inFlight) return;
  void syncTransferStateNow();
}

export function startTransferSync(nextConfig: TransferSyncConfig): void {
  stopTransferSync();
  config = nextConfig;
  deviceId = resolveDeviceId(nextConfig.deviceId, nextConfig.deviceIdFile);
  deviceName = resolveDeviceName(nextConfig.deviceName);
  hadPublishedJobs = false;
  serverUnsupportedUntil = 0;
  lastRemoteSignature = "";
  terminalSeenAt.clear();
  remoteEntries.clear();
  dismissedRemote.clear();
  scheduleNext(0);
}

export function stopTransferSync(): void {
  clearTimers();
  config = null;
  inFlight = null;
  pendingImmediate = false;
  hadPublishedJobs = false;
  serverUnsupportedUntil = 0;
  lastRemoteSignature = "";
  terminalSeenAt.clear();
  remoteEntries.clear();
  dismissedRemote.clear();
}

export function getTransferSyncDeviceInfo(): { deviceId: string; deviceName: string } {
  return { deviceId, deviceName };
}
