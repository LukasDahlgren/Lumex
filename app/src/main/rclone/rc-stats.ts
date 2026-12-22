import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import { recordDriveCounter } from "../drive-activity";
import { JobStats } from "../../shared/types";
import { streamState } from "./state";

/** Per-process rc credentials, passed via RCLONE_RC_USER / RCLONE_RC_PASS so they stay out of argv. */
export function createEphemeralRcAuth(): { rcUser: string; rcPass: string; rcAuthHeader: string } {
  const rcUser = "lumex";
  const rcPass = crypto.randomBytes(24).toString("hex");
  const rcAuthHeader = `Basic ${Buffer.from(`${rcUser}:${rcPass}`).toString("base64")}`;
  return { rcUser, rcPass, rcAuthHeader };
}

async function fetchRcCounters(rcAddr: string, authorization?: string): Promise<Record<string, unknown> | null> {
  if (!rcAddr) return null;
  if (!rcAddr.startsWith("127.0.0.1:") && !rcAddr.startsWith("localhost:")) {
    return null;
  }

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (authorization) headers.Authorization = authorization;
    const resp = await fetch(`http://${rcAddr}/core/stats`, {
      method: "POST",
      headers,
      body: "{}",
      signal: AbortSignal.timeout(500),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** One call to the running stream server's own control port. Undefined when it is not running or refuses. */
export async function callStreamRc(command: string, params: object, timeoutMs = 10_000): Promise<Record<string, unknown> | undefined> {
  const { streamRcdAddr, streamRcdAuthHeader } = streamState;
  if (!streamRcdAddr?.startsWith("127.0.0.1:") || !streamRcdAuthHeader) return undefined;
  try {
    const response = await fetch(`http://${streamRcdAddr}/${command}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: streamRcdAuthHeader },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok ? await response.json() as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Other long-lived rclone servers that read from Drive (TV Sharing), sampled with the stream server. */
const readSources = new Map<ChildProcess, { rcAddr: string; authorization: string }>();

export function trackRcDriveReads(proc: ChildProcess, rcAddr: string, authorization: string): void {
  readSources.set(proc, { rcAddr, authorization });
  proc.once("exit", () => readSources.delete(proc));
}

let samplingStreamReads = false;
export async function sampleStreamDriveReads(): Promise<void> {
  if (samplingStreamReads) return;
  const sources = [...readSources];
  const proc = streamState.streamProc;
  if (proc && streamState.streamRcdAddr && streamState.streamRcdAuthHeader) {
    sources.push([proc, { rcAddr: streamState.streamRcdAddr, authorization: streamState.streamRcdAuthHeader }]);
  }
  if (sources.length === 0) return;
  samplingStreamReads = true;
  try {
    await Promise.all(sources.map(async ([source, { rcAddr, authorization }]) => {
      const data = await fetchRcCounters(rcAddr, authorization);
      if (data) recordDriveCounter("read", source, data.bytes);
    }));
  } finally {
    samplingStreamReads = false;
  }
}

export async function fetchRcStats(
  rcAddr: string,
  authorization?: string,
  expectedTotalBytes?: number,
): Promise<JobStats | null> {
  const data = await fetchRcCounters(rcAddr, authorization);
  if (!data) return null;

  const transferring = Array.isArray(data.transferring) ? data.transferring : [];
  const active: Record<string, unknown> =
    transferring.length > 0 && transferring[0] && typeof transferring[0] === "object"
      ? (transferring[0] as Record<string, unknown>)
      : {};
  const hasActive = Object.keys(active).length > 0;

  const rawName = String(active.name ?? "").trim();
  const totalBytesNum = Number(active.size ?? data.totalBytes ?? 0);
  const reportedTotal = Number.isFinite(totalBytesNum) && totalBytesNum > 0 ? Math.trunc(totalBytesNum) : 0;
  const fallbackTotal = reportedTotal === 0 && expectedTotalBytes && Number.isFinite(expectedTotalBytes) && expectedTotalBytes > 0
    ? Math.trunc(expectedTotalBytes)
    : 0;
  const totalBytes = reportedTotal > 0 ? reportedTotal : fallbackTotal;

  const doneBytesRaw = hasActive ? active.bytes ?? 0 : data.bytes ?? 0;
  const doneBytesNum = Number(doneBytesRaw);
  const doneBytes = Number.isFinite(doneBytesNum) && doneBytesNum >= 0 ? Math.trunc(doneBytesNum) : 0;

  const speedRaw = Number(active.speedAvg ?? data.speed ?? active.speed ?? 0);
  const speed = Number.isFinite(speedRaw) && speedRaw > 0 ? speedRaw : 0;
  const totalSpeed = Number(data.speed ?? speed);
  const errors = Number(data.errors ?? 0);

  let eta: number | null = null;
  const etaRaw = active.eta !== undefined && active.eta !== null ? active.eta : data.eta;
  if (etaRaw !== undefined && etaRaw !== null) {
    const etaNum = Number(etaRaw);
    if (Number.isFinite(etaNum) && etaNum >= 0) {
      eta = Math.trunc(etaNum);
    }
  }
  if ((eta === null || eta === 0) && totalBytes > doneBytes && speed > 0) {
    eta = Math.ceil((totalBytes - doneBytes) / speed);
  }

  let pct: number | null = null;
  if (totalBytes > 0) {
    pct = Math.min(100, Math.max(0, (doneBytes / totalBytes) * 100));
  } else if (active.percentage !== undefined && active.percentage !== null) {
    const parsedPct = Number(active.percentage);
    if (Number.isFinite(parsedPct)) {
      pct = parsedPct;
    }
  }
  const roundedPct = pct !== null ? Math.round(pct * 10) / 10 : null;

  let elapsed: number | null = null;
  if (data.elapsedTime !== undefined && data.elapsedTime !== null) {
    const elNum = Number(data.elapsedTime);
    if (Number.isFinite(elNum)) {
      elapsed = Math.trunc(elNum);
    }
  }

  return {
    name: rawName || null,
    bytes: doneBytes,
    totalBytes: totalBytes > 0 ? totalBytes : null,
    percentage: roundedPct,
    percent: roundedPct,
    speed,
    totalSpeed: Number.isFinite(totalSpeed) && totalSpeed >= 0 ? totalSpeed : speed,
    errors: Number.isFinite(errors) && errors > 0 ? errors : 0,
    eta,
    elapsed,
    exact: true,
  };
}
