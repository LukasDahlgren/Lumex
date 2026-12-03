import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SANDBOX_EXEC_BIN = "/usr/bin/sandbox-exec";

const UNIX_SOCKET_MAX_BYTES = 100;

export function sbplQuote(value: string): string {
  if (/[\0\r\n]/.test(value)) {
    throw new Error("Invalid control character in sandbox path");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Resolve symlinks on macOS (e.g. /tmp -> /private/tmp, /var -> /private/var) even if leaf does not exist yet. */
export function canonicalizePath(targetPath: string): string {
  const absolute = path.resolve(targetPath);
  try {
    return fs.realpathSync(absolute);
  } catch {
    const missing: string[] = [];
    let current = absolute;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...missing);
      } catch {
        // Keep walking up to the deepest existing ancestor.
      }
    }
  }
}

export function isLoopbackHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:") return false;
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}

export function extractLoopbackPort(value: string): number | undefined {
  if (!isLoopbackHttpUrl(value)) return undefined;
  try {
    const parsed = new URL(value);
    const port = parsed.port ? Number(parsed.port) : 80;
    return Number.isSafeInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** Create a 0700 directory whose path stays well below macOS's 104-byte sun_path limit. */
export function createShortSocketDir(prefix = "gw-"): string {
  const candidates = process.platform === "win32"
    ? [os.tmpdir()]
    : [os.tmpdir(), "/tmp"];
  for (const base of candidates) {
    // Reserve ~24 chars for random suffix + "/rpc.sock"
    if (Buffer.byteLength(path.join(base, `${prefix}XXXXXX/rpc.sock`), "utf8") <= UNIX_SOCKET_MAX_BYTES) {
      const dir = fs.mkdtempSync(path.join(base, prefix));
      if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
      return dir;
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return dir;
}

export function createSandboxTempDir(prefix = "lumex-sandbox-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
  return dir;
}

export interface SanitizedEnvOptions {
  homeDir?: string;
  tmpDir?: string;
  extraPathDirs?: string[];
}

/**
 * Build a minimal environment from scratch so parent secrets (LUMEX_SYNC_TOKEN,
 * RCLONE_*, AWS_*, TMDB_API_KEY, etc.) are never inherited by untrusted media children.
 */
export function createSanitizedEnv(options: SanitizedEnvOptions = {}): NodeJS.ProcessEnv {
  const extraPaths = (options.extraPathDirs || []).filter(Boolean);
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const defaultPath = [
      ...extraPaths,
      path.join(sysRoot, "System32"),
      sysRoot,
    ].join(";");
    const tmp = options.tmpDir || options.homeDir || os.tmpdir();
    return {
      PATH: defaultPath,
      SystemRoot: sysRoot,
      WINDIR: sysRoot,
      TEMP: tmp,
      TMP: tmp,
      USERPROFILE: options.homeDir || tmp,
      APPDATA: options.homeDir || tmp,
      LOCALAPPDATA: options.homeDir || tmp,
    };
  }

  const pathEntries = [
    ...extraPaths,
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const tmp = options.tmpDir || options.homeDir || "/tmp";
  const home = options.homeDir || tmp;
  const env: NodeJS.ProcessEnv = {
    PATH: [...new Set(pathEntries)].join(":"),
    HOME: home,
    TMPDIR: tmp,
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
  };
  if (process.platform === "linux") {
    for (const key of ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "PULSE_SERVER"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

export interface PlayerSandboxOptions {
  socketDir?: string;
  tempDir?: string;
  cacheDir?: string;
  readOnlyDirs?: string[];
  readOnlyFiles?: string[];
  localFilePath?: string;
  allowLoopbackTcp: boolean;
  loopbackPort?: number;
  snapshotPath?: string;
}

function uniqueCanonicalPaths(paths: Array<string | undefined>): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    if (!p) continue;
    out.add(canonicalizePath(p));
  }
  return [...out];
}

export function buildPlayerSandboxProfile(options: PlayerSandboxOptions): string {
  const readSubpaths = uniqueCanonicalPaths([
    "/usr",
    "/System",
    "/Library/Frameworks",
    "/Library/Fonts",
    "/Library/Audio",
    "/Library/Preferences",
    "/Library/ColorSync",
    "/opt/homebrew",
    "/usr/local",
    ...(options.readOnlyDirs || []),
  ]);

  const readLiterals = [
    ...uniqueCanonicalPaths(options.readOnlyFiles || []),
    "/",
    "/private/etc/ssl/openssl.cnf",
    "/dev/null",
    "/dev/urandom",
    "/dev/random",
  ];
  if (options.localFilePath) {
    readLiterals.push(canonicalizePath(options.localFilePath));
  }

  const rwSubpaths = uniqueCanonicalPaths([
    options.socketDir,
    options.tempDir,
    options.cacheDir,
    options.snapshotPath ? path.dirname(options.snapshotPath) : undefined,
  ]);

  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-exec*)",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    "(allow file-read*",
    ...readSubpaths.map((p) => `  (subpath ${sbplQuote(p)})`),
    ...readLiterals.map((p) => `  (literal ${sbplQuote(p)})`),
    ")",
    "(allow file-read* file-write*",
    ...rwSubpaths.map((p) => `  (subpath ${sbplQuote(p)})`),
    '  (literal "/dev/null")',
    ")",
  ];

  if (options.socketDir) {
    const canonSocketDir = canonicalizePath(options.socketDir);
    lines.push(
      "(allow network-bind network-inbound network-outbound",
      `  (local unix-socket (subpath ${sbplQuote(canonSocketDir)}))`,
      `  (remote unix-socket (subpath ${sbplQuote(canonSocketDir)}))`,
      ")"
    );
  }

  if (options.allowLoopbackTcp) {
    // Allow outbound TCP strictly to loopback (pinned to the exact proxy port when known).
    const portSpec = typeof options.loopbackPort === "number" &&
      Number.isSafeInteger(options.loopbackPort) &&
      options.loopbackPort >= 1 &&
      options.loopbackPort <= 65535
      ? String(options.loopbackPort)
      : "*";
    lines.push(`(allow network-outbound (remote tcp "localhost:${portSpec}"))`);
  }

  // Explicit allowlist of macOS GUI, OpenGL/Metal, VideoToolbox, CoreAudio, and font Mach services.
  // Excludes Pasteboard (clipboard), Keychain/SecurityServer, Finder/AppleEvents, and unrelated XPC services.
  const allowedMachGlobalNames = [
    "com.apple.windowserver.active",
    "com.apple.windowmanager.server",
    "com.apple.window_proxies",
    "com.apple.MenuBarAgent.systemservices",
    "com.apple.CARenderServer",
    "com.apple.CoreDisplay.master",
    "com.apple.CoreDisplay.Notification",
    "com.apple.dock.server",
    "com.apple.dock.fullscreen",
    "com.apple.tsm.uiserver",
    "com.apple.iohideventsystem",
    "com.apple.cvmsServ",
    "com.apple.MTLCompilerService",
    "com.apple.coremedia.videodecoder",
    "com.apple.audio.coreaudiod",
    "com.apple.audio.audiohald",
    "com.apple.audio.AudioComponentRegistrar",
    "com.apple.fonts",
    "com.apple.FontObjectsServer",
    "com.apple.colorsyncd",
    "com.apple.cfprefsd.daemon",
    "com.apple.cfprefsd.agent",
    "com.apple.system.logger",
    "com.apple.system.notification_center",
    "com.apple.distributed_notifications@Uv3",
    "com.apple.CoreServices.coreservicesd",
    "com.apple.coreservices.launchservicesd",
    "com.apple.PowerManagement.control",
  ];
  const allowedMachPrefixes = [
    "com.apple.videotoolbox.",
    "com.apple.audio.",
    "com.apple.CoreDisplay.",
    "com.apple.windowserver.",
  ];

  lines.push(
    "(allow mach-lookup",
    ...allowedMachGlobalNames.map((name) => `  (global-name ${sbplQuote(name)})`),
    ...allowedMachPrefixes.map((prefix) => `  (global-name-prefix ${sbplQuote(prefix)})`),
    ")",
    "(allow iokit-open)",
    "(allow ipc-posix-shm-read-data ipc-posix-shm-write-data ipc-posix-shm-write-create)"
  );

  return lines.join("\n");
}

export interface FfprobeSandboxOptions {
  allowVideoEncoding?: boolean;
  ffprobeBin?: string;
  localFilePath?: string;
}

export function buildFfprobeSandboxProfile(options: FfprobeSandboxOptions): string {
  const binDir = options.ffprobeBin && path.isAbsolute(options.ffprobeBin)
    ? path.dirname(canonicalizePath(options.ffprobeBin))
    : undefined;

  const readSubpaths = uniqueCanonicalPaths([
    "/usr",
    "/System",
    "/Library/Frameworks",
    "/opt/homebrew",
    "/usr/local",
    binDir,
  ]);

  const readLiterals = [
    "/",
    "/private/etc/ssl/openssl.cnf",
    "/dev/null",
    "/dev/urandom",
    "/dev/random",
  ];
  if (options.localFilePath) {
    readLiterals.push(canonicalizePath(options.localFilePath));
  }

  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec*)",
    "(allow sysctl-read)",
    "(allow file-read-metadata)",
    "(allow file-read*",
    ...readSubpaths.map((p) => `  (subpath ${sbplQuote(p)})`),
    ...readLiterals.map((p) => `  (literal ${sbplQuote(p)})`),
    ")",
    '(allow file-write* (literal "/dev/null"))',
    // VideoToolbox validates its codec through trustd, then connects to the
    // encoder service and allocates IOSurface pixel buffers. Keep these grants
    // out of ordinary probes and software remux workers.
    ...(options.allowVideoEncoding ? [
      '(allow mach-lookup (global-name "com.apple.trustd.agent") (global-name "com.apple.coremedia.videoencoder"))',
      '(allow iokit-open (iokit-user-client-class "IOSurfaceRootUserClient"))',
    ] : []),
    "(deny network*)",
  ].join("\n");
}

export function wrapMacSandbox(
  bin: string,
  args: string[],
  profile: string
): { command: string; args: string[] } {
  if (process.platform !== "darwin") {
    return { command: bin, args };
  }
  return {
    command: SANDBOX_EXEC_BIN,
    args: ["-p", profile, bin, ...args],
  };
}
