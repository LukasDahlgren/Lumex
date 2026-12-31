import fs from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { diagnosticLog } from "./diagnostic-log";
import type { StreamErrorReason } from "./stream-errors";
import { writeAtomic } from "./sync-engine";

interface StreamFailure {
  path: string;
  status: number;
  reason: StreamErrorReason | "backend-unavailable" | "backend-connection";
  backend: "direct" | "vfs";
  method: string;
  range: string;
}

interface PlaybackDiagnostic extends StreamFailure {
  id: string;
  occurredAt: string;
  device: string;
  version: string;
}

let version = "";
let connection: { url: string; token: string; filename: string } | undefined;
let pending: PlaybackDiagnostic[] = [];
let timer: NodeJS.Timeout | undefined;
let uploading = false;

export function setPlaybackDiagnosticVersion(appVersion: string): void {
  version = appVersion;
}

export function startPlaybackDiagnosticUpload(config: NonNullable<typeof connection>): void {
  connection = config;
  try {
    const saved: PlaybackDiagnostic[] = JSON.parse(fs.readFileSync(config.filename, "utf8"));
    if (Array.isArray(saved)) pending = saved.slice(-200);
  } catch { /* The local log remains available. */ }
  scheduleUpload(0);
}

export function stopPlaybackDiagnosticUpload(): void {
  connection = undefined;
  pending = []; // Saved in the connection's own file.
  if (timer) clearTimeout(timer);
  timer = undefined;
}

function persist(): void {
  if (!connection) return;
  try { writeAtomic(connection.filename, pending); } catch { /* Best effort. */ }
}

export function recordStreamFailure(failure: StreamFailure): void {
  const entry: PlaybackDiagnostic = {
    ...failure,
    path: failure.path.slice(0, 2048),
    range: /^bytes=(?:\d{0,20}-\d{0,20})$/.test(failure.range) ? failure.range : "",
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
    device: os.hostname().slice(0, 255),
    version,
  };
  diagnosticLog("playback-errors", JSON.stringify(entry));
  if (!connection) return;
  pending = [...pending, entry].slice(-200);
  persist();
  scheduleUpload(0);
}

function scheduleUpload(delay: number): void {
  if (!connection || !pending.length || timer || uploading) return;
  timer = setTimeout(() => {
    timer = undefined;
    void upload();
  }, delay).unref();
}

async function upload(): Promise<void> {
  if (!connection) return;
  const active = connection;
  const { url, token } = active;
  const batch = pending.slice(0, 25);
  let delay = 30_000;
  uploading = true;
  try {
    const response = await fetch(`${url}/api/diagnostics/playback`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    await response.body?.cancel();
    if (response.status === 204 && connection === active) {
      const sent = new Set(batch.map(entry => entry.id));
      pending = pending.filter(entry => !sent.has(entry.id));
      persist();
      delay = 0;
    }
  } catch { /* Retry independently of library sync and playback. */ }
  finally {
    uploading = false;
    scheduleUpload(delay);
  }
}
