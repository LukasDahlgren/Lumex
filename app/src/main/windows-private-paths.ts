import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createSanitizedEnv } from "./sandbox";
import { windowsSandboxLauncherPath } from "./windows-media-sandbox";

export function protectWindowsPrivatePath(target: string, type: "directory" | "file"): void {
  const absolute = path.resolve(target);
  if (!/^[a-z]:\\/i.test(absolute) || absolute === path.parse(absolute).root) {
    throw new Error("Windows ACL protection requires a local path below the volume root");
  }
  const result = spawnSync(windowsSandboxLauncherPath(), ["--protect-private", type, absolute], {
    env: createSanitizedEnv(),
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const reason = (result.error as NodeJS.ErrnoException | undefined)?.code || result.stderr?.trim() || `exit ${result.status}`;
    throw new Error(`Windows ACL protection failed (${reason})`);
  }
}

export function protectWindowsStartupPaths(packagedDataDir: string | null, appData: string | undefined): void {
  if (process.platform !== "win32") return;
  const protectExisting = (target: string, type: "directory" | "file", label: string) => {
    try {
      if (!fs.lstatSync(target, { throwIfNoEntry: false })) return false;
      protectWindowsPrivatePath(target, type);
      return true;
    } catch (error) {
      console.warn(`[security] Could not protect ${label}: ${(error as Error).message}`);
      return false;
    }
  };
  if (packagedDataDir && protectExisting(packagedDataDir, "directory", "GWatch data directory")) {
    protectExisting(path.join(packagedDataDir, ".gwatch-sync.json"), "file", "GWatch sync credentials");
    protectExisting(path.join(packagedDataDir, "github-token"), "file", "GWatch updater credentials");
    protectExisting(path.join(packagedDataDir, "dlna-settings.json"), "file", "GWatch DLNA settings");
  }
  if (appData) {
    const configDir = path.join(appData, "rclone");
    if (protectExisting(configDir, "directory", "default rclone config directory")) {
      protectExisting(path.join(configDir, "rclone.conf"), "file", "default rclone config file");
    }
  }
}
