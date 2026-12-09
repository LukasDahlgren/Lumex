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

const POLL_INTERVAL_MS = 500;
const MIN_THROTTLE_PAUSE_MS = 25;
const MAX_THROTTLE_PAUSE_MS = 2000;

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
): () => void {
  if (process.platform !== "darwin") return () => {};
  if (!Number.isFinite(memoryMiB) || memoryMiB <= 0) throw new Error("Invalid worker memory budget");
  if (cpuRatePercent !== undefined && (!Number.isFinite(cpuRatePercent) || cpuRatePercent <= 0 || cpuRatePercent > 100)) {
    throw new Error("Invalid worker CPU rate budget");
  }
  const cpuCount = Math.max(1, os.cpus().length);
  const maxCpuMsPerWallMs = cpuRatePercent !== undefined ? (cpuRatePercent / 100) * cpuCount : undefined;
  let stopped = false;
  let sampling = false;
  let paused = false;
  let failures = 0;
  let lastCpuMs: number | undefined;
  let lastSampleMs: number | undefined;
  let sample: ChildProcess | undefined;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;

  const resumeIfPaused = () => {
    if (resumeTimer) {
      clearTimeout(resumeTimer);
      resumeTimer = undefined;
    }
    if (paused) {
      paused = false;
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGCONT"); } catch { /* Child already exited. */ }
      }
    }
  };

  let terminatedByWatchdog = false;
  const onExit = (_code: number | null, signal: NodeJS.Signals | null) => {
    if (signal === "SIGKILL" && !terminatedByWatchdog) {
      console.warn(`[worker containment] PID ${child.pid} exited on a SIGKILL the watchdog did not send (kernel memory cap or caller abort)`);
    }
    stop();
  };

  const stop = () => {
    stopped = true;
    clearInterval(timer);
    resumeIfPaused();
    sample?.kill();
    sample = undefined;
    child.removeListener("exit", onExit);
    child.removeListener("error", stop);
  };

  const terminate = () => {
    console.warn(`[worker containment] Terminating PID ${child.pid}: RSS budget exceeded or monitoring unavailable`);
    paused = false;
    terminatedByWatchdog = true;
    if (resumeTimer) {
      clearTimeout(resumeTimer);
      resumeTimer = undefined;
    }
    child.kill("SIGKILL");
    stop();
  };

  const psArgs = maxCpuMsPerWallMs !== undefined
    ? ["-o", "rss=,time=", "-p"]
    : ["-o", "rss=", "-p"];

  const poll = () => {
    if (stopped || sampling || paused || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    sampling = true;
    sample = execFile("/bin/ps", [...psArgs, String(child.pid)], {
      env: createSanitizedEnv(), timeout: 2000, maxBuffer: 1024,
    }, (error, stdout) => {
      sample = undefined;
      sampling = false;
      if (stopped) return;
      const parts = stdout.trim().split(/\s+/).filter(Boolean);
      const rssToken = parts[0] ?? "";
      const rssKiB = /^\d+$/.test(rssToken) ? Number(rssToken) : NaN;
      const cpuMs = maxCpuMsPerWallMs !== undefined ? parsePsCpuTimeMs(parts[1] ?? "") : 0;
      if (error || !Number.isSafeInteger(rssKiB) || (maxCpuMsPerWallMs !== undefined && !Number.isFinite(cpuMs))) {
        // Fail closed after transient ps failures; never silently lose protection.
        if (++failures >= 3) terminate();
        return;
      }
      failures = 0;
      if (rssKiB > memoryMiB * 1024) {
        terminate();
        return;
      }
      if (maxCpuMsPerWallMs !== undefined) {
        const now = performance.now();
        if (lastCpuMs !== undefined && lastSampleMs !== undefined) {
          const wallDeltaMs = now - lastSampleMs;
          const cpuDeltaMs = cpuMs - lastCpuMs;
          if (wallDeltaMs > 0 && cpuDeltaMs > wallDeltaMs * maxCpuMsPerWallMs) {
            const rawPauseMs = Math.ceil((cpuDeltaMs / maxCpuMsPerWallMs) - wallDeltaMs);
            if (rawPauseMs >= MIN_THROTTLE_PAUSE_MS) {
              const pauseMs = Math.min(rawPauseMs, MAX_THROTTLE_PAUSE_MS);
              try {
                if (child.kill("SIGSTOP")) {
                  paused = true;
                  resumeTimer = setTimeout(() => {
                    resumeTimer = undefined;
                    if (stopped) return;
                    paused = false;
                    if (child.exitCode === null && child.signalCode === null) {
                      try { child.kill("SIGCONT"); } catch { /* Child already exited. */ }
                    }
                  }, pauseMs);
                  resumeTimer.unref();
                }
              } catch {
                paused = false;
              }
            }
          }
        }
        lastCpuMs = cpuMs;
        lastSampleMs = now;
      }
    });
    sample.unref();
  };

  const timer = setInterval(poll, POLL_INTERVAL_MS);
  timer.unref();
  child.once("exit", onExit);
  child.once("error", stop);
  poll();
  return stop;
}
