/**
 * First-run setup wizard: rclone discovery, `movies-crypt:` detection, and a cheap
 * connection test. The wizard only reads rclone state; it never creates or edits
 * remotes, never runs `rclone config show` (which prints obscured keys), and never
 * logs rclone output.
 */
import { spawn } from "node:child_process";
import * as fs from "fs";
import * as path from "path";
import { createRcloneEnv, getDataDir, getResolvedBins, REMOTE_NAME } from "./config";
import type {
  SetupRcloneInfo,
  SetupRcloneSource,
  SetupRemoteInfo,
  SetupRemoteTest,
  SetupRemoteTestKind,
  SetupState,
} from "../shared/types";

export interface SetupExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface SetupDeps {
  /** Resolves the rclone binary; `refresh` re-runs discovery (after the user installs rclone). */
  resolveRclone: (refresh: boolean) => string | null;
  run: (bin: string, args: string[], timeoutMs: number) => Promise<SetupExecResult>;
  dataDir: () => string;
  platform: NodeJS.Platform;
  remoteName: string;
}

const STATE_FILE = "setup-state.json";
const ERROR_EXCERPT_MAX = 600;

function runRclone(bin: string, args: string[], timeoutMs: number): Promise<SetupExecResult> {
  return new Promise((resolve) => {
    let settled = false;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const done = (res: SetupExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: createRcloneEnv() });
    } catch (e) {
      resolve({ code: null, stdout: "", stderr: e instanceof Error ? e.message : String(e), timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch { /* Already gone. */ }
    }, timeoutMs);
    timer.unref();
    proc.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    proc.once("error", (e) => done({ code: null, stdout: "", stderr: e.message, timedOut }));
    proc.once("close", (code) => done({
      code,
      stdout: Buffer.concat(out).toString("utf8"),
      stderr: Buffer.concat(err).toString("utf8"),
      timedOut,
    }));
  });
}

export function defaultSetupDeps(): SetupDeps {
  return {
    resolveRclone: (refresh) => getResolvedBins(refresh).rclone,
    run: runRclone,
    dataDir: getDataDir,
    platform: process.platform,
    remoteName: REMOTE_NAME,
  };
}

function withDeps(overrides?: Partial<SetupDeps>): SetupDeps {
  return { ...defaultSetupDeps(), ...overrides };
}

// ---------------------------------------------------------------------------
// Setup-done flag (per machine; deliberately not a synced preference)

interface StoredSetupState {
  completedAt?: string;
  outcome?: string;
}

function statePath(deps: SetupDeps): string {
  return path.join(deps.dataDir(), STATE_FILE);
}

export function readSetupState(overrides?: Partial<SetupDeps>): StoredSetupState | null {
  const deps = withDeps(overrides);
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(deps), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as StoredSetupState : {};
  } catch (err) {
    // A present-but-unreadable file still counts as "setup was seen"; only a missing file is first run.
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? null : {};
  }
}

const OUTCOMES = new Set(["skipped", "local", "cloud"]);

export function markSetupDone(outcome: unknown, overrides?: Partial<SetupDeps>): StoredSetupState {
  const deps = withDeps(overrides);
  const state: StoredSetupState = {
    completedAt: new Date().toISOString(),
    outcome: typeof outcome === "string" && OUTCOMES.has(outcome) ? outcome : "skipped",
  };
  const file = statePath(deps);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
  return state;
}

// ---------------------------------------------------------------------------
// rclone discovery

export function classifyRcloneSource(bin: string, platform: NodeJS.Platform = process.platform): SetupRcloneSource {
  const envBin = (process.env.LUMEX_RCLONE_BIN || "").trim();
  if (envBin && path.resolve(envBin) === path.resolve(bin)) return "custom";
  const norm = bin.replace(/\\/g, "/");
  const lower = platform === "win32" ? norm.toLowerCase() : norm;
  if (/\/Helpers\/Lumex Drive\.app\//.test(norm)) return "bundled";
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resPath) {
    const resBin = path.join(resPath, "bin").replace(/\\/g, "/");
    if (lower.startsWith(platform === "win32" ? resBin.toLowerCase() : resBin)) return "bundled";
  }
  return "system";
}

export function parseRcloneVersion(stdout: string): string | null {
  const match = /^\s*rclone\s+(v?\d+\.\d+(?:\.\d+)?[^\s]*)/im.exec(stdout || "");
  return match ? match[1] : null;
}

export async function detectRclone(overrides?: Partial<SetupDeps>): Promise<SetupRcloneInfo> {
  const deps = withDeps(overrides);
  const bin = deps.resolveRclone(true);
  if (!bin) return { found: false, path: null, source: null, version: null, platform: deps.platform };
  const source = classifyRcloneSource(bin, deps.platform);
  const res = await deps.run(bin, ["version"], 15_000);
  if (res.code !== 0 || res.timedOut) {
    return {
      found: false,
      path: bin,
      source,
      version: null,
      platform: deps.platform,
      error: res.timedOut ? "rclone did not respond within 15 seconds." : `rclone could not start: ${excerpt(res.stderr || res.stdout) || `exit code ${res.code}`}`,
    };
  }
  return { found: true, path: bin, source, version: parseRcloneVersion(res.stdout), platform: deps.platform };
}

