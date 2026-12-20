// Persistent CUDA JIT cache for sandboxed Windows GPU workers.
//
// Each sandboxed FFmpeg worker gets a fresh APPDATA, so the NVIDIA driver recompiles scale_cuda's PTX
// on every launch: ~9.7 s before the first frame, against 0.65 s with a warm cache (RTX 3070,
// 2026-12-20). That cost kept GPU scaling opt-in, so 1080p/720p transcodes sent ~600 MB/s of raw 4K
// frames through the main process instead.
//
// The driver uses a cache only when it can write to it, and the strict GPU sandboxes have no writable
// folder. Each GPU worker therefore gets a fresh, randomly named copy under a Lumex-owned "runs"
// folder. That folder grants modify to ALL RESTRICTED APPLICATION PACKAGES (S-1-15-2-2) through
// inherit-only ACEs: new run folders inherit write access, while the parent and the persistent cache
// stay user-only. AppContainers cannot list %TEMP%, so another process cannot find a run folder.
//
// Trust: only the warm-up writes the persistent cache, and it encodes and scales frames Lumex
// generates itself, in the same sandbox. Media workers write only their own copy, which is deleted
// on exit, so a hostile file can never change what later workers load. The cache is keyed by the
// FFmpeg binary's content hash; a driver update costs one slow start per worker until the next
// daily warm-up.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDataDir } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { prepareWindowsMediaSandbox } from "./windows-media-sandbox";

const CACHE_DIR_NAME = "cuda-cache";
const MARKER = "lumex-cuda-cache.json";
/** Rebuild at most daily, so a driver update is picked up without warming on every launch. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** A cache larger than this is not copied into workers (a warm scale_cuda cache is ~5 MiB). */
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const WARM_TIMEOUT_MS = 60_000;
const WARM_W = 320;
const WARM_H = 180;
const WARM_FRAMES = 4;

const RUNS_DIR_NAME = "lumex-cuda-runs";
/** ALL RESTRICTED APPLICATION PACKAGES: every LPAC sandbox, including each per-launch Lumex container. */
const LPAC_SID = "S-1-15-2-2";

let warming: Promise<boolean> | null = null;
let runsRoot: string | null | undefined;
const readyBins = new Set<string>();

function persistentDir(): string {
  return path.join(getDataDir(), "gpu-cache", CACHE_DIR_NAME);
}

const binKeys = new Map<string, Promise<string>>();
const knownKeys = new Map<string, string>();

/**
 * Content hash of the FFmpeg binary, so an app update that ships the same FFmpeg keeps the cache.
 * Hashed once per path, off the main thread's synchronous path.
 */
function hashBin(bin: string): Promise<string> {
  let job = binKeys.get(bin);
  if (!job) {
    job = (async () => {
      const hash = createHash("sha256");
      for await (const chunk of fs.createReadStream(bin)) hash.update(chunk as Buffer);
      return `sha256:${hash.digest("hex")}`;
    })().catch(() => "").then((key) => { knownKeys.set(bin, key); return key; });
    binKeys.set(bin, job);
  }
  return job;
}

/** The binary's key if already hashed; otherwise starts hashing and returns "" (cache not usable yet). */
function binKey(bin: string): string {
  const key = knownKeys.get(bin);
  if (key === undefined) void hashBin(bin);
  return key ?? "";
}

function dirBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isSymbolicLink()) return Infinity;
    if (entry.isFile()) total += fs.statSync(path.join(entry.parentPath, entry.name)).size;
  }
  return total;
}

function readMarker(): { key: string; builtAt: number } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(persistentDir(), MARKER), "utf8"));
    return typeof raw?.key === "string" && Number.isFinite(raw?.builtAt) ? raw : null;
  } catch {
    return null;
  }
}

/** True when a warm cache built by this FFmpeg binary exists. Cheap; checked per launch. */
export function cudaJitCacheReady(bin: string): boolean {
  if (process.platform !== "win32") return false;
  if (readyBins.has(bin)) return true;
  const marker = readMarker();
  if (!marker || !marker.key || marker.key !== binKey(bin)) return false;
  readyBins.add(bin);
  return true;
}

/** The parent of per-launch cache folders; null when it cannot be prepared (scaling then stays off). */
function ensureRunsRoot(): string | null {
  if (runsRoot !== undefined) return runsRoot;
  const dir = path.join(os.tmpdir(), RUNS_DIR_NAME);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("not a plain directory");
    // Inherit-only (IO): run folders created later get modify; the root itself stays user-only.
    const icacls = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe");
    const result = spawnSync(icacls, [dir, "/grant", `*${LPAC_SID}:(OI)(CI)(IO)(M)`, "/Q"], { windowsHide: true, timeout: 10_000 });
    if (result.status !== 0) throw new Error(`icacls exited ${result.status}`);
    // Stale run folders from a crash.
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    runsRoot = dir;
  } catch (err) {
    diagnosticLog("app", `[CUDA cache] runs folder unavailable: ${(err as Error).message}`);
    runsRoot = null;
  }
  return runsRoot;
}

function newRunDir(prefix: string): string | null {
  const root = ensureRunsRoot();
  return root ? fs.mkdtempSync(path.join(root, prefix)) : null;
}

/**
 * Give one Windows GPU worker launch its own writable copy of the warm cache (CUDA_CACHE_PATH),
 * removed with the launch. No-op when no cache is ready.
 */
