import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { remoteDataName } from "./cloud-remote-name";
import { findFfmpeg, findFfprobe, findRclone, getDataDir, REMOTE_NAME } from "./config";
import { diagnosticLog } from "./diagnostic-log";
import { readJsonFile } from "./json-file";
import type { JobWorkerStateFile } from "./job-worker-protocol";
import { windowsSandboxLauncherPath } from "./windows-media-sandbox";

export function getWorkerRootDir(): string {
  return path.join(getDataDir(), "job-worker");
}

export function getWorkerStatePath(): string {
  return path.join(getDataDir(), remoteDataName("job-worker-state.json"));
}

export function readWorkerStateFile(): JobWorkerStateFile | null {
  const raw = readJsonFile<Partial<JobWorkerStateFile>>(getWorkerStatePath());
  if (!raw || typeof raw !== "object") return null;
  if (
    typeof raw.pid !== "number" ||
    typeof raw.port !== "number" ||
    typeof raw.token !== "string" ||
    typeof raw.version !== "string" ||
    !raw.token ||
    raw.port < 1 ||
    raw.port > 65535
  ) {
    return null;
  }
  return raw as JobWorkerStateFile;
}

function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

let cachedNodeBin: string | null | undefined = undefined;

export function findNodeBinary(refresh = false): string | null {
  if (!refresh && cachedNodeBin !== undefined) return cachedNodeBin;

  const envBin = (process.env.LUMEX_NODE_BIN || "").trim();
  if (envBin && isExecutable(envBin)) {
    cachedNodeBin = envBin;
    return cachedNodeBin;
  }

  // If we are already running under plain Node (e.g. unit/integration tests), reuse process.execPath.
  const baseExec = path.basename(process.execPath).toLowerCase();
  if (baseExec === "node" || baseExec === "node.exe") {
    cachedNodeBin = process.execPath;
    return cachedNodeBin;
  }

  const isWin = process.platform === "win32";
  const exeName = isWin ? "node.exe" : "node";
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (isExecutable(candidate)) {
      cachedNodeBin = candidate;
      return cachedNodeBin;
    }
  }

  const home = os.homedir();
  const candidates: string[] = isWin
    ? [
        "C:\\Program Files\\nodejs\\node.exe",
        "C:\\Program Files (x86)\\nodejs\\node.exe",
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "nodejs", "node.exe"),
        path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Microsoft", "WinGet", "Links", "node.exe"),
        path.join(home, ".volta", "bin", "node.exe"),
        path.join(home, "scoop", "shims", "node.exe"),
        ...(process.env.NVM_SYMLINK ? [path.join(process.env.NVM_SYMLINK, "node.exe")] : []),
      ]
    : [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
        path.join(home, ".volta", "bin", "node"),
        path.join(home, ".nvm", "current", "bin", "node"),
      ];

  for (const candidate of candidates) {
    if (candidate && isExecutable(candidate)) {
      cachedNodeBin = candidate;
      return cachedNodeBin;
    }
  }

  cachedNodeBin = null;
  return null;
}

function getSourceDistDir(): string {
  // __dirname is dist/main (either inside app.asar or local dist/main)
  return path.resolve(__dirname, "..");
}

function collectBundledBinaries(): Array<{ name: string; src: string }> {
  const bins: Array<{ name: string; src: string }> = [];
  const ffmpeg = findFfmpeg();
  if (ffmpeg && fs.existsSync(ffmpeg)) {
    bins.push({ name: path.basename(ffmpeg), src: ffmpeg });
  }
  const ffprobe = findFfprobe();
  if (ffprobe && fs.existsSync(ffprobe)) {
    bins.push({ name: path.basename(ffprobe), src: ffprobe });
  }
  if (process.platform === "win32") {
    const sandbox = windowsSandboxLauncherPath();
    if (sandbox && fs.existsSync(sandbox)) {
      bins.push({ name: path.basename(sandbox), src: sandbox });
    }
  }
  // If rclone is bundled inside the app install dir, copy it too so full updates don't lock it.
  const rclone = findRclone();
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (rclone && resPath && path.resolve(rclone).toLowerCase().startsWith(path.resolve(resPath).toLowerCase())) {
    bins.push({ name: path.basename(rclone), src: rclone });
  }
  return bins;
}

function hashFileStats(hash: crypto.Hash, filePath: string, label: string): void {
  try {
    const stat = fs.statSync(filePath);
    hash.update(`${label}:${stat.size}:${Math.floor(stat.mtimeMs)}\n`);
  } catch {
    hash.update(`${label}:missing\n`);
  }
}

function walkJsFiles(rootDir: string, relBase = ""): Array<{ abs: string; rel: string }> {
  const out: Array<{ abs: string; rel: string }> = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = path.join(rootDir, entry.name);
    const rel = relBase ? path.join(relBase, entry.name) : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(abs, rel));
    } else if (entry.isFile() && (entry.name.endsWith(".js") || entry.name.endsWith(".cjs") || entry.name.endsWith(".json"))) {
      out.push({ abs, rel });
    }
  }
  return out;
}

