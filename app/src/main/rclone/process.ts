import { spawn, ChildProcess } from "child_process";
import * as net from "net";
import { traceDrive } from "../drive-trace";
import { createRcloneEnv, getResolvedBins } from "../config";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function safeRcloneEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  if (typeof createRcloneEnv === "function") {
    return createRcloneEnv(extra);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === "LUMEX_SYNC_TOKEN" ||
      upper === "LUMEX_GH_TOKEN" ||
      upper === "GH_TOKEN" ||
      upper === "TMDB_API_KEY" ||
      upper.startsWith("LUMEX_")
    ) {
      continue;
    }
    env[key] = value;
  }
  return extra ? { ...env, ...extra } : env;
}

export function runProcess(
  bin: string,
  args: string[],
  timeoutMs = 0
): Promise<ExecResult> {
  if (bin.toLowerCase().includes("rclone")) {
    traceDrive("rclone:exec", args.join(" "));
  }
  return new Promise((resolve, reject) => {
    let proc: ChildProcess;
    try {
      proc = spawn(bin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: safeRcloneEnv(),
      });
    } catch (err) {
      reject(err);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const finish = (res: ExecResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminateProc(proc);
      }, timeoutMs);
      timer.unref();
    }

    proc.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });

    proc.once("close", (code) => {
      finish({
        code,
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        timedOut,
      });
    });
  });
}

export function isProcAlive(proc: ChildProcess | null): boolean {
  return proc !== null && proc.exitCode === null && proc.signalCode === null && !proc.killed;
}

export function terminateProc(proc: ChildProcess | null): void {
  if (!isProcAlive(proc) || !proc) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
  }, 1500);
  killTimer.unref();
}

export function requireRcloneBin(): string {
  const bin = getResolvedBins().rclone;
  if (!bin) {
    throw new Error("rclone was not found. Install rclone and ensure it is in your PATH.");
  }
  return bin;
}

export function isAuthOrNetworkError(lowerText: string): boolean {
  const tokens = [
    "token",
    "oauth",
    "invalid_grant",
    "unauthorized",
    "401",
    "403",
    "429",
    "rate limit",
    "timeout",
    "no such host",
    "connection refused",
  ];
  return tokens.some((tok) => lowerText.includes(tok));
}

export function isNotFoundError(code: number | null, lowerText: string): boolean {
  if (isAuthOrNetworkError(lowerText)) return false;
  if (code === 3 || code === 4) return true;
  const tokens = [
    "object not found",
    "file not found",
    "directory not found",
    "not found",
    "doesn't exist",
    "does not exist",
  ];
  return tokens.some((tok) => lowerText.includes(tok));
}

export function probeTcpConnect(host: string, port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizePlaybackRelPath(relPath: string): string | null {
  const clean = String(relPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!clean || clean.endsWith("/") || clean.includes("\0")) return null;
  const parts = clean.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return clean;
}
