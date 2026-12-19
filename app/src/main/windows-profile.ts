import { spawn } from "node:child_process";
import path from "node:path";
import { diagnosticLog } from "./diagnostic-log";
import { startProfileSampler, type ProbeReading, type ProcessReading, type ProfileProbe, type ProfileSnapshot } from "./profile-sampler";

export function windowsProfileEnabled(platform = process.platform, args = process.argv): boolean {
  return platform === "win32" && args.includes("--profile-windows");
}

/**
 * One NtQuerySystemInformation call reads CPU time, memory and context switches for every process
 * without opening handles, so the AppContainer player and dwm.exe are readable too. GPU use comes
 * from the "GPU Engine" counters, whose instance names carry the owning PID.
 * Offsets are SYSTEM_PROCESS_INFORMATION / SYSTEM_THREAD_INFORMATION on 64-bit Windows.
 */
const PROBE_SOURCE = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

public static class LumexProfileProbe {
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buffer, int length, out int needed);
    static IntPtr buffer = IntPtr.Zero;
    static int bufferSize = 0;
    static PerformanceCounterCategory gpu;
    static bool gpuFailed;
    static Dictionary<string, long[]> lastGpu;
    static readonly Regex gpuName = new Regex(@"^pid_(\d+)_luid_(0x[0-9a-fA-F]+_0x[0-9a-fA-F]+)_phys_(\d+)_eng_(\d+)_engtype_([A-Za-z0-9 _]{0,24})$");
    static readonly long self = Process.GetCurrentProcess().Id;

    static bool Query() {
        for (int attempt = 0; attempt < 6; attempt++) {
            if (buffer == IntPtr.Zero) { bufferSize = Math.Max(bufferSize, 2 << 20); buffer = Marshal.AllocHGlobal(bufferSize); }
            int needed;
            int status = NtQuerySystemInformation(5, buffer, bufferSize, out needed);
            if (status == 0) return true;
            if ((uint)status != 0xC0000004u) return false;
            Marshal.FreeHGlobal(buffer);
            buffer = IntPtr.Zero;
            bufferSize = Math.Max(needed + (256 << 10), bufferSize * 2);
        }
        return false;
    }

    static string N(double value) { return value.ToString("0.###", CultureInfo.InvariantCulture); }

    public static string Sample(string line) {
        string seq = "0";
        var wanted = new HashSet<long>();
        string[] head = line.Split('|');
        if (head.Length == 2) {
            long s;
            if (long.TryParse(head[0], NumberStyles.None, CultureInfo.InvariantCulture, out s)) seq = s.ToString(CultureInfo.InvariantCulture);
            foreach (string part in head[1].Split(',')) {
                long pid;
                if (long.TryParse(part.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out pid) && pid > 0) wanted.Add(pid);
            }
        }
        var sb = new StringBuilder("{\"seq\":" + seq + ",\"processes\":[");
        bool first = true;
        if (IntPtr.Size == 8 && Query()) {
            int offset = 0;
            while (true) {
                IntPtr entry = IntPtr.Add(buffer, offset);
                int next = Marshal.ReadInt32(entry, 0);
                int threads = Marshal.ReadInt32(entry, 4);
                long pid = Marshal.ReadInt64(entry, 80);
                int nameBytes = (ushort)Marshal.ReadInt16(entry, 56);
                IntPtr namePtr = Marshal.ReadIntPtr(entry, 64);
                bool dwm = nameBytes == 14 && namePtr != IntPtr.Zero &&
                    string.Equals(Marshal.PtrToStringUni(namePtr, 7), "dwm.exe", StringComparison.OrdinalIgnoreCase);
                if (wanted.Contains(pid) || pid == self || dwm) {
                    long switches = 0;
                    for (int t = 0; t < threads; t++) switches += (uint)Marshal.ReadInt32(entry, 256 + t * 80 + 64);
                    double cpuMs = (Marshal.ReadInt64(entry, 40) + Marshal.ReadInt64(entry, 48)) / 10000.0;
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append("{\"pid\":").Append(pid)
                      .Append(",\"kind\":\"").Append(pid == self ? "self" : dwm ? "dwm" : "app").Append('"')
                      .Append(",\"cpuMs\":").Append(N(cpuMs))
                      .Append(",\"wsKiB\":").Append(Marshal.ReadInt64(entry, 144) / 1024)
                      .Append(",\"privateWsKiB\":").Append(Marshal.ReadInt64(entry, 8) / 1024)
                      .Append(",\"privateKiB\":").Append(Marshal.ReadInt64(entry, 184) / 1024)
                      .Append(",\"threads\":").Append(threads)
                      .Append(",\"ctxSwitches\":").Append(switches).Append('}');
                }
                if (next <= 0) break;
                offset += next;
            }
        }
        sb.Append(']');
        AppendGpu(sb);
        sb.Append('}');
        return sb.ToString();
    }

    static void AppendGpu(StringBuilder sb) {
        if (gpuFailed) return;
        try {
            if (gpu == null) gpu = new PerformanceCounterCategory("GPU Engine");
            InstanceDataCollection util = null;
            foreach (InstanceDataCollection c in gpu.ReadCategory().Values)
                if (string.Equals(c.CounterName, "Utilization Percentage", StringComparison.OrdinalIgnoreCase)) util = c;
            if (util == null) return;
            var current = new Dictionary<string, long[]>();
            foreach (InstanceData d in util.Values) current[d.InstanceName] = new long[] { d.Sample.RawValue, d.Sample.TimeStamp100nSec };
            var previous = lastGpu;
            lastGpu = current;
            if (previous == null) return;
            sb.Append(",\"gpu\":[");
            bool first = true;
            foreach (var pair in current) {
                long[] before;
                if (!previous.TryGetValue(pair.Key, out before)) continue;
                long dt = pair.Value[1] - before[1], dv = pair.Value[0] - before[0];
                if (dt <= 0 || dv <= 0) continue;
                Match m = gpuName.Match(pair.Key);
                if (!m.Success) continue;
                if (!first) sb.Append(',');
                first = false;
                sb.Append('[').Append(m.Groups[1].Value)
                  .Append(",\"").Append(m.Groups[2].Value).Append('_').Append(m.Groups[3].Value).Append('_').Append(m.Groups[4].Value)
                  .Append("\",\"").Append(m.Groups[5].Value).Append("\",").Append(N(Math.Min(100.0, 100.0 * dv / dt))).Append(']');
            }
            sb.Append(']');
        } catch { gpuFailed = true; }
    }
}
`;

const PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${PROBE_SOURCE}
'@
[Console]::Out.WriteLine('ready')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try { [Console]::Out.WriteLine([LumexProfileProbe]::Sample($line)) } catch { [Console]::Out.WriteLine('{}') }
}`;

