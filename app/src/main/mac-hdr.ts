import { execFile } from "node:child_process";
import { screen, type BrowserWindow } from "electron";

export interface MacHdrDisplay {
  name: string;
  supported: boolean;
  automatic: boolean;
  active: boolean;
}

// System frameworks need no compiler in packaged apps. Match the GWatch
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
    return JSON.stringify({
      name: ObjC.unwrap(s.localizedName),
      supported: Number(s.maximumPotentialExtendedDynamicRangeColorComponentValue) > 1,
      automatic: Boolean($.CGDisplayIsBuiltin(id)),
      active: Number(s.maximumReferenceExtendedDynamicRangeColorComponentValue) > 1
    });
  }
  return "null";
}`;

/** Recheck each playback to account for window moves and display changes. */
export async function macHdr(window: BrowserWindow | null): Promise<MacHdrDisplay | null> {
  if (process.platform !== "darwin") return null;
  try {
    const display = window && !window.isDestroyed()
      ? screen.getDisplayMatching(window.getBounds()) : screen.getPrimaryDisplay();
    return await new Promise((resolve) => {
      execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", query, String(display.id)],
        { timeout: 5000, maxBuffer: 16 * 1024, encoding: "utf8" }, (error, stdout) => {
          if (error) { resolve(null); return; }
          try {
            const value = JSON.parse(stdout);
            resolve(value && typeof value.name === "string" && typeof value.supported === "boolean"
              && typeof value.automatic === "boolean" && typeof value.active === "boolean" ? value : null);
          } catch { resolve(null); }
        });
    });
  } catch { return null; }
}
