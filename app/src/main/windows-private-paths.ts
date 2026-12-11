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

export interface WindowsPrivatePathFailure {
  label: string;
  path: string;
  type: "directory" | "file";
  reason: string;
}

export class WindowsPrivatePathProtectionError extends Error {
  readonly failures: readonly WindowsPrivatePathFailure[];

  constructor(failures: readonly WindowsPrivatePathFailure[]) {
    const details = failures
      .map((item) => `- ${item.label} (${item.path}): ${item.reason}`)
      .join("\n");
    super(
      "Lumex could not restrict Windows permissions on existing private files and stopped startup to protect your credentials.\n\n" +
      `${details}\n\n` +
      "Make sure these paths are on an NTFS drive owned by your Windows account (not symlinks or hard links), " +
      "close any program locking them, and reinstall Lumex if LumexMediaSandbox.exe is missing or blocked by security software.",
    );
    this.name = "WindowsPrivatePathProtectionError";
    this.failures = failures;
  }
}

export interface ProtectWindowsStartupOptions {
  platform?: NodeJS.Platform;
  protectPath?: (target: string, type: "directory" | "file") => Promise<void>;
}

/**
 * Each directory is protected before the files inside it; the data directory and the rclone
 * directory are independent, so their chains run in parallel. Missing paths (e.g. first-run)
 * are skipped, while failures on existing private paths fail closed with an actionable error.
 */
export async function protectWindowsStartupPaths(
  packagedDataDir: string | null,
  appData: string | undefined,
  options: ProtectWindowsStartupOptions = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") return;
  const protect = options.protectPath ?? protectWindowsPrivatePathAsync;
  const failures: WindowsPrivatePathFailure[] = [];

  const protectExisting = async (target: string, type: "directory" | "file", label: string): Promise<boolean> => {
    try {
      if (!fs.lstatSync(target, { throwIfNoEntry: false })) return false;
      await protect(target, type);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[security] Could not protect ${label} (${target}): ${reason}`);
      failures.push({ label, path: target, type, reason });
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
  if (failures.length > 0) {
    throw new WindowsPrivatePathProtectionError(failures);
  }
}
