import { execFile } from "node:child_process";
import { windowsPowerShell } from "./windows-tools";

/** Activate only the player that this Play action opened. Never move the pointer. */
export function focusPlayerWindow(pid: number | undefined): void {
  if (!pid || !Number.isSafeInteger(pid)) return;
  if (process.platform === "darwin") {
    // mpv is an accessory app: changing ontop does not activate it or switch Spaces.
    // AppKit activation targets our child PID and requires no Accessibility permission.
    const script = `ObjC.import('AppKit');
const player = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
if (!player.isNil()) player.activateWithOptions(3);`;
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], { timeout: 5000 }, (error) => {
      if (error) console.info("[playback] Mac player focus handoff unavailable:", error.message);
    });
    return;
  }
  if (process.platform !== "win32") return;
  const script = `
$ErrorActionPreference = 'Stop'
$activation = New-Object -ComObject WScript.Shell
for ($attempt = 0; $attempt -lt 20; $attempt++) {
  $player = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
  if (!$player) { exit }
  if ($player.MainWindowHandle -ne 0) {
    if ($activation.AppActivate(${pid})) { exit }
  }
  Start-Sleep -Milliseconds 100
}
`;
  execFile(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { windowsHide: true, timeout: 5000 }, (error) => {
      if (error) console.info("[playback] Windows player focus handoff unavailable:", error.message);
    });
}
