import { execFile } from "node:child_process";
import { diagnosticLog } from "./diagnostic-log";
import { isLabEnabled } from "./labs";
import { parsePsBatchOutput } from "./mac-worker-limits";
import { startProfileSampler, type ProcessReading, type ProfileSnapshot } from "./profile-sampler";
import { createSanitizedEnv } from "./sandbox";

export function macProfileEnabled(platform = process.platform, args = process.argv): boolean {
  if (!isLabEnabled("diagnostics")) return false;
  return platform === "darwin" && args.includes("--profile-mac");
}

function readSystem(command: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(command, args, { env: createSanitizedEnv(), timeout: 1000, maxBuffer: 512 * 1024 },
      (error, stdout) => resolve(error ? "" : stdout));
  });
}

// IOAccelerator counters describe the whole device, including other apps. Some drivers omit them.
export function gpuUtilization(output: string): number[] {
  return Array.from(output.matchAll(/"Device Utilization %"\s*=\s*(\d+)\b/g), m => Number(m[1]))
    .filter(n => n <= 100);
}

/** One session per launch. No media reads, window changes or changes to worker limits. */
export function startMacProfile(snapshot: () => ProfileSnapshot,
  write = (line: string) => diagnosticLog("mac-profile", line), read = readSystem): () => void {
  return startProfileSampler(snapshot, async (pids) => {
    const [ps, gpu] = await Promise.all([
      read("/bin/ps", ["-o", "pid=,rss=,time=", "-p", pids.join(",")]),
      read("/usr/sbin/ioreg", ["-r", "-c", "IOAccelerator", "-d", "1"]),
    ]);
    const processes = new Map<number, ProcessReading>();
    for (const [pid, row] of parsePsBatchOutput(ps)) processes.set(pid, row);
    return { processes, system: { systemGpuPct: gpuUtilization(gpu) } };
  }, write);
}
