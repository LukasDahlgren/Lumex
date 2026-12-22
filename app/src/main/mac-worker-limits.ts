import { execFile, type ChildProcess } from "node:child_process";
import os from "node:os";
import { createSanitizedEnv } from "./sandbox";

export const MAC_WORKER_MEMORY_MIB = { probe: 768, remux: 2048, player: 4096 } as const;
export const MAC_WORKER_CPU_PERCENT = { probe: 25, remux: 50, player: 75 } as const;
/**
 * Hard kernel (jetsam) caps on physical footprint, set by lumex-sandbox: 2x the
 * sampled RSS budgets above, so the watchdog stays the normal limit and the kernel
 * stops bursts it cannot see. Measured peaks on M3 (2026-12-06): probe 5 MiB, 4K
 * remux 12 MiB, 4K HDR Deep Clean 620 MiB (VideoToolbox) / 2.7 GiB (libx265 10-bit
 * software fallback, which already exceeds the 2 GiB remux RSS budget), 4K HDR mpv
 * playback 0.6 GiB plus the demuxer buffers (up to 1.5 GiB, playback-memory.ts).
 */
export const MAC_WORKER_KERNEL_MEMORY_MIB = { probe: 1536, remux: 4096, player: 8192 } as const;
/** RLIMIT_CPU for metadata probes, which only parse headers. */
export const PROBE_CPU_LIMIT_SEC = 120;

const POLL_INTERVAL_MS = 2000;
const MIN_THROTTLE_PAUSE_MS = 25;
/** Long enough to hold the 25% probe budget after a full interval at full load (2000 / 0.25 - 2000). */
const MAX_THROTTLE_PAUSE_MS = 6000;
const PS_MAX_BUFFER_BYTES = 16 * 1024;

export interface MacWorkerWatchHandle {
  (): void;
  setIdle(idle: boolean): void;
}

export interface MacWorkerWatchOptions {
  idle?: boolean;
  /** Total CPU seconds. Backs up RLIMIT_CPU, whose SIGXCPU a compromised worker can ignore. */
  cpuLimitSec?: number;
}

interface PsSample {
  rssKiB: number;
  cpuMs: number;
}

interface WatchEntry {
  readonly child: ChildProcess;
  readonly memoryMiB: number;
  readonly maxCpuMsPerWallMs: number | undefined;
  readonly maxCpuMs: number | undefined;
  stopped: boolean;
  idle: boolean;
  paused: boolean;
  failures: number;
  lastCpuMs: number | undefined;
  lastSampleMs: number | undefined;
  resumeTimer: ReturnType<typeof setTimeout> | undefined;
  terminatedByWatchdog: boolean;
  stop: () => void;
  terminate: () => void;
  resumeIfPaused: () => void;
}

const activeEntries = new Set<WatchEntry>();
let sharedTimer: ReturnType<typeof setInterval> | undefined;
let sampling = false;
let pollQueued = false;
let repollNeeded = false;
let activeSample: ChildProcess | undefined;
let activeSampleSeq = 0;

function createNoopHandle(): MacWorkerWatchHandle {
  return Object.assign(() => {}, { setIdle: () => {} });
}

function hasActiveEntries(): boolean {
  for (const entry of activeEntries) {
    if (!entry.stopped && !entry.idle) return true;
  }
  return false;
}

function syncPollerTimer(): void {
  if (hasActiveEntries()) {
    if (!sharedTimer) {
      sharedTimer = setInterval(pollAll, POLL_INTERVAL_MS);
      sharedTimer.unref();
    }
    return;
  }
  if (sharedTimer) {
    clearInterval(sharedTimer);
    sharedTimer = undefined;
  }
  activeSampleSeq++;
  activeSample?.kill();
  activeSample = undefined;
  sampling = false;
  repollNeeded = false;
}

function schedulePoll(): void {
  if (sampling) {
    repollNeeded = true;
    return;
  }
  if (pollQueued) return;
  pollQueued = true;
  queueMicrotask(() => {
    pollQueued = false;
    pollAll();
  });
}

export function parsePsBatchOutput(stdout: string): Map<number, PsSample> {
  const result = new Map<number, PsSample>();
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    const pidToken = parts[0] ?? "";
    const rssToken = parts[1] ?? "";
    const timeToken = parts[2] ?? "";
    const pid = /^\d+$/.test(pidToken) ? Number(pidToken) : NaN;
    const rssKiB = /^\d+$/.test(rssToken) ? Number(rssToken) : NaN;
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(rssKiB)) continue;
    result.set(pid, { rssKiB, cpuMs: parsePsCpuTimeMs(timeToken) });
  }
  return result;
}