// ---------------------------------------------------------------------------
// Remote detection

/** Parses `rclone listremotes --long` (`name:   type`). Older rclone prints only `name:`. */
export function parseRemotes(stdout: string): Array<{ name: string; type: string | null }> {
  const remotes: Array<{ name: string; type: string | null }> = [];
  for (const line of (stdout || "").split(/\r?\n/)) {
    const match = /^\s*([^\s:][^:]*):\s*(\S+)?\s*$/.exec(line);
    if (!match) continue;
    remotes.push({ name: match[1].trim(), type: match[2] ? match[2].trim() : null });
  }
  return remotes;
}

export async function checkRemote(overrides?: Partial<SetupDeps>): Promise<SetupRemoteInfo> {
  const deps = withDeps(overrides);
  const remoteName = deps.remoteName;
  const base: SetupRemoteInfo = { remoteName, exists: false, type: null, isCrypt: false, remotes: [] };
  const bin = deps.resolveRclone(false);
  if (!bin) return { ...base, error: "rclone was not found." };
  const res = await deps.run(bin, ["listremotes", "--long"], 15_000);
  if (res.timedOut) return { ...base, error: "rclone did not respond while listing remotes." };
  if (res.code !== 0) {
    const kind = classifyRcloneError(res.stderr || res.stdout);
    return { ...base, error: friendlyError(kind, remoteName).message, errorKind: kind };
  }
  const remotes = parseRemotes(res.stdout);
  const match = remotes.find((r) => r.name === remoteName);
  return {
    remoteName,
    exists: Boolean(match),
    type: match?.type ?? null,
    isCrypt: match?.type === "crypt",
    remotes: remotes.map((r) => ({ name: `${r.name}:`, type: r.type })),
  };
}

// ---------------------------------------------------------------------------
// Connection test

