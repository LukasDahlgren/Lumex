import { execFile } from "node:child_process";
import type { ProcessMetric } from "electron";
import type { ActivePlayback, OverlayStats } from "../shared/types";
import { diagnosticLog } from "./diagnostic-log";
import { parsePsBatchOutput } from "./mac-worker-limits";
import { setPlaybackProfileListener } from "./playback-trace";
import { createSanitizedEnv } from "./sandbox";

const INTERVAL_MS = 2000;
type Phase = ActivePlayback["status"] | "idle";
interface Snapshot {
  electron: ProcessMetric[];
  players: { pid: number; phase: Phase; getStats?: (signal: AbortSignal) => Promise<OverlayStats | null> }[];
  streamPid: number | null;
  thermal: string;
  onBattery: boolean;
  driveReadBytesPerSec: number;
  prefetchBytes: number;
}

export function macProfileEnabled(platform = process.platform, args = process.argv): boolean {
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

function videoStats(raw: OverlayStats | null) {
  if (!raw) return null;
  const stats: OverlayStats = {};
  for (const key of ["video-format", "hwdec-current", "video-params/pixelformat", "video-params/gamma", "video-target-params/gamma"]) {
    const value = raw[key];
    if (typeof value === "string" && /^[\w.-]{1,48}$/.test(value)) stats[key] = value;
  }
  const passSummary = raw["vo-passes-summary"];
  if (typeof passSummary === "string" && /^[\w .,:()%+-]{1,240}$/.test(passSummary)) {
    stats["vo-passes-summary"] = passSummary;
  }
  for (const key of ["video-params/w", "video-params/h", "osd-width", "osd-height", "container-fps", "display-fps", "avsync",
    "frame-drop-count", "decoder-frame-drop-count", "demuxer-cache-duration", "demuxer-cache-state/raw-input-rate",
    "current-tracks/video/dolby-vision-profile", "video-params/sig-peak", "video-target-params/sig-peak",
    "vo-passes-avg-ms", "sub-hdr-peak", "image-subs-hdr-peak"]) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) stats[key] = value;
  }
  return Object.keys(stats).length ? stats : null;
}

// Never forward free-form trace text. It can contain paths, URLs or untrusted player messages.
function playbackEvent(detail: string) {
  if (detail === "Play requested" || detail === "Up Next play requested") return { event: "play" };
  if (detail === "final playback confirmation accepted") return { event: "confirmed" };
  if (detail.startsWith("remote header check passed after ")) return { event: "header" };
  const load = /^mpv (cold|reused) file loaded in /.exec(detail);
  if (load) return { event: "loaded", launch: load[1] };
  const hold = /^player hold: startup released \((ready|timeout)\) after (\d+)ms/.exec(detail);
  if (hold) return {
    event: "released", reason: hold[1], holdMs: Number(hold[2]),
    frameDrawAfterRestartMs: Number(/frame drawn (\d+)ms/.exec(detail)?.[1]),
    renderWaitMs: Number(/syncWait (\d+)ms/.exec(detail)?.[1]),
    bufferSec: Number(/buffer ([\d.]+)s/.exec(detail)?.[1]),
    renderRestarts: Number(/cancels (\d+)/.exec(detail)?.[1]),
    lastRestart: /cancels \d+ \((resize|reconfig|seek|none)\)/.exec(detail)?.[1],
  };
  const frames = /^frames dropped=(\d+) decoder-dropped=(\d+) delayed=(\d+)/.exec(detail);
  if (frames) return { event: "frames", dropped: +frames[1], decoderDropped: +frames[2], delayed: +frames[3] };
}

interface Totals { samples: number; cpuSamples: number; cpu: number; peakRssKiB: number }
const round = (n: number) => Math.round(n * 10) / 10;

