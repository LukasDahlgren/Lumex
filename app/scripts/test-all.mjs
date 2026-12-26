// `npm run test:all`: every headless suite once, after one build. The final check before a release;
// for one change, run the suite that covers it. `--built` skips the build (used by `npm run ship`).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

// Not run here: these open windows, need an NVIDIA GPU, or only hold fixtures for other tests.
const excluded = new Set([
  "folders-ui.cjs", "window-controls.cjs", "native-mac-integration.cjs",
  "windows-nvdec.cjs", "gpu-sharing.cjs", "ffmpeg-fixtures.cjs",
]);

function run(command, args) {
  const result = spawnSync(command, args, { cwd: appRoot, stdio: "inherit", shell: process.platform === "win32" && command === npmCmd });
  if (result.error) console.error(`[test:all] ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status || 1);
}

if (process.platform !== "linux") {
  const binary = path.join(appRoot, "resources-bin", process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg");
  if (!existsSync(binary)) {
    console.error(`[test:all] ${path.relative(appRoot, binary)} is missing, so the media tests would skip and still pass.`);
    console.error("[test:all] In a worktree run `npm run setup:worktree`; otherwise build FFmpeg (see docs/development/development.md).");
    process.exit(1);
  }
}

if (!process.argv.includes("--built")) {
  run(npmCmd, ["run", "typecheck"]);
  run(npmCmd, ["run", "build"]);
}
const suites = readdirSync(path.join(appRoot, "tests"))
  .filter((name) => name.endsWith(".cjs") && !excluded.has(name))
  .map((name) => path.join("tests", name));
run(process.execPath, ["--test", ...suites]);
run(npmCmd, ["--prefix", "../gateway", "test"]);
// The Caddy checks inside these two skip without Caddy on the PATH.
run(process.execPath, ["--test", "tests/web-share-integration.mjs", "../deploy/windows/web-share/validation/validate-offline.mjs"]);
run(process.execPath, ["scripts/test-server.mjs"]);