export function classifyRcloneError(text: string): SetupRemoteTestKind {
  const t = (text || "").toLowerCase();
  if (/didn't find section in config file|not found in config file|remote .* not found|config file .* not found/.test(t)) return "remote-missing";
  if (/configuration password|config_pass|unable to decrypt configuration|couldn't decrypt config/.test(t)) return "config-encrypted";
  if (/directory not found|object not found|not found: directory|doesn't exist|no such file or directory/.test(t)) return "directory-missing";
  if (/invalid_grant|token expired|oauth|couldn't fetch token|unauthorized|401|token has been expired|empty token/.test(t)) return "auth";
  // Google reports rate limits as 403s, so check them before permission errors.
  if (/rate ?limit|quota|429|too many requests|userratelimitexceeded/.test(t)) return "rate-limit";
  if (/permission denied|403|forbidden|access denied|accessdenied|signaturedoesnotmatch|invalidaccesskeyid/.test(t)) return "permission";
  if (/undecryptable|failed to decrypt|bad password|not an encrypted file|decryption failed|cipher/.test(t)) return "decrypt";
  if (/no such host|dial tcp|connection refused|network is unreachable|i\/o timeout|tls handshake|context deadline exceeded|connection reset|timeout/.test(t)) return "network";
  return "unknown";
}

export function friendlyError(kind: SetupRemoteTestKind, remoteName: string): { message: string; hint: string; commands: string[] } {
  const r = `${remoteName}:`;
  switch (kind) {
    case "remote-missing":
      return { message: `rclone has no remote named ${r}.`, hint: "Create it with rclone config, then check again.", commands: ["rclone config"] };
    case "base-missing":
      return {
        message: `${r} wraps a storage remote that isn't in your rclone config.`,
        hint: "Create or rename the base remote so it matches the one this crypt remote points to, then test again.",
        commands: ["rclone config"],
      };
    case "config-encrypted":
      return {
        message: "Your rclone.conf is password-protected, so Lumex can't read it without a prompt.",
        hint: "Set RCLONE_CONFIG_PASS in the environment that launches Lumex, or remove the config password with rclone config (option s).",
        commands: ["rclone config"],
      };
    case "directory-missing":
      return { message: `${r} is configured, but its library folder doesn't exist yet.`, hint: "Create the folder, then test again.", commands: [`rclone mkdir ${r}`] };
    case "auth":
      return {
        message: "Your cloud provider rejected the sign-in token.",
        hint: "Reconnect the base remote that this crypt remote wraps, then test again.",
        commands: ["rclone config reconnect <your-base-remote>:"],
      };
    case "permission":
      return { message: "Your cloud provider denied access.", hint: "Check the access key, bucket permissions, or account for the base remote.", commands: [`rclone lsf ${r} --max-depth 1`] };
    case "rate-limit":
      return { message: "Your cloud provider is rate limiting requests or a quota was reached.", hint: "Wait a few minutes and test again.", commands: [] };
    case "decrypt":
      return {
        message: "rclone reached the storage but couldn't decrypt what's there.",
        hint: "The crypt password or salt differs from the one used to upload, or the crypt remote points at a folder with other data. Copy rclone.conf from the computer that created the library, and don't upload until this passes.",
        commands: ["rclone config file"],
      };
    case "network":
      return { message: "rclone couldn't reach your cloud provider.", hint: "Check your internet connection, VPN, or firewall, then test again.", commands: [] };
    case "timeout":
      return { message: "The connection test took longer than 30 seconds.", hint: "Your provider may be slow or unreachable. Check the connection and test again.", commands: [`rclone lsf ${r} --max-depth 1`] };
    case "not-crypt":
      return {
        message: `${r} exists but isn't an encrypted (crypt) remote.`,
        hint: `Lumex expects ${r} to be a crypt remote wrapping your storage, so files and names are encrypted on this computer.`,
        commands: ["rclone config"],
      };
    case "no-rclone":
      return { message: "rclone was not found.", hint: "Install rclone, then check again.", commands: [] };
    default:
      return { message: "rclone couldn't list the remote.", hint: "Run the command below in a terminal to see the full error.", commands: [`rclone lsf ${r} --max-depth 1`] };
  }
}

/** Keeps a short tail of rclone's stderr for display. Anything shaped like a config secret is masked. */
export function excerpt(text: string): string {
  const masked = (text || "")
    .replace(/\b(pass(?:word)?2?|secret(?:_access_key)?|token|client_secret|key)\s*[=:]\s*\S+/gi, "$1 = ***")
    .trim();
  return masked.length > ERROR_EXCERPT_MAX ? `…${masked.slice(-ERROR_EXCERPT_MAX)}` : masked;
}

export async function testRemote(overrides?: Partial<SetupDeps>): Promise<SetupRemoteTest> {
  const deps = withDeps(overrides);
  const remote = `${deps.remoteName}:`;
  const fail = (kind: SetupRemoteTestKind, detail = ""): SetupRemoteTest => ({ ok: false, kind, ...friendlyError(kind, deps.remoteName), detail });
  const bin = deps.resolveRclone(false);
  if (!bin) return fail("no-rclone");

  const info = await checkRemote(deps);
  if (info.error) return fail(info.errorKind || "unknown", info.error);
  if (!info.exists) return fail("remote-missing");
  if (!info.isCrypt) return fail("not-crypt");

  const started = Date.now();
  const res = await deps.run(bin, [
    "lsf", remote, "--max-depth", "1",
    "--retries", "1", "--low-level-retries", "1",
    "--contimeout", "15s", "--timeout", "20s",
  ], 30_000);
  if (res.timedOut) return fail("timeout");
  if (res.code !== 0) {
    const text = res.stderr || res.stdout;
    const kind = classifyRcloneError(text);
    // The crypt remote itself exists (checked above), so a missing section is the remote it wraps.
    return fail(kind === "remote-missing" ? "base-missing" : kind, excerpt(text));
  }
  // A wrong crypt password still exits 0: rclone skips names it can't decrypt with a NOTICE.
  // Treat that as a key mismatch so nobody uploads into the same folder with different keys.
  if (/skipping undecryptable/i.test(res.stderr || "")) return fail("decrypt", excerpt(res.stderr));
  const entries = (res.stdout || "").split(/\r?\n/).filter((line) => line.trim()).length;
  return { ok: true, kind: "ok", message: `Connected to ${remote}`, hint: "", commands: [], detail: "", entries, elapsedMs: Date.now() - started };
}

// ---------------------------------------------------------------------------
// First-run decision

export interface LibraryPresence {
  driveFiles: number;
  localFiles: number;
  syncedAt: string | null;
}

/**
 * The wizard opens on its own only when nothing is set up yet: no setup-done flag, an empty
 * library that was never synced, and no `movies-crypt:` remote. Anything already configured
 * means an existing user who doesn't need it (they can still open it from Settings).
 */
export async function getSetupState(library: LibraryPresence, overrides?: Partial<SetupDeps>): Promise<SetupState> {
  const deps = withDeps(overrides);
  const stored = readSetupState(deps);
  const base: SetupState = {
    shouldShow: false,
    completed: Boolean(stored),
    completedAt: stored?.completedAt ?? null,
    remoteName: deps.remoteName,
    platform: deps.platform,
  };
  if (stored) return base;
  if (library.driveFiles > 0 || library.localFiles > 0 || library.syncedAt) return base;
  const bin = deps.resolveRclone(false);
  if (bin) {
    const remote = await checkRemote(deps).catch(() => null);
    // A config that can't be read (e.g. password-protected) is someone who already set rclone up.
    if (remote && (remote.exists || remote.errorKind === "config-encrypted")) return base;
  }
  return { ...base, shouldShow: true };
}
