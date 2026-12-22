import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { diagnosticLog, scrubDiagnosticText } from "./diagnostic-log";
import { MpvInheritedIpc } from "./mpv-inherited-ipc";
import { tracePlayback } from "./playback-trace";
import { PLAYER_SHADER_DIR, stageShaderCache } from "./player-shader-cache";
import { WindowsMediaBroker, type WindowsStreamAuthorization } from "./windows-media-broker";
import { prepareWindowsMediaSandbox, windowsMediaBinaryPath, windowsSandboxLauncherPath } from "./windows-media-sandbox";
import { playbackMemoryPlan } from "./playback-memory";

export function usesWindowsPlayerSandbox(): boolean {
  return process.platform === "win32";
}

export function nativeWindowsPlayer() {
  if (!usesWindowsPlayerSandbox()) return null;
  const packaged = Boolean(process.resourcesPath && path.basename(path.resolve(__dirname, "../..")) === "app.asar");
  const executable = packaged
    ? path.join(process.resourcesPath, "bin", "LumexPlayer.exe")
    : path.resolve(__dirname, "../../release-native/LumexPlayer.exe");
  const library = packaged
    ? path.join(process.resourcesPath, "bin", "libmpv-2.dll")
    : path.resolve(__dirname, "../../resources-libmpv/libmpv-2.dll");
  return { executable, library };
}

/**
 * Plays the bundled clips in a sandboxed player whose window is never shown, so mpv compiles its
 * shaders (see player-shader-cache.ts). `onFinished` gets the folder it filled, before the workspace is
 * deleted, or null when the run failed or was stopped.
 */
export function launchShaderWarmup(
  bin: string, nativeLibrary: string, clipsDir: string, options: string[], onFinished: (shaderDir: string | null) => void,
): { stop(): void } {
  const plugin = windowsMediaBinaryPath("LumexMpvStream.dll");
  const sandbox = prepareWindowsMediaSandbox(bin, []);
  const temporary = path.join(sandbox.workspace, "tmp");
  const clips = path.join(temporary, "clips");
  const shaders = path.join(temporary, PLAYER_SHADER_DIR);
  let proc: ChildProcess;
  try {
    fs.mkdirSync(clips, { recursive: true });
    fs.mkdirSync(shaders, { recursive: true });
    for (const name of fs.readdirSync(clipsDir)) fs.copyFileSync(path.join(clipsDir, name), path.join(clips, name));
    stageShaderCache(sandbox.workspace);
    proc = spawn(sandbox.command, ["--native-player-stream", plugin, nativeLibrary, ...sandbox.args,
      `--lumex-shader-warmup=${clips}`, `--gpu-shader-cache-dir=${shaders}`, ...options],
    { stdio: ["ignore", "ignore", "pipe", "overlapped", "pipe"], env: sandbox.env, windowsHide: true });
  } catch (error) {
    sandbox.cleanup();
    throw error;
  }
  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < 2000) stderr += chunk.toString("utf8"); });
  for (const channel of [proc.stdio[3], proc.stdio[4]]) channel?.on("error", () => {});
  let finished = false;
  const finish = (ok: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { onFinished(ok ? shaders : null); } finally { sandbox.cleanup(); }
  };
  const timer = setTimeout(() => proc.kill(), 180_000);
  timer.unref();
  proc.once("error", () => finish(false));
  proc.once("close", (code) => {
    if (code) diagnosticLog("app", `[Player shaders] warm-up failed (${code}): ${scrubDiagnosticText(stderr).trim().slice(0, 300)}`);
    finish(code === 0);
  });
  proc.unref();
  return { stop: () => { proc.kill(); } };
}

export function launchWindowsPlayer(
  bin: string,
  args: string[],
  nativeLibrary: string,
  iconDir?: string,
  streamAuth?: WindowsStreamAuthorization,
) {
  const plugin = windowsMediaBinaryPath("LumexMpvStream.dll");
  if (!fs.existsSync(plugin) || !fs.existsSync(windowsSandboxLauncherPath())) {
    throw new Error("The Windows player sandbox is missing. Build or reinstall Lumex.");
  }
  const launchStarted = performance.now();
  const launchMs = () => Math.round(performance.now() - launchStarted);
  const sandbox = prepareWindowsMediaSandbox(bin, args);
  // The launcher sizes the player's job memory cap from this; it must fit the RAM-scaled buffers.
  sandbox.env.LUMEX_PLAYER_MEMORY_MIB = String(playbackMemoryPlan().windowsPlayerLimitMiB);
  const iconSrc = iconDir ? path.join(iconDir, "icon.ico") : "";
  if (iconSrc && fs.existsSync(iconSrc)) {
    const iconDst = path.join(sandbox.workspace, "lumex.ico");
    try {
      fs.copyFileSync(iconSrc, iconDst);
      sandbox.env.LUMEX_WINDOW_ICON = iconDst;
    } catch {
      // Non-fatal: player falls back to its default executable icon.
    }
  }
  const fontsSrc = iconDir ? path.join(iconDir, "fonts") : "";
  if (fontsSrc && fs.existsSync(fontsSrc)) {
    const fontsDst = path.join(sandbox.workspace, "fonts");
    try {
      const fontFiles = fs.readdirSync(fontsSrc, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(ttf|otf|ttc)$/i.test(entry.name));
      if (fontFiles.length > 0) {
        fs.mkdirSync(fontsDst, { recursive: true });
        for (const entry of fontFiles) {
          fs.copyFileSync(path.join(fontsSrc, entry.name), path.join(fontsDst, entry.name));
        }
        for (let i = 3; i < sandbox.args.length; i++) {
          if (sandbox.args[i].startsWith("--sub-fonts-dir=")) {
            sandbox.args[i] = `--sub-fonts-dir=${fontsDst}`;
          }
        }
      }
    } catch {
      // Non-fatal: mpv falls back to system fonts.
    }
  }
  const shaderArgs = stageShaderCache(sandbox.workspace);
  let proc: ChildProcess;
  try {
    proc = spawn(sandbox.command, [
      "--native-player-stream",
      plugin, nativeLibrary, ...sandbox.args, ...shaderArgs,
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
  tracePlayback(`windows player: sandbox workspace prepared (LPAC) and launcher spawned in ${launchMs()}ms`);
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
  const broker = new WindowsMediaBroker(media, () => ipc.close(), streamAuth);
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
      finished(new Error(`The Windows player sandbox exited during startup (${code ?? "terminated"})${failureText() ? `: ${failureText().slice(0, 240)}` : ""}.`));
    const received = (chunk: string) => {
      response += chunk;
      if (response.length > 32) { failed(); return; }
      if (!response.includes("\n")) return;
      const value = Number(response.trim());
      if (!/^\d+$/.test(response.trim()) || !Number.isSafeInteger(value) || value <= 0) { failed(); return; }
      pid = value;
      // The launcher prints the PID after creating the AppContainer and staging the player and libmpv.
      tracePlayback(`windows player: sandbox launcher started player after ${launchMs()}ms`);
      finished();
    };
    proc.once("error", failed);
    proc.once("close", exited);
    proc.stdout!.on("data", received);
  });
  void broker.ready.then(() => tracePlayback(`windows player: media pipe handshake after ${launchMs()}ms`), () => {});
  const ready = Promise.all([launcherReady, broker.ready]);
  void ready.catch(() => {});
  return { proc, ipc, broker, ready, native: true, get pid() { return pid; } };
}
