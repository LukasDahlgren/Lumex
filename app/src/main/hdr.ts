import { shell, type BrowserWindow } from "electron";
import type { HdrPromptOptions, MediaMeta } from "../shared/types";
import { macHdr } from "./mac-hdr";
import { windowsHdr } from "./windows-hdr";
import { showHdrPrompt } from "./hdr-prompt";

export function movieHdr(name: string, meta?: MediaMeta | null): string | null {
  if (meta?.hdr) return meta.hdr === "SDR" ? null : meta.hdr;
  // Use release tags only when probe metadata is unavailable. 4K/10-bit alone
  // do not imply HDR, and an explicit SDR probe always takes precedence.
  const tags = name.replace(/\.[^.]+$/, "").replace(/[._\[\]()-]+/g, " ");
  const match = tags.match(/\b(HDR10\+?|HDR|HLG|Dolby\s*Vision|DoVi|DV)(?![a-z0-9])/i);
  return match ? match[1] : null;
}

// "Play anyway" on the SDR warning silences it until Lumex restarts, so a user
// who keeps HDR on is reminded once rather than before every SDR movie.
let sdrOnHdrAcknowledged = false;

/** Test hook: forget the per-session SDR-on-HDR acknowledgement. */
export function resetSdrOnHdrWarning(): void {
  sdrOnHdrAcknowledged = false;
}

/** Warn when a probe-confirmed SDR movie is about to play on a display with HDR switched on. */
async function prepareSdrPlayback(window: BrowserWindow | null): Promise<boolean> {
  if (sdrOnHdrAcknowledged) return true;
  const ask = (options: Omit<HdrPromptOptions, "format">) => showHdrPrompt(window, { ...options, format: "SDR" });
  let displayName: string;
  let settingsUrl: string;
  let settingsLabel: string;
  let fix: string;
  if (process.platform === "darwin") {
    const display = await macHdr(window);
    // Built-in displays map SDR automatically; only a manually enabled external HDR mode matters.
    if (!display || display.automatic || !display.active) return true;
    displayName = display.name;
    settingsUrl = "x-apple.systempreferences:com.apple.Displays-Settings.extension";
    settingsLabel = "Open Displays settings";
    fix = "Turn off High Dynamic Range for this screen in System Settings > Displays";
  } else if (process.platform === "win32") {
    const handle = window && !window.isDestroyed() ? window.getNativeWindowHandle() : Buffer.alloc(8);
    const status = await windowsHdr(handle);
    if (!status?.enabled) return true;
    displayName = status.name;
    settingsUrl = "ms-settings:display";
    settingsLabel = "Open display settings";
    fix = "Turn off Use HDR in Windows display settings, or raise SDR content brightness there";
  } else {
    return true;
  }
  const choice = await ask({
    type: "info", title: "SDR movie", message: "HDR is on for an SDR movie",
    detail: `HDR is on for ${displayName}, but this movie is SDR, so it may look dim or washed out. ${fix} for the best picture.\n\nPlay anyway hides this reminder until Lumex restarts.`,
    buttons: ["Play anyway", settingsLabel, "Cancel"], defaultId: 0, cancelId: 2,
  });
  if (choice === 2) return false;
  if (choice === 0) {
    sdrOnHdrAcknowledged = true;
    return true;
  }
  let opened = true;
  try { await shell.openExternal(settingsUrl); }
  catch { opened = false; }
  return (await ask({
    type: "info", title: "SDR movie", message: "Ready to play?",
    detail: opened
      ? "Change the HDR setting for your playback display, then start the movie when you're ready."
      : "Lumex couldn't open display settings. Open them manually to change HDR, then start the movie.",
    buttons: ["Play movie", "Cancel"], defaultId: 0, cancelId: 1,
  })) === 0;
}

