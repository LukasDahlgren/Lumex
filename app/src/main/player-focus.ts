import { execFile } from "node:child_process";
import { windowsPowerShell } from "./windows-tools";

/** Activate only the player that this Play action opened. Never move the pointer. */
export function focusPlayerWindow(pid: number | undefined): void {
  if (!pid || !Number.isSafeInteger(pid)) return;
  // On macOS the playback NSWindow lives inside Lumex.app (native-mac-player-host.ts),
  // so focusing happens directly in-process via host.focusWindow() without osascript.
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
