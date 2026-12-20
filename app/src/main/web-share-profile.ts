// Web Share streaming profiler (`--profile-web-share` or LUMEX_PROFILE_WEB_SHARE=1).
// Writes JSONL to diagnostics/web-share-profile.log: one line per produced and served HLS segment,
// session start/stop, and a 2 s tick with event-loop lag, CPU and throughput. Contains no titles,
// paths, movie IDs or tokens; sessions are numbered. Costs nothing while disabled.
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { diagnosticLog } from "./diagnostic-log";

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
export const WEB_SHARE_PROFILE_INTERVAL_MS = 2000;

type Field = number | string | boolean | undefined;

export interface ProfiledSession {
  id: number;
  /** Highest segment index the client asked for. */
  requested: number;
  /** Segment index FFmpeg is producing now. */
  producing: number;
  bufferedBytes: number;
  waiters: number;
  activeStreams: number;
  paused: boolean;
  prewarm: boolean;
}

let enabled: boolean | undefined;
let nextSessionId = 1;
let ticker: NodeJS.Timeout | null = null;
let loopDelay: IntervalHistogram | null = null;
let lastTickAt = 0;
let lastCpu: NodeJS.CpuUsage | null = null;
let egressBytes = 0;
let sourceBytes = 0;
const sessionProviders = new Set<() => ProfiledSession[]>();

export function webShareProfileEnabled(args: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env): boolean {
  return args.includes("--profile-web-share") || TRUE_VALUES.has((env.LUMEX_PROFILE_WEB_SHARE || "").trim().toLowerCase());
}

export function isWebShareProfiling(): boolean {
  enabled ??= webShareProfileEnabled();
  return enabled;
}

/** Tests only. */
export function setWebShareProfilingForTest(on: boolean): void {
  enabled = on;
  if (!on) stopTicker();
}

export function allocateProfileSessionId(): number {
  return nextSessionId++;
}

const round = (n: number, digits = 1) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

export function profileEvent(event: string, fields: Record<string, Field> = {}): void {
  if (!isWebShareProfiling()) return;
  ensureTicker();
  const clean: Record<string, Field> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    clean[key] = typeof value === "number" ? round(value, 2) : value;
  }
  diagnosticLog("web-share-profile", JSON.stringify({ t: new Date().toISOString(), event, ...clean }));
}

/** Bytes sent to browsers (after the egress limiter). */
export function profileEgressBytes(n: number): void {
  if (enabled) egressBytes += n;
}

/** Bytes read from Drive for HLS inputs (after the source limiter). */
export function profileSourceBytes(n: number): void {
  if (enabled) sourceBytes += n;
}

/** Each WebShareHls registers its live sessions for the periodic tick. Returns an unregister function. */
export function registerProfileSessions(provider: () => ProfiledSession[]): () => void {
  sessionProviders.add(provider);
  return () => sessionProviders.delete(provider);
}

function ensureTicker(): void {
  if (ticker) return;
  loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  lastTickAt = performance.now();
  lastCpu = process.cpuUsage();
  egressBytes = 0;
  sourceBytes = 0;
  ticker = setInterval(tick, WEB_SHARE_PROFILE_INTERVAL_MS);
  ticker.unref();
}

function stopTicker(): void {
  if (ticker) clearInterval(ticker);
  ticker = null;
  loopDelay?.disable();
  loopDelay = null;
}

function tick(): void {
  const now = performance.now();
  const elapsedMs = Math.max(1, now - lastTickAt);
  lastTickAt = now;
  const cpu = process.cpuUsage(lastCpu ?? undefined);
  lastCpu = process.cpuUsage();
  const sessions = [...sessionProviders].flatMap((p) => {
    try { return p(); } catch { return []; }
  });
  const egressMbps = (egressBytes * 8) / elapsedMs / 1000;
  const sourceMbps = (sourceBytes * 8) / elapsedMs / 1000;
  egressBytes = 0;
  sourceBytes = 0;
  const lag = loopDelay;
  const toMs = (ns: number) => ns / 1e6;
  // Quiet when nothing is streaming, so an idle host does not fill the log.
  if (!sessions.length && egressMbps === 0 && sourceMbps === 0) {
    lag?.reset();
    return;
  }
  diagnosticLog("web-share-profile", JSON.stringify({
    t: new Date().toISOString(),
    event: "tick",
    egressMbps: round(egressMbps),
    sourceMbps: round(sourceMbps),
    mainCpuPct: round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 100),
    rssMiB: Math.round(process.memoryUsage().rss / 1048576),
    loopP50Ms: lag ? round(toMs(lag.percentile(50))) : undefined,
    loopP99Ms: lag ? round(toMs(lag.percentile(99))) : undefined,
    loopMaxMs: lag ? round(toMs(lag.max)) : undefined,
    sessions: sessions.map((s) => ({
      id: s.id,
      req: s.requested,
      prod: s.producing,
      ahead: s.producing - s.requested,
      bufMiB: round(s.bufferedBytes / 1048576),
      waiters: s.waiters,
      streams: s.activeStreams,
      paused: s.paused,
      ...(s.prewarm ? { prewarm: true } : {}),
    })),
  }));
  lag?.reset();
}
