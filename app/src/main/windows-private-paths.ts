import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createSanitizedEnv } from "./sandbox";
import { windowsSandboxLauncherPath } from "./windows-media-sandbox";

function protectArgs(target: string, type: "directory" | "file"): string[] {
  const absolute = path.resolve(target);
  if (!/^[a-z]:\\/i.test(absolute) || absolute === path.parse(absolute).root) {
    throw new Error("Windows ACL protection requires a local path below the volume root");
  }
  return ["--protect-private", type, absolute];
}

const protectOptions = () => ({ env: createSanitizedEnv(), timeout: 5000, windowsHide: true });

export function protectWindowsPrivatePath(target: string, type: "directory" | "file"): void {
  const result = spawnSync(windowsSandboxLauncherPath(), protectArgs(target, type), {
    ...protectOptions(),
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
  });
  if (result.error || result.status !== 0) {
    const reason = (result.error as NodeJS.ErrnoException | undefined)?.code || result.stderr?.trim() || `exit ${result.status}`;
    throw new Error(`Windows ACL protection failed (${reason})`);
  }
}

/** The same protection without blocking the main thread, so several paths can be protected at once. */
export function protectWindowsPrivatePathAsync(target: string, type: "directory" | "file"): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(windowsSandboxLauncherPath(), protectArgs(target, type), protectOptions(), (error, _stdout, stderr) => {
      if (!error) return resolve();
      const reason = (typeof error.code === "string" ? error.code : "") || String(stderr || "").trim() || `exit ${error.code}`;
      reject(new Error(`Windows ACL protection failed (${reason})`));
    });
  });
}

/**
 * Each directory is protected before the files inside it; the data directory and the rclone
 * directory are independent, so their chains run in parallel.
 */
export async function protectWindowsStartupPaths(packagedDataDir: string | null, appData: string | undefined): Promise<void> {
  if (process.platform !== "win32") return;
  const protectExisting = async (target: string, type: "directory" | "file", label: string) => {
    try {
      if (!fs.lstatSync(target, { throwIfNoEntry: false })) return false;
      await protectWindowsPrivatePathAsync(target, type);
      return true;
    } catch (error) {
      console.warn(`[security] Could not protect ${label}: ${(error as Error).message}`);
      return false;
    }
  };
  const dataChain = async () => {
    if (!packagedDataDir || !await protectExisting(packagedDataDir, "directory", "Lumex data directory")) return;
    await Promise.all([
      protectExisting(path.join(packagedDataDir, ".lumex-sync.json"), "file", "Lumex sync credentials"),
      protectExisting(path.join(packagedDataDir, "github-token"), "file", "Lumex updater credentials"),
      protectExisting(path.join(packagedDataDir, "dlna-settings.json"), "file", "Lumex DLNA settings"),
    ]);
  };
  const rcloneChain = async () => {
    if (!appData) return;
    const configDir = path.join(appData, "rclone");
    if (await protectExisting(configDir, "directory", "default rclone config directory")) {
      await protectExisting(path.join(configDir, "rclone.conf"), "file", "default rclone config file");
    }
  };
  await Promise.all([dataChain(), rcloneChain()]);
}
