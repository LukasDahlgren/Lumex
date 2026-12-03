import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { diagnosticLog, scrubDiagnosticText } from "./diagnostic-log";
import { MpvInheritedIpc } from "./mpv-inherited-ipc";
import { WindowsMediaBroker } from "./windows-media-broker";
import { prepareWindowsMediaSandbox, windowsMediaBinaryPath, windowsSandboxLauncherPath } from "./windows-media-sandbox";

export function usesWindowsPlayerSandbox(): boolean {
  return process.platform === "win32";
}

export function nativeWindowsPlayer() {
  if (!usesWindowsPlayerSandbox() || process.env.LUMEX_NATIVE_WINDOWS_PLAYER !== "1" || process.resourcesPath && path.basename(path.resolve(__dirname, "../..")) === "app.asar") return null;
  return {
    executable: path.resolve(__dirname, "../../release-native/LumexPlayerPrototype.exe"),
    library: path.resolve(__dirname, "../../resources-libmpv/libmpv-2.dll"),
  };
}

export function launchWindowsPlayer(bin: string, args: string[], controls: string, nativeLibrary?: string) {
  const plugin = windowsMediaBinaryPath("LumexMpvStream.dll");
  if (!fs.existsSync(plugin) || !fs.existsSync(windowsSandboxLauncherPath())) {
    throw new Error("The Windows player sandbox is missing. Build or reinstall Lumex.");
  }
  const sandbox = prepareWindowsMediaSandbox(bin, args);
  if (args.includes("--script-opts-append=lumex_overlay=1")) {
    sandbox.env.LUMEX_GPU_OVERLAY = "1";
  }
  const iconSrc = controls ? path.join(path.dirname(controls), "icon.ico") : "";
  if (iconSrc && fs.existsSync(iconSrc)) {
    const iconDst = path.join(sandbox.workspace, "lumex.ico");
    try {
      fs.copyFileSync(iconSrc, iconDst);
      sandbox.env.LUMEX_WINDOW_ICON = iconDst;
    } catch {
      // Non-fatal: mpv falls back to its default executable icon.
    }
  }
  const spriteDst = controls ? path.join(sandbox.workspace, "sprite.bgra") : "";
  let hasInitialSprite = false;
  const sandboxedArgs = sandbox.args.map((arg) => {
    if (!arg.startsWith("--script-opts=lumex_sprite=")) return arg;
    const src = arg.slice("--script-opts=lumex_sprite=".length);
    if (!spriteDst) return arg;
    try {
      fs.copyFileSync(src, spriteDst);
      hasInitialSprite = true;
      return `--script-opts=lumex_sprite=${spriteDst}`;
    } catch {
      return arg;
    }
  });
  if (spriteDst && !hasInitialSprite) {
    // Pre-stage an empty sprite file so LumexMediaSandbox.exe grants the AppContainer
    // read-only ACE up front, allowing in-place updates when the player is reused.
    try {
      fs.writeFileSync(spriteDst, Buffer.alloc(0));
    } catch {
      // Non-fatal: seekbar previews will remain disabled for this session.
    }
  }
  const setSprite = (src: string | null): string => {
    if (!spriteDst) return "";
    try {
      if (src) {
        fs.writeFileSync(spriteDst, fs.readFileSync(src));
        return spriteDst;
      }
      if (fs.existsSync(spriteDst)) fs.truncateSync(spriteDst, 0);
      return "";
    } catch {
      return "";
    }
  };
  let proc: ChildProcess;
  try {
    proc = spawn(sandbox.command, [
      nativeLibrary ? "--native-player-stream" : "--player-stream",
      plugin, nativeLibrary ?? controls, ...sandboxedArgs,
    ], {
      stdio: ["ignore", "pipe", "pipe", "overlapped", "pipe"],
      env: sandbox.env,
      windowsHide: true,
    });
  } catch (error) {
    diagnosticLog("app", `Windows player sandbox spawn failed: ${error instanceof Error ? error.message : String(error)}`);
    sandbox.cleanup();
    throw error;
  }
  let stderr = Buffer.alloc(0);
  proc.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 4096) stderr = Buffer.concat([stderr, chunk.subarray(0, 4096 - stderr.length)]);
  });
  const failureText = () => scrubDiagnosticText(stderr.toString("utf8")).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
  proc.once("error", (error: NodeJS.ErrnoException) => {
    diagnosticLog("app", `Windows player sandbox failed (${error.code ?? "error"}): ${failureText()}`);
  });
  proc.once("close", (code) => {
    sandbox.cleanup();
    if (code !== 0) diagnosticLog("app", `Windows player sandbox failed (${code ?? "terminated"}): ${failureText()}`);
  });
  const control = proc.stdio[3];
  const media = proc.stdio[4];
  if (!(control instanceof Duplex) || !(media instanceof Duplex) || !proc.stdout) {
    proc.once("error", () => {});
    proc.kill();
    throw new Error("Could not open private Windows player channels");
  }
  const ipc = new MpvInheritedIpc(control);
  const broker = new WindowsMediaBroker(media, () => ipc.close());
  let pid: number | undefined;
  const launcherReady = new Promise<void>((resolve, reject) => {
    let response = "";
    proc.stdout!.setEncoding("ascii");
    const finished = (error?: Error) => {
      proc.off("error", failed);
      proc.off("close", exited);
      proc.stdout!.off("data", received);
      proc.stdout!.resume();
      if (error) reject(error); else resolve();
    };
    const failed = () => finished(new Error("Could not start the Windows player sandbox"));
    const exited = (code: number | null) =>
      finished(new Error(`The Windows player sandbox exited during startup (${code ?? "terminated"})${failureText() ? `: ${failureText().slice(0, 240)}` : ""}.${nativeLibrary ? "" : " Use a current standalone mpv.exe."}`));
    const received = (chunk: string) => {
      response += chunk;
      if (response.length > 32) { failed(); return; }
      if (!response.includes("\n")) return;
      const value = Number(response.trim());
      if (!/^\d+$/.test(response.trim()) || !Number.isSafeInteger(value) || value <= 0) { failed(); return; }
      pid = value;
      finished();
    };
    proc.once("error", failed);
    proc.once("close", exited);
    proc.stdout!.on("data", received);
  });
  const ready = Promise.all([launcherReady, broker.ready]);
  void ready.catch(() => {});
  return { proc, ipc, broker, ready, setSprite, native: Boolean(nativeLibrary), get pid() { return pid; } };
}
