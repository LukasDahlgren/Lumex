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

/**
 * Allow exec of exactly one binary: the worker that sandbox-exec starts. A
 * compromised worker cannot replace itself with /bin/sh, curl, and so on.
 * Seatbelt matches the resolved vnode path, so the literal is canonicalized.
 * Relative or missing paths get no rule at all, so the launch fails closed.
 */
function execRule(executable: string | undefined): string[] {
  if (!executable || !path.isAbsolute(executable)) return [];
  return [`(allow process-exec (literal ${sbplQuote(canonicalizePath(executable))}))`];
}

/**
 * Homebrew's Intel prefix sits inside /usr, so a plain (subpath "/usr") would hand
 * workers its service data and configs (databases, passwords in etc/). Every other
 * path under /usr is sealed by SIP.
 */
const SYSTEM_USR_FILTER = '(require-all (subpath "/usr") (require-not (subpath "/usr/local")))';
const HOMEBREW_PREFIXES = ["/opt/homebrew", "/usr/local"];

function subpathFilter(p: string): string {
  return p === "/usr" ? SYSTEM_USR_FILTER : `(subpath ${sbplQuote(p)})`;
}

/** The Homebrew prefix holding `bin`, when a source build uses a Homebrew mpv or FFmpeg. */
function homebrewPrefixOf(bin: string | undefined): string | undefined {
  if (!bin || !path.isAbsolute(bin)) return undefined;
  const dir = path.dirname(canonicalizePath(bin));
  return HOMEBREW_PREFIXES.find((prefix) => dir === prefix || dir.startsWith(`${prefix}/`));
}

/**
 * stat()/lstat() only for paths the worker may already read or write, plus their
 * ancestor directories (path resolution and realpath() walk them). Without this, a
 * compromised worker could probe for any file name in the user's home folder.
 */
function metadataRule(subpaths: string[], literals: string[]): string[] {
  const ancestors = new Set<string>();
  for (const p of [...subpaths, ...literals]) {
    for (let dir = path.dirname(p); dir !== path.dirname(dir); dir = path.dirname(dir)) ancestors.add(dir);
  }
  return [
    "(allow file-read-metadata",
    ...subpaths.map((p) => `  ${subpathFilter(p)}`),
    ...[...new Set([...literals, ...ancestors])].map((p) => `  (literal ${sbplQuote(p)})`),
    ")",
  ];
}