export type ProbeRequest = (line: string) => Promise<string>;

/** One long-lived PowerShell for the whole session: a cold start per sample would cost more than an idle Lumex. */
function spawnPowerShellProbe(): { request: ProbeRequest; close: () => void } {
  const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(PROBE_SCRIPT, "utf16le").toString("base64")],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  let closed = false;
  let pending = "";
  let readyResolve: (ok: boolean) => void;
  const ready = new Promise<boolean>((resolve) => { readyResolve = resolve; });
  const readyTimer = setTimeout(() => readyResolve(false), 20_000);
  readyTimer.unref();
  let waiting: ((line: string) => void) | undefined;
  // The first reply also JIT-compiles the probe and opens the GPU counters.
  let timeoutMs = 6000;
  const finish = () => { closed = true; readyResolve(false); waiting?.(""); waiting = undefined; };
  child.once("error", finish);
  child.once("exit", finish);
  child.stdin!.on("error", () => {});
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    pending += chunk;
    if (pending.length > 1 << 20) { pending = ""; return; }
    let newline: number;
    while ((newline = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, newline).replace(/^\uFEFF/, "").trim();
      pending = pending.slice(newline + 1);
      if (line === "ready") { clearTimeout(readyTimer); readyResolve(true); continue; }
      const deliver = waiting;
      waiting = undefined;
      deliver?.(line);
    }
  });
  return {
    async request(line) {
      if (closed || !(await ready) || closed) return "";
      return new Promise<string>((resolve) => {
        const timer = setTimeout(() => { if (waiting === done) waiting = undefined; resolve(""); }, timeoutMs);
        timeoutMs = 1500;
        timer.unref();
        const done = (reply: string) => { clearTimeout(timer); resolve(reply); };
        waiting = done;
        child.stdin!.write(line + "\n");
      });
    },
    close() {
      if (closed) return;
      closed = true;
      child.stdin!.end();
      child.kill();
    },
  };
}

