/**
 * Whether the bundled FFmpeg can send Web Sharing audio as lossless FLAC in fMP4 (`?sound=flac`).
 * It needs the `flac` encoder; the `mp4` muxer is always there. FFmpeg builds made before the
 * encoder was added to the build scripts answer false, and lossless tracks keep today's AAC path.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { diagnosticLog } from "./diagnostic-log";
import { launchRemuxTool } from "./remux-input";

const execFileAsync = promisify(execFile);

/** True when `-encoders` output lists the audio encoder `flac`. */
export function hasFlacEncoder(encodersOutput: string): boolean {
  return /^\s*A\S*\s+flac\s/m.test(encodersOutput);
}

const flacSupport = new Map<string, Promise<boolean>>();

/** Cached per binary. */
export function detectFlacSupport(ffmpegBin: string): Promise<boolean> {
  let job = flacSupport.get(ffmpegBin);
  if (!job) {
    job = (async () => {
      const launch = launchRemuxTool(ffmpegBin, ["-hide_banner", "-encoders"]);
      try {
        const { stdout } = await execFileAsync(launch.command, launch.args, {
          timeout: 5_000,
          killSignal: "SIGKILL",
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          env: launch.env,
        });
        const ok = hasFlacEncoder(stdout);
        if (!ok) diagnosticLog("app", "[WebShare] FFmpeg has no FLAC encoder; lossless audio is sent to browsers as AAC");
        return ok;
      } catch {
        return false;
      } finally {
        launch.cleanup();
      }
    })();
    flacSupport.set(ffmpegBin, job);
  }
  return job;
}
