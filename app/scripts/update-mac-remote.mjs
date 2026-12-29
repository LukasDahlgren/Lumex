// Deterministically updates /Applications/Lumex.app on a remote Mac over SSH without keeping a repo there.
// Uses a temporary shallow clone, skips downloading the Electron binary, rebuilds app.asar and Lumex Player
// via `update:mac -- --patch`, verifies signatures, relaunches Lumex, and always cleans up /tmp on exit.
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const args = process.argv.slice(2);
let host = "air";
let ref = "main";
let allowDirty = false;
const patchFlags = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--host") {
    host = args[++i] || "";
  } else if (arg === "--ref") {
    ref = args[++i] || "";
  } else if (arg === "--allow-dirty") {
    allowDirty = true;
  } else if (["--no-launch", "--browser", "--skip-gateway"].includes(arg)) {
    patchFlags.push(arg);
  } else {
    console.error(`Unknown option: ${arg}`);
    console.error("Use: npm run update:mac:remote -- [--host air] [--ref main] [--allow-dirty] [--no-launch] [--browser] [--skip-gateway]");
    process.exit(1);
  }
}

if (!host || !/^[A-Za-z0-9._@-]+$/.test(host)) {
  console.error(`[update:mac:remote] Invalid --host value: ${host}`);
  process.exit(1);
}
if (!ref || !/^[A-Za-z0-9._/-]+$/.test(ref)) {
  console.error(`[update:mac:remote] Invalid --ref value: ${ref}`);
  process.exit(1);
}

function git(...gitArgs) {
  return execFileSync("git", gitArgs, { cwd: repoRoot, encoding: "utf8" }).trim();
}

const repoUrl = (() => {
  try {
    const raw = git("remote", "get-url", "origin");
    if (raw) return raw;
  } catch {
    // Fall back to canonical URL.
  }
  return "https://github.com/LukasDahlgren/Lumex.git";
})();

if (!allowDirty) {
  const dirtyApp = git("status", "--porcelain", "--", "app/");
  if (dirtyApp) {
    console.error("[update:mac:remote] Uncommitted changes in app/. Commit and push first, or pass --allow-dirty to patch from origin anyway.");
    process.exit(1);
  }
  try {
    const localHead = git("rev-parse", "HEAD");
    const remoteRef = git("ls-remote", "origin", `refs/heads/${ref}`, `refs/tags/${ref}`).split(/\s+/)[0];
    if (remoteRef && localHead !== remoteRef && git("rev-parse", "--abbrev-ref", "HEAD") === ref) {
      console.error(`[update:mac:remote] Local ${ref} (${localHead.slice(0, 8)}) differs from origin/${ref} (${remoteRef.slice(0, 8)}). Push first, or pass --allow-dirty.`);
      process.exit(1);
    }
  } catch {
    // Remote check is best-effort if offline from GitHub here.
  }
}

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

console.log(`[update:mac:remote] Connecting to ${host} (ref=${ref})...`);
const res = spawnSync(
  "ssh",
  ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", host, "bash", "-s", "--", repoUrl, ref, ...patchFlags],
  { input: remoteScript.replace(/\r\n/g, "\n"), stdio: ["pipe", "inherit", "inherit"] },
);

if (res.error) {
  console.error(`[update:mac:remote] Failed to run ssh: ${res.error.message}`);
  process.exit(1);
}
if (res.status !== 0) {
  console.error(`[update:mac:remote] Remote patch failed with exit code ${res.status ?? 1}.`);
  process.exit(res.status ?? 1);
}
