// Deterministically updates /Applications/Lumex.app on a remote Mac over SSH without keeping a repo there.
// By default streams this local working tree (including uncommitted changes) straight into a /tmp dir on
// the Mac, skips downloading Electron, rebuilds app.asar + native macOS code via `update:mac -- --patch`,
// verifies signatures, relaunches Lumex, and always cleans up /tmp on exit.
// Pass --github or --ref <branch> to patch from GitHub instead.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const SKIP_PREFIXES = ["app/fixtures/", "app/tests/"];

const args = process.argv.slice(2);
let host = "air";
let ref = null;
let fromGithub = false;
const patchFlags = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--host") {
    host = args[++i] || "";
  } else if (arg === "--ref") {
    ref = args[++i] || "";
    fromGithub = true;
  } else if (arg === "--github") {
    fromGithub = true;
  } else if (arg === "--allow-dirty") {
    // Accepted for backwards compatibility; local working tree is now the default.
  } else if (["--no-launch", "--browser", "--skip-gateway"].includes(arg)) {
    patchFlags.push(arg);
  } else {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:mac:remote -- [--host air] [--github] [--ref main] [--no-launch] [--browser] [--skip-gateway]");
    process.exit(1);
  }
}

if (!host || !/^[A-Za-z0-9._@-]+$/.test(host)) {
  console.error(`[update:mac:remote] Invalid --host value: ${host}`);
  process.exit(1);
}
if (ref !== null && (!ref || !/^[A-Za-z0-9._/-]+$/.test(ref))) {
  console.error(`[update:mac:remote] Invalid --ref value: ${ref}`);
  process.exit(1);
}

function git(...gitArgs) {
  return execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function packLocalTree() {
  const sha = git("rev-parse", "--short", "HEAD");
  const dirty = Boolean(git("status", "--porcelain", "--", "app", "gateway"));
  const label = dirty ? `${sha}-dirty` : sha;
  const files = git("ls-files", "-co", "--exclude-standard", "--", "app", "gateway")
    .split(/\r?\n/)
    .filter((rel) => rel && !SKIP_PREFIXES.some((prefix) => rel.startsWith(prefix)) && !rel.endsWith("/.DS_Store"))
    .filter((rel) => {
      try {
        return fs.statSync(path.join(repoRoot, rel)).isFile();
      } catch {
        return false;
      }
    });

  const listFile = path.join(os.tmpdir(), `lumex-remote-files-${process.pid}.txt`);
  fs.writeFileSync(listFile, `${files.join("\n")}\n`, "utf8");
  try {
    const tarBin = process.platform === "win32"
      ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
      : "tar";
    const tarBuf = execFileSync(tarBin, ["-czf", "-", "-T", listFile], {
      cwd: repoRoot,
      maxBuffer: 128 * 1024 * 1024,
    });
    return { tarBuf, label };
  } finally {
    fs.rmSync(listFile, { force: true });
  }
}

if (!fromGithub) {
  const { tarBuf, label } = packLocalTree();
  console.log(`[update:mac:remote] Streaming local working tree (${label}, ${(tarBuf.length / (1024 * 1024)).toFixed(1)} MiB) to ${host}...`);
  const quotedFlags = patchFlags.map(shQuote).join(" ");
  const remoteCmd = [
    "set -euo pipefail",
    'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"',
    'if [ ! -f "/Applications/Lumex.app/Contents/Resources/app.asar" ]; then echo "[update:mac:remote] /Applications/Lumex.app is not installed on $(hostname)." >&2; exit 1; fi',
    'tmp="$(mktemp -d /tmp/lumex-patch.XXXXXX)"',
    'trap \'rm -rf "$tmp"\' EXIT INT TERM',
    'tar -xzf - -C "$tmp"',
    `echo "[update:mac:remote] Patching /Applications/Lumex.app from local (${label})..."`,
    'cd "$tmp/app"',
    "ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund --prefer-offline --loglevel=error",
    `npm run update:mac -- --patch ${quotedFlags}`,
    `echo "[update:mac:remote] Done (${label}). Cleaning up $tmp."`,
  ].join("; ");

  const res = spawnSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", host, "bash", "-c", shQuote(remoteCmd)],
    { input: tarBuf, stdio: ["pipe", "inherit", "inherit"] },
  );
  if (res.error) {
    console.error(`[update:mac:remote] Failed to run ssh: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[update:mac:remote] Remote patch failed with exit code ${res.status ?? 1}.`);
    process.exit(1);
  }
  process.exit(0);
}

const targetRef = ref || "main";
const repoUrl = (() => {
  try {
    const raw = git("remote", "get-url", "origin");
    if (raw) return raw;
  } catch {
    // Fall back to canonical URL.
  }
  return "https://github.com/LukasDahlgren/Lumex.git";
})();

const remoteScript = `set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"

repo_url="$1"
ref="$2"
shift 2

if [ ! -f "/Applications/Lumex.app/Contents/Resources/app.asar" ]; then
  echo "[update:mac:remote] /Applications/Lumex.app is not installed on $(hostname)." >&2
  exit 1
fi

tmp="$(mktemp -d /tmp/lumex-patch.XXXXXX)"
trap 'rm -rf "$tmp"' EXIT INT TERM

echo "[update:mac:remote] Shallow-cloning $ref into $tmp on $(hostname)..."
if ! git clone --quiet --depth 1 --branch "$ref" "$repo_url" "$tmp" 2>/dev/null; then
  gh repo clone LukasDahlgren/Lumex "$tmp" -- --quiet --depth 1 --branch "$ref"
fi

sha="$(git -C "$tmp" rev-parse --short HEAD)"
echo "[update:mac:remote] Patching /Applications/Lumex.app from $sha..."

cd "$tmp/app"
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund --prefer-offline --loglevel=error
npm run update:mac -- --patch "$@"
echo "[update:mac:remote] Done ($sha). Cleaning up $tmp."
`;

console.log(`[update:mac:remote] Connecting to ${host} (GitHub ref=${targetRef})...`);
const res = spawnSync(
  "ssh",
  ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", host, "bash", "-s", "--", repoUrl, targetRef, ...patchFlags],
  { input: remoteScript.replace(/\r\n/g, "\n"), stdio: ["pipe", "inherit", "inherit"] },
);

if (res.error) {
  console.error(`[update:mac:remote] Failed to run ssh: ${res.error.message}`);
  process.exit(1);
}
if (res.status !== 0) {
  console.error(`[update:mac:remote] Remote patch failed with exit code ${res.status ?? 1}.`);
  process.exit(1);
}