/** Run before spawning mpv so the reminder cannot get hidden behind the movie. */
export async function prepareHdrPlayback(name: string, meta: MediaMeta | null | undefined, window: BrowserWindow | null, output: "sdr" | "hdr-capable" = "hdr-capable"): Promise<boolean> {
  if (output === "sdr") return true; // Native GL tone-maps HDR; display HDR cannot enable EDR here.
  const format = movieHdr(name, meta);
  // Only an explicit SDR probe warns; missing metadata never guesses SDR.
  if (!format) return meta?.hdr === "SDR" ? prepareSdrPlayback(window) : true;
  const ask = (options: Omit<HdrPromptOptions, "format">) => showHdrPrompt(window, { ...options, format });
  if (process.platform === "darwin") {
    const display = await macHdr(window);
    if (display && (!display.supported || display.automatic || display.active)) return true;
    const choice = await ask({
      type: "info", title: "HDR movie", message: "Check HDR before watching",
      detail: `${display ? "HDR output is not active on " + display.name + "." : "Lumex couldn't check the playback display."} This movie is tagged ${format}. For an external HDR display, enable High Dynamic Range in System Settings > Displays for the screen you'll watch on. Compatible built-in displays handle HDR automatically with a supported player.`,
      buttons: ["Open Displays settings", "Play movie", "Cancel"], defaultId: 0, cancelId: 2,
    });
    if (choice === 2) return false;
    if (choice === 1) return true;
    let opened = true;
    try { await shell.openExternal("x-apple.systempreferences:com.apple.Displays-Settings.extension"); }
    catch { opened = false; }
    return (await ask({
      type: "info", title: "HDR movie", message: "Ready to play?",
      detail: opened
        ? "Check HDR for your playback display in Displays settings, then start the movie when you're ready."
        : "Lumex couldn't open Displays settings. Open System Settings (or System Preferences) > Displays manually and check HDR for your playback display before starting the movie.",
      buttons: ["Play movie", "Cancel"], defaultId: 0, cancelId: 1,
    })) === 0;
  }
  const handle = window && !window.isDestroyed() ? window.getNativeWindowHandle() : Buffer.alloc(8);
  const status = await windowsHdr(handle);
  if (status?.enabled) return true;
  const canEnable = Boolean(status?.supported);
  const display = status ? ` on ${status.name}` : "";
  const detail = status
    ? status.supported
      ? `Windows HDR is off${display}. Enable it before starting this ${format} movie. HDR will stay on after playback.`
      : `Windows reports that HDR is unavailable${display}. You can still play the movie with the player's tone mapping, or check your display settings.`
    : `This movie is tagged ${format}. Lumex couldn't check your display's HDR setting. Make sure HDR is enabled before watching.`;
  const choice = await ask({
    type: "info", title: "HDR movie", message: canEnable ? "Turn on HDR for this movie?" : "Check HDR before watching",
    detail: detail + (status ? "\n\nThis is the display containing Lumex. If mpv opens on another display, check HDR there too." : ""),
    buttons: [canEnable ? "Enable HDR & play" : process.platform === "win32" ? "Open display settings" : "Play movie", "Play anyway", "Cancel"],
    defaultId: 0, cancelId: 2,
  });
  if (choice === 2) return false;
  if (choice === 1 || process.platform !== "win32") return true;
  if (canEnable && status) {
    const enabled = await windowsHdr(handle, status.target);
    if (enabled?.enabled) return true;
    const fallback = await ask({
      type: "warning", title: "HDR couldn't be enabled", message: "Windows didn't confirm that HDR is on.",
      detail: "You can enable HDR in Windows display settings, or continue with the player's tone mapping.",
      buttons: ["Open display settings", "Play anyway", "Cancel"], defaultId: 0, cancelId: 2,
    });
    if (fallback === 2) return false;
    if (fallback === 1) return true;
  }
  await shell.openExternal("ms-settings:display");
  // Let the user finish changing settings before launching the player.
  return (await ask({ type: "info", title: "HDR movie", message: "Ready to play?",
    detail: "Enable HDR for your playback display in Windows settings, then start the movie.",
    buttons: ["Play movie", "Cancel"], defaultId: 0, cancelId: 1 })) === 0;
}