const round = (n: number) => Math.round(n * 10) / 10;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * Task Manager's per-process GPU figure: the busiest engine. Adapters report their busiest engine
 * summed over every process, so they include other apps.
 */
export function aggregateGpu(rows: unknown): { perPid: Map<number, { gpuPct: number; gpuEngines: Record<string, number> }>; adapters: number[] } {
  const perPid = new Map<number, { gpuPct: number; gpuEngines: Record<string, number> }>();
  const engines = new Map<string, number>();
  if (!Array.isArray(rows)) return { perPid, adapters: [] };
  const byPidEngine = new Map<string, { pid: number; type: string; pct: number }>();
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 4) continue;
    const [pid, engine, type, pct] = row;
    if (!Number.isSafeInteger(pid) || pid < 0 || typeof engine !== "string" || !/^0x[0-9a-fA-F]+_0x[0-9a-fA-F]+_\d+_\d+$/.test(engine)
      || typeof type !== "string" || !/^[\w ]{0,24}$/.test(type) || !finite(pct)) continue;
    const key = `${pid}|${engine}`;
    const entry = byPidEngine.get(key) ?? { pid, type: type || "Other", pct: 0 };
    entry.pct += pct;
    byPidEngine.set(key, entry);
    engines.set(engine, (engines.get(engine) ?? 0) + pct);
  }
  for (const { pid, type, pct } of byPidEngine.values()) {
    const value = Math.min(100, pct);
    const current = perPid.get(pid) ?? { gpuPct: 0, gpuEngines: {} };
    current.gpuPct = Math.max(current.gpuPct, value);
    current.gpuEngines[type] = Math.max(current.gpuEngines[type] ?? 0, value);
    perPid.set(pid, current);
  }
  for (const value of perPid.values()) {
    value.gpuPct = round(value.gpuPct);
    for (const type of Object.keys(value.gpuEngines)) value.gpuEngines[type] = round(value.gpuEngines[type]);
  }
  const adapters = new Map<string, number>();
  for (const [engine, pct] of engines) {
    const adapter = engine.split("_").slice(0, 2).join("_");
    adapters.set(adapter, Math.max(adapters.get(adapter) ?? 0, Math.min(100, pct)));
  }
  return { perPid, adapters: [...adapters].sort(([a], [b]) => a.localeCompare(b)).map(([, pct]) => round(pct)) };
}