export function attachCudaJitCache<T extends { workspace: string; env: NodeJS.ProcessEnv; cleanup(): void }>(launch: T, bin: string): T {
  if (!cudaJitCacheReady(bin)) return launch;
  let target: string | null = null;
  try {
    target = newRunDir("run-");
    if (!target) return launch;
    fs.cpSync(persistentDir(), target, { recursive: true, filter: (src) => path.basename(src) !== MARKER });
    const dir = target;
    const cleanup = launch.cleanup;
    return {
      ...launch,
      env: { ...launch.env, CUDA_CACHE_PATH: dir },
      cleanup: () => {
        cleanup();
        fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }, () => {});
      },
    };
  } catch (err) {
    if (target) fs.rmSync(target, { recursive: true, force: true });
    diagnosticLog("app", `[CUDA cache] copy failed: ${(err as Error).message}`);
    return launch;
  }
}

function runWorker(role: "--encode-raw" | "--nvdec", bin: string, args: string[], input: Buffer, cacheDir?: string): Promise<{ code: number | null; stdout: Buffer; stderr: string; cleanup(): void }> {
  const launch = prepareWindowsMediaSandbox(bin, args);
  const env = cacheDir ? { ...launch.env, CUDA_CACHE_PATH: cacheDir } : launch.env;
  return new Promise((resolve) => {
    const proc = spawn(launch.command, [role, ...launch.args], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const chunks: Buffer[] = [];
    let stderr = "";
    proc.stderr.on("data", (d: Buffer) => { if (stderr.length < 2000) stderr += d.toString(); });
    let size = 0;
    const timer = setTimeout(() => proc.kill(), WARM_TIMEOUT_MS);
    proc.stdout.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= 8 * 1024 * 1024) chunks.push(c);
      else proc.kill();
    });
    proc.stdin.on("error", () => {});
    proc.stdin.end(input);
    const done = (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr, cleanup: launch.cleanup });
    };
    proc.on("error", () => done(null));
    proc.on("close", done);
  });
}

async function buildCache(bin: string): Promise<boolean> {
  const started = performance.now();
  // 1. Encode a few generated 10-bit frames into a tiny HEVC Matroska (no media file involved).
  const frame = Buffer.alloc(WARM_W * WARM_H * 3, 0x40);
  const encode = await runWorker("--encode-raw", bin, ["-nostdin", "-v", "error",
    "-f", "rawvideo", "-pixel_format", "p010le", "-video_size", `${WARM_W}x${WARM_H}`, "-framerate", "24",
    "-i", "pipe:0", "-frames:v", String(WARM_FRAMES), "-c:v", "hevc_nvenc", "-preset", "p1",
    "-f", "matroska", "pipe:1"], Buffer.concat(Array.from({ length: WARM_FRAMES }, () => frame)));
  encode.cleanup();
  if (encode.code !== 0 || encode.stdout.length < 64) {
    diagnosticLog("app", `[CUDA cache] warm-up encode failed (code ${encode.code}): ${encode.stderr.slice(0, 300)}`);
    return false;
  }
  // 2. Decode it with NVDEC and scale with scale_cuda: the driver JIT-compiles the module into the cache.
  const built = newRunDir("warm-");
  if (!built) return false;
  const scale = await runWorker("--nvdec", bin, ["-nostdin", "-v", "error",
    "-hwaccel", "cuda", "-hwaccel_output_format", "cuda", "-f", "matroska", "-i", "pipe:0",
    "-vf", `scale_cuda=256:144:format=p010le:interp_algo=lanczos`,
    "-frames:v", String(WARM_FRAMES), "-c:v", "hevc_nvenc", "-preset", "p1", "-f", "null", "-"], encode.stdout, built);
  try {
    if (scale.code !== 0) {
      diagnosticLog("app", `[CUDA cache] warm-up scale failed (code ${scale.code}): ${scale.stderr.slice(0, 300)}`);
      return false;
    }
    const bytes = dirBytes(built);
    if (bytes === 0 || bytes > MAX_CACHE_BYTES) {
      diagnosticLog("app", `[CUDA cache] warm-up produced ${bytes} bytes; not used`);
      return false;
    }
    const dest = persistentDir();
    const staging = `${dest}.new`;
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(built, staging, { recursive: true });
    fs.writeFileSync(path.join(staging, MARKER), JSON.stringify({ key: await hashBin(bin), builtAt: Date.now() }));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
    readyBins.add(bin);
    diagnosticLog("app", `[CUDA cache] ready (${Math.round(bytes / 1024)} KiB) in ${Math.round(performance.now() - started)} ms`);
    return true;
  } finally {
    scale.cleanup();
    fs.rmSync(built, { recursive: true, force: true });
  }
}

/**
 * Build or refresh the cache in the background (Windows NVENC hosts with scale_cuda only).
 * Resolves true when a usable cache exists afterwards.
 */
export async function warmCudaJitCache(bin: string): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const key = await hashBin(bin);
  const marker = readMarker();
  if (key && marker && marker.key === key && Date.now() - marker.builtAt < MAX_AGE_MS) {
    readyBins.add(bin);
    return true;
  }
  warming ??= buildCache(bin).catch((err) => {
    diagnosticLog("app", `[CUDA cache] warm-up error: ${(err as Error).message}`);
    return false;
  }).finally(() => { warming = null; });
  return warming.then((ok) => ok || cudaJitCacheReady(bin));
}
