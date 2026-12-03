import { execFile, type ChildProcess } from "node:child_process";
import { createSanitizedEnv } from "./sandbox";

export const MAC_WORKER_MEMORY_MIB = { probe: 768, remux: 2048, player: 4096 } as const;

/** Sampled RSS enforcement, not a kernel allocation cap. Seatbelt denies worker forks.
 * Wrappers use exec, preserving the monitored PID through sandbox-exec and the shell.
 * No process-name matching: unrelated players and installed app instances are untouched.
 */
export function watchMacWorkerMemory(child: ChildProcess, memoryMiB: number): () => void {
  if (process.platform !== "darwin") return () => {};
  if (!Number.isFinite(memoryMiB) || memoryMiB <= 0) throw new Error("Invalid worker memory budget");
  let stopped = false;
  let sampling = false;
  let failures = 0;
  let sample: ChildProcess | undefined;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    sample?.kill();
    sample = undefined;
    child.removeListener("exit", stop);
    child.removeListener("error", stop);
  };
  const terminate = () => {
    console.warn(`[worker containment] Terminating PID ${child.pid}: RSS budget exceeded or monitoring unavailable`);
    child.kill("SIGKILL");
    stop();
  };
  const poll = () => {
    if (stopped || sampling || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
    sampling = true;
    sample = execFile("/bin/ps", ["-o", "rss=", "-p", String(child.pid)], {
      env: createSanitizedEnv(), timeout: 2000, maxBuffer: 1024,
    }, (error, stdout) => {
      sample = undefined;
      sampling = false;
      if (stopped) return;
      const value = stdout.trim();
      const rssKiB = /^\d+$/.test(value) ? Number(value) : NaN;
      if (error || !Number.isSafeInteger(rssKiB)) {
        // Fail closed after transient ps failures; never silently lose protection.
        if (++failures >= 3) terminate();
        return;
      }
      failures = 0;
      if (rssKiB > memoryMiB * 1024) terminate();
    });
    sample.unref();
  };
  const timer = setInterval(poll, 500);
  timer.unref();
  child.once("exit", stop);
  child.once("error", stop);
  poll();
  return stop;
}
