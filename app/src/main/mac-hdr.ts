import { execFile } from "node:child_process";
import { screen, type BrowserWindow } from "electron";

export interface MacHdrDisplay {
  name: string;
  supported: boolean;
  automatic: boolean;
  active: boolean;
}

// System frameworks need no compiler in packaged apps. Match the Lumex
// display ID rather than the helper process's main screen.
const query = String.raw`
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
function run(args) {
  var screens = $.NSScreen.screens;
  for (var i = 0; i < screens.count; i++) {
    var s = screens.objectAtIndex(i);
    var id = ObjC.unwrap(s.deviceDescription.objectForKey("NSScreenNumber"));
    if (String(id) !== args[0]) continue;
    var edr = Number(s.maximumPotentialExtendedDynamicRangeColorComponentValue) > 1;
    return JSON.stringify({
      name: ObjC.unwrap(s.localizedName),
      supported: edr,
      automatic: Boolean($.CGDisplayIsBuiltin(id)),
      active: edr
    });
  }
  return "null";
}`;

// External HDR monitors report maximumPotentialExtendedDynamicRangeColorComponentValue === 1
// while macOS HDR is switched off (SDR mode). Query AppleCLCD2 DisplayAttributes from IORegistry
// to see if the panel actually advertises HDR EOTF / static metadata support.
async function ioregSupportsHdr(displayName: string): Promise<boolean> {
  if (!displayName) return false;
  return new Promise((resolve) => {
    execFile("/usr/sbin/ioreg", ["-rw0", "-c", "AppleCLCD2", "-k", "DisplayAttributes"],
      { timeout: 5000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
        if (error || !stdout) { resolve(false); return; }
        const escaped = displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const namePattern = new RegExp(`"ProductName"\\s*=\\s*"${escaped}"`, "i");
        for (const line of stdout.split("\n")) {
          if (!line.includes('"DisplayAttributes"')) continue;
          if (!namePattern.test(line)) continue;
          const supports = /"(SupportsPQEOTF|SupportsHLGEOTF|SupportsHDRStaticMetadataType1)"\s*=\s*Yes/i.test(line);
          resolve(supports);
          return;
        }
        resolve(false);
      });
  });
}

const MAC_HDR_READY_CACHE_MS = 30_000;
const MAC_HDR_INACTIVE_CACHE_MS = 5_000;
const FOCUS_REPREWARM_MIN_MS = 5_000;
let cachedMacHdr: { displayId: number; status: MacHdrDisplay; checkedAt: number } | null = null;
let inFlightMacQuery: { displayId: number; promise: Promise<MacHdrDisplay | null> } | null = null;

function resolveMacDisplayId(window: BrowserWindow | null): number | null {
  try {
    const display = window && !window.isDestroyed()
      ? screen.getDisplayMatching(window.getBounds()) : screen.getPrimaryDisplay();
    return display.id;
  } catch {
    return null;
  }
}

/** Drops the cached macOS display HDR state; optionally refreshes it in the background if one was warm. */
export function invalidateMacHdrCache(reprewarmWindow?: BrowserWindow | null, options?: { fromFocus?: boolean }): void {
  const prev = cachedMacHdr;
  if (options?.fromFocus && prev && Date.now() - prev.checkedAt < FOCUS_REPREWARM_MIN_MS) return;
  cachedMacHdr = null;
  if (prev && reprewarmWindow && !reprewarmWindow.isDestroyed() && process.platform === "darwin") {
    prewarmMacHdr(reprewarmWindow);
  }
}

/** Starts a background macOS HDR display query if none is fresh or in flight. */
export function prewarmMacHdr(window: BrowserWindow | null): void {
  if (process.platform !== "darwin") return;
  void macHdr(window).catch(() => null);
}

async function runMacHdrQuery(displayId: number): Promise<MacHdrDisplay | null> {
  const result = await new Promise<MacHdrDisplay | null>((resolve) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", query, String(displayId)],
      { timeout: 5000, maxBuffer: 16 * 1024, encoding: "utf8" }, (error, stdout) => {
        if (error) { resolve(null); return; }
        try {
          const value = JSON.parse(stdout);
          resolve(value && typeof value.name === "string" && typeof value.supported === "boolean"
            && typeof value.automatic === "boolean" && typeof value.active === "boolean" ? value : null);
        } catch { resolve(null); }
      });
  });
  if (result && !result.supported && !result.automatic && !result.active) {
    if (await ioregSupportsHdr(result.name)) {
      return { ...result, supported: true };
    }
  }
  return result;
}

/** Query the macOS display containing Lumex, using a short TTL cache invalidated on display/window changes. */
export async function macHdr(window: BrowserWindow | null): Promise<MacHdrDisplay | null> {
  if (process.platform !== "darwin") return null;
  const displayId = resolveMacDisplayId(window);
  if (displayId === null) return null;

  const now = Date.now();
  if (cachedMacHdr && cachedMacHdr.displayId === displayId) {
    const ready = cachedMacHdr.status.active || cachedMacHdr.status.automatic || !cachedMacHdr.status.supported;
    const ttl = ready ? MAC_HDR_READY_CACHE_MS : MAC_HDR_INACTIVE_CACHE_MS;
    if (now - cachedMacHdr.checkedAt < ttl) return cachedMacHdr.status;
  }

  if (inFlightMacQuery && inFlightMacQuery.displayId === displayId) return inFlightMacQuery.promise;

  const promise = runMacHdrQuery(displayId).then((status) => {
    if (status) cachedMacHdr = { displayId, status, checkedAt: Date.now() };
    return status;
  }).catch(() => null).finally(() => {
    if (inFlightMacQuery?.promise === promise) inFlightMacQuery = null;
  });
  inFlightMacQuery = { displayId, promise };
  return promise;
}
