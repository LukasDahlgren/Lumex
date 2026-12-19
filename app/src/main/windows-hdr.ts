import { execFile } from "node:child_process";
import path from "node:path";
import { tracePlayback } from "./playback-trace";

export interface HdrDisplay {
  name: string;
  target: string;
  supported: boolean;
  enabled: boolean;
}

// Windows CCD APIs, defined by wingdi.h. INFO_2 distinguishes HDR from WCG on
// newer Windows versions; the original API is needed on Windows 10.
// Keep the helper embedded so packaged apps need no compiler or extra binary.
const nativeSource = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class LumexHdr {
  [StructLayout(LayoutKind.Sequential)] struct Luid { public uint Low; public int High; }
  [StructLayout(LayoutKind.Sequential)] struct Header { public uint Type, Size; public Luid Adapter; public uint Id; }
  [StructLayout(LayoutKind.Sequential)] struct Source { public Luid Adapter; public uint Id, Mode, Status; }
  [StructLayout(LayoutKind.Sequential)] struct Rational { public uint Numerator, Denominator; }
  [StructLayout(LayoutKind.Sequential)] struct Target {
    public Luid Adapter; public uint Id, Mode, Technology, Rotation, Scaling;
    public Rational Refresh; public uint ScanLine, Available, Status;
  }
  [StructLayout(LayoutKind.Sequential)] struct DisplayPath { public Source Source; public Target Target; public uint Flags; }
  [StructLayout(LayoutKind.Explicit, Size = 64)] struct Mode { [FieldOffset(0)] public uint Type; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct SourceName {
    public Header Header; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct TargetName {
    public Header Header; public uint Flags, Technology; public ushort Manufacturer, Product; public uint Connector;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string FriendlyName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DevicePath;
  }
  [StructLayout(LayoutKind.Sequential)] struct ColorInfo { public Header Header; public uint Flags, Encoding, Bits; }
  [StructLayout(LayoutKind.Sequential)] struct ColorInfo2 { public Header Header; public uint Flags, Encoding, Bits, ActiveMode; }
  [StructLayout(LayoutKind.Sequential)] struct ColorState { public Header Header; public uint Enabled; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct MonitorInfo {
    public uint Size; public Rect Monitor, Work; public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Device;
  }
  [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
  [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint paths, [Out] DisplayPath[] pathArray, ref uint modes, [Out] Mode[] modeArray, IntPtr topology);
  [DllImport("user32.dll", EntryPoint = "DisplayConfigGetDeviceInfo")] static extern int GetSource(ref SourceName info);
  [DllImport("user32.dll", EntryPoint = "DisplayConfigGetDeviceInfo")] static extern int GetTarget(ref TargetName info);
  [DllImport("user32.dll", EntryPoint = "DisplayConfigGetDeviceInfo")] static extern int GetColor(ref ColorInfo info);
  [DllImport("user32.dll", EntryPoint = "DisplayConfigGetDeviceInfo")] static extern int GetColor2(ref ColorInfo2 info);
  [DllImport("user32.dll", EntryPoint = "DisplayConfigSetDeviceInfo")] static extern int SetColor(ref ColorState info);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);

  public class Result {
    public string name, target;
    public bool supported, enabled;
  }
  static Header MakeHeader(uint type, Type structure, Luid adapter, uint id) {
    return new Header { Type = type, Size = (uint)Marshal.SizeOf(structure), Adapter = adapter, Id = id };
  }
  static string Key(Target target) {
    return target.Adapter.Low + ":" + target.Adapter.High + ":" + target.Id;
  }
  static Result Read(Target target, string name, out bool modern) {
    var info2 = new ColorInfo2 { Header = MakeHeader(15, typeof(ColorInfo2), target.Adapter, target.Id) };
    modern = GetColor2(ref info2) == 0;
    if (modern) return new Result { name = name, target = Key(target),
      supported = (info2.Flags & 16) != 0, enabled = info2.ActiveMode == 2 };
    var info = new ColorInfo { Header = MakeHeader(9, typeof(ColorInfo), target.Adapter, target.Id) };
    int error = GetColor(ref info);
    if (error != 0) throw new Exception("HDR query failed: " + error);
    return new Result { name = name, target = Key(target),
      supported = (info.Flags & 1) != 0 && (info.Flags & 8) == 0, enabled = (info.Flags & 2) != 0 };
  }
  public static Result Run(long window, string selectedTarget, int action) {
    var monitor = new MonitorInfo { Size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
    if (!GetMonitorInfo(MonitorFromWindow(new IntPtr(window), 1), ref monitor)) throw new Exception("Display not found");
    // A topology change between the sizing and query calls requires a fresh buffer.
    for (int attempt = 0; attempt < 3; attempt++) {
      uint pathCount, modeCount;
      int error = GetDisplayConfigBufferSizes(2, out pathCount, out modeCount);
      if (error != 0) throw new Exception("Display sizing failed: " + error);
      var paths = new DisplayPath[pathCount]; var modes = new Mode[modeCount];
      error = QueryDisplayConfig(2, ref pathCount, paths, ref modeCount, modes, IntPtr.Zero);
      if (error == 122) continue;
      if (error != 0) throw new Exception("Display query failed: " + error);
      DisplayPath? selected = null;
      for (int i = 0; i < pathCount; i++) {
        var item = paths[i];
        if (selectedTarget.Length > 0) {
          if (Key(item.Target) != selectedTarget) continue;
        } else {
          var source = new SourceName { Header = MakeHeader(1, typeof(SourceName), item.Source.Adapter, item.Source.Id) };
          if (GetSource(ref source) != 0 || source.Name != monitor.Device) continue;
        }
        // Mirrored displays can share a source. Do not guess which one to change.
        if (selected.HasValue) throw new Exception("Multiple displays share this desktop");
        selected = item;
      }
      if (!selected.HasValue) throw new Exception("Display no longer connected");
      var target = selected.Value.Target;
      var name = new TargetName { Header = MakeHeader(2, typeof(TargetName), target.Adapter, target.Id) };
      string label = GetTarget(ref name) == 0 && !String.IsNullOrWhiteSpace(name.FriendlyName) ? name.FriendlyName : monitor.Device;
      bool modern;
      var result = Read(target, label, out modern);
      if (action == 0) return result;
      bool wantEnabled = action > 0;
      if (wantEnabled && (result.enabled || !result.supported)) return result;
      if (!wantEnabled && !result.enabled) return result;
      var state = new ColorState { Header = MakeHeader(modern ? 16u : 10u, typeof(ColorState), target.Adapter, target.Id), Enabled = wantEnabled ? 1u : 0u };
      error = SetColor(ref state);
      if (error != 0) throw new Exception((wantEnabled ? "Enabling" : "Disabling") + " HDR failed: " + error);
      // Verify actual HDR output, including policy/driver restrictions.
      for (int poll = 0; poll < 20; poll++) {
        Thread.Sleep(100);
        result = Read(target, label, out modern);
        if (result.enabled == wantEnabled) break;
      }
      return result;
    }
    throw new Exception("Display configuration is changing");
  }
}
`;

export interface WindowsHdrOptions {
  /** Return a cached `enabled: true` status immediately even if stale, refreshing in the background. */
  allowStaleEnabled?: boolean;
}

const HDR_ENABLED_CACHE_MS = 30_000;
const HDR_DISABLED_CACHE_MS = 5_000;
const FOCUS_REPREWARM_MIN_MS = 5_000;
let cacheGeneration = 0;
let cachedHdr: { hwnd: string; status: HdrDisplay; checkedAt: number; stale: boolean } | null = null;
let inFlightQuery: { hwnd: string; generation: number; promise: Promise<HdrDisplay | null> } | null = null;

function parseHwnd(handle: Buffer): string {
  return handle.length >= 8 ? handle.readBigUInt64LE().toString() : handle.readUInt32LE().toString();
}

function startWindowsHdrQuery(hwnd: string, reason: string): Promise<HdrDisplay | null> {
  if (inFlightQuery && inFlightQuery.hwnd === hwnd && inFlightQuery.generation === cacheGeneration) {
    return inFlightQuery.promise;
  }
  const generation = cacheGeneration;
  const started = Date.now();
  tracePlayback(`windows HDR: query started (${reason})`);
  const promise = runWindowsHdrScript(hwnd).then((status) => {
    tracePlayback(`windows HDR: query ${status ? (status.enabled ? "says on" : "says off") : "failed"} after ${Date.now() - started}ms${generation === cacheGeneration ? "" : " (discarded: display changed)"}`);
    if (status && generation === cacheGeneration) {
      cachedHdr = { hwnd, status, checkedAt: Date.now(), stale: false };
    }
    return status;
  }).finally(() => {
    if (inFlightQuery?.promise === promise) inFlightQuery = null;
  });
  inFlightQuery = { hwnd, generation, promise };
  return promise;
}

/**
 * Refreshes or drops the cached Windows display HDR state.
 * Focus events keep the last known status while refreshing in the background so a click
 * straight onto Play does not block on PowerShell. Display and monitor changes drop the
 * cached status first and immediately refresh in the background when a handle is given.
 */
export function invalidateWindowsHdrCache(reprewarmHandle?: Buffer, options?: { fromFocus?: boolean }): void {
  if (options?.fromFocus) {
    if (cachedHdr && !cachedHdr.stale && Date.now() - cachedHdr.checkedAt < FOCUS_REPREWARM_MIN_MS) return;
    tracePlayback("windows HDR: window focused, refreshing in the background");
    if (cachedHdr) cachedHdr.stale = true;
    if (reprewarmHandle && process.platform === "win32") {
      prewarmWindowsHdr(reprewarmHandle);
    }
    return;
  }
  cacheGeneration += 1;
  tracePlayback(`windows HDR: cache dropped (display or monitor change)${cachedHdr ? "" : ", was empty"}`);
  cachedHdr = null;
  inFlightQuery = null;
  if (reprewarmHandle && process.platform === "win32") {
    prewarmWindowsHdr(reprewarmHandle);
  }
}

/** Starts a background Windows HDR display query if none is fresh or in flight. */
export function prewarmWindowsHdr(handle: Buffer): void {
  if (process.platform !== "win32") return;
  void windowsHdr(handle).catch(() => null);
}

function runWindowsHdrScript(hwnd: string, target?: string, mode: "enable" | "disable" = "enable"): Promise<HdrDisplay | null> {
  // Only numeric HWND/target values enter this script; movie names never do.
  const action = target === undefined ? 0 : mode === "disable" ? -1 : 1;
  const script = `$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [Text.Encoding]::UTF8\nAdd-Type -TypeDefinition @'\n${nativeSource}\n'@\n[LumexHdr]::Run(${hwnd}, '${target ?? ""}', ${action}) | ConvertTo-Json -Compress`;
  const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve) => {
    execFile(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, encoding: "utf8" }, (error, stdout) => {
        if (error) { resolve(null); return; }
        try {
          const value = JSON.parse(stdout.replace(/^\uFEFF/, "").trim());
          resolve(typeof value.name === "string" && typeof value.target === "string"
            && typeof value.supported === "boolean" && typeof value.enabled === "boolean" ? value : null);
        } catch { resolve(null); }
      });
  });
}

/** Query the display containing Lumex, or enable/disable HDR on the previously selected target. */
export function windowsHdr(
  handle: Buffer,
  target?: string,
  mode: "enable" | "disable" = "enable",
  options?: WindowsHdrOptions,
): Promise<HdrDisplay | null> {
  if (process.platform !== "win32") return Promise.resolve(null);
  if (target !== undefined && !/^\d+:-?\d+:\d+$/.test(target)) return Promise.resolve(null);
  const hwnd = parseHwnd(handle);

  if (target !== undefined) {
    cacheGeneration += 1;
    const generation = cacheGeneration;
    cachedHdr = null;
    inFlightQuery = null;
    return runWindowsHdrScript(hwnd, target, mode).then((status) => {
      if (status && generation === cacheGeneration) {
        cachedHdr = { hwnd, status, checkedAt: Date.now(), stale: false };
      }
      return status;
    });
  }

  const now = Date.now();
  if (cachedHdr && cachedHdr.hwnd === hwnd) {
    const ttl = cachedHdr.status.enabled ? HDR_ENABLED_CACHE_MS : HDR_DISABLED_CACHE_MS;
    const fresh = !cachedHdr.stale && now - cachedHdr.checkedAt < ttl;
    if (fresh) return Promise.resolve(cachedHdr.status);
    if (options?.allowStaleEnabled && cachedHdr.status.enabled) {
      tracePlayback(`windows HDR: using the stored answer (on, ${Math.round((now - cachedHdr.checkedAt) / 1000)} s old), refreshing in the background`);
      void startWindowsHdrQuery(hwnd, "stale on play");
      return Promise.resolve(cachedHdr.status);
    }
  }
  const why = !cachedHdr ? "nothing stored" : cachedHdr.hwnd !== hwnd ? "stored for another window"
    : `stored answer ${cachedHdr.status.enabled ? "on" : "off"}${cachedHdr.stale ? ", stale" : ""}, ${Math.round((now - cachedHdr.checkedAt) / 1000)} s old`;
  if (inFlightQuery?.hwnd === hwnd && inFlightQuery.generation === cacheGeneration) {
    if (options?.allowStaleEnabled) tracePlayback(`windows HDR: joining a query already running (${why})`);
    return inFlightQuery.promise;
  }
  return startWindowsHdrQuery(hwnd, options?.allowStaleEnabled ? `play: ${why}` : "background");
}
