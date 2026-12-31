import type { ActivePlayback, OverlayStats } from "../shared/types";
import { onLabsChanged } from "./labs";
import { setPlaybackProfileListener } from "./playback-trace";

/** Shared by `--profile-mac` and `--profile-windows`. Each platform supplies how processes and the GPU are read. */
export const PROFILE_INTERVAL_MS = 2000;
export type ProfilePhase = ActivePlayback["status"] | "idle";

export interface ProfilePlayer {
  pid: number;
  phase: ProfilePhase;
  /** Sandbox launcher that waits on the player (Windows). Counted in totals as its own role. */
  launcherPid?: number;
  getStats?: (signal: AbortSignal) => Promise<OverlayStats | null>;
}

export interface ProfileSnapshot {
  electron: { pid: number; type: string; cpu: { idleWakeupsPerSecond?: number } }[];
  players: ProfilePlayer[];
  streamPid: number | null;
  thermal: string;
  onBattery: boolean;
  driveReadBytesPerSec: number;
  prefetchBytes: number;
}

export interface ProcessReading {
  cpuMs: number;
  rssKiB: number;
  /** Platform extras copied into the process row as they are, such as Windows private bytes and GPU use. */
  extra?: Record<string, unknown>;
}

export interface ProbeReading {
  processes: Map<number, ProcessReading>;
  /** System-wide values copied into the sample row, such as `systemGpuPct`. */
  system: Record<string, unknown>;
  /** `performance.now()` when the counters were read, if that can lag the start of the sample. */
  at?: number;
}

export type ProfileProbe = (pids: number[]) => Promise<ProbeReading>;

export function videoStats(raw: OverlayStats | null) {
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

/** mpv's `vo-passes` (nanoseconds per pass) as the macOS helper reports it: an average total and the six costliest passes. */
export function summarizeVoPasses(node: unknown): OverlayStats {
  if (!node || typeof node !== "object") return {};
  const lists = node as Record<string, unknown>;
  const list = Array.isArray(lists.fresh) ? lists.fresh : Array.isArray(lists.frame) ? lists.frame : null;
  if (!list?.length) return {};
  let totalNs = 0;
  const passes: { desc: string; ns: number }[] = [];
  for (const pass of list) {
    if (!pass || typeof pass !== "object") continue;
    const { desc, avg, last } = pass as Record<string, unknown>;
    const ns = typeof avg === "number" && avg >= 0 ? avg : typeof last === "number" && last >= 0 ? last : -1;
    if (ns < 0) continue;
    totalNs += ns;
    if (typeof desc === "string" && desc) passes.push({ desc, ns });
  }
  const stats: OverlayStats = { "vo-passes-avg-ms": Math.round(totalNs / 1e4) / 100 };
  const parts = passes.sort((a, b) => b.ns - a.ns).slice(0, 6).flatMap(({ desc, ns }) => {
    const clean = desc.replace(/[^A-Za-z0-9 _.:()\-+%,]/g, "").slice(0, 28);
    return clean ? [`${clean}:${(ns / 1e6).toFixed(2)}ms`] : [];
  });
  if (parts.length) stats["vo-passes-summary"] = parts.join(", ").slice(0, 240);
  return stats;
}

// Never forward free-form trace text. It can contain paths, URLs or untrusted player messages.
export function playbackEvent(detail: string) {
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
export function startProfileSampler(snapshot: () => ProfileSnapshot, probe: ProfileProbe,
  write: (line: string) => void, onStop?: () => void): () => void {
  const session = Date.now();
  const totals = new Map<ProfilePhase, Totals>();
  let previousPhase: ProfilePhase | undefined;
  let previous = new Map<number, { cpuMs: number; at: number; role: string }>();
  let stopped = false;
  let sampling = false;
  const log = (record: object) => {
    if (!stopped) write(JSON.stringify({ session, time: new Date().toISOString(), ...record }));
  };
  log({ event: "start", intervalMs: PROFILE_INTERVAL_MS });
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
      const started = performance.now();
      const player = state.players.find(p => p.phase !== "idle");
      const phase = player?.phase ?? "idle";
      const roles = new Map(state.electron.map(p => [p.pid, String(p.type)]));
      for (const p of state.players) {
        roles.set(p.pid, "player");
        if (p.launcherPid) roles.set(p.launcherPid, "player-launcher");
      }
      if (state.streamPid) roles.set(state.streamPid, "stream");
      // Use one CPU time scale for Electron and external children. 100% is one logical core.
      const [reading, stats] = await Promise.all([
        probe([...roles.keys()]),
        player?.getStats?.(AbortSignal.timeout(1000)).catch(() => null),
      ]);
      if (stopped) return;
      const at = reading.at ?? started;
      const next = new Map<number, { cpuMs: number; at: number; role: string }>();
      const processes = Array.from(roles, ([pid, role]) => {
        const row = reading.processes.get(pid);
        const last = previous.get(pid);
        const cpuMs = row?.cpuMs ?? NaN;
        if (Number.isFinite(cpuMs)) next.set(pid, { cpuMs, at, role });
        const cpuPct = last && last.role === role && cpuMs >= last.cpuMs && at > last.at
          ? round(100 * (cpuMs - last.cpuMs) / (at - last.at)) : null;
        const wakeups = state.electron.find(p => p.pid === pid)?.cpu.idleWakeupsPerSecond;
        return { role, pid, cpuPct, rssKiB: row?.rssKiB ?? null, wakeupsPerSec: last ? wakeups : undefined, ...row?.extra };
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
      log({ event: "sample", time, phase, processes, cpuPct, rssKiB, ...reading.system,
        thermal: state.thermal, onBattery: state.onBattery, driveReadBytesPerSec: state.driveReadBytesPerSec,
        prefetchBytes: state.prefetchBytes, video, missingStats });
    } catch { log({ event: "sample-unavailable" }); }
    finally { sampling = false; }
  }

  void sample();
  const timer = setInterval(sample, PROFILE_INTERVAL_MS);
  timer.unref();
  const stop = () => {
    if (stopped) return;
    unsubscribeLabs();
    clearInterval(timer);
    setPlaybackProfileListener();
    for (const [phase, total] of totals) {
      log({ event: "summary", phase, samples: total.samples, cpuSamples: total.cpuSamples,
        meanCpuPct: total.cpuSamples ? round(total.cpu / total.cpuSamples) : null, peakRssKiB: total.peakRssKiB || null });
    }
    log({ event: "stop" });
    stopped = true;
    onStop?.();
  };
  const unsubscribeLabs = onLabsChanged((next, _prev, changed) => {
    if (changed.includes("diagnostics") && !next.diagnostics) {
      stop();
    }
  });
  return stop;
}
