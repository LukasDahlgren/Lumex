import { recordDriveCounter } from "../drive-activity";
import { JobStats } from "../../shared/types";
import { streamState } from "./state";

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

let samplingStreamReads = false;
export async function sampleStreamDriveReads(): Promise<void> {
  const proc = streamState.streamProc;
  if (samplingStreamReads || !proc || !streamState.streamRcdAddr || !streamState.streamRcdAuthHeader) return;
  samplingStreamReads = true;
  try {
    const data = await fetchRcCounters(streamState.streamRcdAddr, streamState.streamRcdAuthHeader);
    if (data) recordDriveCounter("read", proc, data.bytes);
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