export interface PlayerSandboxOptions {
  /** Absolute path of the binary sandbox-exec will start; the only exec allowed. */
  executable: string;
  socketDir?: string;
  tempDir?: string;
  cacheDir?: string;
  metalCacheDir?: string;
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

/**
 * The sysctls Lumex Player reads besides hw.* (CPU count and feature flags for
 * FFmpeg and Metal), from a (with report) capture of the native player test with
 * and without ASS subtitles on macOS 27.3: libSystem, dyld, AppKit and CoreAudio
 * read the OS version and variant, boot args, the shutdown flag, the lockdown-mode
 * and Rosetta/VM state. The process list (kern.proc.*), hostname, boot time and
 * the network interface table (net.*, read by getifaddrs) stay denied.
 */
const PLAYER_SYSCTL_NAMES = [
  "kern.bootargs",
  "kern.hv_vmm_present",
  "kern.iossupportversion",
  "kern.osproductversion",
  "kern.osrelease",
  "kern.ostype",
  "kern.osvariant_status",
  "kern.osversion",
  "kern.version",
  "kern.willshutdown",
  "security.mac.lockdown_mode_state",
  "sysctl.proc_cputype",
  "sysctl.proc_native",
  "sysctl.proc_translated",
];

const PLAYER_SYSCTL_RULE = [
  "(allow sysctl-read",
  '  (sysctl-name-prefix "hw.")',
  ...PLAYER_SYSCTL_NAMES.map((name) => `  (sysctl-name ${sbplQuote(name)})`),
  ")",
];

/**
 * Paths outside the player's readable set that it only stat()s: the root
 * symlinks, the time zone, setup and Rosetta checks. Homebrew's Vulkan layer
 * folder, /etc/passwd, input methods and the working directory stay hidden.
 */
const PLAYER_METADATA_LITERALS = [
  "/etc",
  "/tmp",
  "/var",
  "/private/etc/localtime",
  "/private/var/db/.AppleSetupDone",
  "/Library/Apple/usr/libexec/oah/libRosettaRuntime",
];

export function buildPlayerSandboxProfile(options: PlayerSandboxOptions): string {
  // Lumex Player bundles libmpv and every dylib it needs, so it reads nothing from
  // Homebrew; only an external Homebrew mpv (source builds) gets its prefix.
  const readSubpaths = uniqueCanonicalPaths([
    "/usr",
    "/System",
    "/Library/Frameworks",
    "/Library/Fonts",
    "/Library/Audio",
    "/Library/ColorSync",
    homebrewPrefixOf(options.executable),
    ...(options.readOnlyDirs || []),
  ]);

  const readLiterals = [
    ...uniqueCanonicalPaths(options.readOnlyFiles || []),
    "/",
    // The only /Library/Preferences files AppKit, networkd and logging read in the
    // player (verified on macOS 27.3). The folder also holds VPN, Wi-Fi and login
    // details, so it is not readable as a whole.
    "/Library/Preferences/.GlobalPreferences.plist",
    "/Library/Preferences/com.apple.networkd.plist",
    "/Library/Preferences/Logging/com.apple.diagnosticd.filter.plist",
    "/private/etc/ssl/openssl.cnf",
    "/dev/null",
    "/dev/urandom",
    "/dev/random",
  ];
  const movie = options.localFilePath ? canonicalizePath(options.localFilePath) : undefined;
  if (movie) readLiterals.push(movie);

  const rwSubpaths = uniqueCanonicalPaths([
    options.socketDir,
    options.tempDir,
    options.cacheDir,
    options.metalCacheDir,
  ]);
  const snapshot = options.snapshotPath ? canonicalizePath(options.snapshotPath) : undefined;
  const writable = [
    ...rwSubpaths.map(p => `  (subpath ${sbplQuote(p)})`),
    ...(snapshot ? [`  (literal ${sbplQuote(snapshot)})`] : []),
  ];

  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    ...execRule(options.executable),
    ...PLAYER_SYSCTL_RULE,
    // stat() only on what the player may open, their ancestors, and the system paths
    // libSystem, ICU and AppKit check (from a (with report) capture of the native
    // player test, source and packaged layouts, macOS 27.3). It cannot probe the
    // user's folders or other volumes for file names, sizes or dates.
    ...metadataRule(
      [...readSubpaths, ...rwSubpaths, "/private/var/db/timezone"],
      [...readLiterals, ...PLAYER_METADATA_LITERALS, ...(snapshot ? [snapshot] : [])],
    ),
    "(allow file-read*",
    ...readSubpaths.map((p) => `  ${subpathFilter(p)}`),
    ...readLiterals.map((p) => `  (literal ${sbplQuote(p)})`),
    ")",
    "(allow file-read* file-write*",
    ...writable,
    '  (literal "/dev/null")',
    ")",
  ];