function collectPollableEntries(): Array<{ entry: WatchEntry; pid: number }> {
  const polled: Array<{ entry: WatchEntry; pid: number }> = [];
  for (const entry of activeEntries) {
    if (entry.stopped || entry.idle || entry.paused) continue;
    const pid = entry.child.pid;
    if (!pid || entry.child.exitCode !== null || entry.child.signalCode !== null) continue;
    polled.push({ entry, pid });
  }
  return polled;
}

function pollAll(): void {
  if (sampling) return;
  const polled = collectPollableEntries();
  if (polled.length === 0) return;

  const uniquePids = [...new Set(polled.map((item) => item.pid))];
  const sampleSeq = ++activeSampleSeq;
  sampling = true;

  const sample = execFile(
    "/bin/ps",
    ["-o", "pid=,rss=,time=", "-p", uniquePids.join(",")],
    { env: createSanitizedEnv(), timeout: 2000, maxBuffer: PS_MAX_BUFFER_BYTES },
    (error, stdout) => {
      if (sampleSeq !== activeSampleSeq) return;
      activeSample = undefined;
      sampling = false;

      const parsed = error ? undefined : parsePsBatchOutput(stdout);
      const now = performance.now();

      for (const { entry, pid } of polled) {
        if (entry.stopped || entry.idle || entry.paused) continue;
        if (entry.child.exitCode !== null || entry.child.signalCode !== null) continue;

        const stats = parsed?.get(pid);
        if (!stats || ((entry.maxCpuMsPerWallMs !== undefined || entry.maxCpuMs !== undefined) && !Number.isFinite(stats.cpuMs))) {
          // Fail closed after transient ps failures or missing PIDs while child is alive; never silently lose protection.
          if (++entry.failures >= 3) entry.terminate();
          continue;
        }

        entry.failures = 0;
        if (stats.rssKiB > entry.memoryMiB * 1024 || (entry.maxCpuMs !== undefined && stats.cpuMs > entry.maxCpuMs)) {
          entry.terminate();
          continue;
        }

        if (entry.maxCpuMsPerWallMs !== undefined) {
          if (entry.lastCpuMs !== undefined && entry.lastSampleMs !== undefined) {
            const wallDeltaMs = now - entry.lastSampleMs;
            const cpuDeltaMs = stats.cpuMs - entry.lastCpuMs;
            if (wallDeltaMs > 0 && cpuDeltaMs > wallDeltaMs * entry.maxCpuMsPerWallMs) {
              const rawPauseMs = Math.ceil((cpuDeltaMs / entry.maxCpuMsPerWallMs) - wallDeltaMs);
              if (rawPauseMs >= MIN_THROTTLE_PAUSE_MS) {
                const pauseMs = Math.min(rawPauseMs, MAX_THROTTLE_PAUSE_MS);
                try {
                  if (entry.child.kill("SIGSTOP")) {
                    entry.paused = true;
                    entry.resumeTimer = setTimeout(() => {
                      entry.resumeTimer = undefined;
                      if (entry.stopped) return;
                      entry.paused = false;
                      if (entry.child.exitCode === null && entry.child.signalCode === null) {
                        try { entry.child.kill("SIGCONT"); } catch { /* Child already exited. */ }
                      }
                    }, pauseMs);
                    entry.resumeTimer.unref();
                  }
                } catch {
                  entry.paused = false;
                }
              }
            }
          }
          entry.lastCpuMs = stats.cpuMs;
          entry.lastSampleMs = now;
        }
      }

      if (repollNeeded) {
        repollNeeded = false;
        if (hasActiveEntries()) pollAll();
      }
    },
  );

  if (sampleSeq === activeSampleSeq && sampling) {
    activeSample = sample;
  }
  sample.unref();
}