export function computeWorkerVersion(): string {
  const hash = crypto.createHash("sha256");
  const distDir = getSourceDistDir();
  for (const sub of ["main", "shared"]) {
    const files = walkJsFiles(path.join(distDir, sub), sub);
    for (const file of files) {
      // Hash content of key worker files and stats of the rest so rebuilds always bump version.
      if (file.rel.includes("job-")) {
        try {
          hash.update(file.rel);
          hash.update(fs.readFileSync(file.abs));
        } catch {
          hashFileStats(hash, file.abs, file.rel);
        }
      } else {
        hashFileStats(hash, file.abs, file.rel);
      }
    }
  }
  for (const bin of collectBundledBinaries()) {
    hashFileStats(hash, bin.src, `bin/${bin.name}`);
  }
  return hash.digest("hex").slice(0, 12);
}

function pruneOldStages(rootDir: string, keepName: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === keepName) continue;
    if (!entry.name.startsWith("v-")) continue;
    try {
      fs.rmSync(path.join(rootDir, entry.name), { recursive: true, force: true });
    } catch {
      // An older worker may still be draining from this folder; leave it for the next launch.
    }
  }
}

/**
 * Stages the worker's compiled JS and bundled native binaries into `<dataDir>/job-worker/v-<version>/`
 * so updating or reinstalling Lumex never hits Windows file locks on `Lumex.exe`, `app.asar`, or `resources/bin`.
 */
export function stageWorkerFiles(version: string): string {
  const rootDir = getWorkerRootDir();
  fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });

  const stageName = `v-${version}`;
  const stageDir = path.join(rootDir, stageName);
  const marker = path.join(stageDir, ".staged");

  if (fs.existsSync(marker)) {
    pruneOldStages(rootDir, stageName);
    return stageDir;
  }

  const tmpDir = path.join(rootDir, `.tmp-${version}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const distDir = getSourceDistDir();

    // Copy compiled dist/main and dist/shared using readFileSync/writeFileSync so reading from app.asar works reliably.
    for (const sub of ["main", "shared"]) {
      const files = walkJsFiles(path.join(distDir, sub), sub);
      for (const file of files) {
        const dest = path.join(tmpDir, "dist", file.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, fs.readFileSync(file.abs));
      }
    }

    fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ name: "lumex-job-worker", private: true }));

    // Copy pure-JS runtime dependency `@noble/ciphers` (used by rclone/direct-drive.js) from app root / app.asar.
    const appRoot = path.resolve(distDir, "..");
    const nobleSrc = path.join(appRoot, "node_modules", "@noble", "ciphers");
    if (fs.existsSync(nobleSrc)) {
      const nobleFiles = walkJsFiles(nobleSrc, "");
      for (const file of nobleFiles) {
        const dest = path.join(tmpDir, "node_modules", "@noble", "ciphers", file.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, fs.readFileSync(file.abs));
      }
    }

    // Copy bundled binaries (ffmpeg, ffprobe, LumexMediaSandbox.exe) into <stage>/resources-bin/
    // so both config.ts and windows-media-sandbox.ts resolve them outside the install dir.
    const binDir = path.join(tmpDir, "resources-bin");
    const bins = collectBundledBinaries();
    if (bins.length > 0) {
      fs.mkdirSync(binDir, { recursive: true });
      for (const bin of bins) {
        const dest = path.join(binDir, bin.name);
        fs.copyFileSync(bin.src, dest);
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(dest, 0o755);
          } catch {
            // Ignore chmod errors
          }
        }
      }
    }

    fs.writeFileSync(path.join(tmpDir, ".staged"), JSON.stringify({ version, stagedAt: new Date().toISOString() }));

    try {
      fs.renameSync(tmpDir, stageDir);
    } catch {
      if (!fs.existsSync(marker)) {
        throw new Error("Could not finalize staged job worker directory.");
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (err) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }

  pruneOldStages(rootDir, stageName);
  return stageDir;
}

export function spawnJobWorker(stageDir: string, version: string): number {
  const nodeBin = findNodeBinary();
  if (!nodeBin) {
    throw new Error("Node.js runtime not found for Lumex Job Worker.");
  }

  const entry = path.join(stageDir, "dist", "main", "job-worker.js");
  if (!fs.existsSync(entry)) {
    throw new Error(`Staged job worker entry missing: ${entry}`);
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.NODE_TEST_CONTEXT;
  env.LUMEX_DATA_DIR = getDataDir();
  env.LUMEX_WORKER_VERSION = version;
  // The user may already have picked another remote for the next start.
  env.LUMEX_REMOTE = REMOTE_NAME;
  env.LUMEX_WORKER_STATE_FILE = getWorkerStatePath();

  const stagedRclone = path.join(stageDir, "resources-bin", process.platform === "win32" ? "rclone.exe" : "rclone");
  if (fs.existsSync(stagedRclone)) {
    env.LUMEX_RCLONE_BIN = stagedRclone;
  } else {
    const rclone = findRclone();
    if (rclone) env.LUMEX_RCLONE_BIN = rclone;
  }

  const child = spawn(nodeBin, [entry], {
    cwd: stageDir,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.unref();

  if (!child.pid) {
    throw new Error("Failed to spawn Lumex Job Worker process.");
  }
  diagnosticLog("app", `[job-worker] Spawned worker pid=${child.pid} version=${version}`);
  return child.pid;
}