  // The ad-hoc player must load bundled dylibs. Keep movie data and writable
  // locations out of executable mappings, including caches shared across plays.
  if (movie || writable.length) {
    lines.push("(deny file-map-executable", ...writable, ...(movie ? [`  (literal ${sbplQuote(movie)})`] : []), ")");
  }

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
    const port = options.loopbackPort;
    if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      throw new Error("Playback requires a valid loopback proxy port");
    }
    lines.push(`(allow network-outbound (remote tcp "localhost:${port}"))`);
  }

  // Minimal allowlist of macOS GUI, Metal/MoltenVK, VideoToolbox, CoreAudio, and font Mach services.
  // Excludes wildcard prefixes, Pasteboard (clipboard), Keychain/SecurityServer, Finder/AppleEvents,
  // Dock, cfprefsd, PowerManagement (handled by Electron main via powerSaveBlocker), and lsd.modifydb/mapdb.
  // launchservicesd remains solely for NSApplication foreground activation/focus; high-level app/URL
  // launching fails without lsd.modifydb, lsd.mapdb, and quarantine-resolver.
  const allowedMachGlobalNames = [
    "com.apple.windowserver.active",
    // Required: without WindowManager the player window is ordered in but never put
    // on screen (audio plays, no window). Verified on macOS 27.3.
    "com.apple.windowmanager.server",
    "com.apple.CARenderServer",
    "com.apple.MTLCompilerService",
    // Allows confstr(_CS_DARWIN_USER_CACHE_DIR) so Metal persists compiled GPU shader binaries
    // under the bundle-scoped metalCacheDir instead of recompiling on every play and resize.
    "com.apple.bsd.dirhelper",
    "com.apple.coremedia.videodecoder",
    "com.apple.audio.audiohald",
    "com.apple.audio.AudioComponentRegistrar",
    "com.apple.fonts",
    "com.apple.coreservices.launchservicesd",
  ];

  // Minimal Apple Silicon Metal/MoltenVK and VideoToolbox IOKit user-client classes.
  // CoreAudio routes through com.apple.audio.audiohald and needs no direct IOKit access.
  const allowedIokitUserClientClasses = [
    "IOSurfaceRootUserClient",
    "AGXDeviceUserClient",
  ];

  lines.push(
    "(allow mach-lookup",
    ...allowedMachGlobalNames.map((name) => `  (global-name ${sbplQuote(name)})`),
    ")",
    "(allow iokit-open",
    ...allowedIokitUserClientClasses.map((cls) => `  (iokit-user-client-class ${sbplQuote(cls)})`),
    ")"
  );

  return lines.join("\n");
}

export interface FfprobeSandboxOptions {
  allowVideoEncoding?: boolean;
  allowVideoDecoding?: boolean;
  /** The FFmpeg tool sandbox-exec will start; the only exec allowed. Its folder stays unreadable unless it is Homebrew's. */
  ffprobeBin?: string;
  /** Overrides the exec allowance (tests run node under the profile); defaults to ffprobeBin. */
  executable?: string;
  localFilePath?: string;
}

export function buildFfprobeSandboxProfile(options: FfprobeSandboxOptions): string {
  const toolBin = options.ffprobeBin && path.isAbsolute(options.ffprobeBin)
    ? canonicalizePath(options.ffprobeBin)
    : undefined;

  // The bundled FFmpeg (build-mac-ffmpeg.sh) links only system libraries, so it
  // gets no Homebrew access and /usr excludes /usr/local. A Homebrew or custom
  // FFmpeg (source builds) needs its prefix for dylibs and data files.
  const bundledFfmpeg = toolBin !== undefined && !homebrewPrefixOf(options.ffprobeBin);
  const readSubpaths = uniqueCanonicalPaths([
    "/usr",
    "/System",
    "/Library/Frameworks",
    ...(bundledFfmpeg ? [] : HOMEBREW_PREFIXES),
  ]);

  const readLiterals = [
    "/",
    "/private/etc/ssl/openssl.cnf",
    "/dev/null",
    "/dev/urandom",
    "/dev/random",
  ];
  if (toolBin) readLiterals.push(toolBin);
  if (options.localFilePath) {
    readLiterals.push(canonicalizePath(options.localFilePath));
  }

  return [
    "(version 1)",
    "(deny default)",
    ...execRule(options.executable ?? options.ffprobeBin),
    // Hardware names only: CPU count (hw.logicalcpu/activecpu/ncpu) and the arm64
    // feature flags (hw.optional.*) that FFmpeg, x264, x265 and dav1d query; denying
    // them silently drops to one thread and generic code paths. Everything under
    // kern.* (process list and arguments, hostname, boot time) stays denied.
    '(allow sysctl-read (sysctl-name-prefix "hw."))',
    ...metadataRule(readSubpaths, readLiterals),
    "(allow file-read*",
    ...readSubpaths.map((p) => `  ${subpathFilter(p)}`),
    ...readLiterals.map((p) => `  (literal ${sbplQuote(p)})`),
    ")",
    '(allow file-write* (literal "/dev/null"))',
    // VideoToolbox validates its codec through trustd, then connects to the
    // encoder service and allocates IOSurface pixel buffers. Keep these grants
    // out of ordinary probes and software remux workers.
    ...(options.allowVideoEncoding ? [
      '(allow mach-lookup (global-name "com.apple.trustd.agent") (global-name "com.apple.coremedia.videoencoder"))',
      '(allow iokit-open (iokit-user-client-class "IOSurfaceRootUserClient"))',
      ...(options.allowVideoDecoding ? ['(allow mach-lookup (global-name "com.apple.coremedia.videodecoder"))'] : []),
    ] : []),
    "(deny network*)",
  ].join("\n");
}

