import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalizePath, createSanitizedEnv } from "./sandbox";

export function windowsMediaBinaryPath(name: string): string {
  const packaged = process.resourcesPath && path.join(process.resourcesPath, "bin", name);
  return packaged && fs.existsSync(packaged)
    ? packaged
    : path.resolve(__dirname, "../../resources-bin", name);
}

export function windowsSandboxLauncherPath(): string {
  return windowsMediaBinaryPath("LumexMediaSandbox.exe");
}

export function prepareWindowsMediaSandbox(tool: string, args: string[]) {
  const command = windowsSandboxLauncherPath();
  const executable = canonicalizePath(tool);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lumex-probe-"));
  return {
    command,
    workspace,
    args: [String(process.pid), workspace, executable, ...args],
    env: createSanitizedEnv({ homeDir: path.join(workspace, "tmp"), tmpDir: path.join(workspace, "tmp") }),
    cleanup: () => {
      fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 }, () => {});
    },
  };
}