/** One session per launch. No media reads, window changes or changes to worker limits. */
export function startMacProfile(snapshot: () => Snapshot,
  write = (line: string) => diagnosticLog("mac-profile", line), read = readSystem): () => void {
  const session = Date.now();
  const totals = new Map<Phase, Totals>();
  let previousPhase: Phase | undefined;
  let previous = new Map<number, { cpuMs: number; at: number; role: string }>();
  let stopped = false;
  let sampling = false;
  const log = (record: object) => {
    if (!stopped) write(JSON.stringify({ session, time: new Date().toISOString(), ...record }));
  };
  log({ event: "start", intervalMs: INTERVAL_MS });
  setPlaybackProfileListener((detail, sincePlayMs) => {
    const event = playbackEvent(detail);
    if (event) log({ ...event, sincePlayMs });
  });

  async function sample() {
    if (stopped || sampling) return;
    sampling = true;
    try {
      const time = new Date().toISOString();
      const state = snapshot();
      const at = performance.now();
      const player = state.players.find(p => p.phase !== "idle");
      const phase = player?.phase ?? "idle";
      const roles = new Map(state.electron.map(p => [p.pid, String(p.type)]));
      for (const p of state.players) roles.set(p.pid, "player");
      if (state.streamPid) roles.set(state.streamPid, "stream");
      // Use one CPU time scale for Electron and external children. 100% is one logical core.
      const [ps, gpu, stats] = await Promise.all([
        read("/bin/ps", ["-o", "pid=,rss=,time=", "-p", [...roles.keys()].join(",")]),
        read("/usr/sbin/ioreg", ["-r", "-c", "IOAccelerator", "-d", "1"]),
        player?.getStats?.(AbortSignal.timeout(1000)).catch(() => null),
      ]);
      if (stopped) return;
      const parsed = parsePsBatchOutput(ps);
      const next = new Map<number, { cpuMs: number; at: number; role: string }>();
      const processes = Array.from(roles, ([pid, role]) => {
        const row = parsed.get(pid);
        const last = previous.get(pid);
        const cpuMs = row?.cpuMs ?? NaN;
        if (Number.isFinite(cpuMs)) next.set(pid, { cpuMs, at, role });
        const cpuPct = last && last.role === role && cpuMs >= last.cpuMs && at > last.at
          ? round(100 * (cpuMs - last.cpuMs) / (at - last.at)) : null;
        const wakeups = state.electron.find(p => p.pid === pid)?.cpu.idleWakeupsPerSecond;
        return { role, pid, cpuPct, rssKiB: row?.rssKiB ?? null, wakeupsPerSec: last ? wakeups : undefined };
      });
      previous = next;
      const rssKiB = processes.every(p => p.rssKiB !== null) ? processes.reduce((sum, p) => sum + p.rssKiB!, 0) : null;
      const cpuPct = processes.every(p => p.cpuPct !== null) ? round(processes.reduce((sum, p) => sum + p.cpuPct!, 0)) : null;
      const video = videoStats(stats ?? null);
      const total = totals.get(phase) ?? { samples: 0, cpuSamples: 0, cpu: 0, peakRssKiB: 0 };
      total.samples++;
      // CPU covers the preceding interval. Exclude transitions from phase averages.
      const missingStats = (phase === "playing" || phase === "paused") && !video;
      if (!missingStats && previousPhase === phase && cpuPct !== null) { total.cpu += cpuPct; total.cpuSamples++; }
      previousPhase = missingStats ? undefined : phase;
      if (rssKiB !== null) total.peakRssKiB = Math.max(total.peakRssKiB, rssKiB);
      totals.set(phase, total);
      log({ event: "sample", time, phase, processes, cpuPct, rssKiB, systemGpuPct: gpuUtilization(gpu),
        thermal: state.thermal, onBattery: state.onBattery, driveReadBytesPerSec: state.driveReadBytesPerSec,
        prefetchBytes: state.prefetchBytes, video, missingStats });
    } catch { log({ event: "sample-unavailable" }); }
    finally { sampling = false; }
  }

  void sample();
  const timer = setInterval(sample, INTERVAL_MS);
  timer.unref();
  return () => {
    if (stopped) return;
    clearInterval(timer);
    setPlaybackProfileListener();
    for (const [phase, total] of totals) {
      log({ event: "summary", phase, samples: total.samples, cpuSamples: total.cpuSamples,
        meanCpuPct: total.cpuSamples ? round(total.cpu / total.cpuSamples) : null, peakRssKiB: total.peakRssKiB || null });
    }
    log({ event: "stop" });
    stopped = true;
  };
}