export interface MacWorkerLimits {
  /** Kernel (jetsam) physical-footprint cap; the worker is SIGKILLed past it. */
  memoryMiB?: number;
  /** RLIMIT_CPU: total CPU seconds. Never set it for the player. */
  cpuSeconds?: number;
  /** RLIMIT_FSIZE: largest file the worker may write, in bytes. */
  fileSizeBytes?: number;
}

function isPackagedBuild(): boolean {
  return path.basename(path.resolve(__dirname, "../..")) === "app.asar";
}

/** lumex-sandbox ships in Contents/MacOS of the bundled Lumex Player.app. */
export function macSandboxLauncherPath(): string {
  const root = path.resolve(__dirname, "../..");
  const helpers = path.basename(root) === "app.asar"
    ? path.resolve(root, "../../Helpers")
    : path.join(root, "assets", "mac-native");
  return path.join(helpers, "Lumex Player.app", "Contents", "MacOS", "lumex-sandbox");
}

let warnedMissingLauncher = false;

/**
 * Start `bin` under the Seatbelt `profile`. Uses the bundled lumex-sandbox launcher
 * (native/mac/sandbox-launcher.c), which applies the profile in-process and adds a
 * kernel memory cap plus CPU and file-size rlimits without changing the worker PID.
 * Packaged builds refuse to start a worker without it; source builds fall back to
 * /usr/bin/sandbox-exec (no kernel memory cap) and a /bin/sh ulimit wrapper.
 */
export function wrapMacSandbox(
  bin: string,
  args: string[],
  profile: string,
  limits: MacWorkerLimits = {},
  launcher = macSandboxLauncherPath(),
): { command: string; args: string[] } {
  if (process.platform !== "darwin") {
    return { command: bin, args };
  }
  const limitArgs: string[] = [];
  for (const [flag, value] of [
    ["--mem-mib", limits.memoryMiB],
    ["--cpu-sec", limits.cpuSeconds],
    ["--fsize-bytes", limits.fileSizeBytes],
  ] as const) {
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid macOS worker limit ${flag}`);
    limitArgs.push(flag, String(value));
  }
  if (fs.existsSync(launcher)) {
    return { command: launcher, args: [...limitArgs, "-p", profile, "--", bin, ...args] };
  }
  if (isPackagedBuild()) {
    throw new Error("The bundled macOS sandbox launcher is missing; refusing to start a media worker");
  }
  if (!warnedMissingLauncher) {
    warnedMissingLauncher = true;
    console.warn("[sandbox] lumex-sandbox is not built; using sandbox-exec without a kernel memory cap (run npm run build or npm run build:mac-sandbox)");
  }
  const sandboxed = [SANDBOX_EXEC_BIN, "-p", profile, bin, ...args];
  if (limits.cpuSeconds === undefined && limits.fileSizeBytes === undefined) {
    return { command: sandboxed[0], args: sandboxed.slice(1) };
  }
  return {
    command: "/bin/sh",
    args: ["-c", 'ulimit -f "$1" && ulimit -t "$2" && shift 2 && exec "$@"', "lumex-sandbox",
      // macOS /bin/sh's ulimit -f uses 1024-byte blocks.
      limits.fileSizeBytes === undefined ? "unlimited" : String(Math.ceil(limits.fileSizeBytes / 1024)),
      limits.cpuSeconds === undefined ? "unlimited" : String(limits.cpuSeconds),
      ...sandboxed],
  };
}
