import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { diagnosticLog } from "./diagnostic-log";
import { canonicalizePath, createSanitizedEnv } from "./sandbox";

const WORKSPACE_PREFIX = "lumex-probe-";
/** Older builds left the process ID out of the name. */
const WORKSPACE_NAME = /^lumex-probe-(?:(\d+)-)?[A-Za-z0-9]{6}(\.stale)?$/;
const UNOWNED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EXIT_CLEANUP_MS = 500;

/** Workspaces of this process that still exist. */
const liveWorkspaces = new Set<string>();
let exitHooked = false;

export function windowsMediaBinaryPath(name: string): string {
  const packaged = process.resourcesPath && path.join(process.resourcesPath, "bin", name);
  return packaged && fs.existsSync(packaged)
    ? packaged
    : path.resolve(__dirname, "../../resources-bin", name);
}

export function windowsSandboxLauncherPath(): string {
  return windowsMediaBinaryPath("LumexMediaSandbox.exe");
}

/**
 * Asynchronous deletes die with the process, so finish them here. A worker killed a moment ago can
 * still hold its files, hence the short retry; the next launch's sweep removes whatever remains.
 */
function removeWorkspacesOnExit(): void {
  const deadline = Date.now() + EXIT_CLEANUP_MS;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    for (const workspace of liveWorkspaces) {
      try {
        fs.rmSync(workspace, { recursive: true, force: true });
        liveWorkspaces.delete(workspace);
      } catch { /* Still in use. */ }
    }
    if (!liveWorkspaces.size || Date.now() >= deadline) return;
    Atomics.wait(pause, 0, 0, 25);
  }
}

export function prepareWindowsMediaSandbox(tool: string, args: string[]) {
  const command = windowsSandboxLauncherPath();
  const executable = canonicalizePath(tool);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `${WORKSPACE_PREFIX}${process.pid}-`));
  liveWorkspaces.add(workspace);
  if (!exitHooked) {
    exitHooked = true;
    process.once("exit", removeWorkspacesOnExit);
  }
  return {
    command,
    workspace,
    args: [String(process.pid), workspace, executable, ...args],
    env: createSanitizedEnv({ homeDir: path.join(workspace, "tmp"), tmpDir: path.join(workspace, "tmp") }),
    cleanup: () => {
      fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 }, (error) => {
        // A failed workspace stays listed, so exit tries it again.
        if (error) diagnosticLog("app", `[Media sandbox] workspace not removed (${error.code ?? "error"})`);
        else liveWorkspaces.delete(workspace);
      });
    },
  };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Remove workspaces left by a crash, a forced quit or an older build. Returns how many were removed. */
export async function sweepStaleWindowsWorkspaces(root = os.tmpdir()): Promise<number> {
  let removed = 0;
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const match = WORKSPACE_NAME.exec(entry.name);
    if (!match || !entry.isDirectory()) continue; // A link is not a directory here.
    const workspace = path.join(root, entry.name);
    if (liveWorkspaces.has(workspace)) continue;
    try {
      let target = workspace;
      if (!match[2]) {
        const pid = Number(match[1]);
        if (match[1]) {
          if (pid !== process.pid && isRunning(pid)) continue;
        } else {
          const { birthtimeMs, mtimeMs } = await fs.promises.stat(workspace);
          if (Date.now() - Math.max(birthtimeMs, mtimeMs) < UNOWNED_MAX_AGE_MS) continue;
        }
        // Windows refuses to rename a folder that a running worker uses, so its files stay whole.
        target = `${workspace}.stale`;
        await fs.promises.rename(workspace, target);
      }
      await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 3 });
      removed++;
    } catch { /* In use: tried again on the next launch. */ }
  }
  if (removed) diagnosticLog("app", `[Media sandbox] removed ${removed} leftover workspaces`);
  return removed;
}