/** Turns probe replies into readings. Keeps the previous totals to rate dwm, the probe itself and context switches. */
export function createWindowsProbe(request: ProbeRequest, now = () => performance.now()): ProfileProbe {
  let seq = 0;
  let previous = new Map<string, { cpuMs: number; ctxSwitches: number; at: number }>();
  return async (pids) => {
    const id = ++seq;
    const raw = await request(`${id}|${pids.join(",")}`);
    const at = now();
    let reply: Record<string, unknown> = {};
    try { reply = JSON.parse(raw); } catch { /* Missing values stay null. */ }
    if (reply.seq !== id) reply = {};
    const { perPid, adapters } = aggregateGpu(reply.gpu);
    const processes = new Map<number, ProcessReading>();
    const next = new Map<string, { cpuMs: number; ctxSwitches: number; at: number }>();
    const rate = (key: string, cpuMs: number, ctxSwitches: number) => {
      next.set(key, { cpuMs, ctxSwitches, at });
      const last = previous.get(key);
      if (!last || at <= last.at || cpuMs < last.cpuMs || ctxSwitches < last.ctxSwitches) return { cpuPct: null, ctxSwitchesPerSec: null };
      return { cpuPct: round(100 * (cpuMs - last.cpuMs) / (at - last.at)),
        ctxSwitchesPerSec: Math.round(1000 * (ctxSwitches - last.ctxSwitches) / (at - last.at)) };
    };
    let dwm: { cpuMs: number; ctxSwitches: number; wsKiB: number; gpuPct: number } | undefined;
    let profilerCpuPct: number | null = null;
    for (const row of Array.isArray(reply.processes) ? reply.processes : []) {
      if (!row || typeof row !== "object") continue;
      const { pid, kind, cpuMs, wsKiB, privateWsKiB, privateKiB, threads, ctxSwitches } = row as Record<string, unknown>;
      if (!Number.isSafeInteger(pid) || !finite(cpuMs) || !finite(wsKiB) || !finite(ctxSwitches)) continue;
      if (kind === "dwm") {
        // One dwm.exe per session; add them up if Windows reports more.
        dwm = { cpuMs: (dwm?.cpuMs ?? 0) + cpuMs, ctxSwitches: (dwm?.ctxSwitches ?? 0) + ctxSwitches,
          wsKiB: (dwm?.wsKiB ?? 0) + wsKiB, gpuPct: Math.max(dwm?.gpuPct ?? 0, perPid.get(pid as number)?.gpuPct ?? 0) };
        continue;
      }
      if (kind === "self") { profilerCpuPct = rate("self", cpuMs, ctxSwitches).cpuPct; continue; }
      if (!pids.includes(pid as number)) continue;
      const gpu = perPid.get(pid as number);
      processes.set(pid as number, { cpuMs, rssKiB: wsKiB, extra: {
        privateKiB: finite(privateKiB) ? privateKiB : null,
        privateWsKiB: finite(privateWsKiB) ? privateWsKiB : null,
        threads: finite(threads) ? threads : null,
        ctxSwitchesPerSec: rate(`pid:${pid}`, cpuMs, ctxSwitches).ctxSwitchesPerSec,
        gpuPct: gpu?.gpuPct ?? (Array.isArray(reply.gpu) ? 0 : null),
        ...(gpu && Object.keys(gpu.gpuEngines).length ? { gpuEngines: gpu.gpuEngines } : {}),
      } });
    }
    const dwmRate = dwm ? rate("dwm", dwm.cpuMs, dwm.ctxSwitches) : undefined;
    previous = next;
    const reading: ProbeReading = { processes, at, system: {
      systemGpuPct: adapters,
      dwm: dwm ? { cpuPct: dwmRate!.cpuPct, ctxSwitchesPerSec: dwmRate!.ctxSwitchesPerSec, rssKiB: dwm.wsKiB,
        gpuPct: Array.isArray(reply.gpu) ? round(dwm.gpuPct) : null } : null,
      profilerCpuPct,
    } };
    return reading;
  };
}

/** One session per launch. No media reads, window changes or changes to worker limits. */
export function startWindowsProfile(snapshot: () => ProfileSnapshot,
  write = (line: string) => diagnosticLog("windows-profile", line), request?: ProbeRequest): () => void {
  const probe = request ? { request, close: () => {} } : spawnPowerShellProbe();
  return startProfileSampler(snapshot, createWindowsProbe(probe.request), write, probe.close);
}