/** Parse BSD `ps -o time=` cumulative CPU time (`[[D-]HH:]MM:SS[.cc]`) into milliseconds. */
export function parsePsCpuTimeMs(token: string): number {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(token.trim());
  if (!match) return NaN;
  const days = match[1] ? Number(match[1]) : 0;
  const hours = match[2] ? Number(match[2]) : 0;
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  if (![days, hours, minutes, seconds].every(Number.isFinite)) return NaN;
  return Math.round((((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000);
}

/** Sampled RSS enforcement and reactive SIGSTOP/SIGCONT CPU-rate throttling on macOS.
 * Seatbelt denies worker forks and wrappers use exec, preserving the monitored PID.
 * No process-name matching: unrelated players and installed app instances are untouched.
 */
export function watchMacWorkerMemory(
  child: ChildProcess,
  memoryMiB: number,
  cpuRatePercent?: number,
  options?: MacWorkerWatchOptions,
): MacWorkerWatchHandle {
  if (process.platform !== "darwin") return createNoopHandle();
  if (!Number.isFinite(memoryMiB) || memoryMiB <= 0) throw new Error("Invalid worker memory budget");
  if (cpuRatePercent !== undefined && (!Number.isFinite(cpuRatePercent) || cpuRatePercent <= 0 || cpuRatePercent > 100)) {
    throw new Error("Invalid worker CPU rate budget");
  }
  const cpuLimitSec = options?.cpuLimitSec;
  if (cpuLimitSec !== undefined && (!Number.isFinite(cpuLimitSec) || cpuLimitSec <= 0)) {
    throw new Error("Invalid worker CPU time budget");
  }
  if (child.exitCode !== null || child.signalCode !== null) return createNoopHandle();

  const cpuCount = Math.max(1, os.cpus().length);
  const maxCpuMsPerWallMs = cpuRatePercent !== undefined ? (cpuRatePercent / 100) * cpuCount : undefined;

  const entry: WatchEntry = {
    child,
    memoryMiB,
    maxCpuMsPerWallMs,
    maxCpuMs: cpuLimitSec === undefined ? undefined : cpuLimitSec * 1000,
    stopped: false,
    idle: Boolean(options?.idle),
    paused: false,
    failures: 0,
    lastCpuMs: undefined,
    lastSampleMs: undefined,
    resumeTimer: undefined,
    terminatedByWatchdog: false,
    stop: () => {},
    terminate: () => {},
    resumeIfPaused: () => {},
  };

  entry.resumeIfPaused = () => {
    if (entry.resumeTimer) {
      clearTimeout(entry.resumeTimer);
      entry.resumeTimer = undefined;
    }
    if (entry.paused) {
      entry.paused = false;
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGCONT"); } catch { /* Child already exited. */ }
      }
    }
  };

  // ChildProcess.killed also becomes true after our SIGSTOP/SIGCONT throttling.
  // Track actual SIGKILL requests so cleanup is quiet without hiding kernel kills.
  const originalKill = child.kill;
  let requestedSigkill = false;
  const trackedKill: ChildProcess["kill"] = function (signal) {
    const previous = requestedSigkill;
    if (signal === "SIGKILL" || signal === 9) requestedSigkill = true;
    let sent = false;
    try {
      sent = originalKill.call(child, signal);
      return sent;
    } finally {
      if (!sent) requestedSigkill = previous;
    }
  };
  child.kill = trackedKill;

  const onExit = (_code: number | null, signal: NodeJS.Signals | null) => {
    if (signal === "SIGKILL" && !entry.terminatedByWatchdog && !requestedSigkill) {
      console.warn(`[worker containment] PID ${child.pid} exited on an unexpected SIGKILL (kernel memory cap or external signal)`);
    }
    entry.stop();
  };

  entry.stop = () => {
    if (entry.stopped) return;
    entry.stopped = true;
    activeEntries.delete(entry);
    entry.resumeIfPaused();
    if (child.kill === trackedKill) child.kill = originalKill;
    child.removeListener("exit", onExit);
    child.removeListener("error", entry.stop);
    syncPollerTimer();
  };

  entry.terminate = () => {
    console.warn(`[worker containment] Terminating PID ${child.pid}: memory or CPU-time budget exceeded, or monitoring unavailable`);
    entry.paused = false;
    entry.terminatedByWatchdog = true;
    if (entry.resumeTimer) {
      clearTimeout(entry.resumeTimer);
      entry.resumeTimer = undefined;
    }
    child.kill("SIGKILL");
    entry.stop();
  };

  const setIdle = (idle: boolean) => {
    if (entry.stopped || entry.idle === idle) return;
    entry.idle = idle;
    entry.failures = 0;
    entry.lastCpuMs = undefined;
    entry.lastSampleMs = undefined;
    if (idle) {
      entry.resumeIfPaused();
      syncPollerTimer();
    } else {
      syncPollerTimer();
      schedulePoll();
    }
  };

  activeEntries.add(entry);
  child.once("exit", onExit);
  child.once("error", entry.stop);

  if (!entry.idle) {
    syncPollerTimer();
    schedulePoll();
  }

  return Object.assign(entry.stop, { setIdle });
}
